/**
 * The local-model call. Talks to a llama.cpp server over its OpenAI-compatible
 * endpoint and asks it to condense retrieved sources into an answer. Kept free
 * of DSH imports so it can be exercised on its own.
 */

/** Default per-request ceiling; a 4B model on 8 GB rarely needs more. */
const DEFAULT_TIMEOUT_MS = 120_000

/**
 * Ask one configured local endpoint to answer `question` from `sources`.
 * @param {{baseURL: string, model: string}} endpoint - OpenAI-compatible base URL and model id.
 * @param {{question: string, goal?: string, sources: string, maxTokens?: number, timeoutMs?: number}} request - prompt inputs.
 * @returns {Promise<string>} the model's condensed answer.
 */
export async function askLocalModel(endpoint, request) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('local model timed out')), request.timeoutMs ?? DEFAULT_TIMEOUT_MS)

  const system = [
    '你是搜索结果的整理助手。',
    '只依据提供的资料回答，禁止编造资料里没有的事实、数字或引用。',
    '资料不足以回答时，直接说明缺什么，不要猜测。',
    '回答用中文，先给结论，再用 [编号] 标出结论依据的来源。',
  ].join('\n')

  const user = [
    `问题：${request.question}`,
    request.goal ? `关注点：${request.goal}` : '',
    '',
    '资料：',
    request.sources,
  ].filter((line) => line !== '').join('\n')

  try {
    const response = await fetch(`${endpoint.baseURL.replace(/\/+$/u, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // llama-server ignores the value; the OpenAI-compatible shape wants one.
        authorization: 'Bearer local',
      },
      body: JSON.stringify({
        model: endpoint.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        max_tokens: request.maxTokens ?? 700,
        temperature: 0.2,
        stream: false,
      }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`local model HTTP ${response.status}: ${detail.slice(0, 200)}`)
    }
    const payload = await response.json()
    const text = payload?.choices?.[0]?.message?.content
    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error('local model returned an empty answer')
    }
    return text.trim()
  } finally {
    clearTimeout(timer)
  }
}