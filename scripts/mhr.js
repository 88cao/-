#!/usr/bin/env node
'use strict';
// 老法师 · 40年硬件总工级电气安全裕量审查
// 入口：review / doctor / facts / patch / verify / init / mcp

const fs = require('fs');
const path = require('path');
const pkg = require('../package.json');
const { loadProject } = require('./lib/eprj3');
const { isEprj2, loadEprj2 } = require('./lib/eprj2');
const { buildDesign, buildDesignFromBoard } = require('./lib/model');
const { FactStore, validateCard } = require('./lib/facts');
const { runRules, score, SEVERITY_LABEL } = require('./lib/rules/index');
const { Session, code: C, parseProtel, parseBomCsv, doctor } = require('./lib/bridge');
const { renderMarkdown, renderHtml, sortFindings, stats } = require('./lib/report');
const { semanticReview, dedupe } = require('./lib/semantic');
const { planFromResult, applyPatch, rollback } = require('./lib/patch');
const { listSnapshots } = require('./lib/snapshot');
const { ensureDir, writeJson, writeText, readJson, nowIso, stamp } = require('./lib/util');
const llm = require('./lib/llm');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next != null && !next.startsWith('--')) { out[key] = next; i++; }
      else out[key] = true;
    } else out._.push(a);
  }
  return out;
}

function fail(msg, code = 1) {
  console.error(`\n[老法师] ${msg}\n`);
  process.exit(code);
}

function loadFacts(paths) {
  const dirs = [];
  for (const p of paths.filter(Boolean)) {
    const abs = path.resolve(p);
    if (fs.existsSync(abs)) dirs.push(abs);
  }
  const cards = [];
  for (const d of dirs) {
    const store = FactStore.load(d);
    for (const c of store.all()) cards.push(c);
  }
  return new FactStore(cards);
}

function constraintsPath(projectPath, explicit) {
  if (explicit) return path.resolve(explicit);
  const abs = path.resolve(projectPath);
  const base = fs.existsSync(abs) && fs.statSync(abs).isFile() ? path.dirname(abs) : abs;
  const candidates = [
    path.join(base, 'constraints.json'),
    path.join(base, '.mhr', 'constraints.json')
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function mergeBomIntoNetlist(netlist, bom) {
  if (!netlist || !bom) return netlist;
  const byRef = new Map();
  for (const row of bom) for (const d of row.designators) byRef.set(d, row);
  for (const p of netlist.parts) {
    const row = byRef.get(p.ref);
    if (!row) continue;
    p.value = p.value || row.value || row.comment || '';
    p.footprint = p.footprint || row.footprint || '';
    p.mpn = p.mpn || row.mpn || '';
    p.manufacturer = p.manufacturer || row.manufacturer || '';
    p.supplierPart = p.supplierPart || row.supplierPart || '';
  }
  return netlist;
}

async function liveRead(projectPath, cli, outDir, log) {
  const evidence = [];
  const sess = new Session(cli, projectPath, { headless: true, evidence });
  try {
    sess.open();
    const netlistText = sess.invoke(C.JS_NETLIST, null, { label: 'netlist' });
    const bomText = sess.invoke(C.JS_BOM, null, { label: 'bom' });
    let pcb = null, pcbError = null;
    try { pcb = sess.invoke(C.JS_PCB, null, { label: 'pcb', timeout: 60000 }); }
    catch (e) { pcbError = e.message; }
    let comps = null;
    try { comps = sess.invoke(C.JS_COMPONENTS, null, { label: 'components' }); }
    catch (e) { comps = { error: e.message }; }
    let drc = null, drcError = null;
    try { drc = sess.invoke(C.JS_DRC, null, { label: 'drc', timeout: 60000 }); }
    catch (e) { drcError = e.message; }
    sess.close();
    const netlist = parseProtel(netlistText);
    const bom = parseBomCsv(bomText);
    if (outDir) {
      writeText(path.join(outDir, 'evidence', 'netlist.raw'), netlistText);
      writeText(path.join(outDir, 'evidence', 'bom.raw.csv'), bomText);
      writeJson(path.join(outDir, 'evidence', 'netlist.json'), netlist);
      writeJson(path.join(outDir, 'evidence', 'bom.json'), bom);
      if (pcb) writeJson(path.join(outDir, 'evidence', 'pcb.json'), pcb);
      if (drc) writeJson(path.join(outDir, 'evidence', 'drc.json'), drc);
      writeJson(path.join(outDir, 'evidence', 'cli.json'), evidence.map((e) => ({
        step: e.step, error: e.error || null,
        ok: e.envelope ? e.envelope.ok : null,
        durationMs: e.envelope ? e.envelope.durationMs : null
      })));
    }
    return { netlist, bom, pcb, components: comps, pcbError, drc, drcError, evidence, netlistText, bomText };
  } catch (e) {
    sess.close();
    if (outDir) writeJson(path.join(outDir, 'evidence', 'cli-error.json'), { error: e.message, evidence });
    throw e;
  }
}

async function runReview(opts) {
  const projectPath = path.resolve(opts.project || '.');
  const outDir = opts.out ? path.resolve(opts.out) : path.join(projectPath, 'review');
  ensureDir(outDir);
  const gate = opts.gate || 'all';
  const constraintsFile = constraintsPath(projectPath, opts.constraints);
  const constraints = constraintsFile ? readJson(constraintsFile) : {};
  if (!constraintsFile) console.warn('[老法师] 未找到 constraints.json：工作电压/负载/环境按网络名推断，结论会偏保守。');

  let live = null, liveError = null, cliVersion = null;
  if (opts.live) {
    try {
      const d = doctor(opts.cli);
      cliVersion = d.version;
      live = await liveRead(projectPath, opts.cli, outDir, console.log);
    } catch (e) {
      liveError = e.message;
      console.warn(`[老法师] CLI 读取失败，回退离线分析: ${e.message}`);
    }
  }

  const eprj2Project = isEprj2(projectPath);
  if (eprj2Project && opts.live) {
    console.warn('[老法师] .eprj2 为 SQLite 单文件工程，本版本按离线解析；忽略 --live。');
    live = null;
  }

  const netlist = mergeBomIntoNetlist(live?.netlist || null, live?.bom || null);
  const parsed = eprj2Project ? loadEprj2(projectPath) : loadProject(projectPath);
  let designs = [];
  if (parsed.boards) {
    for (const b of parsed.boards) {
      designs.push({ name: b.name, design: buildDesignFromBoard(`${parsed.name}/${b.name}`, b, constraints) });
    }
  } else {
    const design = buildDesign({
      projectPath,
      netlist,
      bom: live?.bom || null,
      livePcb: live?.pcb || null,
      constraints
    });
    if (!constraints.board?.layers && live?.pcb?.layerCount) design.board.layers = live.pcb.layerCount;
    designs = [{ name: null, design }];
  }

  const factDirs = [path.join(ROOT, 'assets', 'factcards'), path.join(path.dirname(projectPath), '.mhr', 'facts')];
  if (opts.facts) factDirs.unshift(...String(opts.facts).split(','));
  const facts = loadFacts(factDirs);

  const allFindings = [];
  const allSkipped = [];
  const allAssumptions = [];
  let rulesRun = 0;
  let rulesSkipped = 0;
  for (const { name, design } of designs) {
    const r = runRules(design, facts, constraints, { gate });
    rulesRun += r.rulesRun;
    rulesSkipped += r.rulesSkipped;
    for (const f of r.findings) {
      if (name) { f.board = name; f.id = `${name}:${f.id}`; }
      allFindings.push(f);
    }
    for (const s of r.skipped) {
      allSkipped.push({
        rule: s.rule,
        title: s.title,
        reason: name ? `[${name}] ${s.reason}` : s.reason,
        detail: s.detail || '',
        board: name || null
      });
    }
    allAssumptions.push(...r.assumptions);
  }

  let semantic = null, semanticError = null;
  if (opts.semantic && designs.length === 1) {
    try {
      semantic = await semanticReview(designs[0].design, facts, constraints, allFindings, {
        provider: opts.llm || undefined,
        model: opts.model || undefined,
        baseUrl: opts['llm-base-url'] || undefined,
        apiKey: opts['llm-key'] || undefined,
        cmd: opts['llm-cmd'] || undefined
      });
    } catch (e) {
      semanticError = e.message;
      console.warn(`[老法师] 语义审查未执行: ${e.message}`);
    }
  } else if (opts.semantic) {
    semanticError = '.eprj2 多板工程暂不做 LLM 语义审查（避免跨板网络串扰）';
  }

  let findings = allFindings;
  if (semantic) findings = [...findings, ...dedupe(semantic.findings, allFindings)];
  const merged = score(findings);

  const meta = {
    toolName: '老法师 · master-hw-review',
    toolVersion: pkg.version,
    timestamp: nowIso(),
    gate,
    live: !!live,
    liveError,
    cliVersion,
    drc: live?.drc ? {
      sch: live.drc.sch ? { ok: live.drc.sch.ok, violations: live.drc.sch.violations, error: live.drc.sch.error || null } : null,
      pcb: live.drc.pcb ? { ok: live.drc.pcb.ok, violations: live.drc.pcb.violations, error: live.drc.pcb.error || null } : null
    } : null,
    drcError: live?.drcError || null,
    project: projectPath,
    constraints: constraintsFile,
    format: eprj2Project ? 'eprj2' : 'eprj3',
    boards: designs.map((d) => d.name).filter(Boolean),
    facts: factDirs.filter((d) => fs.existsSync(d)),
    llm: opts.semantic ? llm.describe() : { provider: 'none' },
    semanticError
  };

  const designForReport = designs.length === 1
    ? designs[0].design
    : (() => {
        const parts = new Map();
        const nets = new Map();
        const rails = new Map();
        for (const { name, design } of designs) {
          for (const [ref, p] of design.parts) parts.set(`${name}:${ref}`, p);
          for (const [net, n] of design.nets) nets.set(`${name}:${net}`, n);
          for (const [net, r] of design.rails) rails.set(`${name}:${net}`, r);
        }
        return {
          project: { name: parsed.name },
          parts, nets, rails,
          interfaces: [],
          board: designs[0].design.board,
          ambient: designs[0].design.ambient,
          boards: designs.map(({ name, design }) => ({ name, stats: stats(design) }))
        };
      })();

  const payload = {
    meta,
    design: {
      name: parsed.name,
      format: eprj2Project ? 'eprj2' : 'eprj3',
      stats: stats(designForReport),
      boards: designs.map(({ name, design }) => ({ name, stats: stats(design) })),
      rails: [...designForReport.rails.values()],
      interfaces: designForReport.interfaces,
      parts: [...designForReport.parts.values()].map((p) => ({
        ref: p.ref, value: p.value, mpn: p.mpn, category: p.category,
        footprint: p.footprint, pins: p.pins, dnp: p.dnp
      })),
      nets: [...designForReport.nets.values()].map((n) => ({ name: n.name, pins: n.pins, power: !!n.isPower }))
    },
    findings: sortFindings(findings),
    skipped: allSkipped,
    assumptions: allAssumptions,
    score: merged.score,
    verdict: merged.verdict,
    veto: merged.veto,
    rulesRun,
    rulesSkipped,
    semanticProblems: semantic?.problems || []
  };

  writeJson(path.join(outDir, 'findings.json'), payload);
  writeJson(path.join(outDir, 'summary.json'), {
    meta, score: merged.score, verdict: merged.verdict,
    counts: countSeverities(findings), top: sortFindings(findings).slice(0, 5).map((f) => ({ id: f.id, title: f.title, severity: f.severity }))
  });
  const reportResult = { ...merged, findings, skipped: allSkipped, assumptions: allAssumptions, rulesRun, rulesSkipped };
  writeText(path.join(outDir, 'report.md'), renderMarkdown({ design: designForReport, result: reportResult, meta }));
  writeText(path.join(outDir, 'report.html'), renderHtml({ design: designForReport, result: reportResult, meta }));
  writeJson(path.join(outDir, 'evidence', 'facts-used.json'), facts.all().map((c) => ({
    id: c.id || c.mpn, mpn: c.mpn, confidence: c.confidence, file: c.__file
  })));

  return { payload, outDir, design: designForReport, findings, score: merged };
}

function countSeverities(findings) {
  const c = {};
  for (const f of findings) c[f.severity] = (c[f.severity] || 0) + 1;
  return c;
}

function printReview(res) {
  const p = res.payload;
  console.log('');
  console.log(`  老法师审查 · ${p.design.name}`);
  console.log(`  ${'─'.repeat(58)}`);
  console.log(`  评分 ${p.score}/100   ${p.verdict}`);
  const c = p.findings.reduce((acc, f) => { acc[f.severity] = (acc[f.severity] || 0) + 1; return acc; }, {});
  console.log(`  发现: ${Object.entries(c).map(([k, v]) => `${SEVERITY_LABEL[k] || k} ${v}`).join(' · ') || '无'}`);
  console.log(`  规则: ${p.rulesRun} 条执行，${p.skipped.length} 项资料缺口`);
  if (p.meta.live) console.log(`  实机: 嘉立创EDA CLI ${p.meta.cliVersion || ''}（已实际导出网表/BOM/PCB）`);
  for (const f of p.findings.filter((x) => ['veto', 'critical', 'major'].includes(x.severity)).slice(0, 5)) {
    console.log(`  [${SEVERITY_LABEL[f.severity]}] ${f.title}`);
  }
  console.log(`\n  报告: ${path.join(res.outDir, 'report.html')}`);
  console.log('');
}

async function cmdReview(opts) {
  if (!opts.project) fail('用法: mhr review --project <工程目录> [--live] [--semantic]');
  const res = await runReview(opts);
  printReview(res);
  const failOn = opts['fail-on'];
  if (failOn) {
    const order = { veto: 0, critical: 1, major: 2, minor: 3 };
    const threshold = order[failOn] ?? 1;
    const worst = Math.min(...res.findings.map((f) => order[f.severity] ?? 9));
    if (worst <= threshold) process.exit(2);
  }
}

function cmdDoctor(opts) {
  const info = doctor(opts.cli);
  const facts = loadFacts([path.join(ROOT, 'assets', 'factcards')]);
  console.log(JSON.stringify({
    ok: true,
    node: process.version,
    cli: info,
    skill: { name: pkg.name, version: pkg.version, root: ROOT },
    facts: { cards: facts.all().length },
    llm: llm.describe()
  }, null, 2));
}

function cmdFacts(opts) {
  const sub = opts._[0];
  const dir = opts.facts || path.join(ROOT, 'assets', 'factcards');
  if (sub === 'validate') {
    const store = FactStore.load(dir);
    let errors = 0, warnings = 0;
    for (const c of store.all()) {
      const v = validateCard(c);
      errors += v.errors.length; warnings += v.warnings.length;
      if (v.errors.length || v.warnings.length) {
        console.log(`\n${c.mpn || c.id || c.__file}`);
        for (const e of v.errors) console.log(`  ERROR ${e}`);
        for (const w of v.warnings) console.log(`  warn  ${w}`);
      }
    }
    console.log(`\n${store.all().length} 张卡，${errors} 个错误，${warnings} 个警告`);
    if (errors) process.exit(1);
    return;
  }
  if (sub === 'list') {
    const store = FactStore.load(dir);
    for (const c of store.all()) console.log(`${(c.mpn || c.id).padEnd(24)} ${(c.category || '').padEnd(12)} ${c.confidence || ''}`);
    return;
  }
  fail('用法: mhr facts validate|list|extract --facts <目录>');
}

async function cmdFactsExtract(opts) {
  const file = opts.file;
  if (!file) fail('用法: mhr facts extract --file <datasheet.pdf|.txt> --mpn <型号> --out <card.json>');
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) fail(`文件不存在: ${abs}`);
  let text;
  if (/\.pdf$/i.test(abs)) {
    const r = require('child_process').spawnSync('pdftotext', ['-layout', abs, '-'], { encoding: 'utf8', timeout: 60000 });
    if (r.status !== 0 || !r.stdout) fail('PDF 提取失败：安装 poppler 的 pdftotext，或先用任意工具转成 txt。');
    text = r.stdout;
  } else {
    text = fs.readFileSync(abs, 'utf8');
  }
  text = text.slice(0, 120000);
  const prompt = `从下面的数据手册文本中提取一张“器件事实卡”，只输出 JSON，不要解释。
型号: ${opts.mpn || ''}

JSON 结构：
{"id":"","mpn":"","manufacturer":"","category":"ldo|buck|boost|mosfet|diode|schottky|tvs|optocoupler|mcu|ic|connector|capacitor|resistor|relay|other","package":"",
"confidence":"draft",
"source":[{"doc":"","rev":"","locator":"页码/章节","url":"","quote":"原文关键句"}],
"abs_max":{"vin":null,"vdd":null,"vds":null,"vgs":null,"vr":null,"if":null,"tj":null},
"recommended":{"vin_min":null,"vin_max":null,"vout":null,"iout_max":null,"dropout_v":null,"iq_a":null,"vref":null,"vref_tol":null,"fb_bias_a":null},
"thermal":{"rth_ja_cw":null,"rth_jc_cw":null,"tj_max_c":null},
"electrical":{"rds_on_ohm":null,"rds_on_temp_coeff":null,"qg_nc":null,"vgs_th":null,"voh_v":null,"vih_v":null,"vol_v":null,"vil_v":null,"ctr_min":null,"ctr_degradation_per_year":null,"standoff_v":null,"clamp_v":null,"rated_v":null},
"derating":{"vin_ratio":0.8},
"notes":[]}

规则：只填文本中明确出现的数值；没有的填 null；quote 必须是原文；locator 写页码或章节。不要编造。

数据手册文本：
${text}`;
  const card = await llm.chat({
    system: '你是严谨的硬件器件工程师，只提取数据手册原文，不猜测。',
    user: prompt,
    provider: opts.llm || undefined,
    model: opts.model || undefined,
    baseUrl: opts['llm-base-url'] || undefined,
    apiKey: opts['llm-key'] || undefined,
    cmd: opts['llm-cmd'] || undefined
  });
  card.confidence = card.confidence || 'draft';
  const out = opts.out ? path.resolve(opts.out) : path.join(process.cwd(), `${(card.mpn || opts.mpn || 'part').replace(/[^\w.-]/g, '_')}.json`);
  writeJson(out, card);
  const v = validateCard(card);
  console.log(`已写入 ${out}`);
  if (v.errors.length) { for (const e of v.errors) console.error('ERROR ' + e); process.exit(1); }
  if (v.warnings.length) for (const w of v.warnings) console.error('warn  ' + w);
}

async function cmdPatch(opts) {
  const sub = opts._[0];
  if (sub === 'plan') {
    const projectPath = path.resolve(opts.project || '.');
    const reviewFile = opts.review || path.join(projectPath, 'review', 'findings.json');
    if (!fs.existsSync(reviewFile)) fail(`找不到审查结果: ${reviewFile}（先跑 mhr review）`);
    const review = readJson(reviewFile);
    const design = buildDesign({ projectPath, netlist: null, bom: null, livePcb: null, constraints: {} });
    // 用审查时的设计摘要补位号坐标
    for (const p of review.design.parts) if (design.parts.has(p.ref)) Object.assign(design.parts.get(p.ref), { x: p.x, y: p.y });
    const plan = planFromResult(review, design);
    const out = opts.out ? path.resolve(opts.out) : path.join(projectPath, 'review', 'eco.json');
    writeJson(out, { createdAt: nowIso(), actions: plan.actions, manual: plan.manual });
    console.log(`补丁计划: ${plan.actions.length} 条可自动，${plan.manual.length} 条需人工`);
    for (const a of plan.actions) console.log(`  [auto] ${a.kind} ${a.ref} ${a.value || ''}`);
    for (const m of plan.manual) console.log(`  [manual] ${m.ref || ''} ${m.action || m.reason || ''}`);
    console.log(`已写入 ${out}`);
    return;
  }
  if (sub === 'apply') {
    const projectPath = path.resolve(opts.project || '.');
    const ecoFile = opts.eco || path.join(projectPath, 'review', 'eco.json');
    if (!fs.existsSync(ecoFile)) fail(`找不到补丁文件: ${ecoFile}`);
    const eco = readJson(ecoFile);
    const actions = eco.actions || [];
    if (!actions.length) fail('补丁文件里没有可执行动作');
    if (opts['dry-run']) {
      console.log(JSON.stringify({ dryRun: true, actions }, null, 2));
      return;
    }
    if (!opts.yes) {
      console.log(`将要修改 ${actions.length} 个器件：`);
      for (const a of actions) console.log(`  ${a.kind} ${a.ref} ${a.value || ''}  // ${a.reason || ''}`);
      console.log('\n确认后加 --yes 执行（会自动快照，可回滚）。');
      return;
    }
    const r = await applyPatch({ projectPath, actions, cli: opts.cli, headless: opts.headless !== 'false', inPlace: opts['in-place'] === true });
    console.log(JSON.stringify(r, null, 2));
    if (r.revision) console.log(`\n修订版已生成: ${r.revision.dir}\n原工程未改动；确认后可将其替换为正式版本。`);
    if (r.failed?.length) process.exit(1);
    return;
  }
  if (sub === 'rollback') {
    const projectPath = path.resolve(opts.project || '.');
    const r = rollback(projectPath, opts.snapshot);
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (sub === 'snapshots') {
    const projectPath = path.resolve(opts.project || '.');
    console.log(JSON.stringify(listSnapshots(projectPath).map((s) => ({ name: s.name, at: s.manifest?.createdAt })), null, 2));
    return;
  }
  fail('用法: mhr patch plan|apply|rollback|snapshots ...');
}

async function cmdVerify(opts) {
  const projectPath = path.resolve(opts.project || '.');
  const baselineFile = opts.baseline || path.join(projectPath, 'review', 'findings.json');
  const baseline = fs.existsSync(baselineFile) ? readJson(baselineFile) : null;
  const res = await runReview({ ...opts, project: projectPath, out: opts.out || path.join(projectPath, 'review-after') });
  if (!baseline) { console.log('没有基线 findings.json，已生成新报告。'); return; }
  const beforeIds = new Set((baseline.findings || []).map((f) => f.id));
  const afterIds = new Set(res.findings.map((f) => f.id));
  const closed = [...beforeIds].filter((x) => !afterIds.has(x));
  const opened = [...afterIds].filter((x) => !beforeIds.has(x));
  const out = {
    closed, opened,
    beforeScore: baseline.score, afterScore: res.score.score,
    before: baseline.verdict, after: res.score.verdict
  };
  const file = path.join(res.outDir, 'verify.json');
  writeJson(file, out);
  console.log(JSON.stringify(out, null, 2));
  console.log(`\n复验: ${file}`);
}

function cmdInit(opts) {
  const projectPath = path.resolve(opts.project || '.');
  const parsed = isEprj2(projectPath) ? loadEprj2(projectPath) : loadProject(projectPath);
  const netNames = new Set();
  if (parsed.boards) for (const b of parsed.boards) for (const n of Object.keys(b.schematic.nets || {})) netNames.add(n);
  else for (const n of Object.keys(parsed.schematic.nets || {})) netNames.add(n);
  const rails = [];
  for (const name of netNames) {
    if (!/(VCC|VDD|VIN|VBUS|VSYS|GND|^\d+V|_\d+V|\+\d+V)/i.test(name)) continue;
    if (/GND|VSS/i.test(name)) { rails.push({ net: name, nominal: 0 }); continue; }
    const m = name.match(/(\d+)V(\d+)/i) || name.match(/(\d+(?:\.\d+)?)V/i);
    const v = m ? Number(m[1] + (m[2] ? '.' + m[2] : '')) : null;
    rails.push({ net: name, nominal: v, min: v ? +(v * 0.95).toFixed(2) : null, max: v ? +(v * 1.05).toFixed(2) : null });
  }
  const layers = parsed.boards?.[0]?.pcb?.copperLayers || parsed.pcb?.copperLayers || 2;
  const tpl = {
    project: parsed.name,
    ambient: { max_c: 70, min_c: -20 },
    lifetime: { years: 10, hours: 87600 },
    environment: { pollution_degree: 2, coating: 'none', altitude_m: 2000 },
    board: { copper_oz: 1, thickness_mm: 1.6, layers },
    rails,
    loads: [],
    interfaces: [],
    requirements: { fuse: false, isolation: { required: false } },
    note: '按实际工况修改；rails 的 min/max 是最坏工作范围，not 标称值。'
  };
  const base = fs.statSync(projectPath).isFile() ? path.dirname(projectPath) : projectPath;
  const out = opts.out ? path.resolve(opts.out) : path.join(base, 'constraints.json');
  writeJson(out, tpl);
  console.log(`已生成 ${out}，请补充负载电流、接口与时序后重跑。`);
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const opts = parseArgs(argv.slice(1));
  try {
    if (cmd === 'doctor') return cmdDoctor(opts);
    if (cmd === 'review') return await cmdReview(opts);
    if (cmd === 'facts') {
      if (opts._[0] === 'extract') return await cmdFactsExtract(opts);
      return cmdFacts({ ...opts, _: [opts._[0]] });
    }
    if (cmd === 'patch') return await cmdPatch(opts);
    if (cmd === 'verify') return await cmdVerify(opts);
    if (cmd === 'init') return cmdInit(opts);
    if (cmd === 'mcp') { require('./mcp-server'); return; }
    console.log(`老法师 · master-hw-review v${pkg.version}

用法:
  node scripts/mhr.js doctor
  node scripts/mhr.js init --project <dir> [--out constraints.json]
  node scripts/mhr.js review --project <dir> [--constraints file] [--facts dir]
       [--live] [--cli <lceda-pro>] [--gate schematic|layout|pilot|all]
       [--semantic --llm openai|anthropic|cli] [--out review]
  node scripts/mhr.js facts validate|list|extract ...
  node scripts/mhr.js patch plan --project <dir> [--review review/findings.json]
  node scripts/mhr.js patch apply --project <dir> [--dry-run] [--yes]
  node scripts/mhr.js patch rollback --project <dir> [--snapshot path]
  node scripts/mhr.js verify --project <dir> [--baseline review/findings.json]
  node scripts/mhr.js mcp        # stdio MCP server
`);
  } catch (e) {
    fail(e && e.stack || e.message);
  }
}

main();
