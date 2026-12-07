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

/** Cordis plugin name used by loader diagnostics. */
export const name = 'search-offload'

/** The one service this plugin needs; the web seam is looked up lazily. */
export const inject = ['tools']

/** Endpoints the tool may use, in preference order. */
const DEFAULT_ENDPOINTS = [
  { id: 'qwen35', label: 'Qwen3.5-4B (18080)', baseURL: 'http://127.0.0.1:18080/v1', model: 'qwen3.5-local' },
  { id: 'qwen2507', label: 'Qwen3-4B-2507 (18081)', baseURL: 'http://127.0.0.1:18081/v1', model: 'qwen3-4b-2507' },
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
  if (sources.length === 0) return { block: '', count: 0 }
  const block = sources.map((source, index) => {
    const title = source.title ?? source.url
    const body = (source.summary ?? source.snippet ?? '').replace(/\s+/gu, ' ').trim()
    return `[W${index + 1}] ${title}\n${source.url}\n${body}`
  }).join('\n\n')
  return { block, count: sources.length }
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
          task.sources.push({ kind: 'web', label: `${web.count} 个网页结果` })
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

  ctx.tools.register({
    name: 'search_offload',
    description: 'Start a background search that a local model answers from web results and local files, and return immediately so you can keep working. Collect it later with search_offload_result.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for. Also the question the local model answers.' },
        scope: { type: 'string', enum: ['web', 'local', 'both'], description: 'Where to look. Defaults to both.' },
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
      if (args.scope !== undefined && !['web', 'local', 'both'].includes(args.scope)) {
        throw new Error(`scope must be web, local, or both (got ${JSON.stringify(args.scope)})`)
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
      if (task.status === 'running') {
        return { id: task.id, status: task.status, text: `搜索 ${task.id} 仍在进行（已 ${elapsed.toFixed(0)} 秒）。` }
      }
      if (task.status === 'error') {
        return { id: task.id, status: task.status, text: `搜索 ${task.id} 失败：${task.error}` }
      }
      const sources = task.sources.map((source) => `- ${source.label}`).join('\n')
      return {
        id: task.id,
        status: task.status,
        text: `搜索 ${task.id} 完成（${elapsed.toFixed(1)} 秒，端点 ${task.endpoint}）\n\n${task.answer}\n\n来源：\n${sources}`,
      }
    },
    presentCall: (args) => ({ card: 'generic', title: `取搜索结果 ${args.id}`, kind: 'other' }),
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