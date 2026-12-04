'use strict';
// 数字/接口：电平兼容、配置脚、CAN 终端、USB-C CC。

const { parseValue, formatEng } = require('../units');

const RULES = [];

// ---------------------------------------------------------------------------
// DIG-001 跨电源域电平兼容
// ---------------------------------------------------------------------------
RULES.push({
  id: 'DIG-001',
  title: '跨电源域电平兼容',
  gate: 'schematic',
  category: 'digital',
  run(ctx) {
    for (const [net, n] of ctx.design.nets) {
      if (n.isPower || n.isGround) continue;
      const pins = n.pins.map((p) => ({ ...p, part: ctx.part(p.ref) })).filter((p) => p.part);
      const drivers = pins.filter((p) => /output/i.test(p.part.pinTypes[p.pin] || ''));
      const receivers = pins.filter((p) => /input/i.test(p.part.pinTypes[p.pin] || ''));
      if (!drivers.length || !receivers.length) continue;
      for (const d of drivers) {
        for (const r of receivers) {
          if (d.ref === r.ref) continue;
          const dv = domainVdd(ctx, d.part);
          const rv = domainVdd(ctx, r.part);
          if (dv == null || rv == null || Math.abs(dv - rv) < 0.2) continue;
          const dCard = ctx.facts.find(d.part);
          const rCard = ctx.facts.find(r.part);
          const voh = dCard?.electrical?.voh_v ?? (dv * 0.8);
          const vih = rCard?.electrical?.vih_v ?? (rv * 0.7);
          const absIn = ctx.limit(rCard, 'abs_max.vin_pin').value;
          const grade = [dCard?.confidence, rCard?.confidence].includes('verified') ? 'hard' : 'soft';

          if (voh < vih) {
            ctx.add(this, {
              title: `${d.ref}→${r.ref} 高电平 ${voh.toFixed(2)} V < ${r.ref} VIH ${vih.toFixed(2)} V`,
              severity: grade === 'hard' ? 'major' : 'major',
              location: { refs: [d.ref, r.ref], nets: [net] },
              observed: `驱动域 ${dv} V，接收域 ${rv} V`,
              limit: `VOH,min ${voh.toFixed(2)} V ≥ VIH,min ${vih.toFixed(2)} V`,
              margin: voh / vih,
              formula: 'VOH,min ≥ VIH,min；缺省 VOH=0.8·VDD，VIH=0.7·VDD',
              evidence: [ctx.citation(dCard, 'electrical.voh_v'), ctx.citation(rCard, 'electrical.vih_v')],
              judgment: '“3.3V 能驱动 5V”要分开看：5V TTL 的 VIH 可能是 2.0V（能），5V CMOS 的 VIH 是 3.5V（不能）。',
              consequence: '高电平识别不到、通信误码、间歇性不工作。',
              fixes: [{ kind: 'manual', action: '加电平转换/上拉到接收域，或选 VIH 更低的器件', auto: false }],
              verify: '按器件 VIH/VIL 极限与温度复算；最坏批次实测。'
            });
          }
          if (absIn != null && dv > absIn + 0.05) {
            ctx.add(this, {
              title: `${d.ref} 的 ${dv} V 电平直接进 ${r.ref}（绝对最大 ${absIn} V）`,
              severity: 'critical',
              location: { refs: [d.ref, r.ref], nets: [net] },
              observed: `驱动域 ${dv} V`,
              limit: `${r.ref} 引脚绝对最大 ${absIn} V`,
              margin: dv / absIn,
              formula: 'V_drive,max ≤ V_pin,abs_max',
              evidence: [ctx.citation(rCard, 'abs_max.vin_pin')],
              judgment: '非 5V 容忍的 3.3V 引脚接 5V，ESD 二极管先导通，电流走内部电源网；这是“能跑但会死”的典型。',
              consequence: '闩锁、IO 损坏、整机电流异常。',
              fixes: [{ kind: 'manual', action: '加电平转换/分压/串联限流，或换 5V 容忍器件', auto: false }],
              verify: '断电/上电顺序下测灌入电流；高温老化。'
            });
          }
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// DIG-002 配置/使能脚
// ---------------------------------------------------------------------------
RULES.push({
  id: 'DIG-002',
  title: '配置脚/使能脚电平',
  gate: 'schematic',
  category: 'digital',
  run(ctx) {
    const re = /(^|_)(BOOT0?|EN|ENABLE|CS|NCS|INT|ALERT|WAKE|STBY|STANDBY|MODE|ADDR|SEL)(_|$)/i;
    for (const [net, n] of ctx.design.nets) {
      if (!re.test(net) || n.isPower) continue;
      const pins = n.pins.map((p) => ({ ...p, part: ctx.part(p.ref) })).filter((p) => p.part);
      if (!pins.length) continue;
      const driven = pins.some((p) => /output|bidirectional/i.test(p.part.pinTypes[p.pin] || '')) ||
        (pins.some((p) => ['mcu', 'ic', 'can', 'rs485', 'opamp', 'buck', 'ldo'].includes(p.part.category)) &&
          !/(BOOT|MODE|ADDR)/i.test(net));
      if (driven) continue;
      const hasPull = pins.some((p) => p.part.category === 'resistor');
      const direct = pins.some((p) => {
        const r = ctx.rail(p.part.pins[p.pin]);
        return r && !r.ground;
      });
      if (hasPull || direct) continue;
      const powerPins = pins.filter((p) => !/passive/i.test(p.part.pinTypes[p.pin] || ''));
      if (!powerPins.length) continue;
      ctx.add(this, {
        title: `${net} 配置/使能脚没有确定电平`,
        severity: 'major',
        location: { refs: pins.map((p) => p.ref), nets: [net] },
        observed: '无上拉/下拉/驱动',
        limit: '配置脚必须有确定电平（电阻或驱动）',
        margin: 0,
        formula: '—',
        evidence: [{ doc: '器件配置脚说明', locator: 'strap pins', quote: '', confidence: 'reference' }],
        judgment: '配置脚悬空时，输入级处在亚稳态，读数随机；湿度/助焊剂残留会让它“时好时坏”。',
        consequence: '启动模式错误、地址冲突、使能抖动。',
        fixes: [{ kind: 'manual', action: '加 10k 上拉/下拉，按手册要求确定默认电平', auto: false }],
        verify: '断电测对地/对电源阻抗；上电测电平。'
      });
    }
  }
});

// ---------------------------------------------------------------------------
// DIG-003 CAN 终端
// ---------------------------------------------------------------------------
const STUB_LIMIT = [[125000, 1.0], [250000, 0.5], [500000, 0.3], [1000000, 0.15]];

RULES.push({
  id: 'DIG-003',
  title: 'CAN 终端与支线',
  gate: 'schematic',
  category: 'digital',
  run(ctx) {
    const ifaces = ctx.design.interfaces.filter((i) => i.type === 'can');
    if (!ifaces.length) {
      if ([...ctx.design.nets.keys()].some((n) => /^CAN[H_L]/i.test(n))) {
        ctx.skip(this, '检测到 CAN 网络但未声明接口', '在 constraints.interfaces 中补 type=can');
      }
      return;
    }
    for (const it of ifaces) {
      const h = it.nets?.h || it.nets?.high, l = it.nets?.l || it.nets?.low;
      if (!h || !l) { ctx.skip(this, 'CAN 接口缺少 H/L 网络', ''); continue; }
      if (!ctx.design.nets.has(h) || !ctx.design.nets.has(l)) {
        ctx.skip(this, `本板没有 CAN 网络 ${h}/${l}`, '接口定义属于其他板卡');
        continue;
      }
      const onBus = ctx.byCategory('resistor').filter((r) => {
        const nets = Object.values(r.pins);
        return nets.includes(h) || nets.includes(l);
      });
      const direct = onBus.filter((r) => {
        const nets = Object.values(r.pins);
        return nets.includes(h) && nets.includes(l);
      });
      // 分裂终端：一只电阻跨 H-MID，另一只跨 L-MID
      const splitPairs = [];
      for (const r of onBus) {
        if (direct.includes(r)) continue;
        const nets = Object.values(r.pins);
        if (!nets.includes(h) || nets.includes(l)) continue;
        const mid = nets.find((n) => n !== h && n !== l);
        const mate = onBus.find((q) => q !== r && !direct.includes(q) &&
          Object.values(q.pins).includes(l) && Object.values(q.pins).includes(mid));
        if (mate) splitPairs.push({ r, mate, mid });
      }
      const rs = [...new Set([...direct, ...splitPairs.flatMap((p) => [p.r, p.mate])])];
      let equiv = null;
      if (direct.length) {
        equiv = 1 / direct.reduce((s, r) => s + 1 / (r.parsed?.value || Infinity), 0);
      } else if (splitPairs.length) {
        equiv = splitPairs.reduce((s, p) => s + (p.r.parsed?.value || 0) + (p.mate.parsed?.value || 0), 0);
      }
      const terminations = it.terminations ?? (equiv != null && equiv < 90 ? 2 : 1);
      if (!rs.length) {
        ctx.add(this, {
          title: 'CAN 总线没有终端电阻',
          severity: 'critical',
          location: { nets: [h, l] },
          observed: 'CANH/CANL 之间未识别到电阻',
          limit: '总线两端各 120Ω（等效 60Ω）',
          margin: 0,
          formula: 'R_term = 120Ω || 120Ω = 60Ω',
          evidence: [{ doc: 'ISO 11898-2', locator: 'bus termination', quote: '', confidence: 'reference' }],
          judgment: 'CAN 没有终端，短距离实验室能通，一上现场就随机错误帧；这是最常见的“CAN 玄学”。',
          consequence: '错误帧、总线关闭、通信距离缩短。',
          fixes: [{ kind: 'manual', action: '在总线物理两端各加 120Ω（或 60Ω+60Ω 分裂终端）', auto: false }],
          verify: '断电测 CANH-CANL 电阻 ≈60Ω；示波器看差分波形振铃。'
        });
        continue;
      }
      if (equiv == null) { ctx.skip(this, 'CAN 终端拓扑无法识别', rs.map((r) => r.ref).join(',')); continue; }
      const want = terminations >= 2 ? 60 : 120;
      if (Math.abs(equiv - want) > (terminations >= 2 ? 12 : 24)) {
        ctx.add(this, {
          title: `CAN 终端等效 ${equiv.toFixed(0)}Ω，偏离 ${want}Ω`,
          severity: Math.abs(equiv - want) / want > 0.4 ? 'major' : 'minor',
          location: { refs: rs.map((r) => r.ref), nets: [h, l] },
          observed: `${rs.map((r) => `${r.ref}=${r.value}`).join(' + ')}`,
          limit: `等效 ${want}Ω（${terminations >= 2 ? '两端各 120Ω' : '单端 120Ω'}）`,
          margin: equiv / want,
          formula: `R_eq = ${equiv.toFixed(1)}Ω`,
          evidence: [{ doc: 'ISO 11898-2', locator: 'bus termination', quote: '', confidence: 'reference' }],
          judgment: '终端不是“随便放一个 120”：两端各一个才是 60，单端只有一个 120 会让反射和共模都变差。',
          consequence: '高速/长线误码，EMC 辐射变大。',
          fixes: [{ kind: 'manual', action: '按两端各 120Ω 配置；分裂终端用 2×60Ω + 4.7nF 到地', auto: false }],
          verify: '断电测阻值；CAN 分析仪看错误计数。'
        });
      }
      const bitrate = it.bitrate || 500000;
      const stub = it.stub_m;
      if (stub != null) {
        const lim = STUB_LIMIT.reduce((acc, [b, s]) => (bitrate <= b ? Math.min(acc, s) : acc), 5);
        if (stub > lim) {
          ctx.add(this, {
            title: `CAN 支线 ${stub} m 超过 ${(bitrate / 1000).toFixed(0)} kbps 建议 ${lim} m`,
            severity: 'minor',
            location: { nets: [h, l] },
            observed: `${stub} m`,
            limit: `≤ ${lim} m`,
            margin: stub / lim,
            formula: '支线长度按比特率经验表',
            evidence: [{ doc: 'CAN 布线经验', locator: 'stub length vs bitrate', quote: '', confidence: 'reference' }],
            judgment: '支线是 CAN 反射的来源；能短则短，节点多时用菊花链而不是星形。',
            consequence: '高速下误码、偶发总线关闭。',
            fixes: [{ kind: 'manual', action: '缩短支线/改菊花链，必要时降速', auto: false }],
            verify: '示波器看差分眼图与振铃。'
          });
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// DIG-004 USB-C CC
// ---------------------------------------------------------------------------
RULES.push({
  id: 'DIG-004',
  title: 'USB-C CC 配置',
  gate: 'schematic',
  category: 'digital',
  run(ctx) {
    const ifaces = ctx.design.interfaces.filter((i) => i.type === 'usb_c' || i.type === 'usbc');
    for (const it of ifaces) {
      const cc1 = it.nets?.cc1, cc2 = it.nets?.cc2;
      const role = it.role || 'sink';
      if (!cc1 || !cc2) { ctx.skip(this, 'USB-C 接口缺少 CC1/CC2', ''); continue; }
      for (const net of [cc1, cc2]) {
        const toGnd = ctx.resistorsBetween(net, 'GND');
        const toVbus = ctx.resistorsBetween(net, it.vbus || 'VBUS');
        if (role === 'sink') {
          const r = toGnd[0];
          if (!r) {
            ctx.add(this, {
              title: `${net} 缺少 5.1k 下拉（USB-C sink）`,
              severity: 'critical',
              location: { nets: [net] },
              observed: '未识别到 CC 下拉',
              limit: 'Sink 端 CC1/CC2 各 5.1kΩ ±20% 到 GND',
              margin: 0,
              formula: 'Rd = 5.1kΩ',
              evidence: [{ doc: 'USB Type-C Spec R2.0', locator: '4.5.1.2 Rd', quote: '', confidence: 'reference' }],
              judgment: 'USB-C 不是“换个座子就能取电”：没有 5.1k Rd，C-to-C 线缆根本不给电。',
              consequence: 'C-to-C 充电器不供电，只能用 A-to-C 线。',
              fixes: [{ kind: 'manual', action: 'CC1/CC2 各加 5.1kΩ 到 GND', auto: false }],
              verify: '用 C-to-C 线接 5V/9V 充电器，测 VBUS 与 CC 电压。'
            });
            continue;
          }
          const v = r.parsed?.value;
          if (Math.abs(v - 5100) / 5100 > 0.25) {
            ctx.add(this, {
              title: `${r.ref} CC 下拉 ${formatEng(v, 'Ω')} 不是 5.1k`,
              severity: 'major',
              location: { refs: [r.ref], nets: [net] },
              observed: formatEng(v, 'Ω'),
              limit: '5.1kΩ ±20%',
              margin: v / 5100,
              formula: 'Rd = 5.1kΩ',
              evidence: [{ doc: 'USB Type-C Spec R2.0', locator: '4.5.1.2 Rd', quote: '', confidence: 'reference' }],
              judgment: 'Rd 偏离会让源端误判电流档位，甚至拒绝供电。',
              consequence: '充电慢/不充电/兼容性差。',
              fixes: [{ kind: 'set_value', ref: r.ref, value: '5.1k', reason: 'USB-C sink 标准 Rd', auto: true }],
              verify: 'C-to-C 线接不同源端测试。'
            });
          }
        } else {
          const r = toVbus[0] || ctx.resistorsBetween(net, it.vdd || '3V3')[0];
          if (!r) {
            ctx.add(this, {
              title: `${net} 缺少 Rp 上拉（USB-C source）`,
              severity: 'critical',
              location: { nets: [net] },
              observed: '未识别到 CC 上拉',
              limit: 'Source 端 CC 需 Rp（默认 56k / 1.5A 22k / 3A 10k）',
              margin: 0,
              formula: 'Rp 见 USB-C 规范',
              evidence: [{ doc: 'USB Type-C Spec R2.0', locator: '4.5.1.2 Rp', quote: '', confidence: 'reference' }],
              judgment: '做 source 不配 Rp，sink 永远不知道能取多少电。',
              consequence: '无法对外供电/只能被识别为默认电流。',
              fixes: [{ kind: 'manual', action: '按目标电流加 Rp（56k/22k/10k）到 VBUS 或 3.3V', auto: false }],
              verify: '接 sink 设备测 CC 电压与 VBUS 电流。'
            });
          }
        }
      }
      const vbus = it.vbus || 'VBUS';
      const caps = ctx.capsOn(vbus);
      if (!caps.length && ctx.design.nets.has(vbus)) {
        ctx.add(this, {
          title: `${vbus} 缺少输入储能电容`,
          severity: 'minor',
          location: { nets: [vbus] },
          observed: '未识别到 VBUS 电容',
          limit: '≥ 1µF（建议 10µF + 100nF）',
          margin: 0,
          formula: 'C_VBUS ≥ 1µF',
          evidence: [{ doc: 'USB Type-C / 电源完整性经验', locator: 'VBUS decoupling', quote: '', confidence: 'reference' }],
          judgment: '热插拔时 VBUS 会跌，没电容会把后级 LDO/MCU 拉复位。',
          consequence: '插拔瞬间重启/复位。',
          fixes: [{ kind: 'manual', action: '加 10µF + 100nF 到 VBUS', auto: false }],
          verify: '热插拔 100 次，示波器看 VBUS 跌落与复位。'
        });
      }
    }
  }
});

// ---------------------------------------------------------------------------
function domainVdd(ctx, part) {
  const rails = Object.values(part.pins || {})
    .map((n) => ctx.rail(n))
    .filter((r) => r && !r.ground && r.nominal > 0)
    .map((r) => r.nominal);
  if (!rails.length) return null;
  // 选最常见/最低的电源域作为 IO 域（3.3V 器件通常有 3.3 与 1.8 两域）
  return rails.sort((a, b) => a - b)[0];
}

module.exports = RULES;
