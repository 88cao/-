'use strict';
// EasyEDA Pro / 嘉立创EDA专业版 .eprj2 reader.
// .eprj2 is a SQLite database. Each document is stored in documents.dataStr as
// "base64" + gzip(JSONL). Library symbols/footprints live in components.dataStr.
// The record layout is the V2 JSONL format (arrays), not the V3 || format.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch { /* older Node */ }

const EPS = 0.75;
const RULES = [];

function isEprj2(p) {
  try {
    const fd = fs.openSync(p, 'r');
    const b = Buffer.alloc(16);
    fs.readSync(fd, b, 0, 16, 0);
    fs.closeSync(fd);
    return b.toString('latin1').startsWith('SQLite format 3');
  } catch { return false; }
}

function decodeDataStr(s) {
  if (!s) return '';
  const b = s.startsWith('base64') ? Buffer.from(s.slice(6), 'base64') : Buffer.from(s, 'base64');
  try { return zlib.gunzipSync(b).toString('utf8'); }
  catch {
    try { return zlib.inflateSync(b).toString('utf8'); }
    catch { return b.toString('utf8'); }
  }
}

function parseJsonl(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip malformed line */ }
  }
  return out;
}

function rotatePoint(x, y, deg) {
  const r = (deg || 0) * Math.PI / 180;
  const c = Math.cos(r), s = Math.sin(r);
  return { x: x * c - y * s, y: x * s + y * c };
}

function keyOf(p) {
  return `${Math.round(p.x / EPS)},${Math.round(p.y / EPS)}`;
}

function attrIndex(records, parentField = 2, keyField = 3, valueField = 4) {
  const map = new Map();
  for (const r of records) {
    if (r[0] !== 'ATTR') continue;
    const parent = r[parentField];
    const key = r[keyField];
    if (parent == null || !key) continue;
    if (!map.has(parent)) map.set(parent, {});
    map.get(parent)[key] = r[valueField];
  }
  return map;
}

// ---------------------------------------------------------------------------
// Library documents
// ---------------------------------------------------------------------------

function readSymbols(db, diagnostics) {
  const symbols = new Map();
  const rows = db.prepare('SELECT uuid,title,docType,dataStr FROM components WHERE docType=2').all();
  for (const row of rows) {
    const recs = parseJsonl(decodeDataStr(row.dataStr));
    const pins = [];
    const pinAttrs = new Map();
    for (const r of recs) {
      if (r[0] !== 'ATTR') continue;
      if (!pinAttrs.has(r[2])) pinAttrs.set(r[2], {});
      pinAttrs.get(r[2])[r[3]] = r[4];
    }
    for (const r of recs) {
      if (r[0] !== 'PIN') continue;
      const id = r[1];
      const attrs = pinAttrs.get(id) || {};
      pins.push({
        id,
        num: attrs.NUMBER != null ? String(attrs.NUMBER) : '',
        name: attrs.NAME || '',
        x: Number(r[4]) || 0,
        y: Number(r[5]) || 0,
        length: Number(r[6]) || 0,
        rotation: Number(r[7]) || 0
      });
    }
    symbols.set(row.uuid, { uuid: row.uuid, title: row.title, pins });
  }
  return symbols;
}

function readFootprints(db, diagnostics) {
  const fps = new Map();
  const rows = db.prepare('SELECT uuid,title,docType,dataStr FROM components WHERE docType=4').all();
  for (const row of rows) {
    const recs = parseJsonl(decodeDataStr(row.dataStr));
    const pads = [];
    for (const r of recs) {
      if (r[0] !== 'PAD') continue;
      const shape = r[10];
      pads.push({
        id: r[1],
        layer: Number(r[4]) || 1,
        num: String(r[5] ?? ''),
        x: Number(r[6]) || 0,
        y: Number(r[7]) || 0,
        rotation: Number(r[8]) || 0,
        hole: r[9] || null,
        width: Array.isArray(shape) ? Number(shape[1]) || 0 : 0,
        height: Array.isArray(shape) ? Number(shape[2]) || 0 : 0
      });
    }
    fps.set(row.uuid, { uuid: row.uuid, title: row.title, pads });
  }
  return fps;
}

function readDevices(db) {
  const map = new Map();
  for (const row of db.prepare('SELECT * FROM devices').all()) {
    map.set(row.uuid, row);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Schematic page
// ---------------------------------------------------------------------------

function parseSchematicPage(doc, { symbols, devices, diagnostics, boardName }) {
  const recs = parseJsonl(decodeDataStr(doc.dataStr));
  const attrs = attrIndex(recs, 2, 3, 4); // parentId,key,value
  const comps = [];
  const flags = [];
  const wires = [];
  const wireById = new Map();

  for (const r of recs) {
    if (r[0] === 'WIRE') {
      const w = { id: r[1], net: null, segs: [] };
      const segs = Array.isArray(r[2]) ? r[2] : [];
      for (const s of segs) {
        if (!Array.isArray(s) || s.length < 4) continue;
        w.segs.push({ x1: Number(s[0]), y1: Number(s[1]), x2: Number(s[2]), y2: Number(s[3]) });
      }
      wires.push(w);
      wireById.set(w.id, w);
    }
  }
  for (const w of wires) {
    const a = attrs.get(w.id) || {};
    w.net = a.NET || null;
  }

  for (const r of recs) {
    if (r[0] !== 'COMPONENT') continue;
    const id = r[1];
    const partId = r[2] || '';
    const cAttrs = attrs.get(id) || {};
    const comp = {
      id,
      ref: cAttrs.Designator || null,
      name: cAttrs.Name || null,
      value: cAttrs.Value || cAttrs.Name || null,
      symbolUuid: cAttrs.Symbol || null,
      deviceUuid: cAttrs.Device || null,
      footprintUuid: cAttrs.Footprint || null,
      globalNet: cAttrs['Global Net Name'] || null,
      deviceMpn: null,
      deviceDescription: '',
      x: Number(r[3]) || 0,
      y: Number(r[4]) || 0,
      rotation: Number(r[5]) || 0,
      mirror: !!r[6],
      attrs: cAttrs,
      pins: [],
      sheet: doc.display_title || doc.title || null
    };
    const dev = devices.get(comp.deviceUuid);
    if (dev) {
      comp.deviceMpn = dev.display_title || dev.title || null;
      comp.deviceDescription = dev.description || '';
      comp.deviceTitle = dev.title || '';
    }
    if (!partId) {
      if (comp.globalNet) {
        comp.kind = 'flag';
        flags.push(comp);
      } else {
        comp.kind = 'graphic';
      }
      continue;
    }
    if (!comp.ref && !cAttrs.Symbol) continue;
    comp.kind = 'part';
    const sym = symbols.get(comp.symbolUuid);
    if (sym) {
      for (const p of sym.pins) {
        let dx = p.x, dy = p.y;
        if (comp.mirror) dx = -dx;
        const rp = rotatePoint(dx, dy, comp.rotation);
        comp.pins.push({
          num: String(p.num),
          name: p.name,
          x: comp.x + rp.x,
          y: comp.y + rp.y,
          net: null
        });
      }
    } else {
      diagnostics.push({ level: 'warn', code: 'E2-SYMBOL', message: `${comp.ref || id} 缺少符号 ${comp.symbolUuid}` });
    }
    comps.push(comp);
  }

  // union-find over wire endpoints and pin points
  const nodes = [], parent = [], keyToNode = new Map();
  const addNode = (p) => { nodes.push(p); parent.push(parent.length); return parent.length - 1; };
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };
  const nodeAt = (p) => {
    const k = keyOf(p);
    if (keyToNode.has(k)) return keyToNode.get(k);
    const i = addNode(p); keyToNode.set(k, i); return i;
  };

  const wireNodes = [];
  for (const w of wires) {
    const idxs = [];
    for (const s of w.segs) {
      idxs.push(nodeAt({ x: s.x1, y: s.y1 }));
      idxs.push(nodeAt({ x: s.x2, y: s.y2 }));
    }
    for (let i = 1; i < idxs.length; i++) union(idxs[0], idxs[i]);
    wireNodes.push({ w, nodes: idxs });
  }
  // joining endpoints that share a coordinate
  for (const [k, i] of keyToNode) {
    // keyToNode only has unique coordinates; wires already share nodes via nodeAt
  }
  for (const c of comps) {
    for (const p of c.pins) {
      const k = keyOf(p);
      if (!keyToNode.has(k)) { const i = addNode(p); keyToNode.set(k, i); }
      p._node = keyToNode.get(k);
    }
  }
  for (const c of comps) {
    for (const p of c.pins) {
      const k = keyOf(p);
      for (const c2 of comps) {
        for (const p2 of c2.pins) {
          if (p2 === p) continue;
          if (keyOf(p2) === k) union(p._node, p2._node);
        }
      }
    }
  }
  const groupNames = new Map();
  const addName = (node, name) => {
    if (!name) return;
    const r = find(node);
    if (!groupNames.has(r)) groupNames.set(r, []);
    groupNames.get(r).push(name);
  };
  for (const { w, nodes: ns } of wireNodes) if (w.net && ns.length) addName(ns[0], w.net);
  for (const f of flags) {
    const k = keyOf(f);
    if (keyToNode.has(k)) addName(keyToNode.get(k), f.globalNet);
    else {
      const i = addNode(f); keyToNode.set(k, i); addName(i, f.globalNet);
    }
  }

  // Assign an auto net name to groups that have at least two pins but no
  // explicit NET label (e.g. the SW node between IC, inductor and diode).
  let auto = 0;
  for (const c of comps) {
    for (const p of c.pins) {
      const r = find(p._node);
      if (!groupNames.has(r)) {
        const members = comps.flatMap((x) => x.pins).filter((q) => find(q._node) === r);
        if (members.length >= 2) {
          addName(r, `N$${doc.uuid ? String(doc.uuid).slice(0, 4) : 'P'}_${auto++}`);
        }
      }
    }
  }

  const nets = {};
  for (const c of comps) {
    for (const p of c.pins) {
      const r = find(p._node);
      const names = [...new Set(groupNames.get(r) || [])];
      if (names.length > 1) diagnostics.push({ level: 'warn', code: 'E2-NET-ALIAS', message: `${c.ref}.${p.num} 落在多个网络名: ${names.join(',')}` });
      p.net = names[0] || null;
      if (p.net) {
        if (!nets[p.net]) nets[p.net] = [];
        if (!nets[p.net].some((x) => x.ref === c.ref && x.pin === p.num)) nets[p.net].push({ ref: c.ref, pin: p.num });
      }
    }
  }
  return { page: doc.display_title || doc.title, components: comps, nets, flags, diagnostics };
}

// ---------------------------------------------------------------------------
// PCB
// ---------------------------------------------------------------------------

function pathBBox(pathArr) {
  if (!Array.isArray(pathArr)) return null;
  if (pathArr[0] === 'R') {
    const [, x, y, w, h] = pathArr;
    return { x1: Math.min(x, x + w), y1: Math.min(y, y - h), x2: Math.max(x, x + w), y2: Math.max(y, y - h) };
  }
  const pts = [];
  for (let i = 0; i < pathArr.length; i++) {
    if (typeof pathArr[i] === 'number' && typeof pathArr[i + 1] === 'number') {
      pts.push([pathArr[i], pathArr[i + 1]]);
    }
  }
  if (!pts.length) return null;
  return { x1: Math.min(...pts.map((p) => p[0])), y1: Math.min(...pts.map((p) => p[1])), x2: Math.max(...pts.map((p) => p[0])), y2: Math.max(...pts.map((p) => p[1])) };
}

function parsePcb(doc, { symbols, footprints, devices, diagnostics, boardName }) {
  const recs = parseJsonl(decodeDataStr(doc.dataStr));
  const attrs = attrIndex(recs, 3, 7, 8); // PCB ATTR: [ATTR,id,?,parent,layer,x,y,key,value,...]
  const layers = [];
  for (const r of recs) if (r[0] === 'LAYER') layers.push({ id: Number(r[1]), name: r[2], type: r[3], use: r[4] !== false });
  const comps = [], pads = [], tracks = [], vias = [];
  const padNets = new Map();
  for (const r of recs) {
    if (r[0] === 'PAD_NET') padNets.set(`${r[1]}|${r[2]}`, r[3] || '');
  }
  const fpByUuid = footprints;
  let board = null;
  for (const r of recs) {
    if (r[0] === 'POLY' && Number(r[4]) === 11) {
      const bb = pathBBox(r[6]);
      if (bb) board = bb;
    }
    if (r[0] === 'COMPONENT') {
      const id = r[1];
      const cAttrs = attrs.get(id) || {};
      const fpUuid = cAttrs.Footprint;
      const comp = {
        id,
        ref: cAttrs.Designator || null,
        footprint: fpUuid ? (fpByUuid.get(fpUuid)?.title || fpUuid) : null,
        footprintUuid: fpUuid || null,
        x: Number(r[4]) || 0,
        y: Number(r[5]) || 0,
        angle: Number(r[6]) || 0,
        layerId: Number(r[3]) || 1,
        locked: false
      };
      comps.push(comp);
    }
    if (r[0] === 'LINE') {
      tracks.push({
        net: r[3] || '', layerId: Number(r[4]) || 0,
        x1: Number(r[5]) || 0, y1: Number(r[6]) || 0,
        x2: Number(r[7]) || 0, y2: Number(r[8]) || 0,
        width: Number(r[9]) || 0
      });
    }
    if (r[0] === 'VIA') {
      vias.push({ net: r[3] || '', x: Number(r[5]) || 0, y: Number(r[6]) || 0, drill: Number(r[7]) || 0, diameter: Number(r[8]) || 0 });
    }
  }
  for (const comp of comps) {
    const fp = comp.footprintUuid ? fpByUuid.get(comp.footprintUuid) : null;
    if (!fp) continue;
    for (const p of fp.pads) {
      let dx = p.x, dy = p.y;
      if (comp.layerId === 2) dx = -dx;
      const rp = rotatePoint(dx, dy, comp.angle);
      const num = String(p.num);
      pads.push({
        ref: comp.ref, num,
        x: comp.x + rp.x, y: comp.y + rp.y,
        layerId: comp.layerId,
        width: p.width, height: p.height,
        drill: p.hole ? Number(p.hole.width || p.hole[0] || 0) : 0,
        net: padNets.get(`${comp.id}|${num}`) || ''
      });
    }
  }
  const copperLayers = layers.filter((l) => l.use && /^(TOP|BOTTOM|INNER_\d+|SIGNAL|PLANE)$/i.test(l.type || '')).length || 2;
  return {
    title: doc.display_title || doc.title,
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
// Project
// ---------------------------------------------------------------------------

function loadEprj2(input, options = {}) {
  if (!DatabaseSync) throw new Error('当前 Node 不支持 node:sqlite（需要 Node 22.5+，建议 Node 24）');
  const p = path.resolve(input);
  if (!fs.existsSync(p)) throw new Error(`工程不存在: ${p}`);
  const db = new DatabaseSync(p, { readOnly: true });
  const project = db.prepare('SELECT * FROM projects LIMIT 1').get();
  if (!project) throw new Error('eprj2 中没有 projects 记录');
  const boardsMeta = JSON.parse(project.boards || '[]');
  const symbols = readSymbols(db, []);
  const footprints = readFootprints(db, []);
  const devices = readDevices(db);
  const docs = db.prepare('SELECT * FROM documents').all();
  const schematics = db.prepare('SELECT * FROM schematics').all();

  const boards = [];
  const diagnostics = [];
  for (const bm of boardsMeta) {
    const schPages = docs.filter((d) => d.docType === 1 && d.schematic_uuid === bm.sch);
    const pcbDoc = docs.find((d) => d.docType === 3 && d.uuid === bm.pcb);
    const comps = [];
    const nets = {};
    for (const page of schPages) {
      const parsed = parseSchematicPage(page, { symbols, devices, diagnostics, boardName: bm.name });
      for (const c of parsed.components) comps.push({ ...c, sheet: parsed.page });
      for (const [net, pins] of Object.entries(parsed.nets)) {
        if (!nets[net]) nets[net] = [];
        for (const pin of pins) if (!nets[net].some((x) => x.ref === pin.ref && x.pin === pin.pin)) nets[net].push(pin);
      }
    }
    const pcb = pcbDoc ? parsePcb(pcbDoc, { symbols, footprints, devices, diagnostics, boardName: bm.name }) : null;
    // Merge multi-unit symbols that share one designator (e.g. STM32 U16.1/U16.2).
    const merged = [];
    const byRef = new Map();
    for (const c of comps) {
      if (!c.ref) { merged.push(c); continue; }
      if (!byRef.has(c.ref)) {
        const copy = { ...c, pins: [...c.pins], units: 1 };
        byRef.set(c.ref, copy);
        merged.push(copy);
      } else {
        const base = byRef.get(c.ref);
        base.units++;
        for (const p of c.pins) {
          const old = base.pins.find((x) => x.num === p.num && x.name === p.name);
          if (!old) base.pins.push({ ...p, num: base.pins.some((x) => x.num === p.num) ? `${p.num}#${base.units}` : p.num });
          else if (!old.net && p.net) old.net = p.net;
        }
        base.attrs = { ...base.attrs, ...c.attrs };
      }
    }
    // PCB pads are the ground truth for pad number -> net, and the fallback
    // pin list for library parts whose symbol was not embedded.
    if (pcb) {
      const padsByRef = new Map();
      for (const pad of pcb.pads) {
        if (!pad.ref) continue;
        if (!padsByRef.has(pad.ref)) padsByRef.set(pad.ref, []);
        padsByRef.get(pad.ref).push(pad);
      }
      for (const c of merged) {
        const pads = padsByRef.get(c.ref) || [];
        if (!pads.length) continue;
        if (!c.pins.length) {
          c.pins = pads.map((p) => ({ num: String(p.num), name: String(p.num), x: p.x, y: p.y, net: p.net || null }));
        } else {
          for (const pad of pads) {
            const pin = c.pins.find((x) => x.num === String(pad.num));
            if (pin) { if (!pin.net && pad.net) pin.net = pad.net; }
            else c.pins.push({ num: String(pad.num), name: String(pad.num), x: pad.x, y: pad.y, net: pad.net || null });
          }
        }
      }
      // Ensure PCB-only nets are visible to the model.
      for (const pad of pcb.pads) {
        if (!pad.net) continue;
        if (!nets[pad.net]) nets[pad.net] = [];
        if (!nets[pad.net].some((x) => x.ref === pad.ref && x.pin === String(pad.num))) {
          nets[pad.net].push({ ref: pad.ref, pin: String(pad.num) });
        }
      }
    }
    boards.push({
      name: bm.name,
      schematic: { components: merged, nets },
      pcb,
      diagnostics
    });
  }

  db.close();
  return {
    root: p,
    indexFile: p,
    name: project.name || path.basename(p, '.eprj2'),
    format: 'eprj2',
    projects: project,
    boards,
    diagnostics
  };
}

module.exports = {
  isEprj2, loadEprj2, decodeDataStr, parseJsonl, parseSchematicPage, parsePcb,
  readSymbols, readFootprints, readDevices
};
