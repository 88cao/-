---
name: master-hw-review
description: 老法师 · 40 年硬件总工级跨数据手册电气安全裕量审查。读取嘉立创EDA 专业版 .eprj3 工程或通过 lceda-pro CLI 实机导出网表/BOM/PCB，做降额、热、老化、时序、电平、总线、爬电与去耦审查；每条结论带公式、数据手册引用与现场后果，并生成可复验的 ECO 修订版。
---

# 老法师 · master-hw-review

**一句话：ERC 查“连没连对”，老法师查“三年后会不会坏”。**

这个技能把一位做了 40 年硬件的总工的评审方法固化成可执行流程：

1. **先问工况，再下结论**——环境温度、寿命、负载、污染度、涂覆不齐，就只报“资料不足”，不装作算过。
2. **没有数据手册不判违规**——事实卡没有引用时，结论降级为“待确认”；绝不拿记忆里的参数当硬限值。
3. **每个数字可复现**——公式、代入值、阈值、数据手册条目都要写进报告。
4. **改完必须复验**——补丁先生成新修订版，再用嘉立创EDA CLI 重新打开、逐位号核对，最后重跑审查对比关闭项。

## 什么时候用它

- 原理图/PCB 评审，尤其电源、隔离、接口、保护、热设计。
- 主控/物料替换后的“会不会踩坑”复核。
- 试产前的降额、寿命、最坏情况审查。
- 想把“老工程师口头评审”变成可留档、可追踪的工程记录。
- 需要让 Claude / GPT / DeepSeek / Qwen / 本地模型都能调用的硬件审查能力（CLI + MCP 双入口）。

## 快速开始

```bash
# 0. 环境与 CLI
node scripts/mhr.js doctor

# 1. 生成/补全工况文件（首次）
node scripts/mhr.js init --project <工程目录>

# 2. 离线审查（只读 .eprj3，最快）
node scripts/mhr.js review --project <工程目录> --out review

# 3. 实机审查（通过 lceda-pro CLI 导出网表/BOM/PCB 并跑 DRC；仅 .eprj3 文件夹工程）
node scripts/mhr.js review --project <工程目录> --out review --live

# 3b. .eprj2 单文件（SQLite）工程：离线解析，不需要客户端
node scripts/mhr.js review --project <工程.eprj2> --constraints <constraints.json> --out review

# 4. 语义审查（可选，接你已有的模型）
node scripts/mhr.js review --project <工程目录> --out review --live --semantic --llm openai
#   也支持 anthropic / cli / none；见 README「多模型接入」
```

输出：

```
review/
├── report.md          # 给人看：结论、Top5、逐项证据、资料缺口
├── report.html        # 给评审看：自包含样式
├── findings.json      # 给 Agent/CI：结构化 findings
├── summary.json       # 评分、严重度计数、Top5
└── evidence/          # CLI 实际导出的 netlist/BOM/PCB 与调用记录
```

## 审查门槛（gate）

| gate | 用途 | 规则范围 |
| --- | --- | --- |
| `schematic` | 方案/原理图评审 | 降额、热、模拟、电源、数字、老化 |
| `layout` | 布局评审 | 再加上爬电/间隙、去耦位置、载流 |
| `pilot` | 试产评审 | 全量规则 + 更严的资料要求 |
| `all` | 默认 | 全部 |

```bash
node scripts/mhr.js review --project <dir> --gate layout --live
```

## 事实卡（数据手册 → 可计算参数）

规则只吃“事实卡”，不吃模型记忆。

```bash
node scripts/mhr.js facts list --facts assets/factcards
node scripts/mhr.js facts validate --facts assets/factcards
node scripts/mhr.js facts extract --file <datasheet.pdf|txt> --mpn AMS1117-5.0 --out assets/factcards/ams1117-5.0.json --llm openai
```

- `verified`：有页码/章节 + 原文引用，可作为硬限值。
- `reference`：有器件手册出处但未逐页核对，可出 finding，报告标注“需按正式手册复核”。
- `draft` / `unverified`：只能出“资料不足”。
- 没有事实卡的器件不会静默跳过：会进入“资料缺口清单”，明确告诉你还差什么。

## 语义审查（跨数据手册）

```bash
node scripts/mhr.js review --project <dir> --live --semantic --llm openai --model gpt-4o-mini
```

- 只让模型做“跨域语义”判断：时序、电平、总线终端、地回流、保护配合、配置脚。
- 模型返回的每条必须引用真实位号/网络；引用不存在的直接丢弃。
- 结果标注“需工程师复核”，不与确定性规则混为一谈。

## 补丁 / ECO（默认生成修订版）

```bash
node scripts/mhr.js patch plan  --project <dir> --review review/findings.json
node scripts/mhr.js patch apply --project <dir> --eco review/eco.json
node scripts/mhr.js patch apply --project <dir> --eco review/eco.json --dry-run
node scripts/mhr.js patch rollback --project <dir>          # 回滚原工程快照
node scripts/mhr.js verify --project <dir>-revB --baseline review/findings.json
```

规则：

- 只自动执行**低风险**动作：改值、改属性、DNP、原理图标注。
- 同一器件被多个位号共用时，改值会连带 BOM 分组——自动转人工，不硬改。
- 默认**不原地改**：生成 `<工程>-revB`，在修订版上改、用 CLI 重开复验、再报告。
- 复验逐位号比对 `Name`，不是“看 BOM 没变就算过”。
- 可见编辑器会话存在时，不强行关闭用户窗口；提示先保存关闭。

## MCP（任意 Agent 直接调用）

```bash
node scripts/mcp-server.js
# 或
node scripts/mhr.js mcp
```

工具：`review_project`、`get_findings`、`plan_patch`、`apply_patch`（必须 `confirm=true`）、`verify_revision`、`validate_factcards`。

Claude Desktop / Cursor / 自研 Agent 的 `mcpServers` 配置示例见 `README.md`。

## 审查纪律（必须遵守）

1. **不伪造**：没跑的 DRC、没做的仿真、没测的波形，不得写成“已验证”。
2. **不猜参数**：没有事实卡/数据手册，只写“资料不足”，并说明缺哪个字段。
3. **分清四类问题**：设计缺陷 / 降额不足 / 资料缺失 / 工艺风险。报告里不混。
4. **先安全后性能**：安规、绝对最大、热失控、闩锁优先于纹波、效率、成本。
5. **改一处，验一片**：任何补丁后重跑全规则，并对比关闭/新增项。
6. **留证据**：报告里保留公式、代入值、数据手册条目、CLI 调用记录。

## 已知边界（诚实说明）

- 本技能**不替代**嘉立创EDA 客户端 ERC/DRC；两者是独立的两道门。
- 支持 `.eprj3` 文件夹工程（离线/实机）与 `.eprj2` SQLite 单文件工程（仅离线只读）。`.eprj2` 暂不支持补丁写回，补丁只对 `.eprj3` 生效。
- 热计算是 RθJA + IPC-2221 经验模型，不是 CFD；关键热点仍需实测壳温。
- 爬电/间隙是焊盘边缘近似，未按最终阻焊、开槽、涂覆、海拔建模；安规认证前按 Gerber 与 IEC 60664-1/GB 4943.1 复核。
- 4.1.60 的 `sch_Document.save()` 在 API 改值后返回 false（只改渲染态）。本技能因此用“修订版 + 重新打开”的方式落盘与复验；4.1.94+ 可直接用 source API 时仍保持同一流程。
- 语义审查是“候选发现”，不是数据手册结论；必须由工程师复核。

## 目录

```
scripts/mhr.js          # CLI 入口
scripts/mcp-server.js   # MCP stdio 服务
scripts/lib/            # 解析、模型、规则、报告、补丁、LLM 适配
assets/factcards/       # 内置事实卡（LDO/DC-DC/MOS/TVS/CAN/光耦/电解电容等 13 张）
examples/demo-board/    # 可运行的 24V 工业 I/O 示例（含故意埋的坑）
references/             # 老法师手册、降额表、PCB Layout 规则、公式、事实卡 schema
docs/competition-proposal.md
tests/                  # node --test，无需第三方依赖
```
