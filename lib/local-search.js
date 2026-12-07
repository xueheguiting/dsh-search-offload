/**
 * Bounded local text search. No subprocess, no shell: walks a directory tree,
 * reads small text files, and ranks the ones that mention every query term.
 *
 * Matching is two-level on purpose. Requiring every term on one line misses
 * documents that discuss the topic across paragraphs; requiring only one term
 * on one line returns noise. So a file qualifies when it contains all terms
 * anywhere, and the lines returned are the ones that cover the most terms.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

/** Directories that never contain useful text for a search assistant. */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', '.next', '.nuxt',
  '__pycache__', '.venv', 'venv', 'env', 'target', '.idea', '.vscode', '.gradle',
  'models', 'runtime', '.cache', 'coverage', '.pytest_cache',
])

/** File extensions worth reading; anything else is treated as binary noise. */
const TEXT_EXT = new Set([
  '.md', '.markdown', '.txt', '.rst', '.log', '.csv', '.tsv',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.jsonl', '.yml', '.yaml',
  '.py', '.ps1', '.psm1', '.bat', '.cmd', '.sh', '.go', '.rs', '.java', '.kt',
  '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.rb', '.php', '.lua', '.sql',
  '.html', '.htm', '.css', '.scss', '.less', '.xml', '.toml', '.ini', '.cfg', '.conf',
])

const DEFAULTS = {
  maxFiles: 2000,
  maxFileSize: 512 * 1024,
  maxMatches: 12,
  maxPerFile: 2,
  contextChars: 200,
}

/**
 * Search a directory tree for text that covers the query.
 * @param {string} root - directory to search.
 * @param {string} query - whitespace-separated terms; a file must contain all of them.
 * @param {object} [options] - caps overriding {@link DEFAULTS}.
 * @returns {Promise<{matches: Array<{file: string, line: number, text: string, terms: number}>, scanned: number, candidates: number, truncated: boolean, error?: string}>}
 */
export async function searchLocal(root, query, options = {}) {
  const caps = { ...DEFAULTS, ...options }
  const terms = String(query ?? '').toLowerCase().split(/\s+/u).filter(Boolean)
  if (terms.length === 0) {
    return { matches: [], scanned: 0, candidates: 0, truncated: false, error: 'query has no searchable terms' }
  }

  const candidates = []
  let scanned = 0
  let truncated = false

  const stack = [path.resolve(root)]
  while (stack.length > 0) {
    if (scanned >= caps.maxFiles) { truncated = true; break }
    const dir = stack.pop()
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (scanned >= caps.maxFiles) { truncated = true; break }
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name.toLowerCase())) stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      if (!TEXT_EXT.has(path.extname(entry.name).toLowerCase())) continue

      let stat
      try {
        stat = await fs.stat(full)
      } catch {
        continue
      }
      if (stat.size === 0 || stat.size > caps.maxFileSize) continue

      scanned += 1
      let text
      try {
        text = await fs.readFile(full, 'utf8')
      } catch {
        continue
      }
      const lower = text.toLowerCase()
      if (!terms.every((term) => lower.includes(term))) continue

      // Score: how many terms the file covers overall, then how concentrated
      // the mentions are. Files are ranked, not just accepted.
      const lines = text.split(/\r?\n/u)
      const hits = []
      const covered = new Set()
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]
        if (line.length > caps.contextChars * 4) continue
        const lineLower = line.toLowerCase()
        let count = 0
        for (const term of terms) {
          if (lineLower.includes(term)) { count += 1; covered.add(term) }
        }
        if (count > 0) hits.push({ index: i + 1, line: line.trim().slice(0, caps.contextChars), count })
      }
      candidates.push({ file: full, hits, score: covered.size * 1000 + hits.length })
    }
  }

  candidates.sort((a, b) => b.score - a.score)

  const matches = []
  for (const candidate of candidates) {
    const best = [...candidate.hits].sort((a, b) => b.count - a.count).slice(0, caps.maxPerFile)
    for (const hit of best) {
      if (matches.length >= caps.maxMatches) { truncated = true; break }
      matches.push({ file: candidate.file, line: hit.index, text: hit.line, terms: hit.count })
    }
    if (matches.length >= caps.maxMatches) { truncated = true; break }
  }

  return { matches, scanned, candidates: candidates.length, truncated }
}

/**
 * Render local matches as a numbered source block the summarizer can cite.
 * @param {Awaited<ReturnType<typeof searchLocal>>} result - search outcome.
 * @returns {string} text block, or an empty string when nothing matched.
 */
export function formatLocalMatches(result) {
  if (result.matches.length === 0) return ''
  return result.matches
    .map((match, index) => `[L${index + 1}] ${match.file}:${match.line}\n${match.text}`)
    .join('\n\n')
}