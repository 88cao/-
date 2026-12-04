'use strict';
// Rule registry + the shared review context. A rule is a pure function of the
// design model, fact cards and constraints; it never reads files or the CLI.

const { getPath } = require('../facts');
const { formatEng, parseValue } = require('../units');

const SEVERITY_ORDER = ['needs_data', 'info', 'minor', 'major', 'critical', 'veto'];
const SEVERITY_WEIGHT = { veto: 1000, critical: 40, major: 15, minor: 5, info: 0, needs_data: 0 };
const SEVERITY_LABEL = {
  veto: '禁止投产',
  critical: '重大风险',
  major: '需整改',
  minor: '建议优化',
  info: '提示',
  needs_data: '资料不足'
};

class ReviewContext {
  constructor(design, facts, constraints, opts = {}) {
    this.design = design;
    this.facts = facts;
    this.constraints = constraints || {};
    this.opts = opts;
    this.findings = [];
    this.skipped = [];
    this.assumptions = [];
    this.registry = [];
  }

  add(rule, finding) {
    const f = {
      rule: rule.id,
      title: finding.title,
      severity: finding.severity || 'minor',
      gate: finding.gate || rule.gate || 'schematic',
      location: finding.location || {},
      observed: finding.observed || '',
      limit: finding.limit || '',
      margin: finding.margin ?? null,
      formula: finding.formula || '',
      evidence: finding.evidence || [],
      judgment: finding.judgment || '',
      consequence: finding.consequence || '',
      fixes: finding.fixes || [],
      verify: finding.verify || '',
      assumption: finding.assumption || false
    };
    f.id = finding.id || `${rule.id}:${(f.location.refs || []).join(',') || 'design'}`;
    this.findings.push(f);
    return f;
  }

  skip(rule, reason, detail = '') {
    this.skipped.push({ rule: rule.id, title: rule.title, reason, detail });
  }

  assume(text) {
    if (!this.assumptions.includes(text)) this.assumptions.push(text);
  }

  part(ref) { return this.design.parts.get(ref); }
  rail(net) { return this.design.rail(net); }
  netPins(net) { return this.design.pinsOnNet(net); }
  parts() { return [...this.design.parts.values()]; }
  byCategory(...c) { return this.design.partsOfCategory(...c); }

  /** Worst-case voltage on a net, or null if the net is not a known rail. */
  vmax(net) { const r = this.design.voltageRange(net); return r ? r.max : null; }
  vmin(net) { const r = this.design.voltageRange(net); return r ? r.min : null; }
  vnom(net) { const r = this.design.voltageRange(net); return r ? r.nominal : null; }

  /**
   * Read a limit from a card with evidence grading.
   * hard  = verified (may be a violation)
   * soft  = reference (may be a finding, flagged for re-check)
   * none  = draft/unverified (needs_data only)
   */
  limit(card, dotted, label = dotted) {
    if (!card) return { value: null, grade: 'none', label, card: null };
    const value = getPath(card, dotted);
    if (value == null || (typeof value === 'number' && !Number.isFinite(value))) {
      return { value: null, grade: 'none', label, card };
    }
    const grade = card.confidence === 'verified' ? 'hard' : card.confidence === 'reference' ? 'soft' : 'none';
    return { value, grade, label, card, citation: citationOf(card, dotted) };
  }

  citation(card, dotted) {
    return citationOf(card, dotted);
  }

  /** Sum of load currents specified for a rail (A), or null if none declared. */
  loadCurrent(net) {
    const loads = this.constraints.loads || [];
    let sum = 0;
    let found = false;
    for (const l of loads) {
      if (l.rail === net || l.net === net) {
        const i = Number(l.current ?? l.current_a ?? 0);
        if (Number.isFinite(i)) { sum += i; found = true; }
      }
    }
    if (found) return sum;
    return null;
  }

  /** All resistors directly between two nets. */
  resistorsBetween(a, b) {
    return this.byCategory('resistor').filter((r) => {
      const nets = new Set(Object.values(r.pins));
      return nets.has(a) && nets.has(b);
    });
  }

  capsOn(net) {
    return this.byCategory('capacitor').filter((c) => Object.values(c.pins).includes(net));
  }

  addFixForValue(ref, newValue, reason) {
    return {
      kind: 'set_value',
      ref,
      value: newValue,
      reason,
      auto: true
    };
  }
}

function citationOf(card, dotted) {
  const src = (card.source || [])[0];
  if (!src) return { doc: card.mpn || card.id || '未注明', locator: '', quote: '', confidence: card.confidence };
  return {
    doc: src.doc || card.mpn || card.id,
    rev: src.rev || '',
    locator: src.locator || (src.page ? `p.${src.page}` : ''),
    quote: src.quote || '',
    url: src.url || '',
    confidence: card.confidence,
    field: dotted
  };
}

function capSeverity(ctx, finding, grade) {
  if (grade === 'none') return 'needs_data';
  if (grade === 'soft' && SEVERITY_ORDER.indexOf(finding.severity) > SEVERITY_ORDER.indexOf('major')) {
    return 'major';
  }
  return finding.severity;
}

function score(findings) {
  let s = 0;
  let veto = false;
  for (const f of findings) {
    s += SEVERITY_WEIGHT[f.severity] || 0;
    if (f.severity === 'veto') veto = true;
  }
  const value = veto ? 0 : Math.max(0, 100 - s);
  let verdict;
  if (veto) verdict = '禁止投产：存在安全/失效底线问题';
  else if (value >= 90) verdict = '可进入下一阶段（遗留项按清单闭环）';
  else if (value >= 75) verdict = '有条件通过：先闭环重大项';
  else if (value >= 55) verdict = '不通过：需整改后复评';
  else verdict = '推翻重来：风险不可接受';
  return { score: Math.round(value), verdict, veto };
}

function loadRules() {
  const mods = [
    require('./derating'),
    require('./thermal'),
    require('./analog'),
    require('./power'),
    require('./digital'),
    require('./layout'),
    require('./pcb'),
    require('./aging'),
    require('./bom')
  ];
  return mods.flat();
}

function runRules(design, facts, constraints, opts = {}) {
  const ctx = new ReviewContext(design, facts, constraints, opts);
  const rules = loadRules().filter((r) => {
    if (!opts.gate || opts.gate === 'all') return true;
    return r.gate === opts.gate || r.gate === 'all';
  });
  ctx.registry = rules;
  for (const rule of rules) {
    try {
      rule.run(ctx);
    } catch (e) {
      ctx.skipped.push({ rule: rule.id, title: rule.title, reason: 'rule-error', detail: String(e && e.stack || e) });
    }
  }
  const scored = score(ctx.findings);
  return {
    findings: ctx.findings,
    skipped: ctx.skipped,
    assumptions: ctx.assumptions,
    rulesRun: rules.length,
    rulesSkipped: ctx.skipped.length,
    ...scored
  };
}

module.exports = {
  ReviewContext, runRules, loadRules, score,
  SEVERITY_ORDER, SEVERITY_WEIGHT, SEVERITY_LABEL, capSeverity,
  formatEng, parseValue
};
