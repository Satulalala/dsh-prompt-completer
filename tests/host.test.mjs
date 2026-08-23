// Host-side regression test (plain script, no node:test runner): stubs the
// llm/webServer services, calls apply(), and exercises the HTTP handler
// end-to-end (draft → LLM stream → completed response, origin guard, error
// paths, 404).
import { apply, inject, name } from '../lib/index.js'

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

/* ---- defaults (no config) ---- */
streamCalls = []
apply(fakeCtx, {})
const d1 = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'x' }))
check('缺省路由状态码', d1.status, 200)
check('缺省 provider=deepseek-official', lastOptions.provider, 'deepseek-official')
check('缺省 model=deepseek-v4-flash', lastOptions.model, 'deepseek-v4-flash')

/* ---- answers 拼接 ---- */
streamCalls = []
const rA = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: '写邮件', goal: '催客户付尾款', constraints: '语气客气', format: '' }))
check('answers 请求状态码', rA.status, 200)
const userText = lastOptions.messages[0].content.map((b) => b.text).join('')
check('answers 拼接目标', userText.includes('用户补充说明') && userText.includes('目标：催客户付尾款'), true)
check('answers 拼接约束', userText.includes('约束：语气客气'), true)
check('answers 跳过空项', userText.includes('输出格式：'), false)
check('answers 保留原文', userText.includes('写邮件'), true)

/* ---- route 覆盖：client 携带当前选中模型 ---- */
streamCalls = []
const rR = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'x', provider: 'opencode-go', model: 'deepseek-v4-flash', reasoningEffort: 'max' }))
check('route 覆盖请求状态码', rR.status, 200)
check('route.provider 覆盖默认', lastOptions.provider, 'opencode-go')
check('route.model 覆盖默认', lastOptions.model, 'deepseek-v4-flash')
check('route.reasoningEffort 透传', lastOptions.reasoningEffort, 'max')
streamCalls = []
const rR2 = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'x' }))
check('无 route 时用默认 provider', lastOptions.provider, 'deepseek-official')
check('无 route 时不带 reasoningEffort', lastOptions.reasoningEffort, undefined)

/* ---- origin guard ---- */
const rG1 = await callHandler('POST', '/dsh-prompt-completer/complete', { host: '127.0.0.1:3080', 'content-type': 'application/json' }, JSON.stringify({ draft: 'x' }))
check('缺 Origin → 403', rG1.status, 403)
const rG2 = await callHandler('POST', '/dsh-prompt-completer/complete', { host: 'h', origin: 'http://evil.example', 'content-type': 'application/json' }, JSON.stringify({ draft: 'x' }))
check('Origin 不一致 → 403', rG2.status, 403)

/* ---- model error path ---- */
apply({ ...fakeCtx, llm: { stream: (o) => failStream({ kind: 'error', failure: { code: 'AUTH', message: 'bad key' } }) } }, { provider: 'p', model: 'm' })
const rE = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'x' }))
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
const rMT = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, JSON.stringify({ draft: 'x' }))
const mtData = JSON.parse(rMT.body)
check('max-tokens 容错 ok=true', mtData.ok, true)
check('max-tokens 返回部分文本', mtData.completed, '部分补全结果')

/* ---- 404 & bad body ---- */
const r404 = await callHandler('GET', '/dsh-prompt-completer/other', { host: 'h', origin: 'http://h' }, null)
check('未知路径 404', r404.status, 404)
const rBad = await callHandler('POST', '/dsh-prompt-completer/complete', COMPLETE_HEADERS, 'not json')
check('坏 body 不崩溃且 ok=false', JSON.parse(rBad.body).ok, false)
check('streamOptions 校验次数', streamCalls.length, 1)

console.log(`\n结果：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)