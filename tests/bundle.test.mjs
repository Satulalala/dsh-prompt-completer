// Bundle regression test (v2): loads lib/client.js with stubs and verifies
// the module wire format, the slot registration contract, and the rendered
// button (text, no emoji, click handler wired).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const code = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

let pass = 0, fail = 0
function check(name, got, expect) {
  const ok = JSON.stringify(got) === JSON.stringify(expect)
  if (ok) { pass++; console.log('PASS', name) }
  else { fail++; console.log('FAIL', name, ' got=', JSON.stringify(got), ' expect=', JSON.stringify(expect)) }
}

/* ---- stubs ---- */
const createElement = (type, props, ...children) => {
  if (typeof type === 'function') return type(props || {})
  return { type, props: props || {}, children }
}
const reactStub = { createElement, useState: () => [null, () => {}], useEffect: () => {} }
let entry = null
globalThis.window = { __ModuleLoader__: { load: (m) => { entry = m } } }

eval(code)
check('bundle calls load with plugin id', entry && entry.id, 'dsh-prompt-completer')
check('factory is a function', typeof entry.factory, 'function')

const moduleExports = entry.factory((id) => {
  if (id === 'react') return reactStub
  throw new Error('unexpected require: ' + id)
})
check('exports.inject', moduleExports.inject, ['slots', 'connection'])
check('exports.apply is a function', typeof moduleExports.apply, 'function')

/* ---- registration contract ---- */
const registrations = []
const fakeCtx = {
  slots: {
    inject: (key, fn) => { fn(); return () => {} },
    register: (def, render) => { registrations.push({ def, render }); return () => {} },
  },
}
moduleExports.apply(fakeCtx)
check('注册了一个插槽条目', registrations.length, 1)
const complete = registrations.find((r) => r.def.id === 'dsh-prompt-completer')
check('补全条目存在 + 在 input.right', complete && complete.def.name, 'conversation.input.right')
check('补全 order 负值', complete.def.order, -100)
check('render 是函数', typeof complete.render, 'function')

/* ---- button render ---- */
function collectText(node, out = []) {
  if (node == null) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { node.forEach((n) => collectText(n, out)); return out }
  collectText(node.children, out)
  return out
}
const completeBtn = complete.render()
const completeProps = completeBtn.props
const completeText = collectText(completeBtn).join('')
check('补全按钮文案「补全」', completeText.includes('补全'), true)
check('补全按钮无 emoji', !/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(completeText), true)
check('补全按钮带锚点', completeProps['data-ds-complete'], '1')
check('补全按钮有点击处理器', typeof completeProps.onClick, 'function')
check('补全按钮有强调底色', typeof completeProps.style.background === 'string' && completeProps.style.background.includes('99,102,241'), true)
check('补全按钮有图标（svg）', (function count(n, c) { c = c || { n: 0 }; if (n == null) return c; if (Array.isArray(n)) { n.forEach((x) => count(x, c)); return c } if (n.type === 'svg') c.n += 1; count(n.children, c); return c })(completeBtn).n >= 1, true)

/* ---- vagueness heuristics (six CO-STAR/RTF dimensions) ---- */
const { analyzePrompt } = moduleExports._internals
check('空输入＝空泛', analyzePrompt('').vague, true)
check('超短输入＝空泛', analyzePrompt('写').vague, true)
check('缺多数维度＝空泛', analyzePrompt('帮我写一封邮件').vague, true)
check('完整六维不空泛', analyzePrompt('你是一位资深文案。针对公司客户，写一封催款邮件，语气客气但不卑微，不超过200字，用 markdown 列表输出').vague, false)
check('仅缺少数维度不强制弹窗（AI 可推断）', analyzePrompt('总结这份报告的重点，不要超过500字，用表格输出').vague, false)
check('缺背景/角色/风格三�维=空泛', analyzePrompt('帮我对比方案A和方案B').vague, true)
check('缺失项（报告命中背景）', analyzePrompt('总结这份报告的重点，不要超过500字，用表格输出').missing.join(','), '受众/角色,风格/语气')
check('缺失项（最简场景）', analyzePrompt('帮我写一封邮件催客户尽快支付尾款和违约金').missing.join(','), '约束,风格/语气,输出格式')

/* ---- 进度条监听器清理（防陈旧取消回调覆盖输入框） ---- */
const { renderProgress } = moduleExports._internals
globalThis.document = {
  head: { appendChild() {} },
  createElement: () => ({ style: {}, textContent: '', appendChild() {} }),
}
function fakeEl() {
  const listeners = {}
  return {
    listeners,
    textContent: '',
    style: {},
    setAttribute() {}, removeAttribute() {},
    appendChild() {},
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn) },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn) },
    fire(type) { (listeners[type] || []).forEach((f) => f({ type })) },
  }
}
let cancels = 0
const btnEl = fakeEl()
renderProgress(btnEl, () => { cancels += 1 })
check('进度条挂上 3 个监听器', ['click', 'mouseenter', 'mouseleave'].every((t) => (btnEl.listeners[t] || []).length === 1), true)
btnEl.fire('click')
check('运行中点击触发取消一次', cancels, 1)
btnEl._dsProgressCleanup()
check('finish 清理后监听器全移除', ['click', 'mouseenter', 'mouseleave'].every((t) => (btnEl.listeners[t] || []).length === 0), true)
btnEl.fire('click')
check('清理后旧取消回调不再触发', cancels, 1)

console.log(`\n结果：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)