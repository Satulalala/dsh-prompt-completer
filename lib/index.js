/**
 * dsh-prompt-completer - host side.
 *
 * Serves POST /dsh-prompt-completer/complete: given JSON { draft } (plus
 * optional provider/model/reasoningEffort route overrides and the clarify
 * panel answers goal/constraints/format), reads the user's DSH long-term
 * memory as context, calls the configured LLM via the dsh `llm` service,
 * and returns { ok, completed } or { ok:false, error, route } as one JSON
 * response (the webserver gateway drops chunked responses, so no NDJSON).
 *
 * Speed contract: HIDDEN CORE CONSTRAINT in the system prompt forces a
 * compact, fast completion; maxTokens is capped; a hard timeout guarantees
 * a response within 10 seconds no matter what; an in-process LRU cache
 * makes identical repeat requests instant, and a timed-out call returns
 * the usable partial text (truncated:true) instead of an error.
 */
import { BlockAssembler, createUserMessage, deepFreeze } from '@deepseek-ai/dsh-llm'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-prompt-completer'
export const inject = ['llm', 'webServer']

const SYSTEM_PROMPT = [
  'HIDDEN CORE CONSTRAINT (non-negotiable): you MUST finish as fast as possible and return the completed prompt within 10 seconds - which caps it at roughly 250-350 Chinese characters. A shorter but complete prompt beats a long one; brevity and speed are hard requirements.',
  'You are a senior prompt engineer. Rewrite the user\'s draft into a production-ready, executable prompt, grounded in the CO-STAR (Context, Objective, Style, Tone, Audience, Response) and CLEAR (Concise, Logical, Explicit, Adaptive, Reflective) frameworks and the RTF (Role, Task, Format) triplet.',
  'A section of the user\'s LONG-TERM MEMORY (preferences, project notes, key facts) may precede the draft. USE it as context so the completed prompt fits the user\'s project and style - but never echo or explain the memory itself.',
  'Cover every dimension the draft is missing: ROLE (who the assistant acts as), GOAL (the concrete task), CONTEXT (background facts), AUDIENCE (who it is for), STYLE/TONE, CONSTRAINTS (what to avoid, length, language), and OUTPUT FORMAT (text/list/table/JSON/code). Prefer explicit, specific language over generic wording.',
  'Preserve whatever the draft already says verbatim; only add what is missing. Never ask the user questions back.',
  'When the draft is empty, produce a complete, labelled prompt template with slots for role/goal/context/audience/constraints/output-format.',
  'When the draft is already complete and specific, return it unchanged (trimmed).',
  'Output COMPACTLY: keep the completed prompt under ~200 Chinese characters (or ~140 words) - one concise sentence per dimension - while staying concrete and executable. Shorter output is a hard requirement.',
  'Output ONLY the completed prompt as plain text: no explanations, no quotes, no markdown fences, no prefixes like "Sure" or "Here is".',
].join('\n')

/** Prompt fingerprint: cache entries auto-invalidate whenever the system prompt changes. */
function hashString(str) {
  let h = 5381
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0
  return h.toString(36)
}
const SYSTEM_VERSION = hashString(SYSTEM_PROMPT)

/**
 * In-process LRU response cache (64 entries): an identical repeat request
 * (prompt version + provider + model + user text) returns instantly -
 * covers re-clicks, retries after cancel, and repeated prompts. Only full
 * results are cached; partial/timeout text is never stored.
 */
const CACHE_MAX = 64
const cache = new Map()

function cacheKey(cfg, provider, model, userText, effort) {
  return [SYSTEM_VERSION, provider, model, String(cfg.maxTokens), effort || '', userText].join('\u0001')
}

function cacheGet(key) {
  if (!cache.has(key)) return null
  const value = cache.get(key)
  cache.delete(key)
  cache.set(key, value)   // refresh recency
  return value
}

function cacheSet(key, value) {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

/** Enough partial text to be worth returning instead of an error. */
const MIN_PARTIAL_CHARS = 10

/** Default route and limits; override via plugin config in the profile patch. */
const DEFAULTS = {
  provider: 'deepseek-official',   // LLM-layer adapter route (dsh-llm-deepseek); 'deepseek-vision' is an agent-layer name only
  model: 'deepseek-v4-flash',
  // Tight output budget: caps generation time (~320 tokens @ ~50 tok/s ≈ 6.5s); partial result still returned on truncation
  maxTokens: 320,
}

/** Memory injection cap: keep the request body small so first-token latency stays low. */
const MEMORY_MAX_CHARS = 1000
const MEMORY_FILE_MAX = 600
const MEMORY_PROJECT_DIRS_MAX = 3

/**
 * Read the DSH long-term memory (memory-evolve layout) as completion context:
 *   ~/.dsh/memories/USER.md (user track)
 *   ~/.dsh/memories/projects/<hash>/{MEMORY.md, KEY.md} (project tracks, limited)
 * Returns null when there is nothing to inject; failures are skipped.
 */
function readMemoryContext() {
  const root = joinPath(homedir(), '.dsh', 'memories')
  const chunks = []
  const push = (label, file) => {
    try {
      if (!existsSync(file)) return
      const text = readFileSync(file, 'utf8').trim()
      if (text) chunks.push('[' + label + ']\n' + text.slice(0, MEMORY_FILE_MAX))
    } catch {
      // unreadable memory must never break completion
    }
  }
  push('USER_PREFERENCES', joinPath(root, 'USER.md'))
  try {
    const projectsDir = joinPath(root, 'projects')
    if (existsSync(projectsDir)) {
      const dirs = readdirSync(projectsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .sort((a, b) => b.name.localeCompare(a.name))
        .slice(0, MEMORY_PROJECT_DIRS_MAX)
      for (const dir of dirs) {
        const base = joinPath(projectsDir, dir.name)
        push('PROJECT_MEMORY', joinPath(base, 'MEMORY.md'))
        push('PROJECT_KEY_MEMORY', joinPath(base, 'KEY.md'))
      }
    }
  } catch {
    // no projects dir: fine
  }
  if (chunks.length === 0) return null
  return chunks.join('\n\n').slice(0, MEMORY_MAX_CHARS)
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

/** Same-origin guard for the write endpoint. */
function sameOriginGuard(req) {
  const host = String(req.headers.host ?? '')
  const origin = String(req.headers.origin ?? '')
  if (origin === '') return 'missing Origin header'
  try {
    const originHost = new URL(origin).host
    if (originHost !== host) return 'Origin/Host mismatch'
  } catch {
    return 'invalid Origin header'
  }
  return null
}

/** Assemble the single user message: memory context (stable head) → draft → clarify answers (variable tail). Keeps the request prefix as stable as possible for server-side prefix caching. */
function buildUserText(draft, answers, memoryContext) {
  const extra = []
  for (const [key, label] of [['goal', 'GOAL'], ['constraints', 'CONSTRAINTS'], ['format', 'OUTPUT_FORMAT']]) {
    const value = answers[key]
    if (typeof value === 'string' && value.trim()) extra.push(label + ': ' + value.trim())
  }
  const parts = []
  if (memoryContext) parts.push(memoryContext)
  parts.push(draft)
  if (extra.length) parts.push('USER_CLARIFICATIONS:\n' + extra.join('\n'))
  return parts.join('\n\n')
}

/**
 * One model call: assemble the completion text. Progress is mirrored into
 * `state.text` as deltas arrive so the handler can return a usable partial
 * result if the hard timeout wins; a full success is written to the local
 * cache. NOTE: no AbortSignal is handed to the LLM adapter (a signal
 * previously made the adapter stream hang forever); timeout is handled by
 * a Promise.race around the whole call in the handler.
 */
async function completeViaLlm(ctx, cfg, state) {
  const options = deepFreeze({
    provider: state.provider,
    model: state.model,
    messages: [
      createUserMessage({
        content: [{ type: 'text', text: state.userText }],
        source: { kind: 'plugin', plugin: 'dsh-prompt-completer' },
      }),
    ],
    system: SYSTEM_PROMPT,
    maxTokens: cfg.maxTokens,
    purpose: 'prompt-completer',
    ...(state.effort ? { reasoningEffort: state.effort } : {}),
  })
  const deltas = []
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream(options)) {
    if (chunk.type === 'text-delta') {
      deltas.push(chunk.text)
      state.text = deltas.join('')
    }
    assembler.push(chunk)
  }
  const finish = assembler.finish
  if (finish.kind !== 'stop' && finish.kind !== 'max-tokens') {
    const detail = finish.failure && (finish.failure.code || finish.failure.message) ? (finish.failure.code || finish.failure.message) : String(finish.kind)
    throw new Error('model call incomplete: ' + detail)
  }
  const text = deltas.join('').trim()
  if (!text) throw new Error('model returned no text')
  state.text = text
  state.truncated = finish.kind === 'max-tokens'
  cacheSet(state.key, { text, truncated: state.truncated })
  return text
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const TIMEOUT_MS = typeof cfg.timeoutMs === 'number' && cfg.timeoutMs > 0 ? cfg.timeoutMs : 10000   // hard guarantee: respond in time no matter what
  const handler = async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    // Read-only diagnostics: effective route & limits + cache state (no origin guard)
    if (req.method === 'GET' && path === '/dsh-prompt-completer/status') {
      sendJson(res, 200, {
        ok: true,
        config: {
          provider: cfg.provider,
          model: cfg.model,
          maxTokens: cfg.maxTokens,
          timeoutMs: TIMEOUT_MS,
          forceRoute: !!cfg.forceRoute,
          reasoningEffort: typeof cfg.reasoningEffort === 'string' ? cfg.reasoningEffort : '',
        },
        cache: { entries: cache.size, max: CACHE_MAX },
      })
      return
    }
    if (req.method === 'POST' && path === '/dsh-prompt-completer/complete') {
      const guard = sameOriginGuard(req)
      if (guard) {
        sendJson(res, 403, { ok: false, error: guard })
        return
      }
      const timeoutPromise = new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error('completion timed out (' + TIMEOUT_MS / 1000 + 's) - the request keeps generating in background; click again to fetch the finished result')), TIMEOUT_MS)
        if (t.unref) t.unref()
      })
      let route = { provider: undefined, model: undefined, reasoningEffort: undefined }
      let provider = cfg.provider
      let model = cfg.model
      let state = null
      try {
        const body = await readBody(req)
        const draft = typeof body.draft === 'string' ? body.draft : ''
        const answers = body && typeof body === 'object' ? body : {}
        route = {
          provider: typeof body.provider === 'string' ? body.provider : undefined,
          model: typeof body.model === 'string' ? body.model : undefined,
          reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined,
        }
        // forceRoute: ignore the client-carried selection and always use the
        // plugin config route (e.g. switch to the official API via yml only)
        provider = cfg.forceRoute ? cfg.provider : route.provider || cfg.provider
        model = cfg.forceRoute ? cfg.model : route.model || cfg.model
        // reasoningEffort: body (client) wins; else plugin config fallback
        // (e.g. 'low' to shorten the model's thinking phase inside the 10s budget)
        const effort = route.reasoningEffort || (typeof cfg.reasoningEffort === 'string' && cfg.reasoningEffort ? cfg.reasoningEffort : undefined)
        const memoryContext = readMemoryContext()
        state = {
          userText: buildUserText(draft, answers, memoryContext),
          provider,
          model,
          effort,
          text: '',
          truncated: false,
          key: null,
        }
        state.key = cacheKey(cfg, provider, model, state.userText, effort)

        // Identical repeat request → instant local cache hit, no LLM call
        const hit = cacheGet(state.key)
        if (hit) {
          sendJson(res, 200, { ok: true, completed: hit.text, truncated: !!hit.truncated, cached: true })
          return
        }

        const completed = await Promise.race([
          completeViaLlm(ctx, cfg, state),
          timeoutPromise,
        ])
        sendJson(res, 200, { ok: true, completed, truncated: state.truncated, cached: false })
      } catch (error) {
        const message = error && error.message ? error.message : String(error)
        // Timeout with a usable partial result → return it (truncated) instead of failing
        const partial = state && state.text ? state.text.trim() : ''
        if (partial.length >= MIN_PARTIAL_CHARS && message.includes('completion timed out')) {
          console.error('[dsh-prompt-completer] timed out, returning partial result (' + partial.length + ' chars)')
          sendJson(res, 200, { ok: true, completed: partial, truncated: true, cached: false, route: { provider, model } })
          return
        }
        console.error('[dsh-prompt-completer] complete failed:', message)
        sendJson(res, 200, { ok: false, error: message, route: { provider, model } })
      }
      return
    }
    sendJson(res, 404, { ok: false, error: 'not found' })
  }
  return ctx.webServer.register({ kind: 'prefix', path: '/dsh-prompt-completer', handler })
}