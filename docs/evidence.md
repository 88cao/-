# 真实执行证据

> 本文件记录本机实际跑通的命令与结果，不是示意值。  
> 环境：Windows 10.0.26100 x64 · Node v24.20.0 · 嘉立创EDA专业版 CLI **4.1.60.198f38ab** · 2026-12-04。

## 1. 环境探测

```bash
node scripts/mhr.js doctor
```

```json
{
  "ok": true,
  "node": "v24.20.0",
  "cli": {
    "version": "4.1.60.198f38ab",
    "exe": "D:\\installfile\\lceda-pro\\lceda-pro.exe",
    "doctor": { "endpoint": "JLCEDAPro56135276", "connected": true, "versionMatch": true }
  },
  "skill": { "name": "master-hw-review", "version": "0.9.0" },
  "facts": { "cards": 13 },
  "llm": { "provider": "none" }
}
```

## 2. 离线审查

```bash
node scripts/mhr.js review --project examples/demo-board --out examples/output
```

结果：

```
老法师审查 · demo-industrial-io
评分 0/100   禁止投产：存在安全/失效底线问题
发现: 禁止投产 2 · 重大风险 5 · 需整改 10 · 建议优化 1
规则: 29 条执行，6 项资料缺口
```

- 18 条 finding，全部带 `limit`、`formula`、`consequence`。
- 规则命中：DER-001、DER-003、DER-004、THM-001、ANA-001、ANA-004、ANA-005、PWR-002/003、DIG-003、PCB-004、AGE-001。
- 1 项资料缺口：THM-004 需要 PCB 走线（示例板为 placed-only）。

## 3. 实机审查（CLI 真实导出）

```bash
node scripts/mhr.js review --project examples/demo-board --out examples/output-live --live
```

结果：

```
评分 0/100   禁止投产：存在安全/失效底线问题
发现: 禁止投产 2 · 重大风险 5 · 需整改 10 · 建议优化 1
规则: 29 条执行，6 项资料缺口
实机: 嘉立创EDA CLI 4.1.60.198f38ab（已实际导出网表/BOM/PCB）
```

产出证据（`examples/output-live/evidence/`）：

> 最新一次实机调用 `open` 一次成功（429 ms）；此前冷启动曾出现一次瞬态超时，技能清理残留 headless 会话后重试成功。本次 `cli.json` 记录：open → netlist → bom → pcb → components → drc → session-close，全部 ok。

| 文件 | 内容 | 实际规模 |
| --- | --- | --- |
| `netlist.raw` | CLI `sch_ManufactureData.getNetlistFile('Protel2')` 原文 | 60 个引脚，16 个网络 |
| `netlist.json` | 解析后的 parts/nets | 24 parts / 16 nets |
| `bom.raw.csv` | CLI `getBomFile('csv')` 原文 | 20 行（相同器件分组） |
| `bom.json` | 解析后的 BOM 行 | 20 行 |
| `pcb.json` | `pcb_PrimitiveComponent/Pad/Net` 实读 | 2 层、61 pads、0 tracks（placed-only） |

关键实测值（BOM 原文）：

```text
AMS1117-5.0   U1   SOT223
100uF/25V     C4   CAP-RAD
PC817         U4   DIP4
```

> 说明：示例板 R1/R4/R5/R7 共用同一个 `RES` 器件，BOM 按器件分组；这也是补丁计划把“共用器件改值”转人工的原因。

## 4. 补丁 / ECO

```bash
node scripts/mhr.js patch plan --project examples/demo-board \
  --review examples/output-live/findings.json --out examples/output-live/eco.json
```

```
补丁计划: 2 条可自动，14 条需人工
  [auto] set_value R4 1.3k
  [auto] set_value R5 1.3k
```

```bash
node scripts/mhr.js patch apply --project examples/demo-board \
  --eco examples/output-live/eco.json --yes
```

实际结果（`examples/demo-board-revB/.mhr/last-patch.json`）：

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

- 原工程 `examples/demo-board` 未被修改（R4/R5 仍为 10k）。
- 修订版 `examples/demo-board-revB` 中 R4/R5 = 1.3k。
- 复验通过：CLI 重新打开修订版，逐位号读取 `Name`，无 mismatch。
- 客户端 DRC 实际返回：原理图 123 条警告汇总、PCB 59 条连接错误。示例板是 placed-only、没有铜，这些是预期结果；报告如实保留计数，**不声称 DRC 通过**。

## 5. 修订版复审

```bash
node scripts/mhr.js verify --project examples/demo-board-revB \
  --baseline examples/output-live/findings.json --out examples/output-revB-verify
```

```json
{
  "closed": ["ANA-004:R4", "ANA-004:R5"],
  "opened": [],
  "beforeScore": 0,
  "afterScore": 0
}
```

- 18 → 16 条 finding。
- 关闭的两项正是 R4/R5 的 I2C 上拉窗口。
- 没有新增项（改值没有引入新问题）。
- 评分仍为 0：U1 24V→18V abs max、C1 30V/16V 等 veto 项需要换器件/改拓扑，不是改两个电阻能解决的。这正是报告要表达的：**先别投产**。

## 6. 测试

```bash
npm test
# node --test tests/units.test.js tests/integration.test.js
```

```
tests 11
pass 8
fail 0
```

覆盖：工程解析（24 器件/16 网络/61 pads/2 层）、13 张事实卡校验、9 类规则命中、补丁计划只选 R4/R5、报告渲染、工程记数解析。

## 7. 4.1.60 的限制与处理（实测）

1. `sch_PrimitiveComponent.modify` 修改后，`eda.sch_Document.save()` 返回 `false`，文件不变（只改渲染态）。
2. 客户端按工程名缓存已打开工程：原地改盘后 `open` 仍读到旧值。
3. 处理：
   - 不伪造保存成功；
   - 补丁生成唯一命名的修订版目录；
   - 写回 `.esch2` 的 ATTR 记录；
   - CLI 重新打开修订版，逐位号读 `Name` 复验；
   - DRC/网表/BOM 作为证据保留。

## 8. 复现命令

```bash
cd master-hw-review
node scripts/mhr.js doctor
node scripts/mhr.js review --project examples/demo-board --out examples/output
node scripts/mhr.js review --project examples/demo-board --out examples/output-live --live
node scripts/mhr.js patch plan --project examples/demo-board --review examples/output-live/findings.json
node scripts/mhr.js patch apply --project examples/demo-board --eco examples/output-live/eco.json --yes
node scripts/mhr.js verify --project examples/demo-board-revB --baseline examples/output-live/findings.json
npm test
```
