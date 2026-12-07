/**
 * Image OCR indexing for the search offload bundle.
 *
 * Building an index is the expensive half (a vision call per image), so it runs
 * in the background and persists to JSON; searching the index afterwards is
 * plain text matching. Only the OCR call needs a vision-capable endpoint —
 * summarizing the extracted text works on any text model.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

/** Directories never worth walking for images. */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', '.next', '.nuxt',
  '__pycache__', '.venv', 'venv', 'env', 'target', '.idea', '.vscode', '.gradle',
  'models', 'runtime', '.cache', 'coverage', '.pytest_cache', 'Windows', '$Recycle.Bin',
])

/** Image extensions the vision model can read. */
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'])

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
}

const OCR_PROMPT = '只输出这张图片里可见的文字，保持原有行序，不要任何解释、标题或代码块标记。图片里没有文字时，只输出：无'

/** Default index location, outside any project so it survives workspace changes. */
export function defaultIndexPath() {
  return path.join(os.homedir(), '.dsh', 'search-offload', 'image-index.json')
}

/**
 * Walk a tree and list candidate images, newest first.
 * @param {string} root - directory to walk.
 * @param {{maxFiles?: number, maxImageBytes?: number}} [options] - caps.
 * @returns {Promise<Array<{file: string, size: number, mtimeMs: number}>>} images found.
 */
export async function listImages(root, options = {}) {
  const maxFiles = options.maxFiles ?? 5000
  const maxImageBytes = options.maxImageBytes ?? 8 * 1024 * 1024
  const found = []
  const stack = [path.resolve(root)]

  while (stack.length > 0 && found.length < maxFiles) {
    const dir = stack.pop()
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name.toLowerCase())) stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      if (!IMAGE_EXT.has(path.extname(entry.name).toLowerCase())) continue
      let stat
      try {
        stat = await fs.stat(full)
      } catch {
        continue
      }
      if (stat.size === 0 || stat.size > maxImageBytes) continue
      found.push({ file: full, size: stat.size, mtimeMs: stat.mtimeMs })
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return found.slice(0, maxFiles)
}

/**
 * Clean raw OCR output: drop leaked thinking markers and collapse the
 * duplicated half some templates produce around them.
 * @param {string} raw - model output.
 * @returns {string} normalized text.
 */
function normalizeOcrText(raw) {
  const stripped = String(raw).replace(/<\/?think>/gu, '')
  const paragraphs = stripped.split(/\n{2,}/u).map((part) => part.trim()).filter(Boolean)
  const seen = new Set()
  const kept = []
  for (const part of paragraphs) {
    if (seen.has(part)) continue
    seen.add(part)
    kept.push(part)
  }
  return kept.join('\n').trim()
}

/**
 * Ask a vision endpoint to transcribe one image.
 * @param {{baseURL: string, model: string}} endpoint - vision-capable endpoint.
 * @param {string} file - image path.
 * @param {number} timeoutMs - per-image budget.
 * @returns {Promise<string>} extracted text, empty when the image has none.
 */
export async function ocrImage(endpoint, file, timeoutMs = 60000) {
  const ext = path.extname(file).toLowerCase()
  const mime = MIME[ext] ?? 'image/png'
  const bytes = await fs.readFile(file)
  const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('ocr timed out')), timeoutMs)
  try {
    const response = await fetch(`${endpoint.baseURL.replace(/\/+$/u, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer local' },
      body: JSON.stringify({
        model: endpoint.model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: OCR_PROMPT },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        }],
        max_tokens: 1024,
        temperature: 0,
      }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`ocr HTTP ${response.status}: ${detail.slice(0, 160)}`)
    }
    const payload = await response.json()
    const text = payload?.choices?.[0]?.message?.content
    if (typeof text !== 'string') return ''
    const cleaned = normalizeOcrText(text)
    if (cleaned === '') return ''
    if (cleaned === '无') return ''
    return cleaned.slice(0, 4000)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Load the persisted index, tolerating a missing or corrupt file.
 * @param {string} indexPath - JSON file path.
 * @returns {Promise<{version: number, entries: Record<string, object>}>} index.
 */
export async function loadIndex(indexPath) {
  try {
    const raw = await fs.readFile(indexPath, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
      return { version: parsed.version ?? 1, entries: parsed.entries }
    }
  } catch {
    // a missing or unreadable index simply starts empty
  }
  return { version: 1, entries: {} }
}

/**
 * Persist the index atomically.
 * @param {string} indexPath - JSON file path.
 * @param {{version: number, entries: Record<string, object>}} index - index to write.
 * @returns {Promise<void>} when written.
 */
export async function saveIndex(indexPath, index) {
  await fs.mkdir(path.dirname(indexPath), { recursive: true })
  const tmp = `${indexPath}.tmp`
  await fs.writeFile(tmp, JSON.stringify(index), 'utf8')
  await fs.rename(tmp, indexPath)
}

/**
 * Match query terms against indexed OCR text.
 * @param {{entries: Record<string, object>}} index - loaded index.
 * @param {string} query - whitespace-separated terms.
 * @param {number} maxMatches - hit cap.
 * @returns {Array<{file: string, excerpt: string}>} matching images.
 */
export function searchIndex(index, query, maxMatches = 12) {
  const terms = String(query ?? '').toLowerCase().split(/\s+/u).filter(Boolean)
  if (terms.length === 0) return []
  const hits = []
  for (const [file, entry] of Object.entries(index.entries)) {
    const text = String(entry?.text ?? '')
    if (text === '') continue
    const lower = text.toLowerCase()
    if (!terms.every((term) => lower.includes(term))) continue
    const first = lower.indexOf(terms[0])
    const start = Math.max(0, first - 40)
    const excerpt = text.slice(start, start + 160).replace(/\s+/gu, ' ').trim()
    hits.push({ file, excerpt })
    if (hits.length >= maxMatches) break
  }
  return hits
}