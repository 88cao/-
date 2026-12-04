'use strict';
// 语义层：跨数据手册的“人会想、ERC 不会想”的检查。LLM 只负责提出候选，
// 这里负责约束引用、去重和降级；任何引用不存在的位号/网络都会被丢弃。

const { chat } = require('./llm');

const SYSTEM = `你是一位有 40 年经验的硬件总工程师，做过电源、模拟、数字、EMC、安规和量产导入。
你的任务不是复述 ERC，而是做“跨数据手册的语义与电气安全裕量审查”。

纪律：
1. 只报原理图/网表/布局中真实存在的问题；每个结论必须引用存在的位号与网络名。
2. 没有数据手册依据时，不要把猜测写成违规；severity 用 "needs_data"，并在 observed 里说明缺什么。
3. 不重复 ERC 能查的（未连接、单端网络、重复位号）。
4. 重点关注：电源时序、跨电压域、总线终端/偏置、地回流、保护器件配合、配置脚、热路径、老化后的余量。
5. 语言用工程师口语，短句，讲清“现场会怎么坏”。不要营销词。
6. 只输出 JSON，不要 markdown 代码块。`;

function buildBrief(design, facts, constraints, existing) {
  const parts = [...design.parts.values()].map((p) => ({
    ref: p.ref,
    value: p.value,
    mpn: p.mpn,
    category: p.category,
    footprint: p.footprint,
    pins: p.pins,
    pinNames: p.pinNames
  }));
  const nets = [...design.nets.values()].map((n) => ({ name: n.name, pins: n.pins, power: !!n.isPower }));
  const rails = [...design.rails.values()].map((r) => ({
    net: r.net, nominal: r.nominal, min: r.min, max: r.max, maxCurrent: r.maxCurrent, source: r.source
  }));
  const cardSummaries = [];
  for (const p of design.parts.values()) {
    const c = facts.find(p);
    if (!c) continue;
    cardSummaries.push({
      ref: p.ref,
      mpn: c.mpn,
      confidence: c.confidence,
      abs_max: c.abs_max,
      recommended: c.recommended,
      thermal: c.thermal,
      electrical: c.electrical,
      sequencing: c.sequencing,
      source: (c.source || []).map((s) => ({ doc: s.doc, locator: s.locator }))
    });
  }
  const known = existing.map((f) => ({ rule: f.rule, title: f.title, refs: f.location?.refs || [], nets: f.location?.nets || [] }));
  return {
    project: design.project.name,
    ambient: constraints.ambient || {},
    lifetime: constraints.lifetime || {},
    environment: constraints.environment || {},
    rails,
    interfaces: design.interfaces,
    parts,
    nets,
    factCards: cardSummaries,
    alreadyFound: known
  };
}

function validate(semantic, design) {
  const out = [];
  const problems = [];
  const refs = new Set(design.parts.keys());
  const nets = new Set(design.nets.keys());
  const allowed = new Set(['veto', 'critical', 'major', 'minor', 'info', 'needs_data']);
  const arr = Array.isArray(semantic) ? semantic : semantic?.findings;
  if (!Array.isArray(arr)) {
    problems.push('LLM 返回不是 findings 数组');
    return { findings: out, problems };
  }
  let i = 0;
  for (const f of arr) {
    i++;
    if (!f || typeof f !== 'object') continue;
    const badRefs = (f.refs || []).filter((r) => !refs.has(r));
    const badNets = (f.nets || []).filter((n) => !nets.has(n));
    if (badRefs.length || badNets.length) {
      problems.push(`丢弃 ${f.title || f.id || i}: 不存在的位号 ${badRefs.join(',')} 或网络 ${badNets.join(',')}`);
      continue;
    }
    if (!f.title) { problems.push(`丢弃第 ${i} 条: 缺少 title`); continue; }
    const severity = allowed.has(f.severity) ? f.severity : 'needs_data';
    out.push({
      rule: 'SEM-001',
      id: `SEM-001:${i}:${(f.refs || []).join(',')}`,
      title: String(f.title).slice(0, 120),
      severity,
      gate: 'schematic',
      location: { refs: f.refs || [], nets: f.nets || [] },
      observed: f.observed || '',
      limit: f.limit || '',
      margin: typeof f.margin === 'number' ? f.margin : null,
      formula: f.formula || '',
      evidence: [{ doc: '语义审查（LLM，需工程师复核）', locator: 'cross-datasheet reasoning', quote: f.evidence || '', confidence: severity === 'needs_data' ? 'draft' : 'reference' }],
      judgment: f.judgment || '',
      consequence: f.consequence || '',
      fixes: Array.isArray(f.fixes) ? f.fixes : [],
      verify: f.verify || '工程师按原理图与实测复核。'
    });
  }
  return { findings: out, problems };
}

function similarity(a, b) {
  const A = new Set(String(a).replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').split(''));
  const B = new Set(String(b).replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').split(''));
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / Math.max(1, Math.min(A.size, B.size));
}

function dedupe(findings, baseline = []) {
  const out = [];
  for (const f of findings) {
    // Drop a semantic candidate that restates an existing deterministic finding
    // on the same refs/nets. LLMs like to rephrase "TVS clamp too high".
    const echoes = baseline.some((b) => {
      const refs = (b.location?.refs || []).filter((r) => (f.location.refs || []).includes(r));
      const nets = (b.location?.nets || []).filter((n) => (f.location.nets || []).includes(n));
      return refs.length > 0 && nets.length > 0 && similarity(b.title, f.title) > 0.3;
    });
    if (echoes) continue;
    const dup = out.find((x) =>
      similarity(x.title, f.title) > 0.72 &&
      (x.location.refs || []).some((r) => (f.location.refs || []).includes(r))
    );
    if (!dup) out.push(f);
  }
  return out;
}

async function semanticReview(design, facts, constraints, existing, opts = {}) {
  const brief = buildBrief(design, facts, constraints, existing);
  const user = `请审查下面这块板的工程数据。只输出 JSON：
{"findings":[{"title":"","severity":"critical|major|minor|info|needs_data","refs":["U1"],"nets":["VIN"],"observed":"","limit":"","formula":"","judgment":"","consequence":"","fixes":[{"kind":"manual","ref":"","value":"","action":""}],"verify":"","evidence":"引用的事实卡/手册条目"}]}

已发现的问题（不要重复）：
${JSON.stringify(brief.alreadyFound, null, 1)}

工程数据：
${JSON.stringify(brief, null, 1)}

最多 8 条，按现场风险排序。每条必须能落到具体位号/网络；没有依据的写 needs_data。`;

  const raw = await chat({ system: SYSTEM, user, ...opts });
  const { findings, problems } = validate(raw, design);
  return { findings: dedupe(findings), problems, briefSize: JSON.stringify(brief).length };
}

module.exports = { semanticReview, buildBrief, validate, dedupe, SYSTEM };
