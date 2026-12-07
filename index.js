/**
 * Search offload: runs web and local searches on a local Qwen model in the
 * background, so the main agent can keep working while they run.
 *
 * Retrieval stays in the harness (ctx.web for the web, a bounded tree walk for
 * local files) so it is fast and testable; the local model only condenses what
 * was retrieved into an answer with source markers. A 4B model is good at that
 * and poor at driving its own tool loop, so it never gets one.
 *
 * Tool definitions are plain registry objects with hand-written JSON Schema.
 * This bundle intentionally imports nothing from the dsh installation: a
 * profile-installed package cannot resolve those bare specifiers at runtime.
 *
 * @module @local/dsh-search-offload
 */
import { searchLocal, formatLocalMatches } from './lib/local-search.js'
import { askLocalModel } from './lib/summarize.js'
import {
  defaultIndexPath,
  listImages,
  ocrImage,
  loadIndex,
  saveIndex,
  searchIndex,
} from './lib/image-ocr.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'search-offload'

/** The one service this plugin needs; the web seam is looked up lazily. */
export const inject = ['tools']

/** Endpoints the tool may use, in preference order. */
const DEFAULT_ENDPOINTS = [
  { id: 'qwen35', label: 'Qwen3.5-4B (18080)', baseURL: 'http://127.0.0.1:18080/v1', model: 'qwen3.5-local', vision: true },
  { id: 'qwen2507', label: 'Qwen3-4B-2507 (18081)', baseURL: 'http://127.0.0.1:18081/v1', model: 'qwen3-4b-2507', vision: false },
]

/** Finished tasks kept for later inspection. */
const MAX_KEPT_TASKS = 30

const TEXT_OUTPUT = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    status: { type: 'string' },
    text: { type: 'string' },
  },
  required: ['id', 'status', 'text'],
  additionalProperties: false,
}

/**
 * Strip tracking parameters and cap length so a result stays actionable without
 * dragging a 600-character session id into the caller's context.
 * @param {string} raw - source URL.
 * @returns {string} shortened URL, with a marker when it had to be cut.
 */
function shortUrl(raw) {
  try {
    const url = new URL(raw)
    const drop = /^(utm_|from|spm|src|ref|bucket|ch|share|share_token|scene|timestamp|uc_param_str|h|q)$/i
    for (const key of [...url.searchParams.keys()]) {
      const value = url.searchParams.get(key) ?? ''
      if (drop.test(key) || value.length > 60) url.searchParams.delete(key)
    }
    const query = url.searchParams.toString()
    const trimmed = `${url.origin}${url.pathname}${query ? `?${query}` : ''}`
    // A still-long URL keeps only its path: query junk costs more than it helps.
    if (trimmed.length > 160) {
      const bare = `${url.origin}${url.pathname}`
      return bare.length > 160 ? `${bare.slice(0, 160)}…` : bare
    }
    return trimmed
  } catch {
    return raw.length > 160 ? `${raw.slice(0, 160)}…` : raw
  }
}

/**
 * Resolve the merged configuration, filling defaults for anything omitted.
 * @param {object} config - the row's config from the patch.
 * @returns {object} resolved configuration.
 */
function resolveConfig(config) {
  const input = config ?? {}
  return {
    endpoints: Array.isArray(input.endpoints) && input.endpoints.length > 0 ? input.endpoints : DEFAULT_ENDPOINTS,
    maxResults: input.maxResults ?? 8,
    maxMatches: input.maxMatches ?? 12,
    maxFiles: input.maxFiles ?? 2000,
    maxTokens: input.maxTokens ?? 700,
    timeoutMs: input.timeoutMs ?? 120000,
    // 自动轮询：完成的搜索会在系统提示里主动报出来，省得主智能体忘记取。
    autoPoll: input.autoPoll ?? true,
    // 图片 OCR 索引：建索引慢，搜索快。
    imageIndexPath: input.imageIndexPath ?? defaultIndexPath(),
    imageMaxFiles: input.imageMaxFiles ?? 5000,
    imageMaxBytes: input.imageMaxBytes ?? 8 * 1024 * 1024,
    ocrLimit: input.ocrLimit ?? 200,
    ocrTimeoutMs: input.ocrTimeoutMs ?? 60000,
    // 结果里回传多少个可点的来源链接：多了省不下 token，少了没法直接拿去下载。
    maxResultUrls: input.maxResultUrls ?? 4,
  }
}

/**
 * Pick an endpoint by id, defaulting to the first configured one.
 * @param {object[]} endpoints - configured endpoints.
 * @param {string|undefined} wanted - requested id.
 * @returns {object} the chosen endpoint.
 */
function pickEndpoint(endpoints, wanted) {
  if (wanted === undefined || wanted === '') return endpoints[0]
  const found = endpoints.find((endpoint) => endpoint.id === wanted)
  if (found === undefined) {
    throw new Error(`unknown endpoint ${JSON.stringify(wanted)}; configured: ${endpoints.map((e) => e.id).join(', ')}`)
  }
  return found
}

/**
 * Run one web search through the harness web seam, if it is mounted.
 * @param {object} ctx - plugin context.
 * @param {string} query - the search query.
 * @param {number} maxResults - source cap.
 * @param {{provider?: string}} route - provider route of the calling model.
 * @param {AbortSignal} signal - cancellation.
 * @returns {Promise<{block: string, count: number}>} rendered sources and their count.
 */
async function runWebSearch(ctx, query, maxResults, route, signal) {
  const web = ctx.get('web')
  if (web === undefined) throw new Error('the web search service is not mounted in this profile')
  const result = await web.search({ query, maxResults, ...route }, signal)
  const sources = result.sources ?? []
  if (sources.length === 0) return { block: '', count: 0, items: [] }
  const block = sources.map((source, index) => {
    const title = source.title ?? source.url
    const body = (source.summary ?? source.snippet ?? '').replace(/\s+/gu, ' ').trim()
    return `[W${index + 1}] ${title}\n${source.url}\n${body}`
  }).join('\n\n')
  const items = sources.map((source, index) => ({
    marker: `W${index + 1}`,
    title: source.title ?? shortUrl(source.url),
    url: shortUrl(source.url),
  }))
  return { block, count: sources.length, items }
}

/**
 * Resolve the directory the local half searches: an explicit path, else the
 * session working directory, else the process directory.
 * @param {object} ctx - plugin context.
 * @param {object} exec - tool execution context.
 * @returns {Promise<string>} directory to search.
 */
async function resolveRoot(ctx, exec) {
  const service = ctx.get('workingDirectory')
  if (service !== undefined && exec.agent !== undefined) {
    try {
      return await service.ensure(exec.agent, exec.signal)
    } catch {
      // fall through to the process directory
    }
  }
  return process.cwd()
}

/**
 * Register the three search-offload tools.
 * @param {object} ctx - registrant context.
 * @param {object} config - the row's config.
 * @returns {void}
 */
export function apply(ctx, config) {
  const settings = resolveConfig(config)
  /** @type {Map<string, object>} */
  const tasks = new Map()
  let sequence = 0

  // 自动轮询：把「已完成但还没取」的任务写进系统提示，每次请求都会重新渲染。
  // 取走结果后 unread 置回 false，这条提示自动消失。
  const promptRegistry = ctx.get('systemPrompt')
  if (settings.autoPoll && typeof promptRegistry?.section === 'function') {
    promptRegistry.section({
      name: 'tool:search_offload',
      order: 900,
      text: () => {
        const ready = [...tasks.values()].filter((task) => task.status !== 'running' && task.unread === true)
        if (ready.length === 0) return ''
        const lines = ready.map((task) => {
          const label = task.status === 'done' ? '已完成' : '已失败'
          return `- ${task.id}（${task.query}）${label}`
        })
        return `后台搜索有结果还没取，先取再继续：\n${lines.join('\n')}\n用 search_offload_result 取走，取完这条提示会自动消失。`
      },
    })
  }

  const prune = () => {
    if (tasks.size <= MAX_KEPT_TASKS) return
    const finished = [...tasks.values()]
      .filter((task) => task.status !== 'running')
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
    for (const task of finished) {
      if (tasks.size <= MAX_KEPT_TASKS) break
      tasks.delete(task.id)
    }
  }

  const startTask = (args, exec) => {
    const endpoint = pickEndpoint(settings.endpoints, args.model)
    const id = `src${(++sequence).toString(36)}-${Date.now().toString(36).slice(-4)}`
    const scope = args.scope ?? 'both'
    const task = {
      id,
      query: args.query,
      scope,
      endpoint: endpoint.id,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: undefined,
      answer: undefined,
      error: undefined,
      sources: [],
      scannedFiles: 0,
    }
    tasks.set(id, task)
    prune()

    const route = {}
    try {
      const provider = exec.agent?.session?.requestContext?.()?.provider
      if (typeof provider === 'string') route.provider = provider
    } catch {
      // routing metadata is optional
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('search offload timed out')), settings.timeoutMs)

    task.promise = (async () => {
      try {
        const blocks = []
        if (scope === 'web' || scope === 'both') {
          const web = await runWebSearch(ctx, args.query, settings.maxResults, route, controller.signal)
          if (web.count > 0) blocks.push(web.block)
          task.sources.push({ kind: 'web', label: `${web.count} 个网页结果`, items: web.items })
        }
        if (scope === 'local' || scope === 'both') {
          const root = args.path ?? await resolveRoot(ctx, exec)
          const local = await searchLocal(root, args.query, {
            maxFiles: settings.maxFiles,
            maxMatches: settings.maxMatches,
          })
          task.scannedFiles = local.scanned
          const block = formatLocalMatches(local)
          if (block !== '') blocks.push(block)
          const files = new Set(local.matches.map((match) => match.file)).size
          task.sources.push({ kind: 'local', label: `${files} 个本地文件（扫描 ${local.scanned} 个）` })
        }

        if (scope === 'image') {
          const index = await loadIndex(settings.imageIndexPath)
          const hits = searchIndex(index, args.query, settings.maxMatches)
          if (hits.length > 0) {
            blocks.push(hits.map((hit, i) => `[I${i + 1}] ${hit.file}\n${hit.excerpt}`).join('\n\n'))
          }
          task.sources.push({ kind: 'image', label: `${hits.length} 张图片（索引共 ${Object.keys(index.entries).length} 条）` })
        }

        if (blocks.length === 0) {
          task.answer = '没有检索到相关资料。可以换个关键词，或扩大搜索范围后重试。'
        } else {
          task.answer = await askLocalModel(endpoint, {
            question: args.query,
            goal: args.goal,
            sources: blocks.join('\n\n'),
            maxTokens: settings.maxTokens,
            timeoutMs: settings.timeoutMs,
          })
        }
        task.status = 'done'
        task.unread = true
      } catch (error) {
        task.status = 'error'
        task.unread = true
        task.error = error instanceof Error ? error.message : String(error)
      } finally {
        clearTimeout(timer)
        task.finishedAt = Date.now()
      }
      return task
    })()

    return task
  }

  // OCR 索引任务：遍历图片、逐张调视觉模型抽文字、落盘。慢，所以同样放后台。
  const startIndexTask = (args, exec) => {
    const endpoint = pickEndpoint(settings.endpoints, args.model)
    if (endpoint.vision !== true) {
      throw new Error(`端点 ${endpoint.id} 没有视觉能力，OCR 需要能读图的模型`)
    }
    const id = `idx${(++sequence).toString(36)}-${Date.now().toString(36).slice(-4)}`
    const task = {
      id,
      kind: 'index',
      query: `索引图片：${args.path}`,
      scope: 'image',
      endpoint: endpoint.id,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: undefined,
      answer: undefined,
      error: undefined,
      sources: [],
      progress: '准备中',
    }
    tasks.set(id, task)
    prune()

    task.promise = (async () => {
      try {
        const index = await loadIndex(settings.imageIndexPath)
        const images = await listImages(args.path, {
          maxFiles: settings.imageMaxFiles,
          maxImageBytes: settings.imageMaxBytes,
        })
        const limit = Math.max(1, args.limit ?? settings.ocrLimit)

        let skipped = 0
        const pending = []
        for (const image of images) {
          const known = index.entries[image.file]
          if (args.force !== true && known !== undefined && known.mtimeMs === image.mtimeMs && known.size === image.size) {
            skipped += 1
            continue
          }
          pending.push(image)
        }

        const batch = pending.slice(0, limit)
        let added = 0
        let failed = 0
        for (let i = 0; i < batch.length; i += 1) {
          task.progress = `${i + 1}/${batch.length}`
          try {
            const text = await ocrImage(endpoint, batch[i].file, settings.ocrTimeoutMs)
            index.entries[batch[i].file] = {
              mtimeMs: batch[i].mtimeMs,
              size: batch[i].size,
              text,
              model: endpoint.id,
              at: Date.now(),
            }
            added += 1
          } catch {
            failed += 1
          }
        }

        await saveIndex(settings.imageIndexPath, index)
        const total = Object.keys(index.entries).length
        task.answer = `图片索引完成：新增 ${added}，跳过 ${skipped}（已索引且未修改），失败 ${failed}，本轮未处理 ${Math.max(0, pending.length - batch.length)}。索引共 ${total} 条，文件 ${settings.imageIndexPath}`
        task.status = 'done'
        task.unread = true
      } catch (error) {
        task.status = 'error'
        task.unread = true
        task.error = error instanceof Error ? error.message : String(error)
      } finally {
        task.finishedAt = Date.now()
      }
      return task
    })()

    return task
  }

  ctx.tools.register({
    name: 'search_offload',
    description: 'Start a background search that a local model answers from web results and local files, and return immediately so you can keep working. Collect it later with search_offload_result.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for. Also the question the local model answers.' },
        scope: { type: 'string', enum: ['web', 'local', 'image', 'both'], description: 'Where to look: web, local text files, the OCR image index, or both (web + local). Defaults to both.' },
        path: { type: 'string', description: 'Directory for the local half; defaults to the session working directory.' },
        goal: { type: 'string', description: 'What to extract from the sources, when the query alone is ambiguous.' },
        model: { type: 'string', description: 'Configured local endpoint id; defaults to the first one.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: TEXT_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (typeof args.query !== 'string' || args.query.trim() === '') {
        throw new Error('query must be a non-empty string')
      }
      if (args.scope !== undefined && !['web', 'local', 'image', 'both'].includes(args.scope)) {
        throw new Error(`scope must be web, local, image, or both (got ${JSON.stringify(args.scope)})`)
      }
      const task = startTask({ ...args, query: args.query.trim() }, exec)
      const tail = settings.autoPoll ? '完成后会自动提醒你取结果。' : '完成后不会自动提醒，记得回来取。'
      return {
        id: task.id,
        status: task.status,
        text: `已开始后台搜索 ${task.id}（范围 ${task.scope}，端点 ${task.endpoint}）。先继续别的工作，之后用 search_offload_result 取 ${task.id} 的结果。${tail}`,
      }
    },
    presentCall: (args) => ({ card: 'generic', title: `后台搜索：${args.query}`, kind: 'other' }),
  })

  ctx.tools.register({
    name: 'search_offload_result',
    description: 'Collect the result of a search_offload task. Waits up to waitMs for it to finish.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The id returned by search_offload.' },
        waitMs: { type: 'integer', description: 'How long to wait for completion, 0-60000. Defaults to 0 (report current state only).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: TEXT_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const task = tasks.get(args.id)
      if (task === undefined) throw new Error(`no such search task: ${args.id}`)
      const waitMs = Math.min(Math.max(args.waitMs ?? 0, 0), 60000)
      if (task.status === 'running' && waitMs > 0) {
        let timer
        const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), waitMs) })
        await Promise.race([task.promise, timeout])
        clearTimeout(timer)
      }

      task.unread = false
      const elapsed = ((task.finishedAt ?? Date.now()) - task.startedAt) / 1000
      const isIndex = task.kind === 'index'
      const noun = isIndex ? '索引任务' : '搜索'
      if (task.status === 'running') {
        const progress = isIndex && task.progress ? `，进度 ${task.progress}` : ''
        return { id: task.id, status: task.status, text: `${noun} ${task.id} 仍在进行（已 ${elapsed.toFixed(0)} 秒${progress}）。` }
      }
      if (task.status === 'error') {
        return { id: task.id, status: task.status, text: `${noun} ${task.id} 失败：${task.error}` }
      }
      if (isIndex) {
        return { id: task.id, status: task.status, text: `${task.answer}` }
      }
      // 回传可直接使用的来源链接，否则主智能体还得重新搜一遍才拿得到 URL。
      const lines = []
      for (const source of task.sources) {
        if (Array.isArray(source.items) && source.items.length > 0) {
          for (const item of source.items.slice(0, settings.maxResultUrls)) {
            const title = String(item.title ?? '').slice(0, 60)
            // 没有标题时别把 URL 再抄一遍，白花 token。
            const line = title === '' || title === item.url ? `- [${item.marker}] ${item.url}` : `- [${item.marker}] ${title} — ${item.url}`
            lines.push(line)
          }
        } else {
          lines.push(`- ${source.label}`)
        }
      }
      const sources = lines.join('\n')
      return {
        id: task.id,
        status: task.status,
        text: `搜索 ${task.id} 完成（${elapsed.toFixed(1)} 秒，端点 ${task.endpoint}）\n\n${task.answer}\n\n来源：\n${sources}`,
      }
    },
    presentCall: (args) => ({ card: 'generic', title: `取搜索结果 ${args.id}`, kind: 'other' }),
  })

  ctx.tools.register({
    name: 'search_offload_index_images',
    description: 'OCR every image under a directory into a searchable index, in the background. Re-run later to pick up new or changed images. Needs a vision-capable endpoint.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory to index.' },
        model: { type: 'string', description: 'Configured endpoint id that can read images; defaults to the first one.' },
        limit: { type: 'integer', description: 'Maximum images OCRed in this run; defaults to the configured ocrLimit.' },
        force: { type: 'boolean', description: 'Re-OCR images whose file has not changed.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: TEXT_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (typeof args.path !== 'string' || args.path.trim() === '') {
        throw new Error('path must be a non-empty string')
      }
      const task = startIndexTask({ ...args, path: args.path.trim() }, exec)
      return {
        id: task.id,
        status: task.status,
        text: `已开始图片索引 ${task.id}（端点 ${task.endpoint}）。OCR 每张约 3-5 秒，可以继续别的工作，完成后用 search_offload_result 取 ${task.id}。`,
      }
    },
    presentCall: (args) => ({ card: 'generic', title: `索引图片：${args.path}`, kind: 'other' }),
  })

  ctx.tools.register({
    name: 'search_offload_list',
    description: 'List recent search_offload tasks and their status.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: TEXT_OUTPUT, render: (_args, value) => [{ type: 'text', text: value.text }] },
    isConcurrencySafe: () => true,
    async execute() {
      const all = [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt)
      if (all.length === 0) return { id: '', status: 'empty', text: '还没有任何搜索任务。' }
      const lines = all.map((task) => {
        const age = ((task.finishedAt ?? Date.now()) - task.startedAt) / 1000
        return `${task.id}  ${task.status.padEnd(7)}  ${age.toFixed(0)}s  ${task.scope}  ${task.query}`
      })
      return { id: '', status: 'ok', text: lines.join('\n') }
    },
  })
}