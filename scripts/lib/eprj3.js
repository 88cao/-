'use strict';
// Offline reader for EasyEDA Pro / 嘉立创EDA专业版 .eprj3 folder projects.
// The format is line-oriented: each line is  {"head":...}||{body}|
// We read records defensively and never throw on unknown record types.

const fs = require('fs');
const path = require('path');
const { walk, readJson, rel } = require('./util');

const EPS = 0.75; // sheet units (10 mil); generous enough for hand-edited geometry

function findProjectRoot(input) {
  const p = path.resolve(input);
  if (!fs.existsSync(p)) throw new Error(`工程路径不存在: ${p}`);
  if (fs.statSync(p).isFile()) {
    if (p.endsWith('.eprj3')) return { root: path.dirname(p), indexFile: p };
    throw new Error(`不是 .eprj3 工程: ${p}`);
  }
  const entries = fs.readdirSync(p);
  const idx = entries.find((e) => e.endsWith('.eprj3'));
  if (!idx) throw new Error(`目录中没有 .eprj3 索引文件: ${p}`);
  return { root: p, indexFile: path.join(p, idx) };
}

function parseContainer(text) {
  const records = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const sep = line.indexOf('||');
    if (sep < 0) continue;
    let head;
    try { head = JSON.parse(line.slice(0, sep)); } catch { continue; }
    let rest = line.slice(sep + 2);
    if (rest.endsWith('|')) rest = rest.slice(0, -1);
    let body = null;
    if (rest.trim()) {
      try { body = JSON.parse(rest); } catch { body = null; }
    }
    records.push({
      type: head.type,
      id: head.id,
      ticket: head.ticket,
      body: body || {}
    });
  }
  return records;
}

function documentize(records) {
  const docs = [];
  let cur = null;
  for (const r of records) {
    if (r.type === 'DOCHEAD') {
      cur = {
        head: r.body,
        docType: r.body.docType || 'UNKNOWN',
        uuid: r.body.uuid || null,
        records: []
      };
      docs.push(cur);
    } else if (cur) {
      cur.records.push(r);
    }
  }
  return docs;
}

function attrMap(records) {
  const map = {};
  for (const r of records) {
    if (r.type !== 'ATTR') continue;
    const b = r.body;
    if (b.parentId && b.key) map[b.key] = b.value;
  }
  return map;
}

function indexedPins(symbolDoc) {
  const pins = [];
  if (!symbolDoc) return pins;
  const attrs = attrMap(symbolDoc.records);
  // attrs are keyed by parentId in the raw records, so build per-pin instead
  for (const r of symbolDoc.records) {
    if (r.type !== 'PIN') continue;
    const b = r.body;
    const pinAttrs = {};
    for (const a of symbolDoc.records) {
      if (a.type === 'ATTR' && a.body.parentId === r.id && a.body.key) pinAttrs[a.body.key] = a.body.value;
    }
    pins.push({
      id: r.id,
      num: pinAttrs['Pin Number'] ?? String(pins.length + 1),
      name: pinAttrs['Pin Name'] ?? '',
      x: Number(b.dotX ?? b.x) || 0,
      y: Number(b.dotY ?? b.y) || 0,
      rotation: Number(b.rotation) || 0,
      length: Number(b.length) || 0
    });
  }
  return pins;
}

function rotatePoint(x, y, deg) {
  const r = (deg || 0) * Math.PI / 180;
  const c = Math.cos(r), s = Math.sin(r);
  return { x: x * c - y * s, y: x * s + y * c };
}

function absPin(comp, pin) {
  let { x: dx, y: dy } = pin;
  if (comp.mirror) dx = -dx;
  const r = rotatePoint(dx, dy, comp.rotation);
  return { x: comp.x + r.x, y: comp.y + r.y };
}

function pointKey(p, grid = 1) {
  return `${Math.round(p.x / grid)},${Math.round(p.y / grid)}`;
}

// ---------------------------------------------------------------------------
// Schematic
// ---------------------------------------------------------------------------

function readSchematic(file, diagnostics) {
  const records = parseContainer(fs.readFileSync(file, 'utf8'));
  const docs = documentize(records);
  const pageDoc = [...docs].reverse().find((d) => d.docType === 'SCH_PAGE');
  const symbolDocs = docs.filter((d) => d.docType === 'SYMBOL');
  const deviceDocs = docs.filter((d) => d.docType === 'DEVICE');
  const symbolByUuid = new Map(symbolDocs.map((d) => [d.uuid, d]));
  const deviceByUuid = new Map(deviceDocs.map((d) => [d.uuid, d]));

  if (!pageDoc) {
    diagnostics.push({ level: 'warn', code: 'E-PAGE', message: `${path.basename(file)} 中没有 SCH_PAGE 文档` });
    return { file, page: null, components: [], nets: {}, sheets: [] };
  }

  const comps = [];
  const flags = [];
  const wires = [];
  const wireById = new Map();
  const compById = new Map();

  for (const r of pageDoc.records) {
    if (r.type === 'WIRE') {
      const w = { id: r.id, net: null, lines: [] };
      wires.push(w);
      wireById.set(r.id, w);
    }
  }
  for (const r of pageDoc.records) {
    if (r.type !== 'ATTR') continue;
    const b = r.body;
    if (!b.parentId) continue;
    if (b.key === 'NET' && wireById.has(b.parentId)) wireById.get(b.parentId).net = b.value;
  }
  for (const r of pageDoc.records) {
    if (r.type === 'LINE' && r.body.lineGroup && wireById.has(r.body.lineGroup)) {
      wireById.get(r.body.lineGroup).lines.push({
        x1: Number(r.body.startX), y1: Number(r.body.startY),
        x2: Number(r.body.endX), y2: Number(r.body.endY)
      });
    }
  }

  for (const r of pageDoc.records) {
    if (r.type !== 'COMPONENT') continue;
    const b = r.body;
    const attrs = {};
    for (const a of pageDoc.records) {
      if (a.type === 'ATTR' && a.body.parentId === r.id && a.body.key) attrs[a.body.key] = a.body.value;
    }
    const comp = {
      id: r.id,
      ref: attrs['Designator'] || null,
      name: attrs['Name'] || null,
      symbolUuid: attrs['Symbol'] || null,
      deviceUuid: attrs['Device'] || null,
      footprintUuid: attrs['Footprint'] || null,
      globalNet: attrs['Global Net Name'] || null,
      x: Number(b.x) || 0,
      y: Number(b.y) || 0,
      rotation: Number(b.rotation) || 0,
      mirror: !!b.isMirror,
      attrs,
      pins: []
    };
    if (!comp.symbolUuid && !comp.globalNet) {
      // Frame or unknown graphic component
      comp.kind = 'graphic';
      continue;
    }
    if (comp.globalNet) {
      comp.kind = 'flag';
      flags.push(comp);
      continue;
    }
    comp.kind = 'part';
    const sym = symbolByUuid.get(comp.symbolUuid);
    const pinDefs = indexedPins(sym);
    comp.pins = pinDefs.map((p) => {
      const pos = absPin(comp, p);
      return { num: String(p.num), name: p.name, x: pos.x, y: pos.y, net: null };
    });
    if (!comp.ref && comp.pins.length === 0) {
      // A4 drawing frame / decorative symbol: not a BOM part.
      comp.kind = 'graphic';
      continue;
    }
    const dev = deviceByUuid.get(comp.deviceUuid);
    if (dev) {
      const meta = dev.records.find((x) => x.type === 'META');
      comp.deviceAttrs = meta ? meta.body.attributes || {} : {};
      if (!comp.name && comp.deviceAttrs.Name) comp.name = comp.deviceAttrs.Name;
    }
    comps.push(comp);
    compById.set(comp.id, comp);
  }

  // --- Offline connectivity: union-find over wire endpoints and pin points ---
  const nodes = [];
  const parent = [];
  function addNode(p) {
    nodes.push(p);
    parent.push(parent.length);
    return parent.length - 1;
  }
  function find(i) { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; }
  function union(a, b) { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; }
  const keyToNode = new Map();
  function nodeAt(p) {
    const k = pointKey(p);
    if (keyToNode.has(k)) return keyToNode.get(k);
    const i = addNode(p);
    keyToNode.set(k, i);
    return i;
  }

  const wireNodes = [];
  for (const w of wires) {
    const idxs = [];
    for (const l of w.lines) {
      idxs.push(nodeAt({ x: l.x1, y: l.y1 }));
      idxs.push(nodeAt({ x: l.x2, y: l.y2 }));
    }
    for (let i = 1; i < idxs.length; i++) union(idxs[0], idxs[i]);
    wireNodes.push({ wire: w, nodes: idxs });
  }
  // Wires that share an endpoint are connected.
  const byKey = new Map();
  for (const n of nodes) {
    const k = pointKey(n);
    if (byKey.has(k)) union(byKey.get(k), nodes.indexOf(n));
    else byKey.set(k, nodes.indexOf(n));
  }
  // Pins join the wire endpoint they sit on; coincident pins join each other.
  for (const c of comps) {
    for (const p of c.pins) {
      const k = pointKey({ x: p.x, y: p.y });
      if (keyToNode.has(k)) p._node = keyToNode.get(k);
      else { p._node = addNode({ x: p.x, y: p.y }); keyToNode.set(k, p._node); }
    }
  }
  for (const c of comps) {
    for (const p of c.pins) {
      const k = pointKey({ x: p.x, y: p.y });
      const n = keyToNode.get(k);
      // union all pins at the same coordinate
      for (const c2 of comps) {
        for (const p2 of c2.pins) {
          if (p2 === p) continue;
          if (pointKey({ x: p2.x, y: p2.y }) === k) union(n, p2._node);
        }
      }
    }
  }
  // Names: wire NET attrs; flag Global Net Name at its point.
  const groupNames = new Map();
  function addName(node, name) {
    if (!name) return;
    const r = find(node);
    if (!groupNames.has(r)) groupNames.set(r, []);
    groupNames.get(r).push(name);
  }
  for (const { wire, nodes: ns } of wireNodes) {
    if (!wire.net || !ns.length) continue;
    // Only name the group if the wire has at least one segment; an unnamed
    // wire is just a stub and still connects.
    addName(ns[0], wire.net);
  }
  for (const f of flags) {
    const k = pointKey({ x: f.x, y: f.y });
    if (keyToNode.has(k)) addName(keyToNode.get(k), f.globalNet);
  }

  const nets = {};
  function addPinToNet(name, ref, pin) {
    if (!nets[name]) nets[name] = [];
    if (!nets[name].some((x) => x.ref === ref && x.pin === pin)) nets[name].push({ ref, pin });
  }
  for (const c of comps) {
    for (const p of c.pins) {
      const r = find(p._node);
      const names = groupNames.get(r) || [];
      const unique = [...new Set(names)];
      if (unique.length > 1) {
        diagnostics.push({
          level: 'warn', code: 'E-NET-ALIAS',
          message: `${c.ref}.${p.num} 同时落在多个网络名上: ${unique.join(', ')}`
        });
      }
      p.net = unique[0] || null;
      if (p.net) addPinToNet(p.net, c.ref, String(p.num));
    }
  }

  // Merge single-pin nets with a same-named net elsewhere (global labels)
  return {
    file,
    page: { title: pageDoc.head.title || path.basename(file), uuid: pageDoc.uuid },
    components: comps,
    nets,
    flags: flags.map((f) => ({ net: f.globalNet, x: f.x, y: f.y })),
    wires: wireNodes.map((w) => ({ net: w.wire.net, points: w.wire.lines }))
  };
}

// ---------------------------------------------------------------------------
// PCB
// ---------------------------------------------------------------------------

function pathBBox(pathArr) {
  if (!Array.isArray(pathArr)) return null;
  const pts = [];
  if (pathArr[0] === 'R') {
    const [, x, y, w, h] = pathArr;
    if ([x, y, w, h].every((n) => Number.isFinite(Number(n)))) {
      return { x1: Math.min(x, x + w), y1: Math.min(y, y - h), x2: Math.max(x, x + w), y2: Math.max(y, y - h) };
    }
  }
  if (pathArr[0] === 'CIRCLE') {
    const [, cx, cy, r] = pathArr;
    return { x1: cx - r, y1: cy - r, x2: cx + r, y2: cy + r };
  }
  if (typeof pathArr[0] === 'number') {
    for (let i = 0; i + 1 < pathArr.length; i += 2) {
      if (typeof pathArr[i] === 'number' && typeof pathArr[i + 1] === 'number') pts.push([pathArr[i], pathArr[i + 1]]);
    }
  }
  if (!pts.length) return null;
  return {
    x1: Math.min(...pts.map((p) => p[0])), y1: Math.min(...pts.map((p) => p[1])),
    x2: Math.max(...pts.map((p) => p[0])), y2: Math.max(...pts.map((p) => p[1]))
  };
}

function readPcb(file, diagnostics) {
  const records = parseContainer(fs.readFileSync(file, 'utf8'));
  const docs = documentize(records);
  const pcbDoc = [...docs].reverse().find((d) => d.docType === 'PCB');
  const fpDocs = docs.filter((d) => d.docType === 'FOOTPRINT');
  const fpByUuid = new Map(fpDocs.map((d) => [d.uuid, d]));
  if (!pcbDoc) {
    diagnostics.push({ level: 'warn', code: 'E-PCB', message: `${path.basename(file)} 中没有 PCB 文档` });
    return null;
  }

  const layers = [];
  const comps = [];
  const pads = [];
  const tracks = [];
  const vias = [];
  const padNets = new Map();
  let board = null;

  for (const r of pcbDoc.records) {
    if (r.type === 'LAYER') {
      const b = r.body;
      layers.push({ id: Number(b.layerId), type: b.layerType, name: b.layerName, use: b.use !== false });
    }
  }
  // PAD_NET ids are arrays encoded as JSON strings in the record id.
  for (const r of pcbDoc.records) {
    if (r.type !== 'PAD_NET' || !r.id) continue;
    let key;
    try { key = JSON.parse(r.id); } catch { continue; }
    if (!Array.isArray(key) || key[0] !== 'PAD_NET') continue;
    const [, compId, padNum] = key;
    padNets.set(`${compId}|${padNum}`, r.body.padNet || '');
  }

  for (const r of pcbDoc.records) {
    if (r.type === 'POLY' && r.body.polyType === 'BOARD_OUTLINE') {
      const bb = pathBBox(Array.isArray(r.body.path[0]) ? r.body.path[0] : r.body.path);
      if (bb) board = bb;
    }
    if (r.type === 'COMPONENT') {
      const b = r.body;
      const attrs = {};
      for (const a of pcbDoc.records) {
        if (a.type === 'ATTR' && a.body.parentId === r.id && a.body.key) attrs[a.body.key] = a.body.value;
      }
      const fpName = (() => {
        try { return JSON.parse(b.attrs?.DeviceName || '{}').name || null; } catch { return null; }
      })();
      const fpAttr = typeof attrs['Footprint'] === 'string' ? attrs['Footprint'] : attrs['Footprint']?.uuid;
      const comp = {
        id: r.id,
        ref: attrs['Designator'] || null,
        footprint: fpName,
        footprintUuid: fpAttr || null,
        x: Number(b.x) || 0,
        y: Number(b.y) || 0,
        angle: Number(b.angle) || 0,
        layerId: Number(b.layerId) || 1,
        locked: !!b.locked
      };
      comps.push(comp);
    }
    if (r.type === 'LINE' && Number.isFinite(Number(r.body.startX))) {
      tracks.push({
        net: r.body.netName || '',
        layerId: Number(r.body.layerId) || 0,
        x1: Number(r.body.startX), y1: Number(r.body.startY),
        x2: Number(r.body.endX), y2: Number(r.body.endY),
        width: Number(r.body.width) || 0
      });
    }
    if (r.type === 'VIA') {
      vias.push({
        net: r.body.netName || '',
        x: Number(r.body.centerX), y: Number(r.body.centerY),
        drill: Number(r.body.holeDiameter) || 0,
        diameter: Number(r.body.viaDiameter) || 0,
        type: r.body.viaType || 'NORMAL'
      });
    }
  }

  // Pads from embedded footprint docs, transformed to board coordinates.
  for (const comp of comps) {
    const fp = comp.footprintUuid ? fpByUuid.get(comp.footprintUuid) : null;
    if (!fp) continue;
    for (const r of fp.records) {
      if (r.type !== 'PAD') continue;
      const b = r.body;
      const local = { x: Number(b.centerX) || 0, y: Number(b.centerY) || 0 };
      let p = local;
      if (comp.layerId === 2) {
        // Bottom-side placement is mirrored on the X axis in board space.
        p = rotatePoint(p.x, p.y, comp.angle);
        p = { x: comp.x - p.x, y: comp.y + p.y };
      } else {
        p = rotatePoint(p.x, p.y, comp.angle);
        p = { x: comp.x + p.x, y: comp.y + p.y };
      }
      const num = String(b.num ?? '');
      const net = padNets.get(`${comp.id}|${num}`) || '';
      pads.push({
        ref: comp.ref, num, x: p.x, y: p.y, layerId: comp.layerId,
        width: Number(b.defaultPad?.width) || 0,
        height: Number(b.defaultPad?.height) || 0,
        drill: b.hole && Number(b.hole.width) > 0 ? Number(b.hole.width) : 0,
        net, compId: comp.id
      });
    }
  }

  const copperLayers = layers.filter((l) => l.use && /^(TOP|BOTTOM|SIGNAL|INNER_\d+|PLANE)$/i.test(l.type || '')).length ||
    (layers.length ? 2 : 2);

  return {
    file,
    title: pcbDoc.head.title || path.basename(file),
    layers, copperLayers,
    board: board ? {
      x1: board.x1, y1: board.y1, x2: board.x2, y2: board.y2,
      width: board.x2 - board.x1, height: board.y2 - board.y1,
      widthMm: (board.x2 - board.x1) * 0.0254, heightMm: (board.y2 - board.y1) * 0.0254
    } : null,
    components: comps, pads, tracks, vias
  };
}

// ---------------------------------------------------------------------------

function loadProject(input) {
  const { root, indexFile } = findProjectRoot(input);
  const index = readJson(indexFile);
  const diagnostics = [];
  const schFiles = walk(path.join(root, 'sch'), (p) => p.endsWith('.esch2'));
  const pcbFiles = walk(path.join(root, 'pcb'), (p) => p.endsWith('.epcb2'));
  const sheets = schFiles.map((f) => readSchematic(f, diagnostics));
  const pcbs = pcbFiles.map((f) => readPcb(f, diagnostics)).filter(Boolean);

  const allComps = [];
  const nets = {};
  for (const s of sheets) {
    for (const c of s.components) {
      allComps.push({ ...c, sheet: s.page?.title || null, sheetFile: rel(root, s.file) });
    }
    for (const [net, pins] of Object.entries(s.nets)) {
      if (!nets[net]) nets[net] = [];
      for (const p of pins) if (!nets[net].some((x) => x.ref === p.ref && x.pin === p.pin)) nets[net].push(p);
    }
  }

  return {
    root, indexFile, name: index.name || path.basename(root),
    index,
    sheets,
    schematic: { components: allComps, nets },
    pcbs,
    pcb: pcbs[0] || null,
    diagnostics
  };
}

module.exports = {
  loadProject, parseContainer, documentize, readSchematic, readPcb,
  findProjectRoot, rotatePoint, absPin, pathBBox, EPS
};
