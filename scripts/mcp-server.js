#!/usr/bin/env node
'use strict';
// Minimal stdio MCP server (JSON-RPC 2.0). Any MCP-capable agent can call the
// same review/patch engine without caring which LLM or shell it uses.

const readline = require('readline');
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const CLI = path.join(__dirname, 'mhr.js');
const VERSION = require('../package.json').version;

const TOOLS = [
  {
    name: 'review_project',
    description: '对嘉立创EDA .eprj3 工程做 40 年老硬件工程师级安全裕量审查。live=true 时通过 EDA CLI 实际导出网表/BOM/PCB。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '工程目录（含 .eprj3 索引）' },
        constraints: { type: 'string', description: 'constraints.json 路径（可选，默认工程目录）' },
        facts: { type: 'string', description: '事实卡目录（逗号分隔，可选）' },
        live: { type: 'boolean', description: '是否调用嘉立创EDA CLI 实机读取' },
        gate: { type: 'string', enum: ['all', 'schematic', 'layout', 'pilot'] },
        out: { type: 'string', description: '报告输出目录' }
      },
      required: ['project']
    }
  },
  {
    name: 'get_findings',
    description: '读取最近一次审查的结构化 findings.json（严重度/位号/网络/公式/修法）。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        out: { type: 'string' }
      },
      required: ['project']
    }
  },
  {
    name: 'plan_patch',
    description: '把审查发现转成 ECO 补丁计划（可自动项 + 需人工项）。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        review: { type: 'string' },
        out: { type: 'string' }
      },
      required: ['project']
    }
  },
  {
    name: 'apply_patch',
    description: '生成修订版工程并应用可自动补丁，用 CLI 重新打开复验。必须显式 confirm=true。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        eco: { type: 'string' },
        confirm: { type: 'boolean', description: '确认生成修订版并改值' }
      },
      required: ['project', 'confirm']
    }
  },
  {
    name: 'verify_revision',
    description: '对修订版重新审查并与基线 findings.json 对比（关闭/新增项）。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        baseline: { type: 'string' },
        out: { type: 'string' }
      },
      required: ['project']
    }
  },
  {
    name: 'validate_factcards',
    description: '校验事实卡的引用/字段完整性；没有引用的卡不会被当成硬限值。',
    inputSchema: {
      type: 'object',
      properties: {
        facts: { type: 'string', description: '事实卡目录' }
      }
    }
  }
];

function runCli(args, timeout = 600000) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true
  });
  return { code: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

function readFindings(project, out) {
  const file = out
    ? path.join(out, 'findings.json')
    : path.join(project, 'review', 'findings.json');
  if (!fs.existsSync(file)) throw new Error(`找不到 ${file}，先调用 review_project`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function callTool(name, a) {
  if (name === 'review_project') {
    const args = ['review', '--project', a.project];
    if (a.constraints) args.push('--constraints', a.constraints);
    if (a.facts) args.push('--facts', a.facts);
    if (a.live) args.push('--live');
    if (a.gate) args.push('--gate', a.gate);
    if (a.out) args.push('--out', a.out);
    const r = runCli(args);
    if (r.code !== 0) throw new Error(`review 失败: ${r.stderr || r.stdout}`);
    const outDir = a.out || path.join(a.project, 'review');
    const payload = readFindings(a.project, outDir);
    return {
      score: payload.score,
      verdict: payload.verdict,
      counts: payload.findings.reduce((m, f) => { m[f.severity] = (m[f.severity] || 0) + 1; return m; }, {}),
      top: payload.findings.slice(0, 8).map((f) => ({ rule: f.rule, severity: f.severity, title: f.title, refs: f.location?.refs, nets: f.location?.nets })),
      report: path.join(outDir, 'report.md'),
      findings: path.join(outDir, 'findings.json')
    };
  }
  if (name === 'get_findings') {
    return readFindings(a.project, a.out);
  }
  if (name === 'plan_patch') {
    const args = ['patch', 'plan', '--project', a.project];
    if (a.review) args.push('--review', a.review);
    if (a.out) args.push('--out', a.out);
    const r = runCli(args);
    if (r.code !== 0) throw new Error(r.stderr || r.stdout);
    const file = a.out || path.join(a.project, 'review', 'eco.json');
    return { output: r.stdout, eco: file, plan: JSON.parse(fs.readFileSync(file, 'utf8')) };
  }
  if (name === 'apply_patch') {
    if (a.confirm !== true) throw new Error('apply_patch 需要 confirm=true');
    const args = ['patch', 'apply', '--project', a.project, '--yes'];
    if (a.eco) args.push('--eco', a.eco);
    const r = runCli(args);
    if (r.code !== 0) throw new Error(r.stderr || r.stdout);
    return JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
  }
  if (name === 'verify_revision') {
    const args = ['verify', '--project', a.project];
    if (a.baseline) args.push('--baseline', a.baseline);
    if (a.out) args.push('--out', a.out);
    const r = runCli(args);
    if (r.code !== 0) throw new Error(r.stderr || r.stdout);
    return { output: r.stdout };
  }
  if (name === 'validate_factcards') {
    const args = ['facts', 'validate'];
    if (a.facts) args.push('--facts', a.facts);
    const r = runCli(args, 120000);
    return { code: r.code, output: r.stdout || r.stderr };
  }
  throw new Error(`未知工具: ${name}`);
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let initialized = false;

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'notifications/initialized') { initialized = true; return; }
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'master-hw-review', version: VERSION }
      }
    });
  }
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') {
    return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  }
  if (method === 'tools/call') {
    try {
      const result = callTool(params?.name, params?.arguments || {});
      return send({
        jsonrpc: '2.0', id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
      });
    } catch (e) {
      return send({
        jsonrpc: '2.0', id,
        result: { isError: true, content: [{ type: 'text', text: String(e.message || e) }] }
      });
    }
  }
  if (id != null) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});

process.stderr.write(`master-hw-review MCP v${VERSION} ready (stdio)\n`);
