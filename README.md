# dsh-prompt-completer

在 [DeepSeek Harness](https://github.com/deepseek-ai/dsh)（DSH）对话输入框中一键补全提示词的客户端插件：检测空泛 prompt → 提问式澄清（可跳过）→ 调用 LLM 补齐目标/背景/约束/输出格式等维度 → 完整 prompt 回填输入框。省去「prompt 模糊 → AI 反问 → 再来一轮」的往返，节省 token 与时间。

## 特性

- **一键补全**：输入框工具行「补全」按钮（发送键左侧），点击即用**当前选中模型**补全（跟随模型选择器，不固定模型），无弹窗打扰；也可通过 `forceRoute` 配置强制固定路由
- **空泛检测（CO-STAR 六维度）**：目标/背景/受众角色/约束/风格语气/输出格式——≥3 维缺失或空文本才判空泛
- **提问式澄清**（仅空泛时）：3 个可留空的问题（目标/限制/输出形式），留空由 AI 推断；回答作为「用户补充说明」注入补全上下文
- **可中途取消**：补全期间按钮变**泛光进度条**（CSS 动画 + 多层辉光，无 JS 定时器），hover 显示「点击以取消补全」——点击立即中断并恢复原草稿
- **快（10 秒硬保证）**：输出预算收紧（maxTokens=320）、输出长度约束 ~200 字、记忆注入限量（单文件 600 / 总量 1000 字）、hard timeout 兜底
- **本地结果缓存（LRU 64 条）**：相同「模型 + 草稿 + 记忆」重复请求 0 延迟秒回；缓存键含系统提示词指纹，提示词改动自动作废；仅完整结果入缓存
- **超时降级**：超时到点但已生成 ≥10 字 → 返回可用截断结果（`truncated: true`，提示 Ctrl+Z 可撤销），不再报「timed out」红色错误；后台调用跑完自动补缓存，再点一次即得完整结果
- **自诊断**：错误提示附**实际使用的模型**（如 `模型：opencode-go/deepseek-v4-flash；… QUOTA`）；`GET /status` 只读端点返回生效路由/时限/缓存状态；按钮 tooltip 显示当前模型缓存状态
- **记忆感知**：自动读取 DSH 长期记忆（USER.md + 至多 3 个项目目录的 MEMORY/KEY.md）作为补全上下文
- **安全**：写接口同源校验（Origin 与 Host 必须一致），防跨站滥用
- **无 emoji 图标依赖**：UI 全内联 SVG stroke 线性图标 / 文字，与主题协调

## 理论基石

补全策略依据业界 prompt 工程框架设计（详见 [`PROMPT-DESIGN.md`](PROMPT-DESIGN.md)）：

- **CO-STAR**（Context/Objective/Style/Tone/Audience/Response）——六维度补全框架
- **CLEAR**（Concise/Logical/Explicit/Adaptive/Reflective）——补全产物质量约束
- **RTF**（Role/Task/Format）——最小三要素兜底基线
- **PICCO**（arXiv 2026 prompt 结构分类学）——结构化可执行 prompt 产物
- **prompt-improver**（Claude Code skill）——「模糊 prompt 工程化 + 第一性原理追问」思路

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

- **使用当前选中模型**：client 经 `ctx.connection.api.sessions.models()` 读取会话模型（provider/model），随请求带给 host；RPC 返回为 `{ result: RpcResult }` 包装（官方契约）。`cfg.forceRoute` 为 true 时 host 忽略 client 携带的选择，固定用配置路由——用于一键切官方 API 等场景。
- **响应为一次性 JSON**（非流式）：DSH webserver 网关不支持分块响应（实测连接被掐断），故不采用 NDJSON 流。进度条纯 CSS 动画。
- **超时不传 AbortSignal 给适配器**（实测会导致流永久挂起），改为 `Promise.race` 到点接管；后台残余调用跑完自动补缓存。
- **Host↔Client 通信走 `webServer.register` HTTP 前缀路由**（同 memory-evolve 范式），非动态包 harness 面。

## 速度与质量设计说明

补全延迟 = prefill（输入，决定首字）+ decode（输出，决定总时长）。当前策略：

| 手段 | 作用 |
| --- | --- |
| 记忆限量注入（600/1000 字） | 压缩 prefill 输入 |
| maxTokens=320 + 输出 ~200 字约束 | 压缩 decode 时长 |
| 超时降级返回截断结果 | 10 秒硬保证变成「10 秒给最长的可用结果」 |
| 本地 LRU 缓存 | 重复请求 0 延迟（重复补全/取消重试场景） |
| `tools/eval-speed.mjs` | 实测 10 样本耗时/字数/截断/缓存，P1 探测本地缓存、P2 探测网关前缀缓存 |

质量保障：系统提示词用 HIDDEN CORE CONSTRAINT + CO-STAR/CLEAR/RTF 强制结构、≤200 字可执行输出、禁止解释/AI 腔前缀；评测脚本让「优化不伤质量」用数字可验证。

## 安装

```bash
cd ~/.dsh/profiles/web
pnpm add "file:<本插件目录绝对路径>"
```

在 `~/.dsh/profiles/web/cordis.patch.yml` 的 `insert` 列表注册：

```yaml
- id: dsh-prompt-completer
  name: dsh-prompt-completer
```

**重启 DSH 服务**后生效（桌面端关闭后台服务进程后重开；请勿只关窗口——`dsh-launcher-lifetime` 会让服务常驻）。

## 配置（可选）

插件行 `config` 覆盖默认值。不配 `forceRoute` 时，路由 = client 携带的当前选中模型（无则回退 config）：

```yaml
- id: dsh-prompt-completer
  name: dsh-prompt-completer
  config:
    forceRoute: true          # true=忽略当前选中模型，固定用下面路由（默认 false）
    provider: deepseek-official   # LLM 层适配器路由（dsh-llm-deepseek）
    model: deepseek-v4-flash
    maxTokens: 320            # 输出预算（生成时长上限）
    timeoutMs: 10000          # 硬超时毫秒数（到点返回截断结果）
    reasoningEffort: low      # 可选：固定推理强度（合法值取决于适配器，如 low/medium/high；用于压缩思考时间）
```

**切换到官方 API 对比速度**：官方 key 有余量时，把 `provider` 改为 `deepseek-official` 并设 `forceRoute: true`，重启后用 `npm run eval:speed` 与 opencode-go 各测一轮对比（官方有默认开启的上下文硬盘缓存与补全专用端点，预期更快）。

## 使用

1. 输入一段 prompt（可空泛，如「写一封邮件」）
2. 点「补全」→ 空泛时出现 3 个可选问题，填或不填都行，点「AI 补全」；不空泛则直接补全
3. 按钮变泛光滑动进度条（hover 显示「点击以取消补全」，点击取消并恢复原草稿）
4. 完成 → 完整 prompt 回填输入框，检查后发送；若为截断结果会提示「Ctrl+Z 可撤销」

## 测试与维护

```bash
npm test                  # host 65 项 + bundle 22 项
npm run eval:speed        # 需 DSH 运行中：10 样本实测 + 缓存探测
```

修改 `lib/*.js` 后需**手动复制到 profile**（file: 依赖是安装快照，pnpm add 不会刷新已装内容）：

```bash
cp lib/index.js lib/client.js ~/.dsh/profiles/web/node_modules/dsh-prompt-completer/lib/
```

再重启 DSH 生效。补全模板（系统提示）在 `lib/index.js` 的 `SYSTEM_PROMPT`，检测词表在 `lib/client.js`（`HAS_GOAL`/`HAS_CONTEXT`/`HAS_AUDIENCE`/`HAS_CONSTRAINT`/`HAS_STYLE`/`HAS_FORMAT`）。

## 常见问题

| 现象 | 含义与处理 |
| --- | --- |
| `补全失败：…QUOTA（模型：x/y）` | 该模型的账户配额/余额不足，检查对应 provider 的 API 用量；报错会显示实际所用模型 |
| `补全失败：…NO_ADAPTER` | provider 路由不存在（agent 层叫法 ≠ LLM 层路由名），在 `config` 里改真实路由 |
| 按钮 tooltip「未获取到模型缓存」 | client 读会话模型失败（RPC/连接问题），补全将回退默认路由 |
| `补全失败：…completion timed out` | 10 秒内连部分结果都没生成（罕见）；降低记忆注入或换更快 provider，或调大 `timeoutMs` |
| 提示「已达 10 秒上限，已回填截断结果」 | 超时降级：返回的是最长可用部分，Ctrl+Z 可撤销；再点一次「补全」大概率拿到完整结果（后台已补缓存） |
| `Failed to fetch` | 网络/网关层问题；本插件不使用流式响应（避免网关掐连） |

## License

MIT