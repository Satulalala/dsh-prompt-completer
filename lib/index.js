/**
 * dsh-prompt-completer — host side (v2).
 *
 * Serves POST /dsh-prompt-completer/complete: given JSON { draft }, calls
 * the configured LLM (via the dsh `llm` service, same route as the session
 * title provider) to produce a completed prompt, and returns { ok, completed }
 * or { ok: false, error }.
 *
 * Route defaults (provider/model/maxTokens) can be overridden through the
 * plugin's config in cordis.patch.yml. provider is a DSH LLM route name
 * (see 设置→模型); the default mirrors agent-default-model.
 */
import { BlockAssembler, createUserMessage, deepFreeze } from '@deepseek-ai/dsh-llm'

export const name = 'dsh-prompt-completer'
export const inject = ['llm', 'webServer']

const SYSTEM_PROMPT = [
  'You are a senior prompt engineer. Rewrite the user\'s draft into a production-ready, executable prompt, grounded in the CO-STAR (Context, Objective, Style, Tone, Audience, Response) and CLEAR (Concise, Logical, Explicit, Adaptive, Reflective) frameworks and the RTF (Role, Task, Format) triplet.',
  'Cover every dimension the draft is missing: ROLE (who the assistant acts as), GOAL (the concrete task), CONTEXT (background facts), AUDIENCE (who it is for), STYLE/TONE, CONSTRAINTS (what to avoid, length, language), and OUTPUT FORMAT (text/list/table/JSON/code). Prefer explicit, specific language over generic wording.',
  'Preserve whatever the draft already says verbatim; only add what is missing. Never ask the user questions back.',
  'When the draft is empty, produce a complete, labelled prompt template with slots for role/goal/context/audience/constraints/output-format.',
  'When the draft is already complete and specific, return it unchanged (trimmed).',
  'Output ONLY the completed prompt as plain text: no explanations, no quotes, no markdown fences, no prefixes like "Sure" or "Here is".',
].join('\n')

/** Default route and limits; override via plugin config in the profile patch. */
const DEFAULTS = {
  provider: 'deepseek-official',   // LLM 层适配器注册名（dsh-llm-deepseek）；'deepseek-vision' 只是 agent 层叫法，llm 层无此适配器
  model: 'deepseek-v4-flash',
  // 输出预算收紧：补全答案通常 <300 token，1024 既够用又限制 reasoning 模型的思考量（加快出结果）
  maxTokens: 1024,
}

async function readBody(req, maxBytes = 64 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('invalid JSON body')
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(body)
}

/** Same-origin guard for the write endpoint (same rule as memory-evolve). */
function sameOriginGuard(req) {
  const host = String(req.headers.host ?? '')
  const origin = String(req.headers.origin ?? '')
  if (origin === '') return '缺少 Origin 头，已拒绝（必须由 Web UI 发起）'
  try {
    const originHost = new URL(origin).host
    if (originHost !== host) return 'Origin 与 Host 不一致，已拒绝'
  } catch {
    return 'Origin 头无效，已拒绝'
  }
  return null
}

/** One model call: assemble the completion text (non-streaming response —
 * the webserver gateway drops chunked responses, so host returns JSON once).
 * Accepts an AbortSignal so client cancellation mid-flight aborts the LLM
 * stream. */
async function completeViaLlm(ctx, cfg, draft, answers = {}, route, signal) {
  // 用户弹窗回答（可选）附在草稿之后，作为模型补全的额外事实来源
  const extra = []
  for (const [key, label] of [['goal', '目标'], ['constraints', '约束'], ['format', '输出格式']]) {
    const value = answers[key]
    if (typeof value === 'string' && value.trim()) extra.push(label + '：' + value.trim())
  }
  const userText = draft + (extra.length ? '\n\n用户补充说明：\n' + extra.join('\n') : '')
  const messages = [
    createUserMessage({
      content: [{ type: 'text', text: userText }],
      source: { kind: 'plugin', plugin: 'dsh-prompt-completer' },
    }),
  ]
  // 路由优先用「当前选中的模型」（client 随请求携带），否则用插件默认配置
  const provider = route && typeof route.provider === 'string' && route.provider ? route.provider : cfg.provider
  const model = route && typeof route.model === 'string' && route.model ? route.model : cfg.model
  const options = deepFreeze({
    provider,
    model,
    messages,
    system: SYSTEM_PROMPT,
    maxTokens: cfg.maxTokens,
    purpose: 'prompt-completer',
    ...(signal ? { signal } : {}),
    ...(route && typeof route.reasoningEffort === 'string' && route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
  })
  const deltas = []
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream(options)) {
    if (chunk.type === 'text-delta') deltas.push(chunk.text)
    assembler.push(chunk)
  }
  const finish = assembler.finish
  if (finish.kind !== 'stop' && finish.kind !== 'max-tokens') {
    const detail = finish.failure && (finish.failure.code || finish.failure.message) ? (finish.failure.code || finish.failure.message) : String(finish.kind)
    throw new Error('模型调用未完成：' + detail)
  }
  const text = deltas.join('').trim()
  // max-tokens 截断时返回已生成的部分（半成品优于失败）；完全无文本才报错
  if (!text) throw new Error('模型未返回文本')
  return text
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const handler = async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    if (req.method === 'POST' && path === '/dsh-prompt-completer/complete') {
      const guard = sameOriginGuard(req)
      if (guard) {
        sendJson(res, 403, { ok: false, error: guard })
        return
      }
      let route = { provider: undefined, model: undefined, reasoningEffort: undefined }
      const abort = new AbortController()
      // 客户端断开（取消）→ 中断 LLM 流
      req.on('close', () => { if (!res.writableEnded) abort.abort() })
      try {
        const body = await readBody(req)
        const draft = typeof body.draft === 'string' ? body.draft : ''
        const answers = body && typeof body === 'object' ? body : {}
        route = {
          provider: typeof body.provider === 'string' ? body.provider : undefined,
          model: typeof body.model === 'string' ? body.model : undefined,
          reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined,
        }
        const completed = await completeViaLlm(ctx, cfg, draft, answers, route, abort.signal)
        if (!abort.signal.aborted) sendJson(res, 200, { ok: true, completed })
      } catch (error) {
        if (abort.signal.aborted) return   // 已取消：客户端不再接收
        const used = {
          provider: typeof route.provider === 'string' && route.provider ? route.provider : cfg.provider,
          model: typeof route.model === 'string' && route.model ? route.model : cfg.model,
        }
        sendJson(res, 200, { ok: false, error: error && error.message ? error.message : String(error), route: used })
      }
      return
    }
    sendJson(res, 404, { ok: false, error: 'not found' })
  }
  return ctx.webServer.register({ kind: 'prefix', path: '/dsh-prompt-completer', handler })
}