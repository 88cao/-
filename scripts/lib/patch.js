'use strict';
// 补丁/ECO：把审查结论变成可执行的工程变更。
//
// 4.1.60 的客户端按工程名缓存已打开工程，原地改盘后再 open 会读到旧缓存。
// 因此补丁默认产出“新修订版”目录（copy + 改值 + 重新打开复验），原工程不动；
// 这也是更稳妥的 ECO 流程：审查版本与修订版本可追溯、可回滚。

const fs = require('fs');
const path = require('path');
const { Session, code: C, parseBomCsv } = require('./bridge');
const { createSnapshot, restoreSnapshot, listSnapshots } = require('./snapshot');
const { setValue, setAttr, addText } = require('./eprj3-edit');
const { edaValue } = require('./units');
const { writeJson, copyDir, readJson, rmDir } = require('./util');

function planFromResult(result, design) {
  const actions = [];
  const manual = [];
  const seen = new Set();
  const bySymbol = new Map();
  for (const p of design.parts.values()) {
    if (!p.symbolUuid) continue;
    if (!bySymbol.has(p.symbolUuid)) bySymbol.set(p.symbolUuid, []);
    bySymbol.get(p.symbolUuid).push(p.ref);
  }
  for (const f of result.findings) {
    for (const fix of f.fixes || []) {
      const key = `${fix.kind}|${fix.ref || ''}|${fix.value || ''}|${fix.action || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (['set_value', 'set_property', 'set_dnp', 'note'].includes(fix.kind) && fix.auto) {
        const base = { ...fix, finding: f.id, title: f.title, reason: fix.reason || f.title };
        if (fix.kind === 'set_value') {
          const part = design.parts.get(fix.ref);
          base.value = edaValue(fix.value, fix.ref);
          if (!part) { manual.push({ ...base, note: '位号不存在，转人工' }); continue; }
          const shared = part.symbolUuid ? bySymbol.get(part.symbolUuid) || [] : [];
          if (shared.length > 1) {
            manual.push({
              ...base,
              action: `${fix.ref} 与 ${shared.filter((r) => r !== fix.ref).join('/')} 共用同一器件，改值会连带 BOM 分组；需在库中拆分为独立物料后再改`
            });
            continue;
          }
        }
        if (fix.kind === 'note') {
          const part = design.parts.get(fix.ref);
          base.x = fix.x ?? ((part?.x ?? 100) + 40);
          base.y = fix.y ?? ((part?.y ?? 100) - 40);
          base.text = fix.text || `【老法师】${f.title}`;
        }
        actions.push(base);
      } else {
        manual.push({ ...fix, finding: f.id, title: f.title });
      }
    }
  }
  return { actions, manual };
}

function nextRevisionName(projectPath, letter = 'B') {
  const parent = path.dirname(projectPath);
  const base = path.basename(projectPath);
  let name = `${base}-rev${letter}`;
  let n = 2;
  while (fs.existsSync(path.join(parent, name))) name = `${base}-rev${letter}${n++}`;
  return name;
}

function createRevision(projectPath, name) {
  const parent = path.dirname(projectPath);
  const dst = path.join(parent, name);
  copyDir(projectPath, dst);
  const idx = fs.readdirSync(dst).find((e) => e.endsWith('.eprj3'));
  if (!idx) throw new Error('修订版缺少 .eprj3 索引');
  const newIdx = path.join(dst, `${name}.eprj3`);
  if (path.resolve(path.join(dst, idx)) !== path.resolve(newIdx)) fs.renameSync(path.join(dst, idx), newIdx);
  const j = readJson(newIdx);
  j.name = name;
  writeJson(newIdx, j);
  return { dir: dst, name, index: newIdx };
}

function summarizeDrc(drc) {
  if (!drc) return null;
  const one = (x) => (x ? { ok: x.ok, violations: x.violations, error: x.error || null } : null);
  return { sch: one(drc.sch), pcb: one(drc.pcb), error: drc.error || null };
}

async function applyPatch({ projectPath, actions, cli, headless = true, dryRun = false, inPlace = false }) {
  if (dryRun) return { dryRun: true, planned: actions, applied: [], failed: [] };
  if (!actions.length) return { dryRun: false, planned: [], applied: [], failed: [], message: '没有可自动执行的补丁' };

  const before = createSnapshot(projectPath, 'before-patch');
  let workDir = projectPath;
  let revision = null;
  if (!inPlace) {
    const name = nextRevisionName(projectPath);
    revision = createRevision(projectPath, name);
    workDir = revision.dir;
  }

  const applied = [];
  const failed = [];
  try {
    for (const a of actions) {
      if (a.kind === 'set_value') {
        setValue(workDir, a.ref, a.value);
        applied.push({ kind: 'set_value', ref: a.ref, value: a.value });
      } else if (a.kind === 'set_property') {
        for (const [k, v] of Object.entries(a.props || {})) if (k !== 'name') setAttr(workDir, a.ref, k, v);
        if (a.props?.name) setValue(workDir, a.ref, a.props.name);
        applied.push({ kind: 'set_property', ref: a.ref, props: a.props });
      } else if (a.kind === 'note') {
        addText(workDir, a.x, a.y, a.text);
        applied.push({ kind: 'note', ref: a.ref, text: a.text });
      } else {
        failed.push({ ...a, error: '此版本不自动执行该动作，转人工' });
      }
    }
  } catch (e) {
    if (revision) rmDir(revision.dir);
    else if (!inPlace) restoreSnapshot(projectPath, before);
    return { dryRun: false, rolledBack: true, snapshot: before, applied: [], failed: [{ error: e.message }] };
  }

  // 打开修订版（唯一工程名，客户端不会命中旧缓存），逐位号核对 Name。
  let verify = { ok: null, bom: null, drc: null, error: null };
  const evidence = [];
  const sess = new Session(cli, workDir, { headless, evidence });
  try {
    sess.open();
    const comps = sess.invoke(C.JS_COMPONENTS, null, { label: 'components-after' });
    let bom = null;
    try { bom = parseBomCsv(sess.invoke(C.JS_BOM, null, { label: 'bom-after' })); } catch { /* optional */ }
    let drc = null;
    try { drc = sess.invoke(C.JS_DRC, null, { label: 'drc-after' }); } catch (e) { drc = { error: e.message }; }
    sess.close();
    const byRef = new Map();
    for (const c of comps.components || []) byRef.set(c.designator, c);
    const mismatches = [];
    for (const a of applied) {
      if (a.kind === 'set_value') {
        const c = byRef.get(a.ref);
        const got = c ? c.name : null;
        if (got !== a.value) mismatches.push({ ref: a.ref, expected: a.value, got });
      }
    }
    verify = { ok: mismatches.length === 0, bom, drc, mismatches };
  } catch (e) {
    sess.close();
    verify = { ok: false, error: e.message, evidence };
  }

  if (!verify.ok) {
    const dir = revision ? revision.dir : workDir;
    rmDir(dir);
    return {
      dryRun: false, rolledBack: true, snapshot: before,
      applied: [], failed: [{ error: '复验失败，已删除修订版', detail: verify.error || verify.mismatches }]
    };
  }

  writeJson(path.join(workDir, '.mhr', 'last-patch.json'), {
    at: new Date().toISOString(), snapshot: before, actions, applied, failed, verify: { ...verify, drc: summarizeDrc(verify.drc) }
  });
  return {
    dryRun: false, rolledBack: false, snapshot: before,
    revision: revision ? { dir: revision.dir, name: revision.name } : null,
    applied, failed,
    verify: { ok: verify.ok, mismatches: verify.mismatches || [], drc: summarizeDrc(verify.drc) },
    evidenceFile: path.join(workDir, '.mhr', 'last-patch.json')
  };
}

function rollback(projectPath, snapshotPath) {
  let snap = snapshotPath;
  if (!snap) {
    const all = listSnapshots(projectPath);
    if (!all.length) throw new Error('没有可用快照');
    snap = all[0].path;
  }
  return restoreSnapshot(projectPath, snap);
}

module.exports = { planFromResult, applyPatch, rollback, createRevision };
