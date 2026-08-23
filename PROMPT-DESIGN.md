# dsh-prompt-completer —— 补全能力的理论基石

本文档记录 dsh-prompt-completer 补全逻辑所依据的 prompt 工程理论框架与设计决策，供后续迭代对齐。

## 采用的理论框架

### 1. CO-STAR（Context / Objective / Style / Tone / Audience / Response）
新加坡政府科技局 (GovTech) 推广的框架，强调把提示词拆成六个可核验维度。我们据此把补全目标从"四要素"扩展为**六个维度**：

| 维度 | 检查词表（client `analyzePrompt`） | 含义 |
| --- | --- | --- |
| 目标 Goal | `HAS_GOAL` | 让 AI 完成的具体任务（动词/祈使） |
| 背景 Context | `HAS_CONTEXT` | 上下文事实、对象、现状 |
| 受众/角色 Audience | `HAS_AUDIENCE` | 面向谁、或让 AI 扮演谁 |
| 约束 Constraints | `HAS_CONSTRAINT` | 不要做什么、长度、语言、范围 |
| 风格/语气 Tone | `HAS_STYLE` | 正式/口语/客套等文风 |
| 输出格式 Response | `HAS_FORMAT` | 文本/列表/表格/JSON/代码 |

### 2. CLEAR（Concise / Logical / Explicit / Adaptive / Reflective）
用于**补全后的 prompt 本身**应具备的品格：
- **Concise**：增补只写必要维度，不堆砌
- **Logical**：维度按"角色→背景→目标→受众→约束→格式"的逻辑顺序组装
- **Explicit**：用具体词（如"不超过200字""markdown 列表"）而非模糊词（如"详细一点"）
- **Adaptive**：保留用户原话，只补缺失，不擅自改写已有的决定
- **Reflective**：已完整/具体的 prompt 原样返回，避免"过度补全"反弹

### 3. RTF（Role / Task / Format）
最小三要素元组，作为"至少要有这些"的兜底基线——当草稿连 Role/Task/Format 都缺时必然判定为空泛。

### 4. PICCO（Prompt Structure Taxonomy，arXiv 2026）参考
提示词结构分类学/参考架构，用于定义"补全产物"应当是一个**可执行的结构化 prompt**（分节、标签化），而非一段不分段的连续文本。

### 5. prompt-improver（Claude Code skill）启示
- 把"模糊 prompt"转成"清晰、具体、可执行"
- 其 **Aristotelian First Principles** 思路 = 追问"为什么/真实目标/谁用"，对应我们"空泛时弹窗提问关键缺口"的设计。

## 落地实现

- **系统提示**（host `SYSTEM_PROMPT`）明确要求模型扮演资深 prompt 工程师，用 CO-STAR + CLEAR + RTF 补全，覆盖六维度，保持用户原话，只输出结果。
- **空泛检测**（client `analyzePrompt`）：六维度词表 + 长度门槛，`≥3 维缺失`（或空文本）判定为空泛 → 触发弹窗提问；少于 3 维缺失视为"AI 可推断"，直接一键补全（不打扰用户）。
- **补全产物**：结构完整、维度齐全、可直接执行；过度简短的草稿补成带角色/背景/目标/约束/格式的完整 prompt；已完整则原样返回。

## 设计权衡

| 决策 | 理由 |
| --- | --- |
| 空泛阈值用 `≥3 维缺失` 而非 `≥2` | 2 维缺失时 AI 参考上下文通常能合理推断，避免过度打扰；3 维及以上才值得打断用户 |
| 弹窗只问 3 个主问题（目标/约束/格式） | 这几个维度用户最清楚、AI 最难凭空判断；其余（角色/背景/风格）交给 LLM 从上下文推断 |
| 系统提示保持英文指令 | 模型引擎对英文指令遵循更稳定；补全产物语言跟随用户草稿 |

## 来源

- CO-STAR / CLEAR / RTF：[通用 prompt 框架最佳实践](https://guides.library.cmu.edu/LLMDocumentationGuide/Summary)（多框架综述）
- PICCO：[The PICCO Framework for LLM Prompting (arXiv 2026)](https://ui.adsabs.harvard.edu/abs/2026arXiv260414197C/abstract)
- prompt-improver：[ndpvt-web/prompt-improver](https://github.com/ndpvt-web/prompt-improver)
