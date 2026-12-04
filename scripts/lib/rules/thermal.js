'use strict';
// 热与载流：LDO 结温/压差、MOS 导通与开关损耗、IPC-2221 走线载流。

const { formatEng, parseValue } = require('../units');

const RTH_BY_PACKAGE = [
  [/SOT-?223/i, 60], [/SOT-?89/i, 100], [/TO-?252|DPAK/i, 45], [/TO-?220/i, 50],
  [/SOP-?8|SOIC-?8/i, 120], [/QFN|DFN/i, 45], [/SOT-?23/i, 250], [/TO-?92/i, 200]
];

function rthJa(card, part) {
  if (card?.thermal?.rth_ja_cw) return card.thermal.rth_ja_cw;
  const pkg = card?.package || part.footprint || '';
  for (const [re, v] of RTH_BY_PACKAGE) if (re.test(pkg)) return v;
  return null;
}

function pinNet(part, re) {
  for (const [pin, name] of Object.entries(part.pinNames || {})) {
    if (re.test(String(name || '').trim())) return part.pins[pin];
  }
  return null;
}

const RULES = [];

// ---------------------------------------------------------------------------
// THM-001 LDO 结温与压差
// ---------------------------------------------------------------------------
RULES.push({
  id: 'THM-001',
  title: 'LDO 结温与压差',
  gate: 'schematic',
  category: 'thermal',
  run(ctx) {
    for (const u of ctx.byCategory('ldo')) {
      const card = ctx.facts.find(u);
      if (!card) { ctx.skip(this, `${u.ref} 缺少数据手册`, '无法计算结温/压差'); continue; }
      const vinNet = pinNet(u, /^(VIN|IN|INPUT|VI)$/i) || supplyNet(u, ctx);
      const voutNet = pinNet(u, /^(VOUT|OUT|OUTPUT|VO)$/i) || outputNet(u, ctx, card);
      if (!vinNet || !voutNet) { ctx.skip(this, `${u.ref} 引脚名无法识别`, '需要 VIN/VOUT 引脚名'); continue; }

      const vinMax = ctx.vmax(vinNet), vinMin = ctx.vmin(vinNet), voutNom = ctx.vnom(voutNet);
      const iout = ctx.loadCurrent(voutNet) ?? u.props?.Iout ?? null;
      const rth = rthJa(card, u);
      const tjmax = ctx.limit(card, 'thermal.tj_max_c').value ?? card.abs_max?.tj;
      const dropout = card.recommended?.dropout_v ?? card.electrical?.dropout_v;
      const iq = card.recommended?.iq_a ?? card.electrical?.iq_a ?? 0.005;

      // 压差
      if (dropout != null && vinMin != null && voutNom != null) {
        const headroom = vinMin - voutNom;
        if (headroom < dropout) {
          ctx.add(this, {
            title: `${u.ref} 压差不足（${headroom.toFixed(2)} V < ${dropout} V）`,
            severity: headroom < dropout * 0.7 ? 'critical' : 'major',
            location: { refs: [u.ref], nets: [vinNet, voutNet] },
            observed: `${vinNet} 最低 ${vinMin.toFixed(2)} V，输出 ${voutNom} V`,
            limit: `压差 ${dropout} V（最大负载）`,
            margin: headroom / dropout,
            formula: `V_dropout = Vin,min − Vout = ${vinMin.toFixed(2)} − ${voutNom} = ${headroom.toFixed(2)} V`,
            evidence: [ctx.citation(card, 'recommended.dropout_v')],
            judgment: 'LDO 的压差随负载和温度变大；常温轻载能稳压，不代表高温满载能稳压。',
            consequence: '输入跌落/低温启动时输出掉出稳压区，MCU 复位、通信误码。',
            fixes: [{ kind: 'manual', action: '提高输入电压下限、降低负载或改用低压差/开关电源', auto: false }],
            verify: '在 Vin,min、Iout,max、最高温度下实测输出与纹波。'
          });
        }
      }

      if (iout == null) {
        ctx.skip(this, `${u.ref} 缺少实际负载电流`, '在 constraints.loads 中声明该轨电流后可算结温');
        continue;
      }
      if (rth == null || tjmax == null) {
        ctx.skip(this, `${u.ref} 缺少热阻/Tjmax`, `封装 ${card.package || u.footprint}`);
        continue;
      }
      const p = (vinMax - voutNom) * iout + vinMax * iq;
      const tj = (ctx.design.ambient.max_c ?? 25) + p * rth;
      const margin = tjmax - tj;
      if (margin >= 15) continue;
      const severity = margin < 0 ? 'critical' : margin < 10 ? 'major' : 'minor';
      const tjShown = Math.min(tj, tjmax + 100);
      ctx.add(this, {
        title: `${u.ref} 结温 ${tjShown.toFixed(0)}°C，距 Tjmax 仅 ${(tjmax - tjShown).toFixed(0)}°C`,
        severity,
        location: { refs: [u.ref], nets: [vinNet, voutNet] },
        observed: `${vinMax.toFixed(1)} V → ${voutNom} V @ ${iout.toFixed(2)} A，Ta ${ctx.design.ambient.max_c ?? 25}°C`,
        limit: `Tjmax ${tjmax}°C，建议留 ≥ 15°C${tj > tjmax + 100 ? '（计算值已远超模型范围，按热失控处理）' : ''}`,
        margin: (tjmax - tjShown) / tjmax,
        formula: `P = (Vin−Vout)·Iout + Vin·Iq = ${p.toFixed(2)} W；Tj = Ta + P·RθJA = ${(ctx.design.ambient.max_c ?? 25)} + ${p.toFixed(2)}×${rth} = ${tj.toFixed(0)}°C`,
        evidence: [ctx.citation(card, 'thermal.rth_ja_cw'), ctx.citation(card, 'thermal.tj_max_c')],
        judgment: '线性稳压的功耗是 (Vin−Vout)×I，不是“效率 60%”这种账面话。SOT-223 在无铜皮时 RθJA 可以到 100°C/W 以上。',
        consequence: '热保护/热关断、输出跌落；长期高温加速键合线疲劳。',
        fixes: [
          { kind: 'manual', action: '加大铜皮/过孔阵列、降低 Vin 或改开关电源；必要时加散热片', auto: false },
          { kind: 'manual', action: `把负载降到 ≤ ${(((tjmax - 15) - (ctx.design.ambient.max_c ?? 25)) / rth / (vinMax - voutNom)).toFixed(2)} A 可满足 15°C 余量`, auto: false }
        ],
        verify: '按实际铜皮面积修正 RθJA；满载高温老化时用热电偶/热像仪测壳温反推 Tj。'
      });
    }
  }
});

// ---------------------------------------------------------------------------
// THM-002 MOS 结温与 SOA
// ---------------------------------------------------------------------------
RULES.push({
  id: 'THM-002',
  title: 'MOSFET 结温与安全工作区',
  gate: 'schematic',
  category: 'thermal',
  run(ctx) {
    for (const q of ctx.byCategory('mosfet')) {
      const card = ctx.facts.find(q);
      if (!card) { ctx.skip(this, `${q.ref} 缺少数据手册`, '无法计算 Rds(on) 与 SOA'); continue; }
      const dNet = pinNet(q, /^(D|DRAIN|VD|SW|PH)$/i);
      const sNet = pinNet(q, /^(S|SOURCE|VS)$/i);
      const gNet = pinNet(q, /^(G|GATE)$/i);
      if (!dNet || !sNet) { ctx.skip(this, `${q.ref} 引脚名无法识别`, '需要 D/S/G 引脚名'); continue; }
      const rds25 = card.electrical?.rds_on_ohm;
      const coeff = card.electrical?.rds_on_temp_coeff ?? 0.008;
      const rth = rthJa(card, q);
      const tjmax = ctx.limit(card, 'thermal.tj_max_c').value ?? card.abs_max?.tj;
      if (rds25 == null || rth == null || tjmax == null) {
        ctx.skip(this, `${q.ref} 缺少 Rds(on)/RθJA/Tjmax`, '');
        continue;
      }
      const i = ctx.loadCurrent(dNet) ?? ctx.loadCurrent(sNet) ?? q.props?.Iload ?? null;
      if (i == null) { ctx.skip(this, `${q.ref} 缺少负载电流`, '在 constraints.loads 中声明'); continue; }
      const vds = (ctx.vmax(dNet) ?? 0) - (ctx.vmin(sNet) ?? 0);
      if (!(vds > 0)) { ctx.skip(this, `${q.ref} 无法确定 VDS`, `${dNet} / ${sNet}`); continue; }

      let tj = ctx.design.ambient.max_c ?? 25;
      let p = 0, rds = rds25;
      for (let k = 0; k < 4; k++) {
        rds = rds25 * (1 + coeff * (tj - 25));
        p = i * i * rds;
        tj = (ctx.design.ambient.max_c ?? 25) + p * rth;
      }
      // 开关损耗（有频率与 Qg 才估）
      const f = ctx.constraints.switching?.frequency_hz ?? q.props?.fsw;
      const qg = card.electrical?.qg_nc;
      const ig = ctx.constraints.switching?.gate_current_a ?? null;
      let psw = 0;
      if (f && qg && ig) psw = vds * i * (qg * 1e-9 / ig) * f;
      const pTotal = p + psw;
      tj = (ctx.design.ambient.max_c ?? 25) + pTotal * rth;
      const margin = tjmax - tj;

      if (margin < 25) {
        const severity = margin < 0 ? 'critical' : margin < 15 ? 'major' : 'minor';
        ctx.add(this, {
          title: `${q.ref} 结温 ${tj.toFixed(0)}°C（Rds(on) 热态 ${formatEng(rds, 'Ω')}）`,
          severity,
          location: { refs: [q.ref], nets: [dNet, sNet, gNet].filter(Boolean) },
          observed: `${i.toFixed(2)} A，VDS ${vds.toFixed(1)} V，P ${pTotal.toFixed(2)} W`,
          limit: `Tjmax ${tjmax}°C，建议 ≤ ${tjmax - 25}°C`,
          margin: margin / tjmax,
          formula: `Rds(Tj)=Rds25·(1+α·(Tj−25))，P=I²R+0.5·VDS·I·(tr+tf)·f；Tj=Ta+P·RθJA=${tj.toFixed(0)}°C`,
          evidence: [ctx.citation(card, 'electrical.rds_on_ohm'), ctx.citation(card, 'thermal.rth_ja_cw')],
          judgment: 'MOS 的 Rds(on) 是 25°C 的数，热态会翻倍；选型只看常温 Rds(on) 的人，夏天会回来找你。',
          consequence: '热失控/热关断；长期高温下封装焊线疲劳，最终短路。',
          fixes: [{ kind: 'manual', action: '换更低 Rds(on)/更大封装、加铜皮与散热过孔、降低开关频率或加大驱动电流', auto: false }],
          verify: '按实际 RθJA（含铜皮）与最高 Ta 复算；满载热像仪确认壳温。'
        });
      }

      // VGS 绝对最大
      const vgs = ctx.vmax(gNet) ?? null;
      const vgsMax = ctx.limit(card, 'abs_max.vgs').value;
      if (vgs != null && vgsMax != null && vgs > vgsMax) {
        ctx.add(this, {
          title: `${q.ref} 栅源电压 ${vgs.toFixed(1)} V 超过 VGS,max`,
          severity: 'critical',
          location: { refs: [q.ref], nets: [gNet, sNet] },
          observed: `${vgs.toFixed(1)} V`,
          limit: `${vgsMax} V`,
          margin: vgs / vgsMax,
          formula: `VGS,max = ${vgsMax} V`,
          evidence: [ctx.citation(card, 'abs_max.vgs')],
          judgment: '栅氧击穿是瞬时的，钳位/稳压必须做在栅极上，不能靠“一般不会那么高”。',
          consequence: '栅极击穿、常通、炸管。',
          fixes: [{ kind: 'manual', action: '加 12~18V 栅极钳位（齐纳/TVS）或改驱动电平', auto: false }],
          verify: '最坏工况下示波器测 VGS，含关断振铃。'
        });
      }

      // SOA（若有浪涌工况）
      const peak = (ctx.constraints.loads || []).find((l) => l.ref === q.ref || l.net === dNet);
      const soa = card.electrical?.soa;
      if (peak && soa && peak.peak_current && peak.duration_ms) {
        const pts = [...soa].sort((a, b) => a.t_ms - b.t_ms);
        let allowed = null;
        for (let k = 1; k < pts.length; k++) {
          if (peak.duration_ms <= pts[k].t_ms) {
            const t0 = Math.log10(pts[k - 1].t_ms), t1 = Math.log10(pts[k].t_ms);
            const x = Math.log10(Math.max(1e-3, peak.duration_ms));
            const r = (x - t0) / (t1 - t0);
            allowed = Math.exp(Math.log(pts[k - 1].id) + r * (Math.log(pts[k].id) - Math.log(pts[k - 1].id)));
            break;
          }
        }
        if (allowed != null && peak.peak_current > allowed) {
          ctx.add(this, {
            title: `${q.ref} 浪涌电流超出 SOA（${peak.peak_current} A @ ${peak.duration_ms} ms）`,
            severity: peak.peak_current > allowed * 1.5 ? 'critical' : 'major',
            location: { refs: [q.ref], nets: [dNet, sNet] },
            observed: `${peak.peak_current} A / ${peak.duration_ms} ms`,
            limit: `SOA 插值允许 ${allowed.toFixed(1)} A`,
            margin: peak.peak_current / allowed,
            formula: 'SOA 曲线在对数时间轴线性插值',
            evidence: [ctx.citation(card, 'electrical.soa')],
            judgment: 'SOA 不是“瞬时能扛”的玄学，是硅片热容的物理边界；热插拔/容性负载必须按 SOA 算。',
            consequence: '一次浪涌就击穿，表现为“插拔电源时偶发炸机”。',
            fixes: [{ kind: 'manual', action: '加软启动/限流、增大 MOS 或降低浪涌能量', auto: false }],
            verify: '按实际浪涌波形（示波器）对照 SOA 曲线，留 30% 余量。'
          });
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// THM-004 走线/过孔载流
// ---------------------------------------------------------------------------
RULES.push({
  id: 'THM-004',
  title: '走线载流能力（IPC-2221）',
  gate: 'layout',
  category: 'thermal',
  run(ctx) {
    const tracks = ctx.design.board.tracks || [];
    if (!tracks.length) { ctx.skip(this, '没有 PCB 走线数据', '需要 .epcb2 布局'); return; }
    for (const [netName, rail] of ctx.design.rails) {
      const i = ctx.loadCurrent(netName) ?? rail.maxCurrent;
      if (i == null || i < 0.5) continue;
      const netTracks = tracks.filter((t) => t.net === netName && t.width > 0);
      if (!netTracks.length) continue;
      const oz = ctx.design.board.copperOz || 1;
      const thickMil = 1.378 * oz;
      const best = netTracks.map((t) => {
        const external = t.layerId === 1 || t.layerId === 2;
        const k = external ? 0.048 : 0.024;
        const dt = 10;
        const area = (i / (k * dt ** 0.44)) ** (1 / 0.725); // mil²
        const required = area / thickMil;
        return { ...t, required, external };
      }).sort((a, b) => (a.width / a.required) - (b.width / b.required))[0];
      const ratio = best.width / best.required;
      if (ratio >= 1.2) continue;
      const severity = ratio < 0.8 ? 'major' : 'minor';
      ctx.add(this, {
        title: `${netName} 走线宽度 ${best.width.toFixed(0)} mil < 建议 ${best.required.toFixed(0)} mil`,
        severity,
        location: { refs: [], nets: [netName], x: best.x1, y: best.y1 },
        observed: `最窄 ${best.width.toFixed(1)} mil，${best.external ? '外层' : '内层'}，${oz} oz`,
        limit: `${i} A 下 ΔT=10°C 需 ${best.required.toFixed(1)} mil`,
        margin: ratio,
        formula: `IPC-2221: A = (I/(k·ΔT^0.44))^(1/0.725)，k=${best.external ? 0.048 : 0.024}；W = A/(1.378·oz)`,
        evidence: [{ doc: 'IPC-2221 载流公式', locator: '6.2 Conductor Spacing/Current', quote: '', confidence: 'reference' }],
        judgment: '载流不是“通得过电流”就行，10°C 温升是长期可靠性的经验线；内层散热差，同样宽度只能算一半。',
        consequence: '走线发热、长期氧化/开路；大电流时压降导致远端欠压。',
        fixes: [{ kind: 'manual', action: `加宽到 ≥ ${best.required.toFixed(0)} mil，或并行走线/开窗加锡/改内层`, auto: false }],
        verify: '满载温升实测 ≤ 10~20°C；压降按最长路径复算。'
      });
    }

    // 过孔
    for (const [netName, rail] of ctx.design.rails) {
      const i = ctx.loadCurrent(netName) ?? rail.maxCurrent;
      if (i == null || i < 1) continue;
      const vias = (ctx.design.board.vias || []).filter((v) => v.net === netName);
      if (!vias.length) continue;
      const perVia = 1.0;
      const need = Math.ceil(i / perVia);
      if (vias.length >= need) continue;
      ctx.add(this, {
        title: `${netName} 过孔数量 ${vias.length} < 建议 ${need}`,
        severity: 'minor',
        location: { refs: [], nets: [netName] },
        observed: `${vias.length} 个过孔承载 ${i} A`,
        limit: `按 1 A/过孔（0.3 mm 钻）保守估算需 ${need} 个`,
        margin: vias.length / need,
        formula: 'I_via ≈ 1 A @ 0.3 mm drill, 1 oz, ΔT 10°C',
        evidence: [{ doc: '过孔载流经验值', locator: 'via current capacity', quote: '', confidence: 'reference' }],
        judgment: '一个大电流网络只放一个过孔，是新手最常见的“看不见的保险丝”。',
        consequence: '过孔发热/开路，表现为随机掉电或局部烧板。',
        fixes: [{ kind: 'manual', action: `增加到 ≥ ${need} 个过孔并均匀分布`, auto: false }],
        verify: '满载热像仪看过孔温升。'
      });
    }
  }
});

// ---------------------------------------------------------------------------
function supplyNet(part, ctx) {
  for (const n of Object.values(part.pins)) {
    const r = ctx.rail(n);
    if (r && !r.ground && r.nominal > 0) return n;
  }
  return null;
}

function outputNet(part, ctx, card) {
  const vout = card.recommended?.vout;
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

module.exports = RULES;
