'use strict';
// BOM 一致性：原理图 Value 与器件库实际 MPN 的参数必须一致。
// EasyEDA 允许改 Value 而不换 Device，结果 BOM 仍然买旧料——这是量产最常见的坑之一。

const { formatEng } = require('../units');

const RULES = [];

RULES.push({
  id: 'BOM-001',
  title: '原理图 Value 与器件实际 MPN 不一致',
  gate: 'schematic',
  category: 'bom',
  run(ctx) {
    for (const p of ctx.parts()) {
      if (!p.declaredParsed || !p.parsed) continue;
      const declared = p.declaredParsed.value;
      const actual = p.parsed.value;
      if (!Number.isFinite(declared) || !Number.isFinite(actual) || actual <= 0) continue;
      if (['other', 'connector', 'testpoint', 'switch', 'motor', 'buzzer'].includes(p.category)) continue;
      const ratio = declared / actual;
      if (ratio <= 1.2 && ratio >= 0.8) continue;
      const isCap = p.category === 'capacitor';
      const isRes = p.category === 'resistor';
      const dec = isCap ? formatEng(declared, 'F') : isRes ? formatEng(declared, 'Ω') : String(declared);
      const act = isCap ? formatEng(actual, 'F') : isRes ? formatEng(actual, 'Ω') : String(actual);
      let severity = 'major';
      const criticalNet = Object.values(p.pins).some((n) => /FB|COMP|EN|BOOT|RT|CLK|VCAP|RESET|BOOT0/i.test(n || ''));
      if (isCap) {
        if (declared >= 1e-6 && actual < declared / 10) severity = 'critical';
      } else if (criticalNet && (ratio > 8 || ratio < 0.125)) {
        severity = 'critical';
      }
      ctx.add(this, {
        title: `${p.ref} 原理图写 ${p.value || dec}，实际 MPN ${p.mpn || '未知'} 是 ${act}`,
        severity,
        location: { refs: [p.ref], nets: [...new Set(Object.values(p.pins))] },
        observed: `Value=${p.value || dec}；Device=${p.mpn || '?'}（${p.comment || '无描述'}）`,
        limit: 'BOM 采购的是 Device 对应 MPN，Value 只是注释；两者必须一致',
        margin: Math.min(ratio, 1 / ratio),
        formula: `declared / actual = ${dec} / ${act} = ${ratio.toFixed(2)}`,
        evidence: [{ doc: `器件库 ${p.mpn || '?'}`, locator: 'device description', quote: p.comment || '', confidence: 'reference' }],
        judgment: '改 Value 不改 Device，BOM 仍然买旧料；调试时“按原理图算”和“按实物焊”是两套参数，批量必炸。',
        consequence: '分压比/滤波/去耦全错；轻则功能异常，重则过压/过流。',
        fixes: [{
          kind: 'manual',
          action: `确认实际要用的料：要么把 Value 改成 ${act}，要么把 Device 换成 ${dec} 对应的 MPN，并同步 BOM`,
          auto: false
        }],
        verify: '导出 BOM，逐行核对 Designator / Value / Manufacturer Part 三列；再按实物复算关键参数。'
      });
    }
  }
});

RULES.push({
  id: 'BOM-002',
  title: '关键阻容没有值/MPN',
  gate: 'schematic',
  category: 'bom',
  run(ctx) {
    for (const p of ctx.parts()) {
      if (!['resistor', 'capacitor', 'inductor'].includes(p.category)) continue;
      if (p.dnp) continue;
      // Only a project with a device library (eprj2) can tell us the purchased
      // part; a hand-authored .eprj3 has no MPN metadata to check.
      if (!p.deviceMpn) continue;
      const hasValue = (p.value && p.value.trim()) || Number.isFinite(p.declaredParsed?.value);
      const hasMpn = p.mpn && !/^(Res_0603|CAP_0603|Inductor)$/i.test(p.mpn);
      if (hasValue && hasMpn) continue;
      // .eprj3 hand-authored parts may have a value but no device metadata at all;
      // only report "no MPN" when the project actually carries a device library.
      if (hasValue && !p.deviceMpn && !p.comment) continue;
      ctx.add(this, {
        title: `${p.ref} 没有可采购的值/MPN`,
        severity: 'needs_data',
        location: { refs: [p.ref], nets: [...new Set(Object.values(p.pins))] },
        observed: `Value=${p.value || '空'}；Device=${p.mpn || '空'}；描述=${p.comment || '空'}`,
        limit: 'BOM 必须有 Value 或 Manufacturer Part，装配图/采购才能落地',
        margin: 0,
        formula: '—',
        evidence: [{ doc: 'BOM 完整性检查', locator: 'Value / MPN', quote: '', confidence: 'reference' }],
        judgment: '“空值”在打样时会被随便补一个料；调试时你按什么算？这是批量一致性最隐蔽的来源。',
        consequence: '采购随意替代、阻容值/耐压不符，批次性能漂移。',
        fixes: [{ kind: 'manual', action: '补 Value（阻值/容值/耐压/介质）并绑定具体 MPN/LCSC 编号', auto: false }],
        verify: '导出 BOM，确认每一行都有 Value 与 Manufacturer Part。'
      });
    }
  }
});

module.exports = RULES;
