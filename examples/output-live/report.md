# 硬件安全裕量审查报告 · demo-industrial-io

> 全阶段 · 2026-12-04 15:12:47 · 技能 v0.9.0 · 嘉立创EDA 4.1.60.198f38ab

## 结论：禁止投产：存在安全/失效底线问题

**体检评分 0/100** · 禁止投产 2 · 重大 5 · 需整改 10 · 建议 1

| 项目 | 值 |
| --- | --- |
| 器件 / 网络 | 24 / 16 |
| 板尺寸 / 层数 | 81.3 × 61.0 mm / 2 层 |
| 规则执行 / 跳过 | 29 / 6 |
| 规则跳过 / 待确认 | 6 / 0 |

> 本次审查通过嘉立创EDA CLI 实际导出网表/BOM/PCB 并执行 DRC，执行记录见 `evidence/`。
> 客户端 DRC：原理图 123 项；PCB 59 项。

## 先看这五条

- **[禁止投产] U1 输入电压 超过绝对最大额定值**  
  这不是“余量小”，是越过器件物理极限；来料批次、浪涌、热态都会让它先坏。
- **[禁止投产] C1 电容耐压超限**  
  耐压不是“标称多少就能用多少”。陶瓷电容在直流偏压下容值会塌，电解电容在高温下寿命按 10°C 减半。
- **[重大风险] NRST 复位网络没有上拉/驱动**  
  复位脚悬空是最典型的“实验室好、现场随机死机”：手一碰、静电一打就复位。
- **[重大风险] C4 电容耐压超限**  
  耐压不是“标称多少就能用多少”。陶瓷电容在直流偏压下容值会塌，电解电容在高温下寿命按 10°C 减半。
- **[重大风险] C4 电解电容寿命 21259 h < 目标 87600 h**  
  电解电容的寿命是设计出来的，不是买来的。芯温每降 10°C 寿命翻倍，这条比任何“品牌”都管用。

## 逐项发现

### [禁止投产] DER-001 · U1 输入电压 超过绝对最大额定值

- 位置：U1；网络 VIN_F
- 实测/计算：VIN_F 最坏 30.00 V
- 限值：18 V（输入电压）
- 裕量比：1.667
- 计算：30.00 V / 18 V = 167%（要求 ≤ 80%）
- 依据：AMS1117 1A Low Dropout Regulator Datasheet · 1.3 · Absolute Maximum Ratings; Electrical Characteristics —— “Input Voltage 18 V; Junction Temperature 125 °C; Dropout Voltage 1.3 V max @ 1 A”（reference）
- 老法师判断：这不是“余量小”，是越过器件物理极限；来料批次、浪涌、热态都会让它先坏。
- 现场后果：过压击穿/闩锁，通常表现为上电即坏或雷击/热插拔后批量失效。
- 修法：
  - 改用耐压 ≥ 38 V 的器件，或把 VIN_F 限制到 ≤ 14.4 V
- 验证：改型后重新导出网表，复核工作电压与器件降额曲线；做最坏工况上电/浪涌测试。

### [禁止投产] DER-003 · C1 电容耐压超限

- 位置：C1；网络 VIN_F / GND
- 实测/计算：最坏 30.00 V / 额定 16 V
- 限值：陶瓷电容建议 ≤ 80% 额定电压（C0G 可 100%，X5R/X7R 常用 50%）
- 裕量比：1.875
- 计算：30.00 / 16 = 188%；DC-bias 后有效容值约 2.2 µF（−78%）
- 依据：10uF/16V/X5R · rated voltage / DC bias curve（reference）
- 老法师判断：耐压不是“标称多少就能用多少”。陶瓷电容在直流偏压下容值会塌，电解电容在高温下寿命按 10°C 减半。
- 现场后果：介质击穿/短路，轻则烧保险，重则起弧。
- 修法：
  - 改用 ≥ 38 V 耐压、同一介质/封装的电容；高压网络优先 C0G/X7R
- 验证：按厂家 DC-bias 曲线复核有效容值； worst-case 纹波与环路实测。

### [重大风险] ANA-005 · NRST 复位网络没有上拉/驱动

- 位置：C6, J5；网络 NRST
- 实测/计算：C6.1, J5.1 均无上拉/驱动
- 限值：复位脚必须有确定电平（上拉、复位芯片或调试器驱动）
- 裕量比：0.000
- 计算：—
- 依据：MCU 数据手册复位脚说明 · NRST pin / internal pull-up（reference）
- 老法师判断：复位脚悬空是最典型的“实验室好、现场随机死机”：手一碰、静电一打就复位。
- 现场后果：随机复位、无法启动、EMC 测试失败。
- 修法：
  - 加 10k 上拉到 VDD，并按手册加 100nF 到地；必要时用复位芯片
- 验证：上电/掉电/ESD 打复位脚，示波器确认电平与脉宽。

### [重大风险] DER-003 · C4 电容耐压超限

- 位置：C4；网络 VIN_F / GND
- 实测/计算：最坏 30.00 V / 额定 25 V
- 限值：电解电容建议 ≤ 80% 额定电压；105°C 品还要按纹波/寿命曲线再降额
- 裕量比：1.200
- 计算：30.00 / 25 = 120%
- 依据：100uF/25V · rated voltage / endurance（reference）
- 老法师判断：耐压不是“标称多少就能用多少”。陶瓷电容在直流偏压下容值会塌，电解电容在高温下寿命按 10°C 减半。
- 现场后果：介质击穿/短路，轻则烧保险，重则起弧。
- 修法：
  - 改用 ≥ 38 V 耐压、同一介质/封装的电容；高压网络优先 C0G/X7R
- 验证：按厂家 DC-bias 曲线复核有效容值； worst-case 纹波与环路实测。

### [重大风险] DER-004 · C4 电解电容寿命 21259 h < 目标 87600 h

- 位置：C4；网络 VIN_F / GND
- 实测/计算：2000 h @ 105°C，实际芯温约 70.9°C
- 限值：目标寿命 87600 h（10 年）
- 裕量比：0.243
- 计算：L = L0 × 2^((Tmax − Tcore)/10) = 2000 × 2^((105 − 70.9)/10) = 21259 h
- 依据：Aluminum Electrolytic Capacitor General Datasheet · generic · Endurance; Ripple Current; ESR —— “Load life 2000 h at 105 °C; ripple current 300 mA rms; ESR 0.5 Ω”（reference）
- 老法师判断：电解电容的寿命是设计出来的，不是买来的。芯温每降 10°C 寿命翻倍，这条比任何“品牌”都管用。
- 现场后果：3~5 年后批量鼓包/容量衰减，表现为上电困难、纹波变大、随机重启。
- 修法：
  - 提高耐压/加大容量降低纹波；远离热源；改用固态电容或更高温度等级
- 验证：按实际纹波电流与热阻复算芯温；做 85°C/85%RH 加速寿命评估。

### [重大风险] PWR-003 · D1 钳位 48.4 V 高于 U1 绝对最大 18 V

- 位置：D1, U1；网络 VIN_F
- 实测/计算：浪涌时钳位 48.4 V
- 限值：U1 绝对最大 18 V
- 裕量比：2.689
- 计算：V_clamp < V_abs_max(downstream)
- 依据：SMAJ Series Transient Voltage Suppressor Datasheet · generic · Electrical Characteristics; Absolute Maximum Ratings —— “Stand-off Voltage 30 V; Breakdown Voltage 33.3–36.8 V; Clamping Voltage 48.4 V @ 8.3 A”（reference）
- 依据：AMS1117 1A Low Dropout Regulator Datasheet · 1.3 · Absolute Maximum Ratings; Electrical Characteristics —— “Input Voltage 18 V; Junction Temperature 125 °C; Dropout Voltage 1.3 V max @ 1 A”（reference）
- 老法师判断：TVS 不是“装上就安全”：钳位电压才是下游看到的电压，钳位高于耐压等于没保护。
- 现场后果：浪涌/静电时下游先死，TVS 完好。
- 修法：
  - 选更低钳位 TVS，或加两级保护/串联电阻
- 验证：8/20µs 浪涌下测下游端电压。

### [重大风险] THM-001 · U1 结温 225°C，距 Tjmax 仅 -100°C

- 位置：U1；网络 VIN_F / 5V
- 实测/计算：30.0 V → 5 V @ 0.50 A，Ta 70°C
- 限值：Tjmax 125°C，建议留 ≥ 15°C（计算值已远超模型范围，按热失控处理）
- 裕量比：-0.800
- 计算：P = (Vin−Vout)·Iout + Vin·Iq = 12.65 W；Tj = Ta + P·RθJA = 70 + 12.65×60 = 829°C
- 依据：AMS1117 1A Low Dropout Regulator Datasheet · 1.3 · Absolute Maximum Ratings; Electrical Characteristics —— “Input Voltage 18 V; Junction Temperature 125 °C; Dropout Voltage 1.3 V max @ 1 A”（reference）
- 依据：AMS1117 1A Low Dropout Regulator Datasheet · 1.3 · Absolute Maximum Ratings; Electrical Characteristics —— “Input Voltage 18 V; Junction Temperature 125 °C; Dropout Voltage 1.3 V max @ 1 A”（reference）
- 老法师判断：线性稳压的功耗是 (Vin−Vout)×I，不是“效率 60%”这种账面话。SOT-223 在无铜皮时 RθJA 可以到 100°C/W 以上。
- 现场后果：热保护/热关断、输出跌落；长期高温加速键合线疲劳。
- 修法：
  - 加大铜皮/过孔阵列、降低 Vin 或改开关电源；必要时加散热片
  - 把负载降到 ≤ 0.03 A 可满足 15°C 余量
- 验证：按实际铜皮面积修正 RθJA；满载高温老化时用热电偶/热像仪测壳温反推 Tj。

### [需整改] AGE-001 · U4 光耦 10 年后低电平 1.94 V（需 ≤ 1.02 V）

- 位置：U4, R6, R7；网络 LED_IN / INT
- 实测/计算：IF 0.4 mA，CTR 50%→41%，Ic 0.1 mA
- 限值：EOL VOL ≤ 1.02 V
- 裕量比：0.526
- 计算：CTR(t)=CTR0·(1−d)^t=50%·(1−0.02)^10=41%；VOL=max(0,VDD−CTR·IF·RL)
- 依据：PC817 Photocoupler Datasheet · generic · Absolute Maximum Ratings; Electro-optical Characteristics; CTR degradation —— “Collector-emitter voltage 35 V; Forward current 50 mA; CTR 50–600%; recommended IF 5 mA”（reference）
- 依据：PC817 Photocoupler Datasheet · generic · Absolute Maximum Ratings; Electro-optical Characteristics; CTR degradation —— “Collector-emitter voltage 35 V; Forward current 50 mA; CTR 50–600%; recommended IF 5 mA”（reference）
- 老法师判断：光耦的 CTR 会随 LED 老化持续下降，BOL 能通不代表 10 年后能通；工业产品必须按 EOL 算。
- 现场后果：使用 3~5 年后通信丢包/误动作，批量返修。
- 修法：
  - 把输入电流提高到 ≥ 0.6 mA（当前 0.4 mA），或减小输出上拉
- 验证：按 CTR 下限 + 老化曲线复算；85°C 加速老化 1000h 后测 CTR。

### [需整改] ANA-001 · U2 输出电压最坏情况 3.162~4.383 V（±16.4%）

- 位置：U2, R1, R2；网络 3V3 / ADJ
- 实测/计算：3.766 V 标称，最坏 3.162~4.383 V
- 限值：系统要求 3.2~3.4 V
- 裕量比：0.164
- 计算：Vout = Vref(1+Rtop/Rbot) + Ifb·Rtop；取 Vref±2.0%、R±1.0%、Ifb=0~100.0µA 的极值组合
- 依据：AMS1117 1A Low Dropout Regulator Datasheet · 1.3 · Absolute Maximum Ratings; Electrical Characteristics; Application Information —— “Reference Voltage 1.25 V; Adjust Pin Current 50 µA max; Input Voltage 18 V”（reference）
- 依据：AMS1117 1A Low Dropout Regulator Datasheet · 1.3 · Absolute Maximum Ratings; Electrical Characteristics; Application Information —— “Reference Voltage 1.25 V; Adjust Pin Current 50 µA max; Input Voltage 18 V”（reference）
- 老法师判断：分压电阻用 1% 不代表输出 1%：Vref 精度、FB 偏置电流、电阻温漂会叠加，最坏情况要按极值组合算。
- 现场后果：批量输出偏高/偏低，ADC 基准漂移、通信电平余量不足；极端批次无法通过测试。
- 修法：
  - 改用 0.1% 电阻、降低分压电阻阻值（提高分压电流）或选更高精度基准
- 验证：用极值法/蒙特卡洛复核；批量抽测输出分布。

### [需整改] ANA-001 · U2 分压电流 201.6 µA 不足 FB 偏置的 10 倍

- 位置：R1, R2；网络 ADJ
- 实测/计算：201.6 µA
- 限值：≥ 500 µA（Ifb=50.0 µA 的 10 倍）
- 裕量比：0.403
- 计算：I_div = Vref / Rbot = 1.25 / 6.2 kΩ = 201.6 µA
- 依据：AMS1117 1A Low Dropout Regulator Datasheet · 1.3 · Absolute Maximum Ratings; Electrical Characteristics; Application Information —— “Reference Voltage 1.25 V; Adjust Pin Current 50 µA max; Input Voltage 18 V”（reference）
- 老法师判断：分压电流太小，FB 脚的偏置电流和漏电会直接把输出抬高；低功耗设计最容易踩这个坑。
- 现场后果：空载输出偏高、轻载不稳、批次漂移。
- 修法：
  - 把 Rbot 降到使分压电流 ≥ 10×Ifb（注意静态功耗）
- 验证：按 Ifb 最大/最小与漏电复算；空载/满载输出实测。

### [需整改] ANA-004 · R4 I2C 上拉 10 kΩ 超出 400 kHz 窗口

- 位置：R4；网络 SCL / 3V3
- 实测/计算：10 kΩ（SCL）
- 限值：933 Ω ~ 1.77 kΩ
- 裕量比：5.649
- 计算：Rp,max = tr/(0.8473·Cb) = 300 ns/(0.8473×200 pF) = 1.77 kΩ；Rp,min = (VDD−VOL)/IOL = 933 Ω
- 依据：I2C-bus specification (NXP UM10204) · 7.1 Pull-up resistor sizing —— “Rp(max) = tr/(0.8473·Cb)”（reference）
- 老法师判断：上拉电阻是速度和功耗的折中：太大上升沿慢，太小灌电流大、Vol 抬高。400k 下 10k 很常见，但总线电容一大就不够。
- 现场后果：高速下误码/时钟拉伸异常；低电平 Vol 超限。
- 修法：
  - 把 R4 改为 1.285 kΩ（可自动补丁）
- 验证：按实测 Cb 重算；示波器测 tr/tf 与 Vol。

### [需整改] ANA-004 · R5 I2C 上拉 10 kΩ 超出 400 kHz 窗口

- 位置：R5；网络 SDA / 3V3
- 实测/计算：10 kΩ（SDA）
- 限值：933 Ω ~ 1.77 kΩ
- 裕量比：5.649
- 计算：Rp,max = tr/(0.8473·Cb) = 300 ns/(0.8473×200 pF) = 1.77 kΩ；Rp,min = (VDD−VOL)/IOL = 933 Ω
- 依据：I2C-bus specification (NXP UM10204) · 7.1 Pull-up resistor sizing —— “Rp(max) = tr/(0.8473·Cb)”（reference）
- 老法师判断：上拉电阻是速度和功耗的折中：太大上升沿慢，太小灌电流大、Vol 抬高。400k 下 10k 很常见，但总线电容一大就不够。
- 现场后果：高速下误码/时钟拉伸异常；低电平 Vol 超限。
- 修法：
  - 把 R5 改为 1.285 kΩ（可自动补丁）
- 验证：按实测 Cb 重算；示波器测 tr/tf 与 Vol。

### [需整改] DIG-003 · CAN 终端等效 60Ω，偏离 120Ω

- 位置：R3；网络 CANH / CANL
- 实测/计算：R3=60 1%
- 限值：等效 120Ω（单端 120Ω）
- 裕量比：0.500
- 计算：R_eq = 60.0Ω
- 依据：ISO 11898-2 · bus termination（reference）
- 老法师判断：终端不是“随便放一个 120”：两端各一个才是 60，单端只有一个 120 会让反射和共模都变差。
- 现场后果：高速/长线误码，EMC 辐射变大。
- 修法：
  - 按两端各 120Ω 配置；分裂终端用 2×60Ω + 4.7nF 到地
- 验证：断电测阻值；CAN 分析仪看错误计数。

### [需整改] PCB-004 · C2 距 U1 电源脚 11.7 mm，偏远

- 位置：C2, U1；网络 5V / VIN_F @ (1122, 1900)
- 实测/计算：11.7 mm（最近电容 C2）
- 限值：高频去耦 ≤ 5 mm；MCU 主去耦建议 ≤ 3 mm
- 裕量比：2.342
- 计算：焊盘边缘距离（mm）
- 依据：去耦布局经验 / 器件手册 · bypass capacitor placement（reference）
- 老法师判断：电容离得远，引线电感就把高频旁路变成“摆设”；10MHz 以上，1cm 的走线就是 10nH。
- 现场后果：高频噪声不过电容，EMC 辐射/抗扰度变差。
- 修法：
  - 把 100nF 移到电源脚 2~5mm 内，地端单独过孔
- 验证：近场探头/频谱看电源噪声；回流路径用仿真或目视。

### [需整改] PCB-004 · C3 距 U2 电源脚 11.2 mm，偏远

- 位置：C3, U2；网络 3V3 / 5V @ (1472, 900)
- 实测/计算：11.2 mm（最近电容 C3）
- 限值：高频去耦 ≤ 5 mm；MCU 主去耦建议 ≤ 3 mm
- 裕量比：2.234
- 计算：焊盘边缘距离（mm）
- 依据：去耦布局经验 / 器件手册 · bypass capacitor placement（reference）
- 老法师判断：电容离得远，引线电感就把高频旁路变成“摆设”；10MHz 以上，1cm 的走线就是 10nH。
- 现场后果：高频噪声不过电容，EMC 辐射/抗扰度变差。
- 修法：
  - 把 100nF 移到电源脚 2~5mm 内，地端单独过孔
- 验证：近场探头/频谱看电源噪声；回流路径用仿真或目视。

### [需整改] PCB-004 · C2 距 U3 电源脚 38.6 mm，偏远

- 位置：C2, U3；网络 5V @ (1122, 1900)
- 实测/计算：38.6 mm（最近电容 C2）
- 限值：高频去耦 ≤ 5 mm；MCU 主去耦建议 ≤ 3 mm
- 裕量比：7.719
- 计算：焊盘边缘距离（mm）
- 依据：去耦布局经验 / 器件手册 · bypass capacitor placement（reference）
- 老法师判断：电容离得远，引线电感就把高频旁路变成“摆设”；10MHz 以上，1cm 的走线就是 10nH。
- 现场后果：高频噪声不过电容，EMC 辐射/抗扰度变差。
- 修法：
  - 把 100nF 移到电源脚 2~5mm 内，地端单独过孔
- 验证：近场探头/频谱看电源噪声；回流路径用仿真或目视。

### [需整改] THM-001 · U2 结温 118°C，距 Tjmax 仅 7°C

- 位置：U2；网络 5V / 3V3
- 实测/计算：5.3 V → 3.3 V @ 0.40 A，Ta 70°C
- 限值：Tjmax 125°C，建议留 ≥ 15°C
- 裕量比：0.053
- 计算：P = (Vin−Vout)·Iout + Vin·Iq = 0.81 W；Tj = Ta + P·RθJA = 70 + 0.81×60 = 118°C
- 依据：AMS1117 1A Low Dropout Regulator Datasheet · 1.3 · Absolute Maximum Ratings; Electrical Characteristics; Application Information —— “Reference Voltage 1.25 V; Adjust Pin Current 50 µA max; Input Voltage 18 V”（reference）
- 依据：AMS1117 1A Low Dropout Regulator Datasheet · 1.3 · Absolute Maximum Ratings; Electrical Characteristics; Application Information —— “Reference Voltage 1.25 V; Adjust Pin Current 50 µA max; Input Voltage 18 V”（reference）
- 老法师判断：线性稳压的功耗是 (Vin−Vout)×I，不是“效率 60%”这种账面话。SOT-223 在无铜皮时 RθJA 可以到 100°C/W 以上。
- 现场后果：热保护/热关断、输出跌落；长期高温加速键合线疲劳。
- 修法：
  - 加大铜皮/过孔阵列、降低 Vin 或改开关电源；必要时加散热片
  - 把负载降到 ≤ 0.34 A 可满足 15°C 余量
- 验证：按实际铜皮面积修正 RθJA；满载高温老化时用热电偶/热像仪测壳温反推 Tj。

### [建议优化] DIG-003 · CAN 支线 0.2 m 超过 500 kbps 建议 0.15 m

- 位置：网络 CANH / CANL
- 实测/计算：0.2 m
- 限值：≤ 0.15 m
- 裕量比：1.333
- 计算：支线长度按比特率经验表
- 依据：CAN 布线经验 · stub length vs bitrate（reference）
- 老法师判断：支线是 CAN 反射的来源；能短则短，节点多时用菊花链而不是星形。
- 现场后果：高速下误码、偶发总线关闭。
- 修法：
  - 缩短支线/改菊花链，必要时降速
- 验证：示波器看差分眼图与振铃。

## 资料缺口（这些不是“没问题”，是“还不能下结论”）

### 没有 PCB 走线数据（1）
- 走线载流能力（IPC-2221）：需要 .epcb2 布局

### 没有走线数据（4）
- 并行走线 3W/10W 间距：需要 PCB 布局
- 相邻层走线平行（应正交）：需要 PCB 布局
- 锐角/直角走线：需要 PCB 布局
- 悬空/残桩走线：需要 PCB 布局

### 没有过孔数据（1）
- 过孔环宽与钻孔：需要 PCB 布局

## 评审范围与局限

- 本报告不替代客户端 ERC/DRC；数值规则与客户端规则是两道独立的门。
- 热计算使用数据手册 RθJA 与 IPC-2221 经验公式，未做 CFD；关键热设计仍需实测壳温。
- 电气间隙为焊盘边缘近似，未按最终阻焊/开槽/涂覆建模；安规认证前需按 Gerber 复核。
- 语义审查条目标注为“需工程师复核”，不构成数据手册结论。

---
生成：老法师 · master-hw-review v0.9.0 · 2026-12-04 15:12:47