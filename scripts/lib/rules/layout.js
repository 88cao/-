'use strict';
// 布局相关：电气间隙/爬电距离近似、去耦电容位置。

const RULES = [];

// ---------------------------------------------------------------------------
// PCB-001 电气间隙（焊盘边缘近似）
// ---------------------------------------------------------------------------
function requiredClearance(v, env) {
  let base;
  if (v <= 50) base = 0.6;
  else if (v <= 100) base = 1.0;
  else if (v <= 150) base = 1.5;
  else if (v <= 300) base = 3.0;
  else if (v <= 600) base = 5.5;
  else base = 8.0;
  if (env.coating === 'conformal' || env.coating === 'coated') base *= 0.5;
  if ((env.pollution_degree || 2) >= 3) base *= 1.5;
  if ((env.altitude_m || 0) > 2000) base *= 1.25;
  return base;
}

function padEdgeDistance(a, b) {
  const dx = Math.abs(a.x - b.x) - (a.width + b.width) / 2;
  const dy = Math.abs(a.y - b.y) - (a.height + b.height) / 2;
  const ex = Math.max(0, dx), ey = Math.max(0, dy);
  return Math.sqrt(ex * ex + ey * ey) * 0.0254; // mil -> mm
}

RULES.push({
  id: 'PCB-001',
  title: '高压电气间隙（焊盘边缘近似）',
  gate: 'layout',
  category: 'layout',
  run(ctx) {
    const pads = (ctx.design.board.pads || []).filter((p) => p.net && p.width > 0);
    if (!pads.length) { ctx.skip(this, '没有焊盘几何数据', '需要 .epcb2 布局'); return; }
    const env = ctx.constraints.environment || {};
    const iso = ctx.constraints.requirements?.isolation;
    const hvNets = new Map();
    for (const [name, rail] of ctx.design.rails) {
      if (rail.ground) continue;
      const v = Math.max(Math.abs(rail.max ?? rail.nominal ?? 0), iso?.voltage_vrms ? iso.voltage_vrms * 1.414 : 0);
      if (v >= 60) hvNets.set(name, v);
    }
    if (!hvNets.size) return;

    let worst = null;
    for (let i = 0; i < pads.length; i++) {
      const a = pads[i];
      if (!hvNets.has(a.net)) continue;
      for (let j = i + 1; j < pads.length; j++) {
        const b = pads[j];
        if (a.net === b.net) continue;
        if (!hvNets.has(b.net) && !ctx.design.nets.get(b.net)?.isGround) {
          // 只检查高压对高压/地/低压；低压普通信号也要查（这里全查，成本可接受）
        }
        const d = padEdgeDistance(a, b);
        const v = Math.max(hvNets.get(a.net) || 0, hvNets.get(b.net) || 0);
        const req = requiredClearance(v, env);
        const margin = d / req;
        if (!worst || margin < worst.margin) {
          worst = { a, b, d, v, req, margin };
        }
      }
    }
    if (!worst) return;
    if (worst.margin >= 1.25) return;
    const severity = worst.margin < 1 ? 'critical' : 'major';
    ctx.add(this, {
      title: `${worst.a.net} / ${worst.b.net} 焊盘间距 ${worst.d.toFixed(2)} mm < 要求 ${worst.req.toFixed(2)} mm`,
      severity,
      location: { refs: [worst.a.ref, worst.b.ref].filter(Boolean), nets: [worst.a.net, worst.b.net], x: worst.a.x, y: worst.a.y },
      observed: `焊盘边缘最近 ${worst.d.toFixed(2)} mm（${worst.a.ref || '?'}.${worst.a.num} ↔ ${worst.b.ref || '?'}.${worst.b.num}）`,
      limit: `${worst.v.toFixed(0)} V 下要求 ≥ ${worst.req.toFixed(2)} mm（污染度 ${env.pollution_degree || 2}，${env.coating || '无涂覆'}）`,
      margin: worst.margin,
      formula: '距离 = 焊盘边缘欧氏距离；IPC-2221 基表 × 涂覆/污染度/海拔修正',
      evidence: [{ doc: 'IPC-2221B Table 6-1', locator: 'Electrical Conductor Spacing', quote: '', confidence: 'reference' }],
      judgment: '间隙是安规的硬底线，不是“打火才知道”。焊盘边缘、板边、开槽、助焊剂残留都会让实际爬电比图面短。',
      consequence: '高压打火/漏电起痕，安规测试失败，潮湿环境批量失效。',
      fixes: [
        { kind: 'manual', action: `拉开到 ≥ ${worst.req.toFixed(1)} mm；必要时开槽/加隔挡/涂三防漆`, auto: false }
      ],
      verify: '按最终 Gerber 复测；做耐压/绝缘电阻与湿热测试。'
    });
  }
});

// ---------------------------------------------------------------------------
// PCB-004 去耦电容位置
// ---------------------------------------------------------------------------
RULES.push({
  id: 'PCB-004',
  title: '去耦电容位置与回流',
  gate: 'layout',
  category: 'layout',
  run(ctx) {
    const pads = ctx.design.board.pads || [];
    const vias = ctx.design.board.vias || [];
    if (!pads.length) { ctx.skip(this, '没有焊盘几何数据', '需要 .epcb2 布局'); return; }
    const main = ctx.parts().filter((p) => ['mcu', 'ic', 'ldo', 'buck', 'boost', 'can', 'rs485', 'opamp'].includes(p.category));
    const reportedVia = new Set();
    for (const u of main) {
      const powerPins = Object.entries(u.pins).filter(([, net]) => {
        const r = ctx.rail(net);
        return r && !r.ground && r.nominal > 0;
      });
      if (!powerPins.length) continue;
      const uPads = pads.filter((p) => p.ref === u.ref && powerPins.some(([pin]) => pin === p.num));
      if (!uPads.length) continue;

      const nets = [...new Set(powerPins.map(([, n]) => n))];
      const caps = ctx.byCategory('capacitor').filter((c) => Object.values(c.pins).some((n) => nets.includes(n)));
      if (!caps.length) {
        ctx.add(this, {
          title: `${u.ref} 电源脚没有去耦电容`,
          severity: 'major',
          location: { refs: [u.ref], nets },
          observed: `电源网络 ${nets.join(', ')} 上未找到电容`,
          limit: '每个电源脚附近 100nF，主电源再加 1~10µF',
          margin: 0,
          formula: '—',
          evidence: [{ doc: '器件数据手册', locator: 'recommended decoupling', quote: '', confidence: 'reference' }],
          judgment: '去耦不是“板上有电容”就行：电容要放在引脚和地之间，回流路径要短。',
          consequence: '电源噪声/地弹，ADC 抖动、通信误码、随机复位。',
          fixes: [{ kind: 'manual', action: '每个电源脚加 100nF，尽量贴近引脚并单独打过孔到地', auto: false }],
          verify: '测电源纹波与地弹；高速信号眼图。'
        });
        continue;
      }

      let best = null;
      for (const c of caps) {
        const cNets = Object.values(c.pins);
        if (!cNets.some((n) => nets.includes(n))) continue;
        const cPads = pads.filter((p) => p.ref === c.ref);
        if (!cPads.length) continue;
        let d = Infinity, pair = null;
        for (const cp of cPads) {
          for (const up of uPads) {
            const dx = Math.abs(cp.x - up.x) - (cp.width + up.width) / 2;
            const dy = Math.abs(cp.y - up.y) - (cp.height + up.height) / 2;
            const dist = Math.sqrt(Math.max(0, dx) ** 2 + Math.max(0, dy) ** 2) * 0.0254;
            if (dist < d) { d = dist; pair = [cp, up]; }
          }
        }
        if (!best || d < best.d) best = { c, d, pair };
      }
      if (!best) continue;
      if (best.d <= 5) continue;
      const severity = best.d > 10 ? 'major' : 'minor';
      ctx.add(this, {
        title: `${best.c.ref} 距 ${u.ref} 电源脚 ${best.d.toFixed(1)} mm，偏远`,
        severity,
        location: { refs: [best.c.ref, u.ref], nets, x: best.pair?.[0].x, y: best.pair?.[0].y },
        observed: `${best.d.toFixed(1)} mm（最近电容 ${best.c.ref}）`,
        limit: '高频去耦 ≤ 5 mm；MCU 主去耦建议 ≤ 3 mm',
        margin: best.d / 5,
        formula: '焊盘边缘距离（mm）',
        evidence: [{ doc: '去耦布局经验 / 器件手册', locator: 'bypass capacitor placement', quote: '', confidence: 'reference' }],
        judgment: '电容离得远，引线电感就把高频旁路变成“摆设”；10MHz 以上，1cm 的走线就是 10nH。',
        consequence: '高频噪声不过电容，EMC 辐射/抗扰度变差。',
        fixes: [{ kind: 'manual', action: '把 100nF 移到电源脚 2~5mm 内，地端单独过孔', auto: false }],
        verify: '近场探头/频谱看电源噪声；回流路径用仿真或目视。'
      });

      // 地过孔
      const gndPads = pads.filter((p) => p.ref === best.c.ref && ctx.design.nets.get(p.net)?.isGround);
      for (const gp of gndPads) {
        const viaKey = `${best.c.ref}|${gp.x.toFixed(1)},${gp.y.toFixed(1)}`;
        if (reportedVia.has(viaKey)) continue;
        const near = vias.filter((v) => v.net === gp.net && Math.hypot(v.x - gp.x, v.y - gp.y) * 0.0254 <= 2);
        if (!near.length && vias.length) {
          reportedVia.add(viaKey);
          ctx.add(this, {
            title: `${best.c.ref} 地端 2 mm 内没有地过孔`,
            severity: 'minor',
            location: { refs: [best.c.ref], nets: [gp.net], x: gp.x, y: gp.y },
            observed: '最近地过孔 > 2 mm',
            limit: '去耦电容地端旁路到地平面的过孔 ≤ 2 mm',
            margin: 0,
            formula: 'L ≈ 0.8 nH/mm',
            evidence: [{ doc: '电源完整性布局经验', locator: 'via placement', quote: '', confidence: 'reference' }],
            judgment: '电容地端绕远路，等于给高频回流加了电感；两个过孔比一个更好。',
            consequence: '高频去耦失效，EMC 变差。',
            fixes: [{ kind: 'manual', action: '电容地端紧邻放 1~2 个地过孔', auto: false }],
            verify: '近场扫描/电源纹波。'
          });
        }
      }
    }
  }
});

module.exports = RULES;
