'use strict';
// Bridge to the 嘉立创EDA / EasyEDA Pro CLI. Every call returns the CLI's JSON
// envelope; we keep the raw envelope for the evidence ledger.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CANDIDATES = [
  process.env.MHR_CLI,
  process.env.LCEDA_PRO_CLI,
  process.env.EASYEDA_PRO_CLI,
  'lceda-pro',
  'easyeda-pro',
  'C:/Program Files/lceda-pro/lceda-pro.exe',
  'C:/Program Files (x86)/lceda-pro/lceda-pro.exe',
  'D:/installfile/lceda-pro/lceda-pro.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'lceda-pro', 'lceda-pro.exe'),
  '/Applications/LCEDA Pro.app/Contents/MacOS/lceda-pro',
  '/opt/lceda-pro/lceda-pro',
  '/usr/local/bin/lceda-pro'
].filter(Boolean);

function which(cmd) {
  if (cmd.includes('/') || cmd.includes('\\')) return fs.existsSync(cmd) ? cmd : null;
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, cmd + ext);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

let cachedCli = null;
function locateCli(explicit) {
  if (explicit) {
    const p = which(explicit);
    if (!p) throw new Error(`找不到 CLI: ${explicit}`);
    return p;
  }
  if (cachedCli) return cachedCli;
  for (const c of CANDIDATES) {
    const p = which(c);
    if (p) { cachedCli = p; return p; }
  }
  throw new Error(
    '未找到嘉立创EDA CLI。安装专业版 V4.1.60+，或设置 MHR_CLI / LCEDA_PRO_CLI 指向 lceda-pro。'
  );
}

function runRaw(args, { timeout = 120000, cli } = {}) {
  const exe = locateCli(cli);
  const r = spawnSync(exe, args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  if (r.error) throw r.error;
  const stdout = (r.stdout || '').trim();
  const stderr = (r.stderr || '').trim();
  let env = null;
  try { env = JSON.parse(stdout); } catch { /* keep null */ }
  return { exe, exitCode: r.status, stdout, stderr, envelope: env };
}

function run(args, opts = {}) {
  const r = runRaw(args, opts);
  if (!r.envelope) {
    throw new Error(`CLI 未返回 JSON（退出码 ${r.exitCode}）: ${(r.stderr || r.stdout).slice(0, 500)}`);
  }
  if (r.envelope.ok !== true) {
    const e = r.envelope.error || {};
    const err = new Error(`${e.code || 'CLI_ERROR'}: ${e.message || '未知错误'}`);
    err.code = e.code;
    err.envelope = r.envelope;
    throw err;
  }
  return r.envelope;
}

function version(cli) {
  const r = runRaw(['--help'], { timeout: 30000, cli });
  const text = `${r.stdout}\n${r.stderr}`;
  const m = text.match(/(?:JLCEDA|EasyEDA|LCEDA)\s*Pro\s+([0-9][0-9A-Za-z.\-]*)/i);
  return { version: m ? m[1] : null, raw: text.split(/\r?\n/)[0] || '', exe: r.exe };
}

function doctor(cli) {
  const v = version(cli);
  let env = null, error = null;
  try { env = run(['doctor'], { cli, timeout: 60000 }); } catch (e) { error = e.message; }
  return { ...v, doctor: env && env.value, error };
}

function sessions(cli) {
  try { return (run(['session', 'list'], { cli, timeout: 30000 }).value || []); } catch { return []; }
}

/** Stop the bridge/app so a subsequent open re-reads the project from disk. */
function stopClient(cli) {
  try { run(['stop'], { cli, timeout: 60000 }); } catch { /* already stopped */ }
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  // "stopping" is asynchronous: wait for the endpoint to disappear, otherwise
  // the next open attaches to the dying app and reuses its in-memory project.
  for (let i = 0; i < 60; i++) {
    let connected = false;
    try {
      const r = run(['doctor'], { cli, timeout: 15000 });
      connected = !!(r.value && r.value.connected);
    } catch { connected = false; }
    if (!connected) { sleep(1200); return true; }
    sleep(500);
  }
  return false;
}

class Session {
  constructor(cli, projectPath, { headless = true, evidence = [] } = {}) {
    this.cli = cli;
    this.projectPath = projectPath;
    this.headless = headless;
    this.evidence = evidence;
    this.id = null;
  }

  open() {
    if (this.id) return this;
    const idx = resolveIndex(this.projectPath);
    const argv = ['open', '--path', idx, '--headless', this.headless ? 'true' : 'false'];
    let env;
    try {
      env = run(argv, { cli: this.cli, timeout: 180000 });
    } catch (e) {
      // A stale headless session can leave the bridge unresponsive. Headless
      // sessions are ours (never a user's visible editor), so clean them and
      // retry once.
      this.evidence.push({ step: 'open-error', error: e.message });
      try {
        const list = run(['session', 'list'], { cli: this.cli, timeout: 30000 });
        for (const s of list.value || []) {
          if (s.headless && s.status === 'alive') {
            run(['session', 'close', '--session', s.sessionId, '--destroy'], { cli: this.cli, timeout: 30000 });
          }
        }
      } catch { /* best effort */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
      env = run(argv, { cli: this.cli, timeout: 180000 });
    }
    this.evidence.push({ step: 'open', args: argv, envelope: env });
    this.id = env.value && env.value.sessionId;
    if (!this.id) throw new Error('CLI open 未返回 sessionId');
    this.warmUp();
    return this;
  }

  /**
   * A freshly opened session answers before its project model is loaded.
   * The load is driven by the render thread, so an immediate invoke either
   * returns null or blocks past its timeout. Give the app a fixed head start,
   * then one generous probe; retry only after the previous probe has ended.
   */
  warmUp(maxTries = 3) {
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    sleep(4000);
    for (let k = 0; k < maxTries; k++) {
      try {
        const env = run([
          'invoke', '--session', this.id, '--ext-uuid', 'eda',
          '--code', 'const i=await eda.dmt_Project.getCurrentProjectInfo(); return !!(i && i.data && i.data[0]);',
          '--timeout', '45000'
        ], { cli: this.cli, timeout: 60000 });
        this.evidence.push({ step: 'warm-up', envelope: env });
        if (env.value === true) return true;
      } catch (e) {
        this.evidence.push({ step: 'warm-up', error: e.message });
        // A timed-out invoke may still be running; wait for it to drain before
        // issuing another one, otherwise probes queue and all time out.
        sleep(6000);
      }
    }
    return false;
  }

  invoke(code, args = null, { timeout = 60000, label = 'invoke' } = {}) {
    if (!this.id) this.open();
    const argv = ['invoke', '--session', this.id, '--ext-uuid', 'eda', '--code', code, '--timeout', String(Math.min(timeout, 60000))];
    if (args != null) argv.push('--args', JSON.stringify(args));
    const env = run(argv, { cli: this.cli, timeout: timeout + 30000 });
    this.evidence.push({ step: label, envelope: env });
    return env.value;
  }

  close() {
    if (!this.id) return;
    try {
      const env = run(['session', 'close', '--session', this.id, '--destroy'], { cli: this.cli, timeout: 60000 });
      this.evidence.push({ step: 'session-close', envelope: env });
    } catch (e) {
      this.evidence.push({ step: 'session-close', error: e.message });
    }
    this.id = null;
  }
}

function resolveIndex(p) {
  const abs = path.resolve(p);
  if (fs.statSync(abs).isFile()) return abs.split(path.sep).join('/');
  const idx = fs.readdirSync(abs).find((e) => e.endsWith('.eprj3'));
  if (!idx) throw new Error(`不是 .eprj3 工程: ${abs}`);
  return path.join(abs, idx).split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// Schematic data
// ---------------------------------------------------------------------------

const JS_INFO = `
const __ready = async () => { let i=null; for(let k=0;k<80;k++){ try { i = await eda.dmt_Project.getCurrentProjectInfo(); } catch(e){} if(i && i.data && i.data[0]) return i; await new Promise(r=>setTimeout(r,250)); } throw new Error('PROJECT_NOT_READY'); };
const info = await __ready();
return info;`;

const JS_COMPONENTS = `
const __ready = async () => { let i=null; for(let k=0;k<80;k++){ try { i = await eda.dmt_Project.getCurrentProjectInfo(); } catch(e){} if(i && i.data && i.data[0]) return i; await new Promise(r=>setTimeout(r,250)); } throw new Error('PROJECT_NOT_READY'); };
const info = await __ready();
const sch = info.data[0].schematic;
const out = [];
const seen = {};
for (const page of (sch.page || [])) {
  await eda.dmt_EditorControl.openDocument(page.uuid);
  await new Promise(r => setTimeout(r, 120));
  const comps = await eda.sch_PrimitiveComponent.getAll();
  for (const c of comps) {
    if (!c.designator) continue;
    if (seen[c.primitiveId]) continue;
    seen[c.primitiveId] = true;
    out.push({
      primitiveId: c.primitiveId, designator: c.designator, name: c.name,
      x: c.x, y: c.y, rotation: c.rotation, mirror: c.mirror,
      addIntoBom: c.addIntoBom, addIntoPcb: c.addIntoPcb,
      component: c.component && c.component.name,
      footprint: c.footprint && c.footprint.name,
      otherProperty: c.otherProperty || {}, subPartName: c.subPartName || null
    });
  }
}
const pinRows = [];
for (const c of out) {
  try {
    const ps = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId);
    pinRows.push({ designator: c.designator, pins: ps.map(p => ({ num: String(p.pinNumber), name: p.pinName, x: p.x, y: p.y, net: p.net })) });
  } catch (e) {
    pinRows.push({ designator: c.designator, pins: [], error: String(e && e.message || e) });
  }
}
return { pages: (sch.page || []).length, components: out, pins: pinRows };`;

const JS_NETLIST = `
const __ready = async () => { let i=null; for(let k=0;k<80;k++){ try { i = await eda.dmt_Project.getCurrentProjectInfo(); } catch(e){} if(i && i.data && i.data[0]) return i; await new Promise(r=>setTimeout(r,250)); } throw new Error('PROJECT_NOT_READY'); };
const info = await __ready();
const sch = info.data[0].schematic;
for (const page of (sch.page || [])) {
  await eda.dmt_EditorControl.openDocument(page.uuid);
  await new Promise(r => setTimeout(r, 100));
}
const f = await eda.sch_ManufactureData.getNetlistFile('MHR_NET', 'Protel2');
return await f.text();`;

const JS_BOM = `
const __ready = async () => { let i=null; for(let k=0;k<80;k++){ try { i = await eda.dmt_Project.getCurrentProjectInfo(); } catch(e){} if(i && i.data && i.data[0]) return i; await new Promise(r=>setTimeout(r,250)); } throw new Error('PROJECT_NOT_READY'); };
const info = await __ready();
const sch = info.data[0].schematic;
for (const page of (sch.page || [])) {
  await eda.dmt_EditorControl.openDocument(page.uuid);
  await new Promise(r => setTimeout(r, 100));
}
const f = await eda.sch_ManufactureData.getBomFile('MHR_BOM', 'csv');
return await f.text();`;

const JS_PCB = `
const __ready = async () => { let i=null; for(let k=0;k<80;k++){ try { i = await eda.dmt_Project.getCurrentProjectInfo(); } catch(e){} if(i && i.data && i.data[0]) return i; await new Promise(r=>setTimeout(r,250)); } throw new Error('PROJECT_NOT_READY'); };
const info = await __ready();
const pcb = info.data[0].pcb;
if (!pcb) return { error: 'NO_PCB' };
await eda.dmt_EditorControl.openDocument(pcb.uuid);
await new Promise(r => setTimeout(r, 300));
const comps = await eda.pcb_PrimitiveComponent.getAll();
const pads = await eda.pcb_PrimitivePad.getAll();
const nets = await eda.pcb_Net.getAllNetsName();
const layerCount = await eda.pcb_Layer.getTheNumberOfCopperLayers();
const stack = await eda.pcb_Layer.getCurrentPhysicalStackingConfiguration();
const tracks = await eda.pcb_PrimitiveLine.getAll();
const vias = await eda.pcb_PrimitiveVia.getAll();
const clean = (o) => { const r = {}; for (const k of Object.keys(o)) if (typeof o[k] !== 'function') r[k] = o[k]; return r; };
return {
  layerCount,
  stack: stack ? clean(stack) : null,
  nets,
  components: comps.map(c => ({
    designator: c.designator, x: c.x, y: c.y, rotation: c.rotation, layer: c.layer,
    footprint: c.footprint && c.footprint.name,
    pads: (c.pads || []).map(p => ({ num: String(p.padNumber), net: p.net, primitiveId: p.primitiveId }))
  })),
  pads: pads.map(p => ({ padNumber: String(p.padNumber), net: p.net, x: p.x, y: p.y, layer: p.layer, primitiveId: p.primitiveId, hole: p.hole ? clean(p.hole) : null, pad: p.pad ? clean(p.pad) : null })),
  tracks: tracks.map(t => ({ net: t.net, layer: t.layer, x1: t.x, y1: t.y, x2: t.x2, y2: t.y2, width: t.width })),
  vias: vias.map(v => ({ net: v.net, x: v.x, y: v.y, hole: v.hole, size: v.size }))
};`;

const JS_MODIFY = `
const __ready = async () => { let i=null; for(let k=0;k<80;k++){ try { i = await eda.dmt_Project.getCurrentProjectInfo(); } catch(e){} if(i && i.data && i.data[0]) return i; await new Promise(r=>setTimeout(r,250)); } throw new Error('PROJECT_NOT_READY'); };
const ops = __CLI__.args.ops;
const info = await __ready();
const sch = info.data[0].schematic;
for (const page of (sch.page || [])) {
  await eda.dmt_EditorControl.openDocument(page.uuid);
  await new Promise(r => setTimeout(r, 120));
}
const comps = await eda.sch_PrimitiveComponent.getAll();
const byRef = {};
for (const c of comps) if (c.designator) byRef[c.designator] = c;
const results = [];
for (const op of ops) {
  const c = byRef[op.ref];
  if (!c) { results.push({ ref: op.ref, ok: false, error: 'component not found' }); continue; }
  try {
    if (op.kind === 'modify') {
      await eda.sch_PrimitiveComponent.modify(c.primitiveId, op.props);
      results.push({ ref: op.ref, ok: true, primitiveId: c.primitiveId });
    } else if (op.kind === 'set_value') {
      const props = Object.assign({}, c.otherProperty || {});
      props.Value = op.value;
      await eda.sch_PrimitiveComponent.modify(c.primitiveId, { name: op.value, otherProperty: props });
      results.push({ ref: op.ref, ok: true, primitiveId: c.primitiveId, value: op.value });
    } else if (op.kind === 'set_property') {
      const props = Object.assign({}, c.otherProperty || {});
      Object.assign(props, op.props || {});
      const update = { otherProperty: props };
      if (op.props && op.props.name != null) update.name = op.props.name;
      if (op.props && op.props.designator != null) update.designator = op.props.designator;
      if (op.props && op.props.addIntoBom != null) update.addIntoBom = op.props.addIntoBom;
      if (op.props && op.props.addIntoPcb != null) update.addIntoPcb = op.props.addIntoPcb;
      await eda.sch_PrimitiveComponent.modify(c.primitiveId, update);
      results.push({ ref: op.ref, ok: true, primitiveId: c.primitiveId });
    } else if (op.kind === 'set_dnp') {
      await eda.sch_PrimitiveComponent.modify(c.primitiveId, { addIntoBom: false, addIntoPcb: false });
      results.push({ ref: op.ref, ok: true, dnp: true });
    } else if (op.kind === 'note') {
      const t = await eda.sch_PrimitiveText.create(op.x, op.y, op.text, 0, null, null, 10, false, false, false);
      results.push({ ref: op.ref, ok: !!t, textId: t && t.primitiveId });
    } else if (op.kind === 'delete') {
      await eda.sch_PrimitiveComponent.delete(c.primitiveId);
      results.push({ ref: op.ref, ok: true });
    } else {
      results.push({ ref: op.ref, ok: false, error: 'unknown op' });
    }
  } catch (e) {
    results.push({ ref: op.ref, ok: false, error: String(e && e.message || e) });
  }
}
return results;`;

const JS_SAVE = `
const __ready = async () => { let i=null; for(let k=0;k<80;k++){ try { i = await eda.dmt_Project.getCurrentProjectInfo(); } catch(e){} if(i && i.data && i.data[0]) return i; await new Promise(r=>setTimeout(r,250)); } throw new Error('PROJECT_NOT_READY'); };
const info = await __ready();
const sch = info.data[0].schematic;
for (const page of (sch.page || [])) {
  await eda.dmt_EditorControl.openDocument(page.uuid);
  await new Promise(r => setTimeout(r, 80));
  await eda.sch_Document.save();
}
const pcb = info.data[0].pcb;
if (pcb) {
  await eda.dmt_EditorControl.openDocument(pcb.uuid);
  await new Promise(r => setTimeout(r, 80));
  await eda.pcb_Document.save();
}
return { saved: true };`;

const JS_DRC = `
const __ready = async () => { let i=null; for(let k=0;k<80;k++){ try { i = await eda.dmt_Project.getCurrentProjectInfo(); } catch(e){} if(i && i.data && i.data[0]) return i; await new Promise(r=>setTimeout(r,250)); } throw new Error('PROJECT_NOT_READY'); };
const info = await __ready();
const sch = info.data[0].schematic;
let schOk = null;
try {
  for (const page of (sch.page || [])) {
    await eda.dmt_EditorControl.openDocument(page.uuid);
    await new Promise(r => setTimeout(r, 80));
    const r = await eda.sch_Drc.check(true, false, true);
    if (Array.isArray(r)) {
      const n = r.reduce((s, x) => s + (typeof x.count === 'number' ? x.count : 1), 0);
      schOk = { ok: r.length === 0, violations: n, detail: r.slice(0, 50) };
    } else schOk = { ok: !!r };
  }
} catch (e) { schOk = { ok: null, error: String(e && e.message || e) }; }
const pcb = info.data[0].pcb;
let pcbOk = null;
if (pcb) {
  try {
    await eda.dmt_EditorControl.openDocument(pcb.uuid);
    await new Promise(r => setTimeout(r, 80));
    const r = await eda.pcb_Drc.check(true, false, true);
    pcbOk = Array.isArray(r)
      ? { ok: r.length === 0, violations: r.reduce((s, x) => s + (typeof x.count === 'number' ? x.count : 1), 0), detail: r.slice(0, 50) }
      : { ok: !!r };
  } catch (e) { pcbOk = { ok: null, error: String(e && e.message || e) }; }
}
return { sch: schOk, pcb: pcbOk };`;

// ---------------------------------------------------------------------------
// Netlist / BOM parsing
// ---------------------------------------------------------------------------

function parseProtel(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  const parts = [];
  const nets = [];
  const KEYS = new Set([
    'DESIGNATOR', 'FOOTPRINT', 'PARTTYPE', 'VALUE', 'VALUE2', 'DESCRIPTION',
    'MANUFACTURER', 'SUPPLIER', 'SUPPLIER PART', 'SUPPLIER PART NUMBER',
    'COMPONENT KIND', 'ADD INTO BOM', 'CONVERT TO PCB', 'DEVICE', 'PCB LAYER',
    'NAME', 'SYMBOL', 'UNIQUE ID', 'RELEVANCE', 'REUSE BLOCK', 'GROUP ID',
    'CHANNEL ID'
  ]);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (line === '[') {
      const part = {};
      i++;
      let lastKey = null;
      while (i < lines.length && lines[i].trim() !== '*') {
        const l = lines[i].trim();
        if (!l) { i++; continue; }
        const key = l.toUpperCase();
        if (KEYS.has(key)) { lastKey = key; part[key] = ''; }
        else if (lastKey) part[lastKey] = l;
        i++;
      }
      if (part.DESIGNATOR) {
        parts.push({
          ref: part.DESIGNATOR,
          footprint: part.FOOTPRINT || '',
          partType: part.PARTTYPE || '',
          value: part.VALUE || part.VALUE2 || part.PARTTYPE || '',
          manufacturer: part.MANUFACTURER || '',
          supplier: part.SUPPLIER || '',
          supplierPart: part['SUPPLIER PART'] || part['SUPPLIER PART NUMBER'] || '',
          raw: part
        });
      }
      i++;
      continue;
    }
    if (line === '(' || (line.startsWith('(') && line.length > 1)) {
      let netName = line.length > 1 ? line.slice(1).trim() : '';
      if (!netName) { i++; netName = (lines[i] || '').trim(); }
      const members = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(')')) {
        const l = lines[i].trim();
        if (l) {
          const toks = l.split(/\s+/);
          const tok = toks[0];
          const dash = tok.lastIndexOf('-');
          if (dash > 0) {
            members.push({
              ref: tok.slice(0, dash), pin: tok.slice(dash + 1),
              pinName: toks[1] || '', pinType: toks[2] || '', raw: l
            });
          }
        }
        i++;
      }
      nets.push({ name: netName, members });
      i++;
      continue;
    }
    i++;
  }
  return { parts, nets };
}

function parseBomCsv(text) {
  const rows = [];
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  if (!lines.length) return rows;
  const header = lines[0].split('\t').length > 1 ? lines[0].split('\t') : lines[0].split(',');
  const idx = {};
  header.forEach((h, i) => { idx[h.trim().toLowerCase()] = i; });
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(lines[i].includes('\t') ? '\t' : ',');
    const get = (k) => (cells[idx[k]] || '').trim();
    const designators = get('designator').split(/[,;]/).map((s) => s.trim()).filter(Boolean);
    rows.push({
      quantity: Number(get('quantity')) || designators.length || 1,
      comment: get('comment'),
      designators,
      footprint: get('footprint'),
      value: get('value'),
      mpn: get('manufacturer part') || get('mpn'),
      manufacturer: get('manufacturer'),
      supplierPart: get('supplier part') || get('lcsc'),
      raw: cells
    });
  }
  return rows;
}

module.exports = {
  locateCli, doctor, version, run, runRaw, Session, resolveIndex, sessions, stopClient,
  parseProtel, parseBomCsv,
  code: { JS_INFO, JS_COMPONENTS, JS_NETLIST, JS_BOM, JS_PCB, JS_MODIFY, JS_SAVE, JS_DRC }
};
