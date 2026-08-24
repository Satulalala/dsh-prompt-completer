# dsh-prompt-completer

> 你的提示词，决定了模型输出的天花板。
> 这个插件把「提示词工程」压缩成一个按钮：在深色对话里写下半句话，点一下「补全」，回填栏里立刻出现一条可执行的完整提示词。

适用于 [DeepSeek Harness](https://github.com/deepseek-ai/dsh)（DSH）桌面端 / Web 端。输入框工具行常驻「补全」按钮：检测空泛 prompt → 提问式澄清（可跳过）→ 调用 LLM 补齐目标 / 背景 / 受众 / 约束 / 风格 / 输出格式 → 完整 prompt 回填输入框。

---

## 为什么你需要它

同一个模型，输出质量的上限由提示词决定，这一点是行业共识。而大多数人的真实使用方式是：

```
用户：[帮我写个方案]        → 模型：[？请提供更多细节……]    （一轮）
用户：[帮我写个方案，要详细] → 模型：[输出一段泛泛而谈的套话]  （两轮，浪费时间与 token）
```

- **两轮往返**：模糊 prompt 必然触发 AI 反问，一来一回才能开始干活；
- **质量不可控**：凭感觉写提示词，缺维度就丢信息，输出全靠运气；
- **上下文浪费**：DSH 里明明有你的长期记忆（偏好、项目笔记），手写提示词却用不上。

**dsh-prompt-completer 的价值 = 把「提示词工程师」装进输入框**：

| 之前的你 | 装插件之后的你 |
| --- | --- |
| 花两轮对话澄清需求 | 点一下「补全」，10 秒内拿到成品 |
| 提示词缺维度，输出靠运气 | CO-STAR 六维度自动补齐，输出结构可预期 |
| 每次重写提示词，风格不一致 | 自动混入 DSH 长期记忆，贴合你的项目与偏好 |
| 换模型后行为漂移 | 跟随你当前选中的模型；或 `forceRoute` 一键固定路由 |
| 失败只能干等 | 10 秒硬超时 + 截断降级 + 缓存秒回，永远有结果 |

---

## 三分钟快速开始

```bash
cd ~/.dsh/profiles/web
pnpm add "file:<本插件目录绝对路径>"
```

在 `~/.dsh/profiles/web/cordis.patch.yml` 的 `insert` 列表加一行：

```yaml
- id: dsh-prompt-completer
  name: dsh-prompt-completer
```

**重启 DSH 服务**（桌面端请关闭后台服务进程后重开；只关窗口不会生效——`dsh-launcher-lifetime` 让服务常驻）。重启后输入框右侧就是「补全」按钮。

---

## 特性总览

| 特性 | 说明 |
| --- | --- |
| 一键补全 | 跟随**当前选中模型**（不固定模型）；空泛草稿先弹 3 个可留空的问题，填或不填都行 |
| 10 秒硬保证 | 输出预算收紧 + 硬超时兜底；超时也**返回最长可用结果**（`truncated` 标注，Ctrl+Z 可撤销），绝不让你空等 |
| 记忆感知 | 自动读取 DSH 长期记忆（USER.md + 至多 3 个项目目录），补全结果贴合你的风格与项目语境 |
| 重复秒回 | 本地 LRU 缓存（64 条）：相同「模型+草稿+记忆」再次点击 0 延迟取回；取消重试也不浪费 |
| 后台续跑 | 超时后调用不中断，完成后自动补缓存——**再点一次就是完整结果** |
| 可中途取消 | 补全中按钮变泛光进度条，hover 提示「点击以取消补全」，点击取消并恢复原草稿 |
| 自诊断 | 错误提示附**实际使用的模型**；`GET /status` 只读端点返回生效路由 / 时限 / 缓存占用 |
| 安全 | 写接口同源校验（Origin 与 Host 必须一致），防跨站滥用 |
| 无 emoji UI | 全内联 SVG stroke 线性图标与文字，与 DSH 主题协调一致 |

## 理论基石

补全策略依据业界 prompt 工程框架设计（详见 [`PROMPT-DESIGN.md`](PROMPT-DESIGN.md)）：

- **CO-STAR**（Context / Objective / Style / Tone / Audience / Response）——六维度补全框架
- **CLEAR**（Concise / Logical / Explicit / Adaptive / Reflective）——补全产物质量约束
- **RTF**（Role / Task / Format）——最小三要素兜底基线
- **PICCO**（arXiv 2026 prompt 结构分类学）——结构化可执行 prompt 产物
- **prompt-improver**（Claude Code skill）——「模糊 prompt 工程化 + 第一性原理追问」思路

---

## 架构

```
┌─ lib/index.js（host，Node）──────────────────────────────────┐
│  ctx.webServer.register('/dsh-prompt-completer')             │
│    POST /complete  { draft, provider?, model?, goal?, … }    │
│      → 读记忆 → 查本地缓存（命中即秒回）                       │
│      → ctx.llm.stream（DSH LLM 服务）+ Promise.race 硬超时    │
│      → 一次性 JSON：{ ok, completed, truncated, cached }     │
│        或 { ok:false, error, route }                          │
│    GET  /status   只读诊断：生效配置 + 缓存占用                │
└───────────────────────────────────────────────────────────────┘
┌─ lib/client.js（browser bundle）─────────────────────────────┐
│  手写 __ModuleLoader__.load CJS 工厂（零构建、零运行时依赖）    │
│  conversation.input.right 插槽「补全」按钮                     │
│  - 空泛 → DOM 提问面板（3 问可留空）                           │
│  - 请求携带当前模型（connection.api.sessions.models）          │
│  - 泛光进度条 + hover 取消提示（AbortController）              │
│  - 回填 textarea（原生 setter + input 事件）                  │
└───────────────────────────────────────────────────────────────┘
```

关键设计：

- **使用当前选中模型**：client 经 `ctx.connection.api.sessions.models()` 读取会话模型（provider/model），随请求带给 host；RPC 返回为 `{ result: RpcResult }` 包装（官方契约）。
- **响应为一次性 JSON**（非流式）：DSH webserver 网关不支持分块响应（实测连接被掐断），故不采用 NDJSON 流；进度条纯 CSS 动画。
- **超时不传 AbortSignal 给适配器**（实测会导致流永久挂起），改为 `Promise.race` 到点接管；后台残余调用跑完自动补缓存。
- **Host↔Client 通信走 `webServer.register` HTTP 前缀路由**（同 memory-evolve 范式），非动态包 harness 面。

---

## 配置（可选）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `provider` / `model` | `deepseek-official` / `deepseek-v4-flash` | 默认路由（client 未携带当前模型时兜底） |
| `forceRoute` | `false` | `true` = 忽略 client 携带的模型，固定用 config 路由（如一键切官方 API） |
| `maxTokens` | `320` | 输出预算，生成时长上限 |
| `timeoutMs` | `10000` | 硬超时毫秒数，到点返回截断结果 |
| `reasoningEffort` | 无 | 固定推理强度（合法值取决于适配器，如 `low`/`off`；用于压缩思考时间） |

```yaml
- id: dsh-prompt-completer
  name: dsh-prompt-completer
  config:
    forceRoute: true          # 固定路由（比如切官方 API）
    provider: deepseek-official
    model: deepseek-v4-flash
    maxTokens: 320
    timeoutMs: 10000
    reasoningEffort: 'off'    # 关闭思考，10 秒预算全给正文
```

> **切官方 API 对比速度**：官方 key 有余量时设 `forceRoute: true` + `provider: deepseek-official`，重启后用 `npm run eval:speed` 与 opencode-go 各测一轮（官方有默认开启的上下文硬盘缓存与补全专用端点，预期更快）。

## 使用

1. 输入一段 prompt（可空泛，如「写一封邮件」）
2. 点「补全」→ 空泛时出现 3 个可选问题，填或不填都行，点「AI 补全」；不空泛则直接补全
3. 按钮变泛光滑动进度条（hover 显示「点击以取消补全」，点击取消并恢复原草稿）
4. 完成 → 完整 prompt 回填输入框，检查后发送；截断结果会提示「Ctrl+Z 可撤销」

---

## 速度与质量设计

补全延迟 = prefill（输入，决定首字）+ decode（输出，决定总时长）。当前策略：

| 手段 | 作用 |
| --- | --- |
| 记忆限量注入（600 / 1000 字） | 压缩 prefill 输入 |
| maxTokens=320 + 输出 ~200 字约束 | 压缩 decode 时长 |
| 超时降级返回截断结果 | 10 秒硬保证变成「10 秒给最长的可用结果」 |
| 本地 LRU 缓存 | 重复请求 0 延迟（重复补全 / 取消重试场景） |
| `tools/eval-speed.mjs` | 实测 10 样本耗时 / 字数 / 截断 / 缓存；P1 探测本地缓存、P2 探测网关前缀缓存 |

质量保障：系统提示词用 HIDDEN CORE CONSTRAINT + CO-STAR / CLEAR / RTF 强制结构、≤200 字可执行输出、禁止解释/AI 腔前缀；评测脚本让「优化不伤质量」用数字可验证。

## 验证与评测

```bash
npm test                  # host 69 项 + bundle 26 项（路由/缓存/超时/监听器清理等）
npm run eval:speed        # 需 DSH 运行中：10 样本实测 + 缓存探测
EVAL_EFFORT=off npm run eval:speed   # 对比推理档位对延迟的影响
```

浏览器诊断：`http://127.0.0.1:3080/dsh-prompt-completer/status`（生效路由 / 时限 / 缓存占用）。

修改 `lib/*.js` 后需**手动复制到 profile**（file: 依赖是安装快照，pnpm add 不会刷新已装内容）：

```bash
cp lib/index.js lib/client.js ~/.dsh/profiles/web/node_modules/dsh-prompt-completer/lib/
```

再重启 DSH 生效。补全模板（系统提示）在 `lib/index.js` 的 `SYSTEM_PROMPT`，检测词表在 `lib/client.js`。

---

## 常见问题

| 现象 | 含义与处理 |
| --- | --- |
| `补全失败：…QUOTA（模型：x/y）` | 该模型账户配额 / 余额不足，检查对应 provider 用量；报错显示实际所用模型 |
| `补全失败：…NO_ADAPTER` | provider 路由不存在（agent 层叫法 ≠ LLM 层路由名），在 `config` 里改真实路由 |
| tooltip「未获取到模型缓存」 | client 读会话模型失败（RPC / 连接问题），补全回退默认路由 |
| `completion timed out` | 10 秒内连部分结果都没生成（罕见）；换更快 provider、`reasoningEffort` 降档，或调大 `timeoutMs` |
| 提示「再点一次补全取回完整结果」 | 正常机制：后台继续生成中，完成后已入缓存，再点即秒回完整结果 |
| 主对话一直显示 Deep diving / 无输出 | 模型思考阶段暂未产出正文，属推理档位行为；可在模型选择器降档或等待，与插件无关 |

## License

MIT