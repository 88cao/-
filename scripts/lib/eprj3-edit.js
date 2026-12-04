'use strict';
// Direct, format-aware edits for the few patches the 4.1.60 CLI cannot commit:
// sch_Document.save() returns false after a document-API modify (the change is
// render-state only). The CLI remains the reader/verifier; edits are written to
// the .eprj3 records exactly, with snapshots and a re-open check.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { walk } = require('./util');

function linesOf(text) {
  return text.split(/\n/).map((l) => l.replace(/\r$/, ''));
}

function parseLine(line) {
  const sep = line.indexOf('||');
  if (sep < 0) return null;
  let head;
  try { head = JSON.parse(line.slice(0, sep)); } catch { return null; }
  let rest = line.slice(sep + 2);
  const trailing = rest.endsWith('|');
  if (trailing) rest = rest.slice(0, -1);
  let body = null;
  if (rest.trim()) { try { body = JSON.parse(rest); } catch { body = null; } }
  return { head, body, trailing };
}

function encodeLine(head, body, trailing = true) {
  return `${JSON.stringify(head)}||${body == null ? '' : JSON.stringify(body)}${trailing ? '|' : ''}`;
}

function newId() {
  return crypto.randomBytes(8).toString('hex');
}

function maxTicket(lines) {
  let max = 0;
  for (const l of lines) {
    const p = parseLine(l);
    if (p && typeof p.head.ticket === 'number') max = Math.max(max, p.head.ticket);
  }
  return max;
}

function sheetFiles(root) {
  return walk(path.join(root, 'sch'), (p) => p.endsWith('.esch2'));
}

function componentMap(lines) {
  const comps = new Map(); // id -> {ref, compLine, attrLines:[], nameLine, valueLines:[]}
  for (let i = 0; i < lines.length; i++) {
    const p = parseLine(lines[i]);
    if (!p) continue;
    if (p.head.type === 'COMPONENT' && p.head.id) {
      comps.set(p.head.id, { id: p.head.id, ref: null, compLine: i, attrLines: [], nameLine: null, valueLines: [] });
    }
    if (p.head.type === 'ATTR' && p.body && p.body.parentId && comps.has(p.body.parentId)) {
      const c = comps.get(p.body.parentId);
      c.attrLines.push(i);
      if (p.body.key === 'Designator') c.ref = p.body.value;
      if (p.body.key === 'Name') c.nameLine = i;
      if (p.body.key === 'Value') c.valueLines.push(i);
    }
  }
  return comps;
}

function setValue(root, ref, value) {
  const files = sheetFiles(root);
  let changed = false;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = linesOf(text);
    const comps = componentMap(lines);
    const comp = [...comps.values()].find((c) => c.ref === ref);
    if (!comp) continue;

    let target = comp.nameLine;
    if (target == null) {
      const ticket = maxTicket(lines) + 1;
      const idx = comp.attrLines.length ? Math.max(...comp.attrLines) : comp.compLine;
      const attr = {
        head: { type: 'ATTR', ticket, id: newId() },
        body: {
          x: null, y: null, rotation: null, color: null, fontFamily: null, fontSize: null,
          fontWeight: null, italic: null, underline: null, align: null, value,
          keyVisible: null, valueVisible: true, key: 'Name', fillColor: null,
          parentId: comp.id, zIndex: 10, locked: false, yAxisDirection: 'up'
        }
      };
      lines.splice(idx + 1, 0, encodeLine(attr.head, attr.body));
      target = idx + 1;
    } else {
      const p = parseLine(lines[target]);
      p.body.value = value;
      p.body.valueVisible = true;
      lines[target] = encodeLine(p.head, p.body);
    }
    for (const vi of comp.valueLines) {
      const p = parseLine(lines[vi]);
      p.body.value = value;
      lines[vi] = encodeLine(p.head, p.body);
    }
    fs.writeFileSync(file, lines.join(eol), 'utf8');
    changed = true;
    break;
  }
  if (!changed) throw new Error(`未找到位号 ${ref} 的 Name 属性记录`);
  return { ref, value, file: files };
}

function setAttr(root, ref, key, value) {
  const files = sheetFiles(root);
  let changed = false;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = linesOf(text);
    const comps = componentMap(lines);
    const comp = [...comps.values()].find((c) => c.ref === ref);
    if (!comp) continue;
    let found = null;
    for (const idx of comp.attrLines) {
      const p = parseLine(lines[idx]);
      if (p && p.body && p.body.key === key) { found = idx; break; }
    }
    if (found != null) {
      const p = parseLine(lines[found]);
      p.body.value = value;
      lines[found] = encodeLine(p.head, p.body);
    } else {
      const ticket = maxTicket(lines) + 1;
      const idx = comp.attrLines.length ? Math.max(...comp.attrLines) : comp.compLine;
      const body = {
        x: null, y: null, rotation: null, color: null, fontFamily: null, fontSize: null,
        fontWeight: null, italic: null, underline: null, align: null, value,
        keyVisible: null, valueVisible: false, key, fillColor: null,
        parentId: comp.id, zIndex: 20, locked: false, yAxisDirection: 'up'
      };
      lines.splice(idx + 1, 0, encodeLine({ type: 'ATTR', ticket, id: newId() }, body));
    }
    fs.writeFileSync(file, lines.join(eol), 'utf8');
    changed = true;
    break;
  }
  if (!changed) throw new Error(`未找到位号 ${ref}`);
  return { ref, key, value };
}

function addText(root, x, y, content) {
  const files = sheetFiles(root);
  if (!files.length) throw new Error('没有原理图文件');
  const file = files[0];
  const text = fs.readFileSync(file, 'utf8');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = linesOf(text);
  const ticket = maxTicket(lines) + 1;
  const body = {
    x, y, rotation: 0, color: null, fontFamily: null, fontSize: 10, fontWeight: null,
    italic: null, underline: null, align: 'LEFT_BOTTOM', value: content, fillColor: null,
    zIndex: 300, groupId: '', locked: false, yAxisDirection: 'up'
  };
  lines.push(encodeLine({ type: 'TEXT', ticket, id: newId() }, body));
  fs.writeFileSync(file, lines.join(eol), 'utf8');
  return { file, x, y, content };
}

module.exports = { setValue, setAttr, addText, parseLine, encodeLine };
