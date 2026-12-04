'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { loadProject } = require('../scripts/lib/eprj3');
const { buildDesign } = require('../scripts/lib/model');
const { FactStore, validateCard } = require('../scripts/lib/facts');
const { runRules } = require('../scripts/lib/rules/index');
const { planFromResult } = require('../scripts/lib/patch');
const { renderMarkdown } = require('../scripts/lib/report');

const ROOT = path.resolve(__dirname, '..');
const PROJECT = path.join(ROOT, 'examples', 'demo-board');
const CONSTRAINTS = JSON.parse(fs.readFileSync(path.join(PROJECT, 'constraints.json'), 'utf8'));
const FACTS = FactStore.load(path.join(ROOT, 'assets', 'factcards'));

test('offline eprj3 parser reads components, nets and board', () => {
  const p = loadProject(PROJECT);
  assert.equal(p.schematic.components.filter((c) => c.kind === 'part').length, 24);
  assert.ok(Object.keys(p.schematic.nets).length >= 14);
  assert.ok(p.schematic.nets.GND.some((x) => x.ref === 'U3' && x.pin === '2'));
  assert.equal(p.pcb.copperLayers, 2);
  assert.ok(p.pcb.board.widthMm > 80 && p.pcb.board.widthMm < 82);
  assert.ok(p.pcb.pads.length >= 60);
});

test('all bundled fact cards validate', () => {
  const cards = FACTS.all();
  assert.ok(cards.length >= 6);
  for (const c of cards) {
    const v = validateCard(c);
    assert.equal(v.errors.length, 0, `${c.mpn}: ${v.errors.join('; ')}`);
  }
});

test('demo board triggers the expected veteran checks', () => {
  const design = buildDesign({ projectPath: PROJECT, netlist: null, bom: null, livePcb: null, constraints: CONSTRAINTS });
  const r = runRules(design, FACTS, CONSTRAINTS, { gate: 'all' });
  const rules = new Set(r.findings.map((f) => f.rule));
  for (const id of ['DER-001', 'DER-003', 'THM-001', 'ANA-001', 'ANA-004', 'ANA-005', 'DIG-003', 'PCB-004', 'AGE-001']) {
    assert.ok(rules.has(id), `missing rule ${id}; got ${[...rules].join(',')}`);
  }
  assert.ok(r.findings.some((f) => f.severity === 'veto'), 'expected at least one veto');
  assert.ok(r.score <= 20);
  // U1 is a 24 V rail feeding an 18 V-abs-max LDO: the finding must cite it.
  assert.ok(r.findings.some((f) => f.rule === 'DER-001' && f.location.refs.includes('U1')));
  // Every finding must carry a limit and a consequence for a field engineer.
  for (const f of r.findings) {
    assert.ok(f.limit, `${f.id} missing limit`);
    assert.ok(f.consequence, `${f.id} missing consequence`);
  }
});

test('patch plan picks only the I2C pull-ups as safe auto edits', () => {
  const design = buildDesign({ projectPath: PROJECT, netlist: null, bom: null, livePcb: null, constraints: CONSTRAINTS });
  const r = runRules(design, FACTS, CONSTRAINTS, { gate: 'all' });
  const plan = planFromResult(r, design);
  const autoRefs = plan.actions.map((a) => a.ref).sort();
  assert.deepEqual(autoRefs, ['R4', 'R5']);
  assert.ok(plan.manual.length > 5);
});

test('markdown report contains the veto and a formula', () => {
  const design = buildDesign({ projectPath: PROJECT, netlist: null, bom: null, livePcb: null, constraints: CONSTRAINTS });
  const r = runRules(design, FACTS, CONSTRAINTS, { gate: 'all' });
  const md = renderMarkdown({
    design, result: r,
    meta: { gate: 'all', toolVersion: 'test', timestamp: '2026-01-01 00:00:00' }
  });
  assert.match(md, /体检评分/);
  assert.match(md, /DER-001/);
  assert.match(md, /绝对最大/);
  assert.match(md, /计算：/);
});
