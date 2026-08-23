# dsh-prompt-completer

在 [DeepSeek Harness](https://github.com/deepseek-ai/dsh)（DSH）对话输入框中一键补全提示词的客户端插件：检测空泛 prompt → 提问式澄清（可跳过）→ 调用 LLM 补齐目标/背景/约束/输出格式等维度 → 完整 prompt 回填输入框。省去"prompt 模糊 → AI 反问 → 再来一轮"的往返，节省 token 与时间。

## 特性

- **一键补全**：输入框工具行「补全」按钮（发送键左侧），点击即用**当前选中模型**补全（跟随模型选择器，不固定模型），无弹窗打扰
- **空泛检测（CO-STAR 六维度）**：目标/背景/受众角色/约束/风格语气/输出格式——≥3 维缺失或空文本才判空泛
- **提问式澄清**（仅空泛时）：3 个可留空的问题（目标/限制/输出形式），留空由 AI 推断；回答作为"用户补充说明"注入补全上下文
- **可中途取消**：补全期间按钮变进度条（CSS 动画）并带「取消」——取消立即中断模型流并恢复原草稿
- **快**：推理强度自动取该模型**最低档**、输出预算收紧（maxTokens=1024，适配推理模型快速收尾）；`maxTokens` 与路由均可配置
- **自诊断**：错误提示附**实际使用的模型**（如 `模型：opencode-go/deepseek-v4-flash；... QUOTA`），按钮 tooltip 显示当前模型缓存状态——QUOTA/NO_ADAPTER 一类问题直达原因
- **安全**：写接口同源校验（Origin 与 Host 必须一致），防跨站滥用
- **无 emoji 图标依赖**：UI 全内联 SVG / 文字，与主题协调

## 理论基石

补全策略依据业界 prompt 工程框架设计（详见 [`PROMPT-DESIGN.md`](PROMPT-DESIGN.md)）：

- **CO-STAR**（Context/Objective/Style/Tone/Audience/Response）——六维度补全框架
- **CLEAR**（Concise/Logical/Explicit/Adaptive/Reflective）——补全产物质量约束
- **RTF**（Role/Task/Format）——最小三要素兜底基线
- **PICCO**（arXiv 2026 prompt 结构分类学）——结构化可执行 prompt 产物
- **prompt-improver**（Claude Code skill）——"模糊 prompt 工程化 + 第一性原理追问"思路

## 架构

```
┌─ lib/index.js（host，Node）─────────────────────────────┐
│  ctx.webServer.register('/dsh-prompt-completer')        │
│    POST /complete  { draft, provider?, model?,          │
│                      reasoningEffort?, goal?, … }       │
│      → ctx.llm.stream（DSH LLM 服务，同会话标题生成路径） │
│      → 一次性 JSON：{ ok, completed } 或 { ok:false,     │
│                       error, route }                    │
└──────────────────────────────────────────────────────────┘
┌─ lib/client.js（browser bundle）────────────────────────┐
│  手写 __ModuleLoader__.load CJS 工厂（零构建、零运行时依赖）│
│  conversation.input.right 插槽「补全」按钮                │
│  - 空泛 → DOM 提问面板（3 问可留空）                       │
│  - 请求携带当前模型（connection.api.sessions.models）     │
│  - 进度条 + 取消（AbortController → host 中断 LLM 流）     │
│  - 回填 textarea（原生 setter + input 事件）              │
└──────────────────────────────────────────────────────────┘
```

关键设计：

- **使用当前选中模型**：client 经 `ctx.connection.api.sessions.models()` 读取会话模型（provider/model/reasoningEffort），随请求带给 host；无缓存时回退插件默认路由。RPC 返回为 `{ result: RpcResult }` 包装（官方契约）。
- **推理强度自动降档**：从模型目录 `reasoning.efforts`（provider 首选序）取**最低档**用于补全——补全是简单生成任务，无需 max 深度思考。
- **响应为一次性 JSON**（非流式）：DSH webserver 网关不支持分块响应（实测连接被掐断），故不采用 NDJSON 流。
- Host↔Client 通信走 `webServer.register` HTTP 前缀路由（同 memory-evolve 范式），非动态包 harness 面。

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

插件行 `config` 覆盖默认值（provider/model/maxTokens）。默认 `provider: deepseek-official`、`model: deepseek-v4-flash` 仅在 client 未携带当前模型时兜底：

```yaml
- id: dsh-prompt-completer
  name: dsh-prompt-completer
  config:
    provider: opencode-go
    model: deepseek-v4-flash
    maxTokens: 1024
```

## 使用

1. 输入一段 prompt（可空泛，如"写一封邮件"）
2. 点「补全」→ 空泛时出现 3 个可选问题，填或不填都行，点「AI 补全」；不空泛则直接补全
3. 按钮变滑动进度条，带「取消」（取消恢复原草稿）
4. 完成 → 完整 prompt 回填输入框，检查后发送

## 测试与维护

```bash
node tests/host.test.mjs    # 42 项：路由/同源/错误诊断/answers 拼接/route 覆盖
node tests/bundle.test.mjs  # 22 项：注册契约/按钮渲染/六维空泛检测/无 emoji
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
| `Failed to fetch` | 网络/网关层问题；本插件不使用流式响应（避免网关掐连） |

## License

MIT