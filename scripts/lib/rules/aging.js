'use strict';
// 老化与寿命：光耦 CTR 衰减（10 年后的余量）。

const { parseValue, formatEng } = require('../units');

const RULES = [];

RULES.push({
  id: 'AGE-001',
  title: '光耦 CTR 老化后的驱动能力',
  gate: 'schematic',
  category: 'aging',
  run(ctx) {
    const years = ctx.constraints.lifetime?.years || 10;
    for (const o of ctx.byCategory('optocoupler')) {
      const card = ctx.facts.find(o);
      if (!card) { ctx.skip(this, `${o.ref} 缺少数据手册`, '无法计算 CTR 老化'); continue; }
      const ctr0 = ctx.limit(card, 'electrical.ctr_min').value ?? card.electrical?.ctr_min;
      const degr = card.electrical?.ctr_degradation_per_year ?? card.life?.ctr_degradation_per_year;
      if (ctr0 == null || degr == null) { ctx.skip(this, `${o.ref} 缺少 CTR/衰减率`, ''); continue; }
      const vf = card.electrical?.vf_v ?? 1.2;
      const pinBy = (re) => {
        for (const [pin, name] of Object.entries(o.pinNames || {})) {
          if (re.test(String(name || '').trim())) return o.pins[pin];
        }
        return null;
      };
      const anodeNet = pinBy(/^(A|ANODE|LED\+|IF\+)$/i);
      const cathodeNet = pinBy(/^(K|CATHODE|LED-|IF-)$/i);
      const collNet = pinBy(/^(C|COLLECTOR|OUT|VO)$/i);
      const emitNet = pinBy(/^(E|EMITTER)$/i);
      if (!anodeNet || !collNet) continue;

      // 输入限流电阻：从驱动侧到阳极
      let rin = null;
      for (const r of ctx.byCategory('resistor')) {
        const nets = Object.values(r.pins);
        if (nets.includes(anodeNet) && nets.some((n) => ctx.rail(n) && !ctx.rail(n).ground)) {
          const v = { ok: Number.isFinite(r.parsed?.value), value: r.parsed?.value };
          if (v.ok) { rin = { r, v: v.value, rail: nets.find((n) => ctx.rail(n) && !ctx.rail(n).ground) }; break; }
        }
      }
      // 输出上拉
      let rout = null;
      for (const r of ctx.byCategory('resistor')) {
        const nets = Object.values(r.pins);
        if (nets.includes(collNet) && nets.some((n) => ctx.rail(n) && !ctx.rail(n).ground)) {
          const v = { ok: Number.isFinite(r.parsed?.value), value: r.parsed?.value };
          if (v.ok) { rout = { r, v: v.value, rail: nets.find((n) => ctx.rail(n) && !ctx.rail(n).ground) }; break; }
        }
      }
      if (!rin || !rout) { ctx.skip(this, `${o.ref} 缺少输入/输出电阻`, '无法算 CTR 余量'); continue; }

      // 光耦输入的最坏工况是“最低驱动电压”，不是最高：IF 变小，CTR 余量最差。
      const vdrive = ctx.vmin(rin.rail) ?? 3.3;
      const ifLed = Math.max(0, (vdrive - vf) / rin.v);
      const ctrEnd = ctr0 * (1 - degr) ** years;
      const icEnd = ctrEnd * ifLed;
      const vddOut = ctx.vmax(rout.rail) ?? 3.3;
      // 输出为“上拉 + 光耦下拉”：LED 导通时看 VOL，而不是 VOH。
      const volEnd = Math.max(0, vddOut - icEnd * rout.v);
      const vil = 0.3 * vddOut;
      if (volEnd <= vil) return;
      const severity = volEnd > vil * 1.25 ? 'major' : 'minor';
      ctx.add(this, {
        title: `${o.ref} 光耦 ${years} 年后低电平 ${volEnd.toFixed(2)} V（需 ≤ ${vil.toFixed(2)} V）`,
        severity,
        location: { refs: [o.ref, rin.r.ref, rout.r.ref], nets: [anodeNet, collNet] },
        observed: `IF ${(ifLed * 1000).toFixed(1)} mA，CTR ${(ctr0 * 100).toFixed(0)}%→${(ctrEnd * 100).toFixed(0)}%，Ic ${(icEnd * 1000).toFixed(1)} mA`,
        limit: `EOL VOL ≤ ${vil.toFixed(2)} V`,
        margin: vil / Math.max(1e-9, volEnd),
        formula: `CTR(t)=CTR0·(1−d)^t=${(ctr0 * 100).toFixed(0)}%·(1−${degr})^${years}=${(ctrEnd * 100).toFixed(0)}%；VOL=max(0,VDD−CTR·IF·RL)`,
        evidence: [ctx.citation(card, 'electrical.ctr_min'), ctx.citation(card, 'electrical.ctr_degradation_per_year')],
        judgment: '光耦的 CTR 会随 LED 老化持续下降，BOL 能通不代表 10 年后能通；工业产品必须按 EOL 算。',
        consequence: '使用 3~5 年后通信丢包/误动作，批量返修。',
        fixes: [
          { kind: 'manual', action: `把输入电流提高到 ≥ ${((vddOut - vil) / ctrEnd / rout.v * 1000).toFixed(1)} mA（当前 ${(ifLed * 1000).toFixed(1)} mA），或减小输出上拉`, auto: false }
        ],
        verify: '按 CTR 下限 + 老化曲线复算；85°C 加速老化 1000h 后测 CTR。'
      });
    }
  }
});

module.exports = RULES;
