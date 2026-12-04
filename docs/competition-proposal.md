# 参赛方案：老法师 · 跨数据手册电气安全裕量审查 Agent

**赛道**：AI Agent 赛道  
**方向**：方向 9 —— 跨数据手册语义与电气安全裕量审查 Agent  
**提交形态**：Agent Skill（可被任意 AI / Agent / CI 调用）  
**统一标签**：`#嘉立创EDA CLI API AI硬件开发工具生态热身赛`

---

## 1. 要解决的痛点

ERC/DRC 能告诉你“这个脚没连”“这块铜太近”，但不能告诉你：

- 24V 输入接 18V abs max 的 LDO，量产三个月后会不会批量坏；
- 10µF/16V/X5R 在 30V 下有效容值只剩多少，环路还稳不稳；
- 400kHz I2C 用 10k 上拉，200pF 总线电容下上升沿够不够；
- 光耦 10 年后 CTR 衰减到多少，输出低电平还够不够低；
- 电解电容在 70°C 机箱里，2000h@105°C 的寿命能不能撑 10 年；
- TVS 钳位 48V，而下游 abs max 只有 18V——保护器件是不是反而成了风险。

这些判断依赖**跨数据手册的语义 + 最坏情况数值**，是 40 年老硬件工程师的核心价值，也是通用 AI 最容易“编”的地方。

**目标用户**：

- 中小硬件团队的负责人/总工：没有专职评审资源，需要可留档的第二双眼睛。
- 方案公司/ODM：主控替换、降本替代、客户改需求后的快速复核。
- 硬件工程师个人：把“师傅带徒弟”的口头评审变成可执行清单。
- 企业 CI/Agent 平台：希望把硬件评审接入自动化流程（MCP/CLI）。

## 2. 为什么不是“又一个 AI 聊天”

| 常见做法 | 问题 | 本技能 |
| --- | --- | --- |
| 把网表丢给 LLM 问“有没有问题” | 参数靠记忆、结论不可复现、上下文放不下 | 确定性规则算数值，LLM 只做跨域语义候选 |
| 复刻 ERC 规则 | 客户端已经做了，重复且无增益 | 只做 ERC 不做的：降额、热、寿命、最坏情况、跨手册语义 |
| 让 LLM 直接改工程 | 改错/幻觉/无法回滚 | 补丁先生成修订版，CLI 重开逐位号复验，原工程不动 |
| 绑定某一家模型 | 用户已有模型用不上 | CLI + MCP 双入口，OpenAI 兼容/Anthropic/任意 CLI 命令 |

核心差异：**证据门槛**。  
没有数据手册引用，不允许判“违规”；只能报“资料不足”。这条纪律把 AI 从“自信胡说”拉回工程。

## 3. 技术方案

### 3.1 数据流

```
.eprj3 工程 ──► eprj3.js ──┐
                           ├─► model.js ──► rules/*（29 条）──► findings
lceda-pro CLI ──► bridge.js┘        │                              │
  （网表/BOM/PCB/DRC）              ├─► facts.js（证据分级）        ├─► report.md/html/json
                                    └─► semantic.js（可选 LLM）     │
                                                                    ▼
                                              patch.js ──► 修订版 ──► CLI 复验
```

### 3.2 与嘉立创EDA 的真实集成

- **读**：`lceda-pro open --headless` → `sch_ManufactureData.getNetlistFile('Protel2')` / `getBomFile('csv')` / `pcb_*` / `sch_Drc.check` / `pcb_Drc.check`。
- **写**：4.1.60 的 `sch_PrimitiveComponent.modify` 只改渲染态，`sch_Document.save()` 返回 false；技能不伪造保存成功，而是：
  1. 复制工程为唯一命名的修订版（避免客户端按工程名缓存旧数据）；
  2. 以格式感知的方式写回 `.esch2` 的 ATTR 记录；
  3. 用 CLI 重新打开修订版，逐位号读取 `Name` 复验；
  4. 重跑规则对比关闭/新增项。
- **证据**：`review/evidence/` 保留实际导出的 `netlist.raw`、`bom.raw.csv`、`pcb.json`、CLI 调用摘要。

### 3.3 规则体系（当前 29 条）

降额（DER-001~004）、热与载流（THM-001/002/004）、模拟/接口（ANA-001/004/005）、电源（PWR-001~003）、数字（DIG-001~004）、布局（PCB-001/004）、老化（AGE-001）。

规则元数据包含：所需事实卡字段、适用 gate、公式、默认降额系数、资料缺失时的跳过原因。  
没有数据的规则不是“通过”，而是进入“资料缺口清单”。

### 3.4 事实卡与证据分级

- `verified`：页码/章节 + 原文引用 → 可判违规；
- `reference`：有手册出处未逐页核对 → 可出 finding，标注复核；
- `draft/unverified`：只列待确认。

`facts extract` 支持 PDF/txt + 任意 LLM 生成草稿卡，默认 `draft`，强制人工核对。

### 3.5 多模型接入

- CLI：`--llm openai|anthropic|cli|none`，兼容 OpenAI 兼容接口（DeepSeek/Qwen/Moonshot/vLLM/Ollama/LM Studio）。
- 环境变量：`MHR_LLM_PROVIDER` / `MHR_LLM_BASE_URL` / `MHR_LLM_MODEL` / `MHR_LLM_API_KEY` / `MHR_LLM_CMD`。
- MCP：`scripts/mcp-server.js` 暴露 6 个工具，Claude Desktop/Cursor/自研 Agent 直接调用。
- 无 LLM 也可完整跑确定性审查；语义审查是可选增强。

## 4. 现场演示（10 分钟）

示例板 `examples/demo-board`：24V 工业 I/O 节点，24 个器件，故意埋了 18 条问题。

1. `doctor`：显示 CLI 4.1.60、桥接状态、13 张事实卡。
2. `review --live`：CLI 实际导出网表/BOM/PCB + DRC，输出“禁止投产 2 · 重大 5 · 需整改 10”。
3. 打开 `report.html`：展示 U1 24V→18V abs max、C1 30V/16V、C4 电解寿命 21k h、NRST 悬空、I2C 10k 上拉、CAN 单端 120Ω、光耦 10 年 VOL 1.94V。
4. `patch plan`：只有 R4/R5 可安全自动改；共用器件/拓扑变更转人工。
5. `patch apply`：生成 `demo-board-revB`，CLI 重开逐位号复验 `verify.ok=true`。
6. `verify`：修订版 18→16 条，R4/R5 两项关闭，原工程未动。
7. （可选）`review --semantic --llm openai`：展示语义候选与引用校验。

## 5. 评审标准对应

| 评审关注点 | 本方案 |
| --- | --- |
| 真实场景/痛点 | 总工评审、替代料复核、试产前降额/寿命审查 |
| 不是换皮/加按钮 | 规则只做 ERC 不做的数值与跨手册语义；证据门槛是核心机制 |
| 与 JLC EDA 实质集成 | CLI 实际导出网表/BOM/PCB/DRC；修订版写回并重开复验；保留原始证据 |
| 不是预置结果 | 所有 finding 由当前工程数据计算；CLI 调用与 BOM 差异可复现 |
| 可复用/可扩展 | 规则注册表、事实卡 schema、MCP/CLI 双入口、零第三方依赖 |
| 多模型 | OpenAI 兼容/Anthropic/CLI/MCP；无模型也能跑 |
| 准确性/边界 | 明确的资料缺口、近似模型声明、4.1.60 限制与规避 |

## 6. 与同类工作的差异

- 不做“AI 自动画板/自动布线”（已有官方技能与商业工具）。
- 不做通用“设计规范问答”（无工程数据、不可复现）。
- 做“**以数据手册为依据、以最坏情况为方法、以修订版复验为闭环**”的审查 Agent。
- 规则可审计：每条规则有 ID、公式、所需字段、参考资料；报告可逐条追溯。

## 7. 路线图

**已完成（本提交）**

- 29 条确定性规则、13 张示例事实卡、离线/实机双模式、MD/HTML/JSON 报告。
- 事实卡校验与 PDF 提取（LLM 草稿）。
- 语义审查 + 引用校验 + 去重。
- 修订版补丁 + CLI 逐位号复验 + 前后对比。
- MCP 6 工具、11 个自动化测试、示例工程与证据。

**赛期内计划**

- 扩展到 30 条规则：继电器/连接器/晶振/ADC 源阻抗/RS485 偏置/热过孔阵列。
- 事实卡库：常用 LDO/DC-DC/MOS/光耦/接口芯片 100+。
- 与 4.1.94+ source API 对齐，支持原地 ECO + 锁定区域保护。
- HTML 报告增加评分雷达与前后对比图。
- CI 模式：`--fail-on critical` 直接卡流水线。

**赛后**

- 企业规则包（客户降额规范/安规要求）。
- 与 PLM/物料系统对接，替代料自动重算。
- 多板/子系统级电源树与时序联合审查。

## 8. 提交信息

- 技能目录：`master-hw-review/`
- 入口：`SKILL.md`；人读：`README.md`
- 运行：`node scripts/mhr.js review --project <dir> --live`
- 测试：`npm test`
- 示例：`examples/demo-board`（原始）、`examples/demo-board-revB`（补丁后）
- 证据：`examples/output-live/evidence/`、`examples/demo-board-revB/.mhr/last-patch.json`、`docs/evidence.md`
- 标签：`#嘉立创EDA CLI API AI硬件开发工具生态热身赛`

> 说明：示例事实卡均为 `reference` 级，用于演示流程；正式项目必须用具体批次数据手册核对后升级为 `verified`。
