# 公式与单位

所有数值统一到 SI 基本单位（Ω、F、H、A、V、W、s、Hz）。长度在 PCB 用 mil，报告里换算 mm（1 mil = 0.0254 mm）。

## 1. 欧姆/功率

```
P = U² / R = I² × R
U = I × R
```

- `DER-002`：`P = U²/R`，`U` 取电阻两端最坏电压；70°C 以上额定功率线性降额：
  `P_rated(T) = P_rated × max(0, 1 − (T − 70)/55)`
- 分流/低阻电阻目标 ≤30% 额定；普通电阻 ≤50%。

## 2. 电容

```
C_eff = C_nom × k_bias(V/V_rated, dielectric)
```

`k_bias` 为分段线性经验曲线（X5R/X7R/Y5V/Z5U），见 `scripts/lib/rules/derating.js`。

电解电容寿命：

```
L = L0 × 2^((Tmax − Tcore)/10)
Tcore = Ta + I_ripple² × ESR × Rθ
```

## 3. LDO 热与压差

```
P = (Vin − Vout) × Iout + Vin × Iq
Tj = Ta + P × RθJA
Headroom = Vin,min − Vout
```

- `THM-001`：`Tj ≤ Tjmax − 15°C`；`Headroom ≥ Vdropout,max`。
- 固定输出 LDO 的 `Vout` 取手册标称；可调取反馈网络计算值。

## 4. 反馈分压最坏情况

```
Vout = Vref × (1 + Rtop/Rbot) + Iadj × Rtop
```

极值组合：`Vref ± vref_tol`、`Rtop ± tol`、`Rbot ± tol`、`Iadj = 0 ~ 2×Iadj,max`。  
分压电流：`Idiv = Vref / Rbot`，要求 `Idiv ≥ 10 × Iadj,max`。

## 5. MOS 热与 SOA

```
Rds(Tj) = Rds25 × (1 + α × (Tj − 25))
P_cond = I² × Rds(Tj)
P_sw ≈ 0.5 × VDS × I × (tr + tf) × f
Tj = Ta + (P_cond + P_sw) × RθJA
```

SOA：在对数时间轴对 `(t, I_max)` 点线性插值，浪涌峰值电流不得超过插值值。

## 6. 走线载流（IPC-2221）

```
A = (I / (k × ΔT^0.44))^(1/0.725)      [mil²]
W = A / (1.378 × copper_oz)             [mil]
```

- 外层 `k = 0.048`，内层 `k = 0.024`
- `ΔT` 单位 °C，长期建议 10°C
- 1 oz 铜厚 = 1.378 mil

过孔：约 `1 A / 0.3 mm 钻`（1 oz，ΔT 10°C），多点并联。

## 7. I2C 上拉

```
Rp,max = tr / (0.8473 × Cb)
Rp,min = (VDD,min − VOL,max) / IOL,max
```

标准上升时间：100 kHz → 1000 ns；400 kHz → 300 ns；1 MHz → 120 ns。  
`VOL,max = 0.4 V`，`IOL,max = 3 mA`（标准模式/快速模式）。

## 8. 复位 RC

```
τ = R × C
```

要求 τ 覆盖复位脚最小脉宽，并兼顾调试器驱动能力；经验折中 10k + 100nF（τ=1ms）。

## 9. 光耦 CTR 老化

```
CTR(t) = CTR0 × (1 − d)^t
Ic = CTR(t) × IF
VOL = max(0, VDD − Ic × RL)
```

要求 `VOL ≤ 0.3 × VDD`（接收端 VIL 经验值）。`d` 为年衰减率，默认 2%/年，必须在事实卡中标注为假设。

## 10. 爬电/间隙（近似）

```
d = √(max(0, Δx − (w1+w2)/2)² + max(0, Δy − (h1+h2)/2)²) × 0.0254   [mm]
```

`Δx/Δy` 为焊盘中心差，`w/h` 为焊盘尺寸（mil）。要求值见 `references/derating.md` 表，按污染度/涂覆/海拔修正。

## 11. 评分

```
score = max(0, 100 − Σ weight)
weight: veto=1000（直接 0 分）, critical=40, major=15, minor=5, info=0, needs_data=0
```

结论：

- 有 veto → 禁止投产
- ≥90 → 可进入下一阶段
- 75~89 → 有条件通过
- 55~74 → 不通过，整改后复评
- <55 → 推翻重来
