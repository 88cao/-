'use strict';
// 电源链：时序、保险丝、TVS/反接保护。

const { parseValue, formatEng } = require('../units');

const RULES = [];

// ---------------------------------------------------------------------------
// PWR-001 电源时序
// ---------------------------------------------------------------------------
RULES.push({
  id: 'PWR-001',
  title: '电源上电时序',
  gate: 'schematic',
  category: 'power',
  run(ctx) {
    const turnOn = new Map();
    for (const r of ctx.constraints.rails || []) {
      if (r.turn_on_ms != null) turnOn.set(r.net, Number(r.turn_on_ms));
    }
    const seqs = ctx.constraints.power_sequencing || [];
    for (const s of seqs) {
      if (s.rail && s.after) {
        const tr = turnOn.get(s.rail), ta = turnOn.get(s.after);
        if (tr == null || ta == null) {
          ctx.skip(this, `时序 ${s.rail} after ${s.after} 缺少上电时间`, '在 rails[].turn_on_ms 声明');
          continue;
        }
        if (tr < ta) {
          ctx.add(this, {
            title: `${s.rail} 早于 ${s.after} 上电，违反声明时序`,
            severity: s.severity === 'critical' ? 'critical' : 'major',
            location: { nets: [s.rail, s.after] },
            observed: `${s.rail} @ ${tr} ms，${s.after} @ ${ta} ms`,
            limit: s.max_delay_ms != null ? `${s.rail} 应在 ${s.after} 之后 ${s.max_delay_ms} ms 内` : '按声明顺序',
            margin: (tr - ta) / Math.max(1, ta),
            formula: 'turn_on(rail) − turn_on(after)',
            evidence: [{ doc: 'constraints.power_sequencing', locator: 'project constraints', quote: JSON.stringify(s), confidence: 'reference' }],
            judgment: '时序错不是“功能不对”，是闩锁/倒灌：后上电的器件通过 IO 给先上电的轨灌电，电流走 body diode。',
            consequence: '上电偶发死机、IO 锁死、长期闩锁损伤。',
            fixes: [{ kind: 'manual', action: '调整使能分压/RC、加 PGOOD 级联或改 PMIC 时序', auto: false }],
            verify: '双通道示波器同时抓两条轨的上电曲线与使能信号。'
          });
        }
      }
    }

    // 器件手册要求的时序
    for (const part of ctx.parts()) {
      const card = ctx.facts.find(part);
      const req = card?.sequencing;
      if (!Array.isArray(req) || !req.length) continue;
      const anyTiming = req.some((x) => x.after && turnOn.has(x.after));
      if (!anyTiming) {
        ctx.skip(this, `${part.ref} 有手册时序要求但项目未声明上电时间`, req.map((x) => `${x.pin} after ${x.after}`).join('; '));
        continue;
      }
      for (const r of req) {
        if (!r.after) continue;
        const tr = turnOn.get(r.rail || r.pin), ta = turnOn.get(r.after);
        if (tr == null || ta == null) continue;
        const delay = tr - ta;
        if (delay < 0) {
          ctx.add(this, {
            title: `${part.ref} ${r.pin} 早于 ${r.after} 上电`,
            severity: 'critical',
            location: { refs: [part.ref], nets: [r.rail || r.pin, r.after] },
            observed: `${delay.toFixed(1)} ms（负值=提前）`,
            limit: `手册要求 ${r.pin} 在 ${r.after} 之后${r.max_delay_ms ? ` ≤ ${r.max_delay_ms} ms` : ''}`,
            margin: delay,
            formula: 't(turn_on) − t(after)',
            evidence: [ctx.citation(card, 'sequencing')],
            judgment: '跨电源域上电顺序错了，ESD 二极管会把电流灌进没上电的域，轻则锁死重则烧片。',
            consequence: '上电闩锁、IO 异常、批量返修。',
            fixes: [{ kind: 'manual', action: '按手册时序加使能控制/RC 延迟，或换支持任意时序的器件', auto: false }],
            verify: '上电/掉电重复 100 次，监控各轨与复位。'
          });
        } else if (r.max_delay_ms != null && delay > r.max_delay_ms) {
          ctx.add(this, {
            title: `${part.ref} ${r.pin} 相对 ${r.after} 延迟 ${delay.toFixed(1)} ms 超限`,
            severity: 'major',
            location: { refs: [part.ref], nets: [r.rail || r.pin, r.after] },
            observed: `${delay.toFixed(1)} ms`,
            limit: `≤ ${r.max_delay_ms} ms`,
            margin: delay / r.max_delay_ms,
            formula: 't(turn_on) − t(after)',
            evidence: [ctx.citation(card, 'sequencing')],
            judgment: '时序窗口上限同样重要：太晚上电，接口另一侧已经驱动，会出现倒灌/总线冲突。',
            consequence: '接口初始化失败、总线争用。',
            fixes: [{ kind: 'manual', action: '减小使能 RC 或改由 PGOOD 直接使能', auto: false }],
            verify: '按最坏 RC 容差复算，实测上电波形。'
          });
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// PWR-002 保险丝/输入额定
// ---------------------------------------------------------------------------
RULES.push({
  id: 'PWR-002',
  title: '保险丝与输入额定',
  gate: 'schematic',
  category: 'power',
  run(ctx) {
    const fuses = ctx.byCategory('fuse');
    const vinRails = [...ctx.design.rails.values()].filter((r) => !r.ground && r.nominal >= 5);
    if (!vinRails.length) return;
    const vin = vinRails.sort((a, b) => b.nominal - a.nominal)[0];
    const load = ctx.loadCurrent(vin.net) ?? vin.maxCurrent;
    const needFuse = (ctx.constraints.requirements || {}).fuse === true;

    if (!fuses.length) {
      if (needFuse && load != null) {
        ctx.add(this, {
          title: `${vin.net} 缺少输入保险丝`,
          severity: 'major',
          location: { nets: [vin.net] },
          observed: `输入轨最大 ${load} A`,
          limit: '要求输入保护（constraints.requirements.fuse=true）',
          margin: 0,
          formula: '—',
          evidence: [{ doc: '项目约束', locator: 'requirements.fuse', quote: '', confidence: 'reference' }],
          judgment: '保险丝是最后一道防线：选大了不起作用，选小了正常启动就断。',
          consequence: '后级短路时烧板/起火，无法通过安规。',
          fixes: [{ kind: 'manual', action: `加自恢复/一次性保险丝，额定 ≥ ${(load * 1.5).toFixed(1)} A`, auto: false }],
          verify: '按启动浪涌与稳态电流选型，做短路测试。'
        });
      }
      return;
    }

    for (const f of fuses) {
      const rating = parseValue(f.value).value;
      if (!Number.isFinite(rating)) continue;
      const fuseNets = [...new Set(Object.values(f.pins))];
      const loadNet = fuseNets.find((n) => n !== vin.net && ctx.design.nets.has(n)) || fuseNets[0];
      const iMax = ctx.loadCurrent(loadNet) ?? ctx.loadCurrent(vin.net) ?? ctx.rail(loadNet)?.maxCurrent;
      if (iMax == null) { ctx.skip(this, `${f.ref} 缺少负载电流`, '无法校核保险丝'); continue; }
      const ratio = rating / (iMax * 1.5);
      if (ratio < 1) {
        ctx.add(this, {
          title: `${f.ref} 保险丝额定 ${rating} A 对 ${iMax} A 负载偏紧`,
          severity: ratio < 0.7 ? 'major' : 'minor',
          location: { refs: [f.ref], nets: [vin.net] },
          observed: `${iMax} A 稳态，启动浪涌可能更高`,
          limit: `建议 ≥ ${(iMax * 1.5).toFixed(1)} A`,
          margin: ratio,
          formula: `I_fuse / (1.5 × I_load) = ${rating} / ${(iMax * 1.5).toFixed(1)} = ${ratio.toFixed(2)}`,
          evidence: [{ doc: '保险丝选型经验', locator: 'I_hold derating 75% / I_trip 150%', quote: '', confidence: 'reference' }],
          judgment: '保险丝按 25°C 标定，70°C 机箱里要再降额；启动浪涌是稳态的 3~10 倍。',
          consequence: '夏天/批量启动时随机熔断。',
          fixes: [{ kind: 'set_value', ref: f.ref, value: `${(iMax * 1.5).toFixed(1)}A`, reason: '按 1.5× 稳态电流选型', auto: true }],
          verify: '高低温启动各 100 次；短路测试确认熔断时间。'
        });
      }
    }
  }
});

// ---------------------------------------------------------------------------
// PWR-003 TVS/钳位与下游耐压
// ---------------------------------------------------------------------------
RULES.push({
  id: 'PWR-003',
  title: 'TVS 钳位与下游耐压',
  gate: 'schematic',
  category: 'power',
  run(ctx) {
    for (const t of ctx.byCategory('tvs', 'varistor')) {
      const card = ctx.facts.find(t);
      const nets = [...new Set(Object.values(t.pins))];
      if (nets.length !== 2) continue;
      const signalNet = nets.find((n) => ctx.rail(n) && !ctx.rail(n).ground && ctx.rail(n).nominal > 0) || nets[0];
      const gnd = nets.find((n) => n !== signalNet) || nets[1];
      const vmax = ctx.vmax(signalNet);
      const standoff = card?.electrical?.standoff_v ?? card?.electrical?.wm;
      const clamp = card?.electrical?.clamp_v ?? card?.electrical?.vc;
      if (standoff != null && vmax != null && vmax > standoff) {
        ctx.add(this, {
          title: `${t.ref} 反向工作电压 ${standoff} V 低于 ${signalNet} 最高 ${vmax} V`,
          severity: 'critical',
          location: { refs: [t.ref], nets: [signalNet] },
          observed: `${vmax.toFixed(1)} V 稳态最高`,
          limit: `V_RWM ${standoff} V`,
          margin: vmax / standoff,
          formula: 'V_RWM ≥ V_rail,max',
          evidence: [ctx.citation(card, 'electrical.standoff_v')],
          judgment: 'TVS 的 standoff 必须高于稳态最高压，否则正常工作时就在漏电/发热，寿命按小时算。',
          consequence: 'TVS 过热短路，把电源拉死。',
          fixes: [{ kind: 'manual', action: `选 V_RWM ≥ ${Math.ceil(vmax * 1.1)} V 的型号`, auto: false }],
          verify: '最高输入/浪涌下测 TVS 漏电流与温度。'
        });
      }
      if (clamp != null && vmax != null) {
        // 找同一网络上的下游器件，比较其绝对最大输入
        const victims = ctx.netPins(signalNet).map((p) => ctx.part(p.ref)).filter(Boolean);
        for (const v of victims) {
          if (v.ref === t.ref) continue;
          const vc = ctx.facts.find(v);
          const absVin = vc?.abs_max?.vin ?? vc?.abs_max?.vdd ?? vc?.abs_max?.vin_pin;
          if (absVin == null) continue;
          if (clamp > absVin) {
            ctx.add(this, {
              title: `${t.ref} 钳位 ${clamp} V 高于 ${v.ref} 绝对最大 ${absVin} V`,
              severity: 'critical',
              location: { refs: [t.ref, v.ref], nets: [signalNet] },
              observed: `浪涌时钳位 ${clamp} V`,
              limit: `${v.ref} 绝对最大 ${absVin} V`,
              margin: clamp / absVin,
              formula: 'V_clamp < V_abs_max(downstream)',
              evidence: [ctx.citation(card, 'electrical.clamp_v'), ctx.citation(vc, 'abs_max.vin')],
              judgment: 'TVS 不是“装上就安全”：钳位电压才是下游看到的电压，钳位高于耐压等于没保护。',
              consequence: '浪涌/静电时下游先死，TVS 完好。',
              fixes: [{ kind: 'manual', action: '选更低钳位 TVS，或加两级保护/串联电阻', auto: false }],
              verify: '8/20µs 浪涌下测下游端电压。'
            });
          }
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// PWR-004 输出电容不足（按实际器件值，不按 Value 注释）
// ---------------------------------------------------------------------------
RULES.push({
  id: 'PWR-004',
  title: '输出电容不足',
  gate: 'schematic',
  category: 'power',
  run(ctx) {
    for (const u of [...ctx.byCategory('ldo', 'buck', 'boost')]) {
      const card = ctx.facts.find(u);
      const minUf = card?.recommended?.cout_min_uf;
      if (!minUf) continue;
      let voutNet = null;
      const pinOut = Object.entries(u.pinNames || {}).find(([, n]) => /^(VOUT|OUT|OUTPUT|VO)$/i.test(String(n).trim()));
      if (pinOut) voutNet = u.pins[pinOut[0]];
      if (!voutNet && ['buck', 'boost'].includes(u.category)) {
        const sw = Object.entries(u.pinNames || {}).find(([, n]) => /^(SW|PH|SWITCH)$/i.test(String(n).trim()));
        const swNet = sw ? u.pins[sw[0]] : null;
        const ind = swNet ? ctx.byCategory('inductor').find((l) => {
          const nets = Object.values(l.pins);
          return nets.includes(swNet) && nets.some((n) => ctx.rail(n) && !ctx.rail(n).ground);
        }) : null;
        if (ind) voutNet = Object.values(ind.pins).find((n) => n !== swNet && ctx.rail(n) && !ctx.rail(n).ground);
      }
      if (!voutNet) { ctx.skip(this, `${u.ref} 无法定位输出轨`, ''); continue; }
      const caps = ctx.capsOn(voutNet);
      let known = 0;
      let unknown = 0;
      for (const c of caps) {
        const v = c.parsed?.value;
        if (Number.isFinite(v)) known += v;
        else unknown++;
      }
      const need = minUf * 1e-6;
      if (known >= need) continue;
      if (unknown > 0 && known >= need * 0.5) {
        ctx.skip(this, `${u.ref} 输出电容有 ${unknown} 只未标值`, `${voutNet} 已知 ${formatEng(known, 'F')} / 需求 ${formatEng(need, 'F')}`);
        continue;
      }
      const severity = known < need * 0.5 ? 'major' : 'minor';
      ctx.add(this, {
        title: `${u.ref} 输出电容 ${formatEng(known, 'F')} < 需求 ${formatEng(need, 'F')}（${voutNet}）`,
        severity,
        location: { refs: [u.ref, ...caps.map((c) => c.ref)], nets: [voutNet] },
        observed: `${caps.length} 只电容，按实际器件值合计 ${formatEng(known, 'F')}${unknown ? `；另有 ${unknown} 只未标值` : ''}`,
        limit: `手册建议 ≥ ${minUf} µF`,
        margin: known / need,
        formula: `C_out = Σ C_actual(${voutNet}) = ${formatEng(known, 'F')}`,
        evidence: [ctx.citation(card, 'recommended.cout_min_uf')],
        judgment: '输出电容是环路的一部分；Value 写 47µF、实物是 100pF，环路和纹波会一起崩。',
        consequence: '输出纹波大、负载跳变跌落、环路振荡；严重时上电过冲。',
        fixes: [{ kind: 'manual', action: `按实际器件值补足到 ≥ ${minUf} µF（注意 DC-bias 与 ESR）`, auto: false }],
        verify: '满载/半载/跳变测纹波与环路；按实际偏压曲线复核有效容值。'
      });
    }
  }
});

module.exports = RULES;
