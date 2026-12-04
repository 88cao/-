'use strict';
// 降额与寿命：绝对最大额定值、电阻功率、电容偏压/耐压、电解电容寿命。
// 所有阈值都来自事实卡；没有事实卡时只报“资料不足”，不猜。

const { parseValue, formatEng, SIZE_POWER, SIZE_CAP_MAX_V } = require('../units');

const RULES = [];

// ---------------------------------------------------------------------------
// DER-001 绝对最大额定值
// ---------------------------------------------------------------------------
RULES.push({
  id: 'DER-001',
  title: '绝对最大额定值裕量',
  gate: 'schematic',
  category: 'derating',
  run(ctx) {
    for (const part of ctx.parts()) {
      if (part.dnp) continue;
      const card = ctx.facts.find(part);
      if (!card || !card.abs_max) continue;
      const cat = part.category;
      const candidates = [];
      if (['ldo', 'buck', 'boost', 'ic', 'mcu', 'can', 'rs485', 'opamp'].includes(cat)) {
        candidates.push(['abs_max.vin', '输入电压'], ['abs_max.vdd', '电源电压'], ['abs_max.vcc', '电源电压']);
      } else if (cat === 'mosfet') {
        candidates.push(['abs_max.vds', '漏源电压 VDS']);
      } else if (['diode', 'schottky', 'zener', 'tvs'].includes(cat)) {
        candidates.push(['abs_max.vr', '反向电压 VR']);
      } else if (cat === 'optocoupler') {
        candidates.push(['abs_max.vceo', '集射电压 VCEO']);
      } else if (cat === 'relay') {
        candidates.push(['abs_max.coil_v', '线圈电压']);
      }
      if (!candidates.length) continue;

      for (const [path, label] of candidates) {
        const lim = ctx.limit(card, path, label);
        if (lim.value == null) continue;

        let observed = null;
        let where = [];
        if (path === 'abs_max.vds') {
          const drain = pinNetByName(part, /^(D|DRAIN|VD|SW|PH)$/i);
          const source = pinNetByName(part, /^(S|SOURCE|VS|GND)$/i);
          if (drain && source) {
            const vd = ctx.vmax(drain), vs = ctx.vmin(source) ?? 0;
            if (vd != null) { observed = vd - vs; where = [drain, source]; }
          }
        } else if (path === 'abs_max.vr') {
          const cathode = pinNetByName(part, /^(K|CATHODE|C|A?K)$/i);
          const anode = pinNetByName(part, /^(A|ANODE)$/i);
          if (cathode && anode) {
            const vk = ctx.vmax(cathode), va = ctx.vmin(anode) ?? 0;
            if (vk != null) { observed = vk - va; where = [cathode, anode]; }
          }
        } else if (path === 'abs_max.vceo') {
          const c = pinNetByName(part, /^(C|COLLECTOR)$/i);
          const e = pinNetByName(part, /^(E|EMITTER)$/i);
          if (c && e) {
            const vc = ctx.vmax(c), ve = ctx.vmin(e) ?? 0;
            if (vc != null) { observed = vc - ve; where = [c, e]; }
          }
        } else {
          const supply = supplyNets(part, ctx);
          if (!supply.length) continue;
          observed = Math.max(...supply.map((n) => ctx.vmax(n) ?? -Infinity));
          where = supply;
          if (!Number.isFinite(observed) || observed <= 0) continue;
        }
        if (observed == null || !Number.isFinite(observed)) continue;

        const ratio = observed / lim.value;
        const isSupplyLimit = path.includes('vin') || path.includes('vdd') || path.includes('vcc');
        const recMax = card.recommended?.vin_max ?? card.recommended?.vout_max ?? card.recommended?.vdd_max;
        if (ratio <= 1 && isSupplyLimit && recMax != null) {
          // 有推荐工作范围时，按推荐上限判“正常越界”，不再拿 abs max 做 80% 降额。
          // abs max 是瞬态/失效边界，不是长期工作点。
          if (observed > recMax + 1e-9) {
            ctx.add(this, {
              title: `${part.ref} ${label} 超出推荐工作上限`,
              severity: 'major',
              location: { refs: [part.ref], nets: [...new Set(where)] },
              observed: `${observed.toFixed(2)} V`,
              limit: `推荐 ${recMax} V（绝对最大 ${lim.value} V）`,
              margin: observed / recMax,
              formula: `${observed.toFixed(2)} V / ${recMax} V = ${(observed / recMax * 100).toFixed(0)}%`,
              evidence: [ctx.citation(card, 'recommended.vin_max')],
              judgment: '器件能在 abs max 下“不死”，不代表能在那里长期工作；推荐范围才是寿命与参数的边界。',
              consequence: '参数漂移、寿命缩短，批量一致性变差。',
              fixes: [{ kind: 'manual', action: `把 ${where[0]} 降到 ≤ ${recMax} V 或换更高耐压器件`, auto: false }],
              verify: '按推荐工作范围复核，做高温满载老化。'
            });
          }
          continue;
        }
        const derate = card.derating?.vin_ratio ?? card.derating?.voltage_ratio ?? 0.8;
        let severity = null;
        if (ratio > 1.0) severity = ratio > 1.2 ? 'veto' : 'critical';
        else if (ratio > derate) severity = 'major';
        if (!severity) continue;

        const grade = lim.grade;
        ctx.add(this, {
          title: `${part.ref} ${label} ${ratio > 1 ? '超过绝对最大额定值' : '降额不足'}`,
          severity: severity === 'veto' || grade !== 'none' ? severity : 'needs_data',
          location: { refs: [part.ref], nets: [...new Set(where)] },
          observed: `${where.join(' / ')} 最坏 ${observed.toFixed(2)} V`,
          limit: `${lim.value} V（${label}）`,
          margin: ratio,
          formula: `${observed.toFixed(2)} V / ${lim.value} V = ${(ratio * 100).toFixed(0)}%（要求 ≤ ${(derate * 100).toFixed(0)}%）`,
          evidence: [ctx.citation(card, path)],
          judgment: ratio > 1
            ? '这不是“余量小”，是越过器件物理极限；来料批次、浪涌、热态都会让它先坏。'
            : '老工程师不会把器件用到 80% 以上；温度、纹波和批次分散会把账面余量吃光。',
          consequence: ratio > 1
            ? '过压击穿/闩锁，通常表现为上电即坏或雷击/热插拔后批量失效。'
            : '加速老化，现场表现为早期失效或高温季节集中返修。',
          fixes: [
            { kind: 'manual', action: `改用耐压 ≥ ${Math.ceil(observed / derate)} V 的器件，或把 ${where[0]} 限制到 ≤ ${(lim.value * derate).toFixed(1)} V`, auto: false }
          ],
          verify: '改型后重新导出网表，复核工作电压与器件降额曲线；做最坏工况上电/浪涌测试。'
        });
      }
    }
  }
});

// ---------------------------------------------------------------------------
// DER-002 电阻功率
// ---------------------------------------------------------------------------
RULES.push({
  id: 'DER-002',
  title: '电阻功率降额',
  gate: 'schematic',
  category: 'derating',
  run(ctx) {
    for (const r of ctx.byCategory('resistor')) {
      const val = { ok: Number.isFinite(r.parsed?.value), value: r.parsed?.value };
      if (!val.ok || val.value <= 0) continue;
      const nets = [...new Set(Object.values(r.pins))];
      if (nets.length !== 2) continue;
      const [a, b] = nets;
      const rCard = ctx.facts.find(r);
      const size = r.parsed.size || (r.footprint.match(/(\d{4})/) || [])[1];
      let rated = rCard?.electrical?.power_w;
      if (rated == null && size && SIZE_POWER[size]) rated = SIZE_POWER[size];
      if (rated == null) {
        continue; // 不知道封装功率就不断言
      }

      let v = null;
      if (isGround(ctx, a)) v = ctx.vmax(b);
      else if (isGround(ctx, b)) v = ctx.vmax(a);
      else {
        const va = ctx.vmax(a), vb = ctx.vmax(b);
        const vamin = ctx.vmin(a), vbmin = ctx.vmin(b);
        if (va != null && vbmin != null && vamin != null && vb != null) {
          v = Math.max(Math.abs(va - vbmin), Math.abs(vb - vamin));
        }
      }

      let p = null;
      let formula = '';
      if (v != null && Number.isFinite(v)) {
        p = (v * v) / val.value;
        formula = `P = U²/R = ${v.toFixed(2)}² / ${formatEng(val.value, 'Ω')} = ${formatEng(p, 'W')}`;
      } else if (val.value < 1) {
        const i = ctx.loadCurrent(a) ?? ctx.loadCurrent(b);
        if (i != null) {
          p = i * i * val.value;
          formula = `P = I²R = ${i.toFixed(2)}² × ${formatEng(val.value, 'Ω')} = ${formatEng(p, 'W')}`;
        }
      }
      if (p == null) continue;

      const ta = ctx.design.ambient.max_c ?? 25;
      const derateTemp = ta > 70 ? Math.max(0, 1 - (ta - 70) / 55) : 1;
      const pRatedHot = rated * derateTemp;
      const target = val.value < 1 ? 0.3 : 0.5;
      const ratio = p / pRatedHot;
      if (ratio <= 0.5 && !(ratio > target)) continue;

      let severity = null;
      if (ratio > 1) severity = 'critical';
      else if (ratio > target) severity = 'major';
      if (!severity) continue;

      ctx.add(this, {
        title: `${r.ref} 功率裕量不足（${formatEng(p, 'W')} / ${formatEng(pRatedHot, 'W')}）`,
        severity,
        location: { refs: [r.ref], nets },
        observed: `${formatEng(p, 'W')} 实际耗散（按最坏 ${v != null ? v.toFixed(2) + ' V' : '电流'} 计）`,
        limit: `额定 ${formatEng(rated, 'W')}，${ta}°C 降额后 ${formatEng(pRatedHot, 'W')}，目标 ≤ ${(target * 100).toFixed(0)}%`,
        margin: ratio,
        formula,
        evidence: [{ doc: size ? `封装功率表 ${size}` : '器件手册', locator: 'rated power / derating curve', quote: '', confidence: rCard?.confidence || 'reference' }],
        judgment: '电阻是最诚实的器件：超功率不会立刻坏，而是几个月后阻值漂移、开裂、发黑。',
        consequence: '现场表现为输出不准、分压漂移、开机偶发；严重时电阻开路。',
        fixes: [{ kind: 'manual', action: `换更大封装/更高功率电阻，或降低两端电压/电流`, auto: false }],
        verify: '按最高环境温度与最大占空比复算；必要时热成像确认表面温升。'
      });
    }
  }
});

// ---------------------------------------------------------------------------
// DER-003 电容耐压与直流偏压
// ---------------------------------------------------------------------------
const BIAS_CURVE = {
  X5R: [[0, 1], [0.2, 0.95], [0.4, 0.82], [0.6, 0.6], [0.8, 0.38], [1, 0.22]],
  X7R: [[0, 1], [0.2, 0.96], [0.4, 0.84], [0.6, 0.63], [0.8, 0.42], [1, 0.25]],
  X6S: [[0, 1], [0.2, 0.93], [0.4, 0.78], [0.6, 0.55], [0.8, 0.33], [1, 0.18]],
  Y5V: [[0, 1], [0.2, 0.75], [0.4, 0.5], [0.6, 0.3], [0.8, 0.16], [1, 0.08]],
  Z5U: [[0, 1], [0.2, 0.7], [0.4, 0.45], [0.6, 0.26], [0.8, 0.13], [1, 0.06]]
};

function biasFactor(dielectric, ratio) {
  const curve = BIAS_CURVE[String(dielectric || '').toUpperCase()];
  if (!curve) return 1; // C0G/NP0 and unknown dielectrics: no DC-bias model
  const x = Math.min(1, Math.max(0, ratio));
  for (let i = 1; i < curve.length; i++) {
    if (x <= curve[i][0]) {
      const [x0, y0] = curve[i - 1];
      const [x1, y1] = curve[i];
      return y0 + (y1 - y0) * ((x - x0) / (x1 - x0));
    }
  }
  return curve[curve.length - 1][1];
}

RULES.push({
  id: 'DER-003',
  title: '电容耐压与直流偏压',
  gate: 'schematic',
  category: 'derating',
  run(ctx) {
    for (const c of ctx.byCategory('capacitor')) {
      const val = { ok: Number.isFinite(c.parsed?.value), value: c.parsed?.value };
      if (!val.ok || val.value <= 0) continue;
      const networks = [...new Set(Object.values(c.pins))];
      if (networks.length !== 2) continue;
      const [a, b] = networks;
      let v = null;
      if (isGround(ctx, a)) v = ctx.vmax(b);
      else if (isGround(ctx, b)) v = ctx.vmax(a);
      else {
        const va = ctx.vmax(a), vb = ctx.vmax(b);
        if (va != null && vb != null) v = Math.abs(va - vb);
      }
      if (v == null) continue;

      const card = ctx.facts.find(c);
      const rated = c.parsed.voltage || card?.electrical?.rated_v || card?.abs_max?.v;
      if (!rated) {
        // 没有耐压信息，不猜；只在大容量/高压网络上提示补资料
        if (val.value >= 1e-5 && v > 12) {
          ctx.skip(this, `缺少 ${c.ref} 耐压/介质资料`, `电容 ${c.ref} 位于 ${v.toFixed(1)} V 网络`);
        }
        continue;
      }
      const ratio = v / rated;
      const dielectric = (c.parsed.dielectric || card?.electrical?.dielectric || '').toUpperCase();
      const isCeramic = !!BIAS_CURVE[dielectric];
      const isElec = /电解|ELEC|ALUM|ALUMINUM/i.test(`${c.value} ${c.comment}`) ||
        card?.type === 'electrolytic' || card?.electrical?.type === 'electrolytic';
      let severity = null;
      if (ratio > 1.0) severity = ratio > 1.25 ? 'veto' : 'critical';
      else if (ratio > 0.9) severity = 'major';
      else if (ratio > 0.8) severity = 'minor';
      else if (ratio > 0.7 && isCeramic) severity = 'minor';
      const eff = isCeramic ? val.value * biasFactor(dielectric, ratio) : val.value;
      const effLoss = 1 - eff / val.value;

      if (severity) {
        ctx.add(this, {
          title: `${c.ref} 电容耐压${ratio > 1 ? '超限' : '降额不足'}`,
          severity,
          location: { refs: [c.ref], nets: [a, b] },
          observed: `最坏 ${v.toFixed(2)} V / 额定 ${rated} V`,
          limit: isElec
            ? '电解电容建议 ≤ 80% 额定电压；105°C 品还要按纹波/寿命曲线再降额'
            : '陶瓷电容建议 ≤ 80% 额定电压（C0G 可 100%，X5R/X7R 常用 50%）',
          margin: ratio,
          formula: `${v.toFixed(2)} / ${rated} = ${(ratio * 100).toFixed(0)}%` +
            (isCeramic ? `；DC-bias 后有效容值约 ${formatEng(eff, 'F')}（−${(effLoss * 100).toFixed(0)}%）` : ''),
          evidence: [{ doc: card?.mpn || c.value, locator: isElec ? 'rated voltage / endurance' : 'rated voltage / DC bias curve', quote: '', confidence: card?.confidence || 'reference' }],
          judgment: '耐压不是“标称多少就能用多少”。陶瓷电容在直流偏压下容值会塌，电解电容在高温下寿命按 10°C 减半。',
          consequence: ratio > 1 ? '介质击穿/短路，轻则烧保险，重则起弧。' : '有效容值不足，纹波超标、环路不稳、复位误动作。',
          fixes: [{ kind: 'manual', action: `改用 ≥ ${Math.ceil(v / 0.8)} V 耐压、同一介质/封装的电容；高压网络优先 C0G/X7R`, auto: false }],
          verify: '按厂家 DC-bias 曲线复核有效容值； worst-case 纹波与环路实测。'
        });
      }

      // 有效容值 vs 需求
      const req = (ctx.constraints.required_capacitance || []).find((x) => x.ref === c.ref || (x.net === a || x.net === b));
      if (req && req.min_uf) {
        const need = req.min_uf * 1e-6;
        if (eff < need) {
          ctx.add(this, {
            title: `${c.ref} 有效容值不足（${formatEng(eff, 'F')} < ${formatEng(need, 'F')}）`,
            severity: eff < need * 0.6 ? 'critical' : 'major',
            location: { refs: [c.ref], nets: [a, b] },
            observed: `${formatEng(val.value, 'F')} 标称，偏压 ${v.toFixed(1)} V 后约 ${formatEng(eff, 'F')}`,
            limit: `需求 ≥ ${formatEng(need, 'F')}${req.note ? '（' + req.note + '）' : ''}`,
            margin: eff / need,
            formula: `C_eff = C_nom × k_bias(${dielectric || '未知'}, ${(ratio * 100).toFixed(0)}%) = ${formatEng(eff, 'F')}`,
            evidence: [{ doc: 'DC-bias 降额经验曲线（X5R/X7R）', locator: 'capacitance vs DC bias', quote: '', confidence: 'reference' }],
            judgment: '标称 10µF 的 0805/X5R 在 12V 下只剩 3~4µF，这是原理图上看不见的“隐性缺容”。',
            consequence: 'LDO/DC-DC 环路相位裕度下降，负载跳变时跌落/振铃；MCU 复位误触发。',
            fixes: [{ kind: 'manual', action: `并联/改用更高耐压或更大封装，使有效容值 ≥ ${formatEng(need, 'F')}`, auto: false }],
            verify: '按实际偏压曲线选型，做负载跳变与纹波实测。'
          });
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// DER-004 电解电容寿命
// ---------------------------------------------------------------------------
RULES.push({
  id: 'DER-004',
  title: '电解电容寿命',
  gate: 'schematic',
  category: 'derating',
  run(ctx) {
    for (const c of ctx.byCategory('capacitor')) {
      const card = ctx.facts.find(c);
      if (!card) continue;
      const isElec = /电解|ELEC|ALUM|ALUMINUM/i.test(`${c.value} ${c.comment}`) ||
        card.electrical?.type === 'electrolytic' || card.type === 'electrolytic';
      if (!isElec) continue;
      const life = card.life?.hours ?? card.electrical?.life_hours;
      const lifeTemp = card.life?.temp_c ?? card.electrical?.life_temp_c;
      if (!life || !lifeTemp) continue;
      const ta = ctx.design.ambient.max_c ?? 25;
      const esr = card.electrical?.esr_ohm;
      const ripple = card.electrical?.ripple_current_a;
      const rth = card.life?.rth_cw ?? card.thermal?.rth_ca_cw;
      let tcore = ta;
      if (esr && ripple && rth) tcore = ta + ripple * ripple * esr * rth;
      const hours = life * 2 ** ((lifeTemp - tcore) / 10);
      const need = ctx.constraints.lifetime?.hours ?? ((ctx.constraints.lifetime?.years || 10) * 8760);
      if (hours >= need * 1.5) continue;
      const severity = hours < need * 0.5 ? 'critical' : hours < need ? 'major' : 'minor';
      ctx.add(this, {
        title: `${c.ref} 电解电容寿命 ${Math.round(hours)} h < 目标 ${Math.round(need)} h`,
        severity,
        location: { refs: [c.ref], nets: [...new Set(Object.values(c.pins))] },
        observed: `${life} h @ ${lifeTemp}°C，实际芯温约 ${tcore.toFixed(1)}°C`,
        limit: `目标寿命 ${Math.round(need)} h（${ctx.constraints.lifetime?.years || 10} 年）`,
        margin: hours / need,
        formula: `L = L0 × 2^((Tmax − Tcore)/10) = ${life} × 2^((${lifeTemp} − ${tcore.toFixed(1)})/10) = ${Math.round(hours)} h`,
        evidence: [ctx.citation(card, 'life.hours')],
        judgment: '电解电容的寿命是设计出来的，不是买来的。芯温每降 10°C 寿命翻倍，这条比任何“品牌”都管用。',
        consequence: '3~5 年后批量鼓包/容量衰减，表现为上电困难、纹波变大、随机重启。',
        fixes: [{ kind: 'manual', action: '提高耐压/加大容量降低纹波；远离热源；改用固态电容或更高温度等级', auto: false }],
        verify: '按实际纹波电流与热阻复算芯温；做 85°C/85%RH 加速寿命评估。'
      });
    }
  }
});

// ---------------------------------------------------------------------------
function isGround(ctx, net) {
  const r = ctx.rail(net);
  return !!r && (r.ground || r.nominal === 0);
}

function pinNetByName(part, re) {
  for (const [pin, name] of Object.entries(part.pinNames || {})) {
    if (re.test(String(name || '').trim())) return part.pins[pin];
  }
  // Fall back to pin number hints for 3-pin packages (G/D/S = 1/2/3)
  return null;
}

function supplyNets(part, ctx) {
  const nets = new Set();
  for (const [pin, name] of Object.entries(part.pinNames || {})) {
    if (/^(VIN|VDD|VCC|VBAT|VSYS|VDDIO|AVDD|DVDD|PVDD|V\+|VIN_)/i.test(String(name || '').trim())) {
      const n = part.pins[pin];
      if (n) nets.add(n);
    }
  }
  if (!nets.size) {
    // Without pin names, any rail on the part is an upper bound. Only use it
    // for regulators/ICs where the supply pin is the highest-voltage pin.
    if (['ldo', 'buck', 'boost', 'ic', 'mcu'].includes(part.category)) {
      for (const n of Object.values(part.pins)) {
        const r = ctx.rail(n);
        if (r && !r.ground && r.nominal > 0) nets.add(n);
      }
    }
  }
  return [...nets];
}

module.exports = RULES;
