// Host-side regression test (plain script, no node:test runner): stubs the
// llm/webServer services, calls apply(), and exercises the HTTP handler
// end-to-end (draft → LLM stream → completed response, origin guard, error
// paths, 404).
import { apply, inject, name } from '../lib/index.js'
import { existsSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import { homedir } from 'node:os'

let pass = 0, fail = 0
function check(label, got, expect) {
  const ok = JSON.stringify(got) === JSON.stringify(expect)
  if (ok) { pass++; console.log('PASS', label) }
  else { fail++; console.log('FAIL', label, ' got=', JSON.stringify(got), ' expect=', JSON.stringify(expect)) }
}

let registeredRoute = null
let streamCalls = []
let lastOptions = null

function okStream(text) {
  return (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', id: 'b0', text } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

function failStream(finish) {
  return (async function* () {
    yield { type: 'finish', reason: finish }
  })()
}

const fakeCtx = {
  llm: {
    stream(options) {
      streamCalls.push(options)
      lastOptions = options
      if (options._failFinish) return failStream(options._failFinish)
      return okStream('写一封邮件催客户付尾款。\n\n目标：提醒客户在 3 日内完成尾款支付\n约束：语气客气但明确指出截止日期\n输出格式：先一句话结论，再正文')
    },
  },
  webServer: {
    register(route) { registeredRoute = route; return () => {} },
  },
}

function callHandler(method, url, headers, body) {
  return new Promise((resolve) => {
    const req = {
      method,
      url,
      headers,
      on() {},   // 取消监听桩（真实环境为 req.on('close')）
      [Symbol.asyncIterator]() {
        if (!body) return { next: async () => ({ done: true }) }
        const buf = Buffer.from(body, 'utf8')
        let sent = false
        return { next: async () => { if (sent) return { done: true }; sent = true; return { done: false, value: buf } } }
      },
    }
    const chunks = []
    const res = {
      writeHead(status) { res.status = status },
      write(data) { chunks.push(Buffer.from(data)); return true },
      end(data) { if (data) chunks.push(Buffer.from(data)); resolve({ status: res.status, body: Buffer.concat(chunks).toString('utf8') }) },
    }
    registeredRoute.handler(req, res)
  })
}

/** 解析 NDJSON 流响应为事件数组。 */
function parseNdjson(body) {
  return body.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
}

/* ---- contract ---- */
check('name', name, 'dsh-prompt-completer')
check('inject', inject, ['llm', 'webServer'])

/* ---- registration ---- */
const dispose = apply(fakeCtx, { provider: 'p', model: 'm', maxTokens: 99 })
check('apply 返回 disposer', typeof dispose, 'function')
check('注册前缀路由', registeredRoute && registeredRoute.kind + '/' + registeredRoute.path, 'prefix//dsh-prompt-completer')

/* ---- success path ---- */
const COMPLETE_HEADERS = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json' }
const r1 = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: '写一封邮件' }))
check('成功状态码', r1.status, 200)
const okData = JSON.parse(r1.body)
check('ok=true', okData.ok, true)
check('completed 有内容', okData.completed.length > 10, true)
check('completed 含模型输出', okData.completed.includes('尾款'), true)
check('options.provider', lastOptions.provider, 'p')
check('options.model', lastOptions.model, 'm')
check('options.maxTokens', lastOptions.maxTokens, 99)
check('options.purpose', lastOptions.purpose, 'prompt-completer')
check('options.system 有约束', lastOptions.system.includes('Output ONLY'), true)
check('system 含 CO-STAR 框架', lastOptions.system.includes('CO-STAR'), true)
check('system 含 CLEAR 框架', lastOptions.system.includes('CLEAR'), true)
check('system 含 RTF 框架', lastOptions.system.includes('RTF'), true)
check('system 覆盖六维度', ['ROLE', 'GOAL', 'CONTEXT', 'AUDIENCE', 'OUTPUT FORMAT'].every((k) => lastOptions.system.includes(k)), true)
check('messages 一条 user', lastOptions.messages.length === 1 && lastOptions.messages[0].role === 'user', true)
check('成功未带截断标记', okData.truncated, false)
check('成功非缓存', okData.cached, false)

/* ---- defaults (no config) ---- */
streamCalls = []
apply(fakeCtx, {})
const d1 = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'x' }))
check('缺省路由状态码', d1.status, 200)
check('缺省 provider=deepseek-official', lastOptions.provider, 'deepseek-official')
check('缺省 model=deepseek-v4-flash', lastOptions.model, 'deepseek-v4-flash')

/* ---- answers 拼接 + 记忆上下文 ---- */
streamCalls = []
const rA = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: '写邮件', goal: '催客户付尾款', constraints: '语气客气', format: '' }))
check('answers 请求状态码', rA.status, 200)
const userText = lastOptions.messages[0].content.map((b) => b.text).join('')
check('answers 拼接目标', userText.includes('USER_CLARIFICATIONS') && userText.includes('GOAL: 催客户付尾款'), true)
check('answers 拼接约束', userText.includes('CONSTRAINTS: 语气客气'), true)
check('answers 跳过空项', userText.includes('输出格式：'), false)
check('answers 保留原文', userText.includes('写邮件'), true)

/* ---- 记忆上下文注入（读本机真实 USER.md 验证链路） ---- */
const userMemoryFile = joinPath(homedir(), '.dsh', 'memories', 'USER.md')
streamCalls = []
const rM = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: '写邮件' }))
const memText = lastOptions.messages[0].content.map((b) => b.text).join('')
if (existsSync(userMemoryFile)) {
  check('记忆上下文含用户偏好标头', memText.includes('USER_PREFERENCES'), true)
  check('记忆上下文含草稿', memText.includes('写邮件'), true)
} else {
  check('无 USER.md 时正常补全', JSON.parse(rM.body).ok, true)
}

/* ---- route 覆盖：client 携带当前选中模型 ---- */
streamCalls = []
const rR = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'x', provider: 'opencode-go', model: 'deepseek-v4-flash', reasoningEffort: 'max' }))
check('route 覆盖请求状态码', rR.status, 200)
check('route.provider 覆盖默认', lastOptions.provider, 'opencode-go')
check('route.model 覆盖默认', lastOptions.model, 'deepseek-v4-flash')
check('route.reasoningEffort 透传', lastOptions.reasoningEffort, 'max')
streamCalls = []
const rR2 = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'x2' }))
check('无 route 时用默认 provider', lastOptions.provider, 'deepseek-official')
check('无 route 时不带 reasoningEffort', lastOptions.reasoningEffort, undefined)

/* ---- origin guard ---- */
const rG1 = await callHandler('POST', '/dsh-prompt-completer/complete', { host: '127.0.0.1:3080', 'content-type': 'application/json' }, JSON.stringify({ draft: 'x' }))
check('缺 Origin → 403', rG1.status, 403)
const rG2 = await callHandler('POST', '/dsh-prompt-completer/complete', { host: 'h', origin: 'http://evil.example', 'content-type': 'application/json' }, JSON.stringify({ draft: 'x' }))
check('Origin 不一致 → 403', rG2.status, 403)

/* ---- model error path ---- */
apply({ ...fakeCtx, llm: { stream: (o) => failStream({ kind: 'error', failure: { code: 'AUTH', message: 'bad key' } }) } }, { provider: 'p', model: 'm' })
const rE = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'fail-key-1' }))
const errData = JSON.parse(rE.body)
check('模型错误 ok=false', errData.ok, false)
check('错误带 code', errData.error.includes('AUTH'), true)
check('错误带 route', errData.route && errData.route.provider === 'p', true)

/* ---- max-tokens 截断容错：返回已生成部分 ---- */
apply({ ...fakeCtx, llm: { stream: (o) => (async function* () {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: '部分补全结果' }
  yield { type: 'block-end', index: 0, block: { type: 'text', id: 'b0', text: '部分补全结果' } }
  yield { type: 'finish', reason: { kind: 'max-tokens' } }
})() } }, { provider: 'p', model: 'm' })
const rMT = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'mt-key-2' }))
const mtData = JSON.parse(rMT.body)
check('max-tokens 容错 ok=true', mtData.ok, true)
check('max-tokens 返回部分文本', mtData.completed, '部分补全结果')
check('max-tokens 带截断标记', mtData.truncated, true)

/* ---- 超时降级：有部分结果时返回 truncated 而非报错 ---- */
apply({ ...fakeCtx, llm: { stream: (o) => (async function* () {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: '这是超时前的部分补全结果内容' }
  await new Promise(() => {})   // 永不结束：逼出超时
})() } }, { provider: 'p', model: 'm', timeoutMs: 50 })
const pendingTO = callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'timeout-key' }))
// 保持事件循环活跃（ref 定时器），让 handler 里的 unref 50ms 超时能按时触发
await new Promise((r) => setTimeout(r, 150))
const rTO = await pendingTO
const toData = JSON.parse(rTO.body)
check('超时降级 ok=true', toData.ok, true)
check('超时降级 truncated=true', toData.truncated, true)
check('超时降级返回部分文本', toData.completed, '这是超时前的部分补全结果内容')

/* ---- 本地缓存：相同请求二次秒回 ---- */
apply(fakeCtx, { provider: 'p', model: 'm', maxTokens: 99 })
streamCalls = []
const c1 = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: '缓存测试草稿' }))
const c1d = JSON.parse(c1.body)
check('首次补全 ok', c1d.ok, true)
check('首次 non-cached', c1d.cached, false)
check('首次调用 LLM 一次', streamCalls.length, 1)
const c2 = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: '缓存测试草稿' }))
const c2d = JSON.parse(c2.body)
check('二次缓存命中 ok', c2d.ok, true)
check('二次 cached=true', c2d.cached, true)
check('二次结果一致', c2d.completed, c1d.completed)
check('二次未调用 LLM', streamCalls.length, 1)

/* ---- forceRoute：config 强制路由，忽略 client 携带的选择 ---- */
apply(fakeCtx, { provider: 'official-x', model: 'm-x', forceRoute: true })
streamCalls = []
const rF = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'fr-key', provider: 'opencode-go', model: 'deepseek-v4-flash' }))
check('forceRoute 请求 ok', JSON.parse(rF.body).ok, true)
check('forceRoute 用 config provider', lastOptions.provider, 'official-x')
check('forceRoute 用 config model', lastOptions.model, 'm-x')
apply(fakeCtx, { provider: 'p', model: 'm', maxTokens: 99 })
streamCalls = []
const rF2 = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'fr-key-2', provider: 'opencode-go', model: 'deepseek-v4-flash' }))
check('非 forceRoute 仍用 client 路由', lastOptions.provider, 'opencode-go')

/* ---- status 端点（只读诊断，无 Origin 校验） ---- */
const rS = await callHandler('GET', '/dsh-prompt-completer/status', { host: '127.0.0.1:3080' }, null)
const sData = JSON.parse(rS.body)
check('status ok=true', sData.ok, true)
check('status 暴露 provider', sData.config.provider, 'p')
check('status 暴露 timeoutMs', sData.config.timeoutMs, 10000)
check('status 暴露缓存条目数', typeof sData.cache.entries, 'number')
check('status 暴露 reasoningEffort', sData.config.reasoningEffort, '')

/* ---- cfg.reasoningEffort 兜底：body 不带时用 config；body 优先 ---- */
apply(fakeCtx, { provider: 'p', model: 'm', reasoningEffort: 'low' })
streamCalls = []
const rRE = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 're-key' }))
check('cfg.reasoningEffort 兜底生效', lastOptions.reasoningEffort, 'low')
const rRE2 = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 're-key-2', reasoningEffort: 'high' }))
check('body.reasoningEffort 覆盖 config', lastOptions.reasoningEffort, 'high')
apply(fakeCtx, { provider: 'p', model: 'm' })
streamCalls = []
const rRE3 = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 're-key-3' }))
check('无 effort 时不带 reasoningEffort 字段', lastOptions.reasoningEffort, undefined)

/* ---- 404 & bad body ---- */
streamCalls = []
const r404 = await callHandler('GET', '/dsh-prompt-completer/other', { host: 'h', origin: 'http://h' }, null)
check('未知路径 404', r404.status, 404)
const rBad = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, 'not json')
check('坏 body 不崩溃且 ok=false', JSON.parse(rBad.body).ok, false)
check('streamOptions 校验次数', streamCalls.length, 0)

console.log(`\n结果：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)