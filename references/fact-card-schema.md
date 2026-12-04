# 器件事实卡（Fact Card）规范

事实卡是**唯一允许进入硬限值计算的数值来源**。没有卡，规则只能报“资料不足”。

## 1. 文件与匹配

- 一个 JSON 文件一张卡，或一个数组多张卡；放在 `assets/factcards/` 或 `<工程>/.mhr/facts/`。
- 匹配顺序：`mpn` → `id` → `aliases[]` → 位号值/型号/器件名的包含匹配。
- 示例：`AMS1117-5.0` 卡可匹配值 `AMS1117-5.0`、`AMS1117-5.0/TR`、`AMS1117-5V`（别名）。

## 2. 完整字段

```json
{
  "id": "ams1117-5.0",
  "mpn": "AMS1117-5.0",
  "aliases": ["AMS1117-5", "AMS1117-5V"],
  "manufacturer": "AMS",
  "category": "ldo",
  "package": "SOT-223",
  "confidence": "reference",
  "source": [
    {
      "doc": "AMS1117 1A Low Dropout Regulator Datasheet",
      "rev": "1.3",
      "locator": "Absolute Maximum Ratings; Electrical Characteristics",
      "url": "https://...",
      "quote": "Input Voltage 18 V; Junction Temperature 125 °C"
    }
  ],
  "abs_max": { "vin": 18, "vout": 18, "tj": 125, "pd_w": 1.0 },
  "recommended": {
    "vin_min": 4.75, "vin_max": 15, "vout": 5.0, "iout_max": 1.0,
    "dropout_v": 1.3, "iq_a": 0.005
  },
  "thermal": { "rth_ja_cw": 60, "rth_jc_cw": 10, "tj_max_c": 125 },
  "electrical": {
    "cout_min_uf": 22, "cout_esr_min_ohm": 0.1, "cout_esr_max_ohm": 10,
    "psrr_db": 60
  },
  "derating": { "vin_ratio": 0.8, "iout_ratio": 0.8, "tj_margin_c": 15 },
  "sequencing": [
    { "pin": "VDDIO", "after": "VDD", "max_delay_ms": 10 }
  ],
  "notes": ["SOT-223 的 RθJA 依赖铜皮面积"]
}
```

### 按器件类别的最小字段

| 类别 | 必需字段（缺则规则跳过） |
| --- | --- |
| `ldo` | `abs_max.vin`、`thermal.tj_max_c`、`recommended.dropout_v`；可调加 `vref`、`vref_tol`、`fb_bias_a` |
| `buck`/`boost` | `abs_max.vin`、`recommended.vout`、`recommended.vref`、`thermal` |
| `mosfet` | `abs_max.vds`、`abs_max.vgs`、`electrical.rds_on_ohm`、`thermal.rth_ja_cw`、`thermal.tj_max_c`；SOA 可选 |
| `diode`/`schottky` | `abs_max.vr`、`abs_max.if`、`thermal.tj_max_c` |
| `tvs` | `electrical.standoff_v`、`electrical.clamp_v` |
| `optocoupler` | `electrical.ctr_min`、`electrical.ctr_degradation_per_year`、`electrical.vf_v` |
| `can`/`rs485` | `abs_max.vcc`、`recommended.vin_max`、`electrical.vih_v`/`vil_v` |
| `capacitor`（电解） | `electrical.rated_v`、`life.hours`、`life.temp_c`、`electrical.esr_ohm`、`ripple_current_a` |
| `connector` | `electrical.current_per_pin_a`、`electrical.voltage_v` |

## 3. 置信度规则（硬性）

| confidence | 含义 | 规则行为 |
| --- | --- | --- |
| `verified` | 有具体页码/章节 + 原文 `quote` | 可判违规/禁止投产 |
| `reference` | 有手册/系列出处，但未逐页核对 | 可出 finding，报告标注“需按正式手册复核”，严重度封顶 major |
| `draft` | LLM 提取未核对 | 只能出 `needs_data` |
| `unverified` | 来源不明 | 只能进资料缺口清单 |

`facts validate` 会检查：

- `verified` 必须有 `source[].quote`，否则 error；
- 任何卡缺 `source` 或 `locator/page` → warning；
- 数值字段为 `null` 等同于缺失，不会参与计算。

## 4. 从 PDF 提取

```bash
node scripts/mhr.js facts extract \
  --file <datasheet.pdf> \
  --mpn AMS1117-5.0 \
  --out assets/factcards/ams1117-5.0.json \
  --llm openai
```

- PDF 先经 `pdftotext -layout`；没有 poppler 时先转 txt。
- 提示词要求“只填原文明确出现的数值；没有填 null；quote 必须是原文；locator 写页码/章节”。
- 输出默认 `confidence: "draft"`，必须人工核对后改 `reference`/`verified`。
- 不要直接把 LLM 输出改成 `verified`：先对照 PDF 页码与原文。

## 5. 编写纪律

1. **一卡一型号**，不要把系列里不同耐压/封装的参数混在一张卡。
2. **单位写进字段名**（`_v`、`_a`、`_w`、`_cw`、`_ohm`、`_f`、`_c`），避免歧义。
3. **典型值不能当限值**：`abs_max` 只放绝对最大；典型值放 `electrical.*_typ`。
4. **热阻注明条件**：RθJA 与铜皮面积/风速强相关，写在 `notes`。
5. **寿命/老化参数标注为模型假设**，不要伪装成手册原值。
6. **同一器件多来源冲突**时，取更保守值并在 `notes` 说明。

## 6. 示例卡

仓库内置：

- `assets/factcards/ams1117-5.0.json`
- `assets/factcards/ams1117-adj.json`
- `assets/factcards/tja1050.json`
- `assets/factcards/pc817.json`
- `assets/factcards/smaj30a.json`
- `assets/factcards/electrolytic-100uf-25v.json`

它们用于演示流程，均标注 `reference`，**投产前必须按具体批次数据手册复核**。
