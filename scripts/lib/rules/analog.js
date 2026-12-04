'use strict';
// 模拟与接口：反馈分压最坏情况、I2C 上拉、复位网络。

const { parseValue, formatEng } = require('../units');

const RULES = [];

// ---------------------------------------------------------------------------
// ANA-001 反馈分压最坏情况
// ---------------------------------------------------------------------------
RULES.push({
  id: 'ANA-001',
  title: '反馈分压最坏情况与偏置电流',
  gate: 'schematic',
  category: 'analog',
  run(ctx) {
    for (const u of [...ctx.byCategory('ldo', 'buck', 'boost', 'ic')]) {
      const card = ctx.facts.find(u);
      const vref = card?.recommended?.vref ?? card?.electrical?.vref;
      const fbPin = Object.entries(u.pinNames || {}).find(([, n]) => /^(FB|ADJ|VFB|FEEDBACK)$/i.test(String(n).trim()));
      if (!fbPin) continue;
      if (vref == null) { ctx.skip(this, `${u.ref} 缺少 Vref`, '需要数据手册反馈基准'); continue; }
      const fbNet = u.pins[fbPin[0]];
      let voutNet = pinNet(u, /^(VOUT|OUT|OUTPUT|VO)$/i) || outputNetByCard(u, ctx, card);
      if (!voutNet && ['buck', 'boost'].includes(u.category)) {
        // Buck/boost: the IC has no VOUT pin; follow SW -> inductor -> output rail.
        const swNet = pinNet(u, /^(SW|PH|SWITCH)$/i);
        const ind = swNet ? ctx.byCategory('inductor').find((l) => {
          const nets = Object.values(l.pins);
          return nets.includes(swNet) && nets.some((n) => ctx.rail(n) && !ctx.rail(n).ground);
        }) : null;
        if (ind) voutNet = Object.values(ind.pins).find((n) => n !== swNet && ctx.rail(n) && !ctx.rail(n).ground);
      }
      if (!fbNet || !voutNet) { ctx.skip(this, `${u.ref} 无法定位 VOUT/FB`, ''); continue; }

      const rTop = ctx.resistorsBetween(voutNet, fbNet)[0];
      const rBot = ctx.resistorsBetween(fbNet, groundNet(ctx))[0];
      if (!rTop || !rBot) { ctx.skip(this, `${u.ref} 反馈分压未识别`, `FB=${fbNet}`); continue; }
      const rt = { ok: Number.isFinite(rTop.parsed?.value), value: rTop.parsed?.value };
      const rb = { ok: Number.isFinite(rBot.parsed?.value), value: rBot.parsed?.value };
      if (!rt.ok || !rb.ok) { ctx.skip(this, `${u.ref} 分压电阻值无法解析`, `${rTop.ref}=${rTop.value}, ${rBot.ref}=${rBot.value}`); continue; }

      const tolT = rTop.parsed.tolerance ?? 0.01;
      const tolB = rBot.parsed.tolerance ?? 0.01;
      const vrefTol = card.recommended?.vref_tol ?? 0.02;
      const ifb = card.recommended?.fb_bias_a ?? card.electrical?.fb_bias_a ?? 1e-6;
      const vNom = vref * (1 + rt.value / rb.value) + ifb * rt.value;
      const combos = [];
      for (const vr of [vref * (1 - vrefTol), vref * (1 + vrefTol)]) {
        for (const a of [rt.value * (1 - tolT), rt.value * (1 + tolT)]) {
          for (const b of [rb.value * (1 - tolB), rb.value * (1 + tolB)]) {
            for (const i of [0, ifb * 2]) combos.push(vr * (1 + a / b) + i * a);
          }
        }
      }
      const vmin = Math.min(...combos), vmax = Math.max(...combos);
      const tol = Math.max(Math.abs(vmax - vNom), Math.abs(vNom - vmin)) / vNom;

      const railReq = ctx.design.rails.get(voutNet);
      let severity = null;
      let limitText = '';
      if (railReq && railReq.specified && railReq.min != null && railReq.max != null) {
        limitText = `系统要求 ${railReq.min}~${railReq.max} V`;
        if (vmin < railReq.min || vmax > railReq.max) severity = 'major';
      } else if (tol > 0.05) {
        limitText = '无系统容差要求，按 ±5% 工程经验判定';
        severity = 'minor';
      }
      if (!severity) continue;

      ctx.add(this, {
        title: `${u.ref} 输出电压最坏情况 ${vmin.toFixed(3)}~${vmax.toFixed(3)} V（±${(tol * 100).toFixed(1)}%）`,
        severity,
        location: { refs: [u.ref, rTop.ref, rBot.ref], nets: [voutNet, fbNet] },
        observed: `${vNom.toFixed(3)} V 标称，最坏 ${vmin.toFixed(3)}~${vmax.toFixed(3)} V`,
        limit: limitText,
        margin: tol,
        formula: `Vout = Vref(1+Rtop/Rbot) + Ifb·Rtop；取 Vref±${(vrefTol * 100).toFixed(1)}%、R±${(tolT * 100).toFixed(1)}%、Ifb=0~${(ifb * 2e6).toFixed(1)}µA 的极值组合`,
        evidence: [ctx.citation(card, 'recommended.vref'), ctx.citation(card, 'recommended.vref_tol')],
        judgment: '分压电阻用 1% 不代表输出 1%：Vref 精度、FB 偏置电流、电阻温漂会叠加，最坏情况要按极值组合算。',
        consequence: '批量输出偏高/偏低，ADC 基准漂移、通信电平余量不足；极端批次无法通过测试。',
        fixes: [
          { kind: 'manual', action: '改用 0.1% 电阻、降低分压电阻阻值（提高分压电流）或选更高精度基准', auto: false }
        ],
        verify: '用极值法/蒙特卡洛复核；批量抽测输出分布。'
      });

      const iDiv = vref / rb.value;
      if (iDiv < ifb * 10) {
        ctx.add(this, {
          title: `${u.ref} 分压电流 ${(iDiv * 1e6).toFixed(1)} µA 不足 FB 偏置的 10 倍`,
          severity: 'major',
          location: { refs: [rTop.ref, rBot.ref], nets: [fbNet] },
          observed: `${(iDiv * 1e6).toFixed(1)} µA`,
          limit: `≥ ${(ifb * 10 * 1e6).toFixed(0)} µA（Ifb=${(ifb * 1e6).toFixed(1)} µA 的 10 倍）`,
          margin: iDiv / (ifb * 10),
          formula: `I_div = Vref / Rbot = ${vref} / ${formatEng(rb.value, 'Ω')} = ${(iDiv * 1e6).toFixed(1)} µA`,
          evidence: [ctx.citation(card, 'recommended.fb_bias_a')],
          judgment: '分压电流太小，FB 脚的偏置电流和漏电会直接把输出抬高；低功耗设计最容易踩这个坑。',
          consequence: '空载输出偏高、轻载不稳、批次漂移。',
          fixes: [{ kind: 'manual', action: '把 Rbot 降到使分压电流 ≥ 10×Ifb（注意静态功耗）', auto: false }],
          verify: '按 Ifb 最大/最小与漏电复算；空载/满载输出实测。'
        });
      }
    }
  }
});

// ---------------------------------------------------------------------------
// ANA-004 I2C 上拉
// ---------------------------------------------------------------------------
const I2C_TR = { 100000: 1000e-9, 400000: 300e-9, 1000000: 120e-9 };

RULES.push({
  id: 'ANA-004',
  title: 'I2C 上拉电阻窗口',
  gate: 'schematic',
  category: 'analog',
  run(ctx) {
    const ifaces = ctx.design.interfaces.filter((i) => i.type === 'i2c');
    if (!ifaces.length) {
      // 从网络名推断
      const scl = [...ctx.design.nets.keys()].find((n) => /(^|_)SCL$/i.test(n));
      const sda = [...ctx.design.nets.keys()].find((n) => /(^|_)SDA$/i.test(n));
      if (!scl || !sda) return;
      const vdd = guessVdd(ctx, scl, sda);
      if (!vdd) { ctx.skip(this, 'I2C 网络缺少上拉电源', `${scl}/${sda}`); return; }
      ifaces.push({ type: 'i2c', nets: { scl, sda }, vdd, speed_hz: 100000, bus_cap_pf: 100, inferred: true });
    }
    for (const it of ifaces) {
      const scl = it.nets?.scl, sda = it.nets?.sda;
      const vdd = it.vdd || guessVdd(ctx, scl, sda);
      if (!scl || !sda || !vdd) { ctx.skip(this, 'I2C 接口定义不完整', JSON.stringify(it)); continue; }
      if (!ctx.design.nets.has(scl) || !ctx.design.nets.has(sda)) {
        ctx.skip(this, `本板没有 I2C 网络 ${scl}/${sda}`, '接口定义属于其他板卡');
        continue;
      }
      const speed = it.speed_hz || 100000;
      const tr = it.tr_ns ? it.tr_ns * 1e-9 : (I2C_TR[speed] || 300e-9);
      const cb = (it.bus_cap_pf || 100) * 1e-12;
      const vol = it.vol_v ?? 0.4;
      const iol = it.iol_a ?? 0.003;
      const vddMin = ctx.vmin(vdd) ?? 3.0;
      const rpMax = tr / (0.8473 * cb);
      const rpMin = (vddMin - vol) / iol;

      if (it.inferred) ctx.assume(`I2C 总线电容按 ${(cb * 1e12).toFixed(0)} pF、速率 ${speed / 1000} kHz 估算；实际以 PCB 与器件输入电容为准`);

      for (const [name, net] of [['SCL', scl], ['SDA', sda]]) {
        let pullups = (it.pullups || [])
          .map((r) => ctx.part(r))
          .filter((r) => r && Object.values(r.pins).includes(net));
        if (!pullups.length) pullups = ctx.resistorsBetween(net, vdd);
        if (!pullups.length) {
          ctx.add(this, {
            title: `${name} 没有上拉到 ${vdd} 的电阻`,
            severity: 'major',
            location: { refs: [], nets: [net, vdd] },
            observed: '未识别到上拉电阻',
            limit: `需要 ${formatEng(rpMin, 'Ω')} ~ ${formatEng(rpMax, 'Ω')} 的上拉`,
            margin: 0,
            formula: 'I²C 开漏总线必须 external pull-up',
            evidence: [{ doc: 'I2C-bus specification (NXP UM10204)', locator: '7.1 Pull-up resistor sizing', quote: 'Rp(max) = tr/(0.8473·Cb)', confidence: 'reference' }],
            judgment: 'I2C 不是“接上就能通”：没有上拉，开漏永远拉不高；上拉太大，上升沿过慢，400k 下直接误码。',
            consequence: '总线锁死、ACK 丢失、低温/长线时随机不通。',
            fixes: [{ kind: 'manual', action: `在 ${net} 与 ${vdd} 之间加上拉电阻（先按 ${formatEng(Math.min(4.7e3, rpMax), 'Ω')} 取值）`, auto: false }],
            verify: '示波器看 SCL/SDA 上升时间与电平；最坏 Cb 下留 30% 余量。'
          });
          continue;
        }
        for (const r of pullups) {
          const v = { ok: Number.isFinite(r.parsed?.value), value: r.parsed?.value };
          if (!v.ok) continue;
          const ratioMax = v.value / rpMax, ratioMin = v.value / rpMin;
          if (v.value <= rpMax && v.value >= rpMin) continue;
          const severity = v.value > rpMax * 1.5 || v.value < rpMin * 0.7 ? 'major' : 'minor';
          ctx.add(this, {
            title: `${r.ref} I2C 上拉 ${formatEng(v.value, 'Ω')} 超出 ${(speed / 1000).toFixed(0)} kHz 窗口`,
            severity,
            location: { refs: [r.ref], nets: [net, vdd] },
            observed: `${formatEng(v.value, 'Ω')}（${name}）`,
            limit: `${formatEng(rpMin, 'Ω')} ~ ${formatEng(rpMax, 'Ω')}`,
            margin: v.value > rpMax ? ratioMax : ratioMin,
            formula: `Rp,max = tr/(0.8473·Cb) = ${(tr * 1e9).toFixed(0)} ns/(0.8473×${(cb * 1e12).toFixed(0)} pF) = ${formatEng(rpMax, 'Ω')}；Rp,min = (VDD−VOL)/IOL = ${formatEng(rpMin, 'Ω')}`,
            evidence: [{ doc: 'I2C-bus specification (NXP UM10204)', locator: '7.1 Pull-up resistor sizing', quote: 'Rp(max) = tr/(0.8473·Cb)', confidence: 'reference' }],
            judgment: '上拉电阻是速度和功耗的折中：太大上升沿慢，太小灌电流大、Vol 抬高。400k 下 10k 很常见，但总线电容一大就不够。',
            consequence: '高速下误码/时钟拉伸异常；低电平 Vol 超限。',
            fixes: [{ kind: 'set_value', ref: r.ref, value: formatEng(clampValue(Math.sqrt(rpMin * rpMax), rpMin, rpMax), 'Ω'), reason: '取几何中心附近的标准值', auto: true }],
            verify: '按实测 Cb 重算；示波器测 tr/tf 与 Vol。'
          });
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// ANA-005 复位网络
// ---------------------------------------------------------------------------
RULES.push({
  id: 'ANA-005',
  title: '复位/看门狗网络',
  gate: 'schematic',
  category: 'analog',
  run(ctx) {
    for (const [net, n] of ctx.design.nets) {
      if (!/(^|_)(NRST|NRESET|RESET|RESET_N|RST_N)(_|$)/i.test(net)) continue;
      const pins = n.pins.map((p) => ctx.part(p.ref)).filter(Boolean);
      if (!pins.length) continue;
      const hasOutput = n.pins.some((p) => /output/i.test(ctx.part(p.ref)?.pinTypes[p.pin] || ''));
      const cap = ctx.byCategory('capacitor').find((c) => Object.values(c.pins).includes(net) && isGroundNet(ctx, otherNet(c, net)));
      const pull = ctx.byCategory('resistor').find((r) => {
        const nets = Object.values(r.pins);
        return nets.includes(net) && nets.some((x) => ctx.rail(x) && !ctx.rail(x).ground);
      });
      const supervisor = pins.some((p) => /supervisor|watchdog|reset/i.test(`${p.mpn} ${p.value} ${p.comment}`));

      if (!hasOutput && !pull && !supervisor) {
        ctx.add(this, {
          title: `${net} 复位网络没有上拉/驱动`,
          severity: 'critical',
          location: { refs: pins.map((p) => p.ref), nets: [net] },
          observed: `${n.pins.map((p) => `${p.ref}.${p.pin}`).join(', ')} 均无上拉/驱动`,
          limit: '复位脚必须有确定电平（上拉、复位芯片或调试器驱动）',
          margin: 0,
          formula: '—',
          evidence: [{ doc: 'MCU 数据手册复位脚说明', locator: 'NRST pin / internal pull-up', quote: '', confidence: 'reference' }],
          judgment: '复位脚悬空是最典型的“实验室好、现场随机死机”：手一碰、静电一打就复位。',
          consequence: '随机复位、无法启动、EMC 测试失败。',
          fixes: [{ kind: 'manual', action: '加 10k 上拉到 VDD，并按手册加 100nF 到地；必要时用复位芯片', auto: false }],
          verify: '上电/掉电/ESD 打复位脚，示波器确认电平与脉宽。'
        });
        continue;
      }
      if (cap && pull) {
        const c = { ok: Number.isFinite(cap.parsed?.value), value: cap.parsed?.value };
        const r = { ok: Number.isFinite(pull.parsed?.value), value: pull.parsed?.value };
        if (c.ok && r.ok) {
          const tau = r.value * c.value;
          const minPulse = ctx.facts.find(pins[0])?.recommended?.reset_pulse_ns;
          if (tau < 1e-6) {
            ctx.add(this, {
              title: `${net} RC 复位时间常数 ${(tau * 1e6).toFixed(1)} µs 偏短`,
              severity: 'minor',
              location: { refs: [cap.ref, pull.ref], nets: [net] },
              observed: `τ = ${formatEng(tau, 's')}`,
              limit: minPulse ? `手册要求 ≥ ${(minPulse / 1000).toFixed(1)} µs` : '经验值 ≥ 1 µs（去抖/滤波）',
              margin: tau / 1e-6,
              formula: `τ = R×C = ${formatEng(r.value, 'Ω')} × ${formatEng(c.value, 'F')} = ${formatEng(tau, 's')}`,
              evidence: [{ doc: '复位脚 RC 经验', locator: 'NRST noise filter', quote: '', confidence: 'reference' }],
              judgment: '复位脚电容太小滤不掉按键/ESD 毛刺，太大又会影响调试器下载。',
              consequence: '按键抖动导致多次复位；下载器连接不稳定。',
              fixes: [{ kind: 'manual', action: '按 10k + 100nF（τ=1ms）折中；确认调试器驱动能力', auto: false }],
              verify: '示波器测复位脚毛刺与脉宽；下载/复位各 100 次。'
            });
          }
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
function clampValue(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function isGroundNet(ctx, net) { const r = ctx.rail(net); return !!r && (r.ground || r.nominal === 0); }
function otherNet(part, net) { return Object.values(part.pins).find((x) => x !== net); }
function pinNet(part, re) {
  for (const [pin, name] of Object.entries(part.pinNames || {})) {
    if (re.test(String(name || '').trim())) return part.pins[pin];
  }
  return null;
}
function groundNet(ctx) {
  for (const [name, n] of ctx.design.nets) if (n.isGround) return name;
  return 'GND';
}
function outputNetByCard(part, ctx, card) {
  const vout = card?.recommended?.vout;
  if (vout == null) return null;
  let best = null, bestErr = Infinity;
  for (const n of Object.values(part.pins)) {
    const r = ctx.rail(n);
    if (!r || r.ground) continue;
    const err = Math.abs((r.nominal || 0) - vout);
    if (err < bestErr) { bestErr = err; best = n; }
  }
  return bestErr < vout * 0.2 ? best : null;
}
function guessVdd(ctx, ...nets) {
  for (const net of nets) {
    const pins = ctx.netPins(net);
    for (const p of pins) {
      const part = ctx.part(p.ref);
      for (const n of Object.values(part?.pins || {})) {
        const r = ctx.rail(n);
        if (r && !r.ground && r.nominal >= 1.8 && r.nominal <= 5.5) return n;
      }
    }
  }
  return null;
}

module.exports = RULES;
