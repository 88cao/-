'use strict';
// PCB 布局经验规则（来自两份 Layout 规范的学习）：
// 3W/10W、相邻层正交、锐角/直角、悬空残桩、晶振靠近 IC、过孔环宽。
// 这些是保守经验值，不是 IPC 强制规则；报告里标注“经验值”。

const { formatEng } = require('../units');

const RULES = [];
const MIL2MM = 0.0254;

function segAngle(t) {
  return Math.atan2(t.y2 - t.y1, t.x2 - t.x1);
}

function segLen(t) {
  return Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
}

function angleDiff(a, b) {
  let d = Math.abs(a - b) % Math.PI;
  if (d > Math.PI / 2) d = Math.PI - d;
  return d;
}

function pointLineDistance(p, a) {
  const dx = a.x2 - a.x1, dy = a.y2 - a.y1;
  const len = Math.hypot(dx, dy) || 1;
  return Math.abs((p.x - a.x1) * dy - (p.y - a.y1) * dx) / len;
}

function projectedOverlap(a, b) {
  const ux = (a.x2 - a.x1) / (segLen(a) || 1);
  const uy = (a.y2 - a.y1) / (segLen(a) || 1);
  const proj = (p) => p.x * ux + p.y * uy;
  const a1 = proj({ x: a.x1, y: a.y1 }), a2 = proj({ x: a.x2, y: a.y2 });
  const b1 = proj({ x: b.x1, y: b.y1 }), b2 = proj({ x: b.x2, y: b.y2 });
  const lo = Math.max(Math.min(a1, a2), Math.min(b1, b2));
  const hi = Math.min(Math.max(a1, a2), Math.max(b1, b2));
  return Math.max(0, hi - lo);
}

function isDiffPair(net) {
  return /(_P|_N|_H|_L|CAN\d*_[HL]|CAN_H|CAN_L|USB_DP|USB_DN|DIFF)(_|$)/i.test(net || '') ||
    /[+-]$/.test(net || '');
}

function isSensitive(net) {
  return /(CLK|OSC|SCK|SDA|SCL|USB|CAN|RS485|ANALOG|ADC|RF|XTAL)/i.test(net || '');
}

// ---------------------------------------------------------------------------
// PCB-101 3W/10W 并行走线间距
// ---------------------------------------------------------------------------
RULES.push({
  id: 'PCB-101',
  title: '并行走线 3W/10W 间距',
  gate: 'layout',
  category: 'layout',
  run(ctx) {
    const tracks = (ctx.design.board.tracks || []).filter((t) => t.width > 0 && segLen(t) > 1);
    if (!tracks.length) { ctx.skip(this, '没有走线数据', '需要 PCB 布局'); return; }
    const byLayer = new Map();
    for (const t of tracks) {
      if (!byLayer.has(t.layerId)) byLayer.set(t.layerId, []);
      byLayer.get(t.layerId).push(t);
    }
    const candidates = [];
    for (const [layer, list] of byLayer) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i], b = list[j];
          if (a.net === b.net) continue;
          if (isDiffPair(a.net) || isDiffPair(b.net)) continue;
          if (angleDiff(segAngle(a), segAngle(b)) > 12 * Math.PI / 180) continue;
          const overlap = projectedOverlap(a, b);
          if (overlap < Math.max(segLen(a), segLen(b)) * 0.5 || overlap < 100) continue;
          const d = pointLineDistance({ x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2 }, a);
          const w = Math.max(a.width, b.width);
          const sensitive = isSensitive(a.net) || isSensitive(b.net);
          const target = sensitive ? 10 : 3;
          if (d >= target * w) continue;
          candidates.push({ a, b, d, w, target, sensitive, overlap, layer });
        }
      }
    }
    candidates.sort((x, y) => (x.d / x.w) - (y.d / y.w));
    for (const c of candidates.slice(0, 5)) {
      const ratio = c.d / c.w;
      ctx.add(this, {
        title: `${c.a.net} / ${c.b.net} 并行间距 ${c.d.toFixed(1)} mil < ${c.target}W（${(c.target * c.w).toFixed(1)} mil）`,
        severity: ratio < 1 ? 'major' : 'minor',
        location: { nets: [c.a.net, c.b.net], x: c.a.x1, y: c.a.y1 },
        observed: `层 ${c.layer}，重叠 ${(c.overlap * MIL2MM).toFixed(1)} mm，线宽 ${c.w.toFixed(1)} mil`,
        limit: `${c.sensitive ? '敏感/高速网络建议 10W' : '一般网络建议 3W'}：中心距 ≥ ${(c.target * c.w).toFixed(1)} mil`,
        margin: ratio / c.target,
        formula: `间距比 = 中心距 / 线宽 = ${c.d.toFixed(1)} / ${c.w.toFixed(1)} = ${ratio.toFixed(2)}W`,
        evidence: [{ doc: 'PCB Layout 经验规则（3W/10W）', locator: '走线间距', quote: '3W 保持约 70% 电场不互扰，10W 约 98%', confidence: 'reference' }],
        judgment: '3W 不是“数字好看”，是并行长度上的容性/感性耦合；重叠越长，越要拉开。',
        consequence: '串扰、时钟抖动、模拟小信号被数字噪声污染。',
        fixes: [{ kind: 'manual', action: `拉开到 ≥ ${(c.target * c.w).toFixed(0)} mil，或缩短并行长度/加地线隔离`, auto: false }],
        verify: 'SI 仿真或近场探头；关键网络实测眼图/抖动。'
      });
    }
  }
});

// ---------------------------------------------------------------------------
// PCB-102 相邻层平行走线
// ---------------------------------------------------------------------------
RULES.push({
  id: 'PCB-102',
  title: '相邻层走线平行（应正交）',
  gate: 'layout',
  category: 'layout',
  run(ctx) {
    const tracks = (ctx.design.board.tracks || []).filter((t) => t.width > 0 && segLen(t) > 1);
    if (!tracks.length) { ctx.skip(this, '没有走线数据', '需要 PCB 布局'); return; }
    const layers = [...new Set(tracks.map((t) => t.layerId))].sort((a, b) => a - b);
    const pairs = [];
    for (let i = 0; i < layers.length - 1; i++) {
      if (layers[i + 1] - layers[i] === 1 || (layers[i] === 1 && layers[i + 1] === 2)) pairs.push([layers[i], layers[i + 1]]);
    }
    const candidates = [];
    for (const [l1, l2] of pairs) {
      const A = tracks.filter((t) => t.layerId === l1);
      const B = tracks.filter((t) => t.layerId === l2);
      for (const a of A) {
        for (const b of B) {
          if (a.net === b.net) continue;
          if (angleDiff(segAngle(a), segAngle(b)) > 10 * Math.PI / 180) continue;
          const overlap = projectedOverlap(a, b);
          if (overlap < 400) continue; // >10mm 平行重叠才提示
          candidates.push({ a, b, overlap, l1, l2 });
        }
      }
    }
    candidates.sort((x, y) => y.overlap - x.overlap);
    for (const c of candidates.slice(0, 3)) {
      ctx.add(this, {
        title: `${c.a.net} / ${c.b.net} 在相邻层平行 ${(c.overlap * MIL2MM).toFixed(0)} mm`,
        severity: 'minor',
        location: { nets: [c.a.net, c.b.net], x: c.a.x1, y: c.a.y1 },
        observed: `L${c.l1} 与 L${c.l2} 同向平行，重叠 ${(c.overlap * MIL2MM).toFixed(1)} mm`,
        limit: '相邻层走线宜正交；长距离平行会层间串扰',
        margin: 0,
        formula: '重叠长度 = 两段在走向上的投影交集',
        evidence: [{ doc: 'PCB Layout 经验规则', locator: '相邻层正交', quote: '相邻层走线方向应相互正交', confidence: 'reference' }],
        judgment: '相邻层平行走线是“看不见的耦合电容”；短段无所谓，长段要改方向或加地平面隔离。',
        consequence: '层间串扰、共模噪声、EMC 变差。',
        fixes: [{ kind: 'manual', action: '改其中一层走向为垂直/45°，或中间加地平面', auto: false }],
        verify: 'SI 仿真/近场扫描；关键网络眼图。'
      });
    }
  }
});

// ---------------------------------------------------------------------------
// PCB-103 锐角/直角走线
// ---------------------------------------------------------------------------
RULES.push({
  id: 'PCB-103',
  title: '锐角/直角走线',
  gate: 'layout',
  category: 'layout',
  run(ctx) {
    const tracks = (ctx.design.board.tracks || []).filter((t) => t.width > 0 && segLen(t) > 1);
    if (!tracks.length) { ctx.skip(this, '没有走线数据', '需要 PCB 布局'); return; }
    const byEnd = new Map();
    const key = (x, y, layer) => `${Math.round(x / 0.5)},${Math.round(y / 0.5)},${layer}`;
    for (const t of tracks) {
      for (const [x, y, other] of [[t.x1, t.y1, { x: t.x2, y: t.y2 }], [t.x2, t.y2, { x: t.x1, y: t.y1 }]]) {
        const k = key(x, y, t.layerId);
        if (!byEnd.has(k)) byEnd.set(k, []);
        byEnd.get(k).push({ t, from: { x, y }, to: other });
      }
    }
    const found = [];
    for (const [k, arr] of byEnd) {
      if (arr.length < 2) continue;
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < arr.length; j++) {
          const a = arr[i], b = arr[j];
          if (a.t.net !== b.t.net) continue;
          const v1 = { x: a.to.x - a.from.x, y: a.to.y - a.from.y };
          const v2 = { x: b.to.x - b.from.x, y: b.to.y - b.from.y };
          const l1 = Math.hypot(v1.x, v1.y), l2 = Math.hypot(v2.x, v2.y);
          if (!l1 || !l2) continue;
          const cos = (v1.x * v2.x + v1.y * v2.y) / (l1 * l2);
          const interior = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
          if (interior < 75) found.push({ net: a.t.net, interior, x: a.from.x, y: a.from.y, layer: a.t.layerId });
        }
      }
    }
    found.sort((a, b) => a.interior - b.interior);
    for (const f of found.slice(0, 5)) {
      ctx.add(this, {
        title: `${f.net} 走线夹角 ${f.interior.toFixed(0)}°（锐角）`,
        severity: 'minor',
        location: { nets: [f.net], x: f.x, y: f.y },
        observed: `L${f.layer}，两段夹角 ${f.interior.toFixed(0)}°`,
        limit: '建议 ≥135°（45° 折线）；避免锐角/直角',
        margin: f.interior / 135,
        formula: '夹角 = arccos(v1·v2/(|v1||v2|))',
        evidence: [{ doc: 'PCB Layout 经验规则', locator: '走线角度', quote: '避免锐角和直角，用 45° 或圆弧', confidence: 'reference' }],
        judgment: '锐角在蚀刻时容易残留/过蚀，也是阻抗突变点；高频下还会尖端放电。',
        consequence: '阻抗不连续、EMI 辐射、蚀刻不良。',
        fixes: [{ kind: 'manual', action: '改为 45°/圆弧，或缩短该折点', auto: false }],
        verify: '目视/DRC；高速网络看 TDR 阻抗。'
      });
    }
  }
});

// ---------------------------------------------------------------------------
// PCB-104 悬空/残桩走线
// ---------------------------------------------------------------------------
RULES.push({
  id: 'PCB-104',
  title: '悬空/残桩走线',
  gate: 'layout',
  category: 'layout',
  run(ctx) {
    const tracks = (ctx.design.board.tracks || []).filter((t) => t.width > 0 && segLen(t) > 1);
    const pads = ctx.design.board.pads || [];
    const vias = ctx.design.board.vias || [];
    if (!tracks.length) { ctx.skip(this, '没有走线数据', '需要 PCB 布局'); return; }
    const pts = new Map();
    const key = (x, y, layer) => `${Math.round(x / 0.5)},${Math.round(y / 0.5)},${layer}`;
    const add = (x, y, layer, kind) => {
      const k = key(x, y, layer);
      if (!pts.has(k)) pts.set(k, []);
      pts.get(k).push(kind);
    };
    for (const t of tracks) { add(t.x1, t.y1, t.layerId, 'seg'); add(t.x2, t.y2, t.layerId, 'seg'); }
    const layers = Math.max(1, Number(ctx.design.board.layers) || 2);
    for (const p of pads) {
      if (p.drill > 0) for (let l = 1; l <= layers; l++) add(p.x, p.y, l, 'pad');
      else add(p.x, p.y, p.layerId, 'pad');
    }
    for (const v of vias) for (let l = 1; l <= layers; l++) add(v.x, v.y, l, 'via');
    const dangling = [];
    for (const t of tracks) {
      for (const [x, y] of [[t.x1, t.y1], [t.x2, t.y2]]) {
        const ks = [key(x, y, t.layerId)];
        let connected = false;
        for (const k of ks) {
          const arr = pts.get(k) || [];
          if (arr.some((v) => v !== 'seg') || arr.filter((v) => v === 'seg').length > 1) connected = true;
        }
        if (!connected && segLen(t) > 50) dangling.push({ net: t.net, x, y, len: segLen(t), layer: t.layerId });
      }
    }
    for (const d of dangling.slice(0, 5)) {
      ctx.add(this, {
        title: `${d.net} 存在悬空走线 ${(d.len * MIL2MM).toFixed(1)} mm`,
        severity: 'minor',
        location: { nets: [d.net], x: d.x, y: d.y },
        observed: `L${d.layer} 端点 (${d.x.toFixed(0)}, ${d.y.toFixed(0)}) 不接焊盘/过孔/其他走线`,
        limit: '不允许一端悬空的走线',
        margin: 0,
        formula: '端点连接性检查',
        evidence: [{ doc: 'PCB Layout 经验规则', locator: '悬空走线', quote: '不允许一端悬空的布线', confidence: 'reference' }],
        judgment: '悬空线是天线；还会在蚀刻后留下毛刺/短路风险。',
        consequence: 'EMI 辐射、偶发短路、DRC 报错。',
        fixes: [{ kind: 'manual', action: '删除悬空段，或补过孔/焊盘/连接', auto: false }],
        verify: '客户端 DRC + 目视。'
      });
    }
  }
});

// ---------------------------------------------------------------------------
// PCB-105 晶振布局
// ---------------------------------------------------------------------------
RULES.push({
  id: 'PCB-105',
  title: '晶振靠近 MCU 且地过孔包围',
  gate: 'layout',
  category: 'layout',
  run(ctx) {
    const xtals = ctx.byCategory('crystal');
    if (!xtals.length) return;
    const mcus = ctx.byCategory('mcu');
    const pads = ctx.design.board.pads || [];
    const vias = ctx.design.board.vias || [];
    for (const x of xtals) {
      const xp = pads.filter((p) => p.ref === x.ref);
      if (!xp.length) continue;
      let best = null;
      for (const m of mcus) {
        const mp = pads.filter((p) => p.ref === m.ref);
        for (const a of xp) for (const b of mp) {
          const d = Math.hypot(a.x - b.x, a.y - b.y) * MIL2MM;
          if (!best || d < best.d) best = { m, d };
        }
      }
      if (!best) continue;
      if (best.d > 15) {
        ctx.add(this, {
          title: `${x.ref} 距 ${best.m.ref} ${best.d.toFixed(1)} mm，偏远`,
          severity: best.d > 25 ? 'major' : 'minor',
          location: { refs: [x.ref, best.m.ref], nets: [...new Set(Object.values(x.pins))] },
          observed: `晶振到 MCU 最近焊盘 ${best.d.toFixed(1)} mm`,
          limit: '晶振尽量靠近 MCU（建议 ≤10~15 mm），走线短而粗',
          margin: best.d / 15,
          formula: '焊盘中心距（mm）',
          evidence: [{ doc: 'PCB Layout 经验规则', locator: '晶振布局', quote: '晶振要尽量靠近 IC，且布线要较粗', confidence: 'reference' }],
          judgment: '晶振走线是板上的“小天线”；拉远会增大负载电容/串扰，频偏和起振都变差。',
          consequence: '频偏、起振慢、EMC 辐射。',
          fixes: [{ kind: 'manual', action: '把晶振/负载电容挪到 MCU 旁，走线短且包地', auto: false }],
          verify: '频率计/示波器测频偏与起振；近场扫描。'
        });
      }
      const gndVias = vias.filter((v) => v.net === 'GND' && xp.some((p) => Math.hypot(v.x - p.x, v.y - p.y) * MIL2MM <= 3));
      if (!gndVias.length && vias.length) {
        ctx.add(this, {
          title: `${x.ref} 周围 3 mm 没有地过孔`,
          severity: 'minor',
          location: { refs: [x.ref], nets: [...new Set(Object.values(x.pins))] },
          observed: '晶振焊盘附近未识别到 GND 过孔',
          limit: '晶振外壳/地焊盘建议包地并多打过孔',
          margin: 0,
          formula: '焊盘到过孔距离 ≤3 mm',
          evidence: [{ doc: 'PCB Layout 经验规则', locator: '晶振包地', quote: '晶振外壳接地，周围包地', confidence: 'reference' }],
          judgment: '晶振不包地，时钟噪声会耦合到周边；外壳悬空还会变成辐射源。',
          consequence: '时钟抖动、EMI 超标。',
          fixes: [{ kind: 'manual', action: '晶振下方/周围加 GND 铜皮与过孔，外壳接地', auto: false }],
          verify: '近场探头/频谱；时钟相位噪声。'
        });
      }
    }
  }
});

// ---------------------------------------------------------------------------
// PCB-106 过孔环宽/钻孔
// ---------------------------------------------------------------------------
RULES.push({
  id: 'PCB-106',
  title: '过孔环宽与钻孔',
  gate: 'layout',
  category: 'layout',
  run(ctx) {
    const vias = ctx.design.board.vias || [];
    if (!vias.length) { ctx.skip(this, '没有过孔数据', '需要 PCB 布局'); return; }
    const minDrill = ctx.constraints.board?.min_drill_mil ?? 12;
    const minRing = ctx.constraints.board?.min_ring_mil ?? 4;
    for (const v of vias.slice(0, 50)) {
      const ring = (v.diameter - v.drill) / 2;
      if (v.drill >= minDrill && ring >= minRing) continue;
      ctx.add(this, {
        title: `过孔 (${v.x.toFixed(0)}, ${v.y.toFixed(0)}) 钻孔/环宽偏小`,
        severity: v.drill < minDrill * 0.7 || ring < minRing * 0.5 ? 'major' : 'minor',
        location: { nets: [v.net], x: v.x, y: v.y },
        observed: `钻孔 ${v.drill.toFixed(1)} mil，外径 ${v.diameter.toFixed(1)} mil，环宽 ${ring.toFixed(1)} mil`,
        limit: `钻孔 ≥ ${minDrill} mil，环宽 ≥ ${minRing} mil`,
        margin: Math.min(v.drill / minDrill, ring / minRing),
        formula: `环宽 = (外径 − 钻孔)/2 = (${v.diameter} − ${v.drill})/2 = ${ring.toFixed(1)} mil`,
        evidence: [{ doc: 'PCB 制造能力经验值', locator: 'via drill / annular ring', quote: '', confidence: 'reference' }],
        judgment: '环宽太小，钻孔偏一点就破环；批量良率会教你做人。',
        consequence: '过孔开路/微裂，随机失效。',
        fixes: [{ kind: 'manual', action: '加大外径或减小钻孔，按板厂能力留环宽', auto: false }],
        verify: '板厂 DFM 报告；切片。'
      });
    }
  }
});

module.exports = RULES;
