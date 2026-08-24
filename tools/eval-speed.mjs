// Speed & usability eval harness for dsh-prompt-completer.
//
// Usage:  node tools/eval-speed.mjs
//         EVAL_PROVIDER=opencode-go EVAL_MODEL=deepseek-v4-flash node tools/eval-speed.mjs
//         EVAL_EFFORT=off node tools/eval-speed.mjs   # 对比推理档位（如 off/low）
//
// Requires the DSH service running at http://127.0.0.1:3080 with the plugin
// loaded (restart DSH first). Prints per-request latency/chars/truncated,
// a summary, and two probes:
//   P1  local-cache probe: identical draft twice (2nd should be ~instant)
//   P2  gateway prefix-cache probe: draft + 1 trailing char (host cache
//       misses, but the shared prefix system-prompt+memory matches, so a
//       clearly faster 2nd run hints the gateway has server-side caching)
// (uses the global fetch built into Node 18+)

const BASE = process.env.EVAL_BASE || 'http://127.0.0.1:3080'
const PROVIDER = process.env.EVAL_PROVIDER || 'opencode-go'
const MODEL = process.env.EVAL_MODEL || 'deepseek-v4-flash'
const EFFORT = process.env.EVAL_EFFORT || ''
const URL = BASE + '/dsh-prompt-completer/complete'

const SAMPLES = [
  '写一封邮件',
  '写一封邮件催客户尽快支付尾款，语气客气但明确',
  '给团队周会准备一份 15 分钟的技术分享提纲，主题是代码评审',
  '翻译下面这句话并且保持原文风格',
  '帮我分析这个需求是否合理',
  '把这段日志整理成问题排查报告',
  '给新产品起 5 个名字并说明理由',
  '总结这份会议纪要的待办事项',
  '用 python 写一个读取 csv 并生成统计图表的脚本',
  '向老板申请加一台测试服务器的邮件，说明理由和预算',
]

function fit(s, n) {
  s = String(s)
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

async function complete(draft, extra) {
  const t0 = Date.now()
  const resp = await fetch(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ draft, provider: PROVIDER, model: MODEL, ...(EFFORT ? { reasoningEffort: EFFORT } : {}), ...(extra || {}) }),
  })
  const data = await resp.json()
  return { ms: Date.now() - t0, data }
}

const rows = []
for (let i = 0; i < SAMPLES.length; i++) {
  const { ms, data } = await complete(SAMPLES[i])
  rows.push({ i: i + 1, ms, ok: !!data.ok, chars: data.completed ? data.completed.length : 0, truncated: !!data.truncated, cached: !!data.cached, error: data.error || '' })
  const r = rows[rows.length - 1]
  console.log('#' + String(r.i).padEnd(2), fit(SAMPLES[i], 24).padEnd(25), String(r.ms).padStart(5) + 'ms', r.ok ? 'ok' : 'FAIL', 'chars=' + r.chars, r.truncated ? 'TRUNC' : '', r.cached ? 'CACHED' : '', r.error)
}

// P1: local host cache probe
const p1a = await complete(SAMPLES[0])
const p1b = await complete(SAMPLES[0])
let p1Note
if (p1b.data.cached) p1Note = '命中 host 缓存（秒回）'
else if (p1b.ms < p1a.ms / 2) p1Note = '未标 cached 但明显变快'
else p1Note = '未见缓存迹象'
console.log('---')
console.log('P1 本地缓存探测（同一草稿连发两次）:', p1a.ms + 'ms → ' + p1b.ms + 'ms，' + p1Note)

// P2: gateway prefix-cache probe (host key differs by one char)
const p2a = await complete(SAMPLES[4])
const p2b = await complete(SAMPLES[4] + '。')
console.log('P2 网关前缀缓存探测（草稿尾加 1 字再发）:', p2a.ms + 'ms → ' + p2b.ms + 'ms，' + (p2b.ms < p2a.ms * 0.7 ? '明显变快 → 网关可能有前缀缓存' : '无明显差异 → 网关无前缀缓存（或两次都命中）'))

const times = rows.map((r) => r.ms).sort((a, b) => a - b)
const mid = Math.floor(times.length / 2)
const median = times.length % 2 ? times[mid] : Math.round((times[mid - 1] + times[mid]) / 2)
console.log('---')
console.log('样本:', rows.length, ' 成功:', rows.filter((r) => r.ok).length, ' 截断:', rows.filter((r) => r.truncated).length)
console.log('耗时 min/中位/max:', times[0] + 'ms / ' + median + 'ms / ' + times[times.length - 1] + 'ms')
console.log('平均返回字符数:', Math.round(rows.reduce((s, r) => s + r.chars, 0) / rows.length))