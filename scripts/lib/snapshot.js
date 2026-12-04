'use strict';
// 工程快照：修改前先落盘，失败可整目录回滚。快照放在 <project>/.mhr/snapshots。

const fs = require('fs');
const path = require('path');
const { copyDir, ensureDir, walk, sha256, readJson, writeJson, stamp, rmDir, rel } = require('./util');

function manifest(root) {
  const files = walk(root, () => true).sort();
  return files.map((f) => ({ file: rel(root, f), sha256: sha256(fs.readFileSync(f)) }));
}

function createSnapshot(projectRoot, label = 'patch') {
  const base = path.join(projectRoot, '.mhr', 'snapshots');
  const dir = path.join(base, `${stamp()}-${label}`);
  const proj = path.join(dir, 'project');
  ensureDir(proj);
  copyDir(projectRoot, proj);
  writeJson(path.join(dir, 'manifest.json'), {
    label,
    createdAt: new Date().toISOString(),
    project: projectRoot,
    files: manifest(proj)
  });
  return dir;
}

function listSnapshots(projectRoot) {
  const base = path.join(projectRoot, '.mhr', 'snapshots');
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base).filter((d) => fs.statSync(path.join(base, d)).isDirectory())
    .map((d) => ({ name: d, path: path.join(base, d), manifest: readJson(path.join(base, d, 'manifest.json')) }))
    .sort((a, b) => b.name.localeCompare(a.name));
}

function restoreSnapshot(projectRoot, snapshotPath) {
  const abs = path.resolve(snapshotPath);
  const src = path.join(abs, 'project');
  if (!fs.existsSync(src)) throw new Error(`快照缺 project 目录: ${abs}`);
  // Remove current project files, keep .mhr so history survives.
  for (const entry of fs.readdirSync(projectRoot)) {
    if (entry === '.mhr') continue;
    rmDir(path.join(projectRoot, entry));
  }
  copyDir(src, projectRoot);
  return { restored: true, snapshot: abs, files: walk(src).length };
}

function diffSnapshots(projectRoot, a, b) {
  const ma = new Map(manifest(a).map((x) => [x.file, x.sha256]));
  const mb = new Map(manifest(b).map((x) => [x.file, x.sha256]));
  const added = [...mb.keys()].filter((k) => !ma.has(k));
  const removed = [...ma.keys()].filter((k) => !mb.has(k));
  const changed = [...mb.keys()].filter((k) => ma.has(k) && ma.get(k) !== mb.get(k));
  return { added, removed, changed };
}

module.exports = { createSnapshot, listSnapshots, restoreSnapshot, manifest, diffSnapshots, rel };
