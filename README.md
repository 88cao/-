# 老法师 · master-hw-review

> 40 年硬件总工级 **跨数据手册语义与电气安全裕量审查** 技能  
> 直连嘉立创EDA专业版（`.eprj3` / `lceda-pro` CLI），可被任意 AI 通过 CLI 或 MCP 调用。

## 为什么做这个

通用 AI 审原理图，常见三种毛病：

1. **只会 ERC 话术**：未连接、单端网络、重复位号——这些客户端已经查了。
2. **参数靠记忆**：把“典型值”当绝对最大额定值，把 5V 器件接 24V 说成“加个电阻就行”。
3. **结论不可复现**：说“余量不足”，但给不出公式、代入值、数据手册页码和现场后果。

这个技能把“老硬件工程师”真正值钱的部分固化下来：

- **工况先行**：环境温度、寿命、负载、污染度、涂覆、海拔不齐，就只报“资料不足”。
- **数值可复现**：每条 finding 都有公式、代入值、阈值、引用。
- **证据分级**：`verified` 才能判违规；`reference` 标注需复核；`draft/unverified` 只列待确认。
- **改完复验**：生成修订版，用 EDA CLI 重新打开、逐位号核对，再对比关闭/新增项。

对应赛题：**AI Agent 赛道 · 方向 9「跨数据手册语义与电气安全裕量审查 Agent」**。  
详细对标见 [`docs/competition-proposal.md`](docs/competition-proposal.md)。

## 它到底查什么

### 确定性规则（代码算，不靠模型）

| 类别 | 规则 | 例子 |
| --- | --- | --- |
| 降额 | DER-001 绝对最大额定值 | 24V 轨接 18V abs max 的 LDO → 禁止投产 |
| 降额 | DER-002 电阻功率 | 最坏电压²/R vs 封装额定，70°C 后线性降额 |
| 降额 | DER-003 电容耐压/DC-bias | 10µF/16V/X5R 在 30V 下有效容值只剩 ~2µF |
| 寿命 | DER-004 电解电容寿命 | 2000h@105°C 在 70°C 芯温下 ≈21k h < 10 年 |
| 热 | THM-001 LDO 结温/压差 | (Vin−Vout)×Iout + Vin×Iq，RθJA，Tj 余量 |
| 热 | THM-002 MOS 结温/SOA | Rds(on) 热态迭代、开关损耗、浪涌 SOA 插值 |
| 载流 | THM-004 IPC-2221 | 走线宽度/过孔数量 vs 电流、铜厚、内外层 |
| 模拟 | ANA-001 反馈分压最坏情况 | Vref/R 容差/Iadj 极值组合，分压电流 ≥10×Iadj |
| 模拟 | ANA-004 I2C 上拉窗口 | Rp,min=(VDD−VOL)/IOL，Rp,max=tr/(0.8473·Cb) |
| 模拟 | ANA-005 复位网络 | 无上拉/驱动 → 悬空；RC 时间常数 |
| 电源 | PWR-001 上电时序 | 器件手册 sequencing vs rails turn_on_ms |
| 电源 | PWR-002 保险丝 | 额定 vs 1.5×负载、温度降额 |
| 电源 | PWR-003 TVS 钳位 | 钳位电压必须低于下游 abs max |
| 数字 | DIG-001 电平兼容 | VOH vs VIH、跨域灌电流、5V 容忍 |
| 数字 | DIG-002 配置脚 | BOOT/EN/CS 悬空或无穷 |
| 数字 | DIG-003 CAN 终端/支线 | 等效 60Ω、单端 120Ω、支线长度 |
| 数字 | DIG-004 USB-C CC | Sink 5.1k、Source Rp、VBUS 储能 |
| 布局 | PCB-001 电气间隙 | 高压焊盘边缘距离 vs 污染度/涂覆/海拔 |
| 布局 | PCB-004 去耦位置 | 电容到电源脚距离、地过孔 |
| 老化 | AGE-001 光耦 CTR | 10 年 CTR 衰减后的 VOL 是否仍够低 |

### 语义规则（模型提候选，代码做校验）

电源时序、跨电压域、总线终端/偏置、地回流、保护器件配合、配置脚、热路径、老化余量。  
每条必须引用真实位号/网络；引用不存在直接丢弃；结果标注“需工程师复核”。

## 安装与依赖

- Node.js ≥ 22.5（`.eprj2` 需要内置 `node:sqlite`；`.eprj3` 功能本身无第三方依赖，`node --test` 直接跑）
- 嘉立创EDA专业版 ≥ **4.1.60**（实机模式需要；离线模式不需要客户端）
- 支持 `.eprj3` 文件夹工程与 `.eprj2` SQLite 单文件工程（`.eprj2` 只读离线审查，补丁只支持 `.eprj3`）
- 可选：`pdftotext`（事实卡 PDF 提取）、任意 OpenAI 兼容/Anthropic/CLI 模型

```bash
cd master-hw-review
node scripts/mhr.js doctor
node --test tests/units.test.js tests/eprj2.test.js tests/integration.test.js
```

`doctor` 会打印 Node、CLI 路径/版本、桥接状态、事实卡数量、LLM 配置（不含密钥）。

## 5 分钟演示

```bash
# 1) 离线审查示例板（24V 工业 I/O，故意埋了 18 条问题）
node scripts/mhr.js review --project examples/demo-board --out examples/output

# 2) 实机审查：通过 lceda-pro 导出网表/BOM/PCB + DRC
node scripts/mhr.js review --project examples/demo-board --out examples/output-live --live

# 2b) .eprj2 单文件工程：离线解析 SQLite + base64/gzip JSONL
node scripts/mhr.js review --project <工程.eprj2> --constraints <constraints.json> --out <输出目录>

# 3) 生成 ECO（I2C 上拉 10k → 1.3k 是唯一可安全自动改的两条）
node scripts/mhr.js patch plan --project examples/demo-board \
  --review examples/output-live/findings.json --out examples/output-live/eco.json

# 4) 生成修订版并复验
node scripts/mhr.js patch apply --project examples/demo-board --eco examples/output-live/eco.json --yes

# 5) 对比修订版
node scripts/mhr.js verify --project examples/demo-board-revB \
  --baseline examples/output-live/findings.json --out examples/output-revB
```

实际输出（节选）：

```
  老法师审查 · demo-industrial-io
  评分 0/100   禁止投产：存在安全/失效底线问题
  发现: 禁止投产 2 · 重大风险 5 · 需整改 10 · 建议优化 1
  规则: 29 条执行，6 项资料缺口
  实机: 嘉立创EDA CLI 4.1.60.198f38ab（已实际导出网表/BOM/PCB）
  [禁止投产] U1 输入电压 超过绝对最大额定值
  [禁止投产] C1 电容耐压超限
```

补丁结果（节选）：

```json
{
  "revision": { "dir": ".../demo-board-revB", "name": "demo-board-revB" },
  "applied": [
    { "kind": "set_value", "ref": "R4", "value": "1.3k" },
    { "kind": "set_value", "ref": "R5", "value": "1.3k" }
  ],
  "verify": { "ok": true, "mismatches": [] }
}
```

修订版复审：18 → 16 条，R4/R5 的 I2C 上拉两项关闭，原工程未被改动。

真实 `.eprj2` 工程（工创赛，双板 STM32F407 + CAN）的解析与审查记录：
[`docs/eprj2-review-gongchuangsai.md`](docs/eprj2-review-gongchuangsai.md)，
报告在 [`examples/gongchuangsai-review/report.html`](examples/gongchuangsai-review/report.html)。

## 多模型 / 多 Agent 接入

### 1) 作为 Agent Skill（Claude Code、Codex、Cursor 等）

把整个目录放进技能的 skills 目录（或软链），入口是 `SKILL.md`。  
技能只依赖 `node` 与 EDA CLI，不绑定任何模型厂商。

### 2) 任意 OpenAI 兼容接口（DeepSeek / Qwen / Moonshot / vLLM / Ollama / LM Studio）

```bash
export MHR_LLM_PROVIDER=openai
export MHR_LLM_BASE_URL=https://api.deepseek.com/v1
export MHR_LLM_MODEL=deepseek-chat
export MHR_LLM_API_KEY=sk-...
node scripts/mhr.js review --project <dir> --live --semantic
```

本地 Ollama：

```bash
export MHR_LLM_PROVIDER=openai
export MHR_LLM_BASE_URL=http://localhost:11434/v1
export MHR_LLM_MODEL=qwen2.5:14b
export MHR_LLM_API_KEY=ollama
```

### 3) Anthropic

```bash
export MHR_LLM_PROVIDER=anthropic
export MHR_LLM_MODEL=claude-3-5-sonnet-latest
export MHR_LLM_API_KEY=sk-ant-...
```

### 4) 任意命令行模型（claude / codex / ollama run / 自研脚本）

```bash
export MHR_LLM_PROVIDER=cli
export MHR_LLM_CMD="ollama run qwen2.5:14b"
node scripts/mhr.js review --project <dir> --semantic
```

### 5) MCP（Claude Desktop / Cursor / 自研 Agent）

```json
{
  "mcpServers": {
    "master-hw-review": {
      "command": "node",
      "args": ["D:/path/to/master-hw-review/scripts/mcp-server.js"]
    }
  }
}
```

工具：`review_project` / `get_findings` / `plan_patch` / `apply_patch` / `verify_revision` / `validate_factcards`。

四种接入方式的完整配置（Claude Code / Codex / Cursor / Dify / n8n / 本地 Ollama）见 [`docs/multi-agent.md`](docs/multi-agent.md)。

## 架构

```
.eprj3 ──┐
         ├─► eprj3.js（离线几何/网表/PCB 解析）
lceda-pro┘        │
   │              ▼
   ├─► bridge.js ─► model.js（统一器件/网络/电源树模型）
   │                   │
   │                   ├─► facts.js（事实卡 + 引用分级）
   │                   ├─► rules/*（29 条确定性规则）
   │                   └─► semantic.js（可选 LLM，引用校验）
   │                           │
   │                           ▼
   │                     report.js（MD/HTML/JSON）
   │
   └─► patch.js ─► eprj3-edit.js（修订版写值）
                     │
                     └─► bridge.js（重新打开 + 逐位号复验 + DRC）
```

关键设计：

- **规则只读统一模型**，不直接读文件/CLI，保证离线/实机同一套逻辑。
- **事实卡是唯一数值来源**，没有卡就报缺口，不靠模型记忆。
- **补丁默认生成修订版**，原工程不动；修订版用唯一工程名，避免 4.1.60 的工程缓存。
- **复验以器件状态为准**，BOM 只作证据（相同器件会被分组）。

## 限制（请先读）

- 不替代客户端 ERC/DRC；本技能是第二道、第三道门。
- 热模型是 RθJA + IPC-2221，不是 CFD；关键热点要实测壳温。
- 爬电/间隙为焊盘边缘近似，安规认证前按最终 Gerber 与 IEC 60664-1/GB 4943.1 复核。
- 4.1.60 的文档 API `modify` 只改渲染态，`save()` 返回 false；本技能用“修订版 + 重新打开”落盘与复验，不伪造保存成功。
- 语义审查是候选发现，标注“需工程师复核”，不是数据手册结论。

## 测试

```bash
npm test
# 11 tests: 工程解析、事实卡校验、9 类规则命中、补丁计划、报告渲染、工程记数解析、.eprj2 设备描述
```

## 参考手册

- [老法师手册](references/veteran-playbook.md)
- [降额矩阵](references/derating.md)
- [PCB Layout 经验规则（含 3W/20H/五五准则）](references/pcb-layout.md)
- [公式与单位](references/formulas.md)
- [事实卡规范](references/fact-card-schema.md)

真实执行证据（netlist/BOM/PCB 导出、补丁前后对比、DRC 返回）见：

- `examples/output-live/evidence/`
- `examples/demo-board-revB/.mhr/last-patch.json`
- `docs/evidence.md`

## License

MIT
