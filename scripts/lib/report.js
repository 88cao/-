'use strict';
// 审查报告：Markdown 给人看，HTML 给评审看，JSON 给上层 Agent 看。

const { SEVERITY_LABEL } = require('./rules/index');
const { nowIso } = require('./util');

const SEV_ORDER = { veto: 0, critical: 1, major: 2, minor: 3, info: 4, needs_data: 5 };
const SEV_COLOR = {
  veto: '#7f1d1d', critical: '#b91c1c', major: '#c2410c', minor: '#a16207', info: '#1d4ed8', needs_data: '#475569'
};

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sortFindings(fs) {
  return [...fs].sort((a, b) => (SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9) || a.rule.localeCompare(b.rule));
}

function stats(design) {
  return {
    parts: design.parts.size,
    nets: design.nets.size,
    rails: [...design.rails.values()].filter((r) => !r.ground).length,
    board: design.board.widthMm ? `${design.board.widthMm.toFixed(1)} × ${design.board.heightMm.toFixed(1)} mm` : '未读取',
    layers: design.board.layers
  };
}

function summaryLine(result) {
  const by = countBy(result.findings);
  return [
    by.veto ? `禁止投产 ${by.veto}` : null,
    by.critical ? `重大 ${by.critical}` : null,
    by.major ? `需整改 ${by.major}` : null,
    by.minor ? `建议 ${by.minor}` : null,
    by.needs_data ? `待确认 ${by.needs_data}` : null
  ].filter(Boolean).join(' · ') || '未发现硬性问题';
}

function countBy(findings) {
  const by = {};
  for (const f of findings) by[f.severity] = (by[f.severity] || 0) + 1;
  return by;
}

function renderMarkdown({ design, result, meta }) {
  const fs = sortFindings(result.findings);
  const by = countBy(fs);
  const gateLabel = { all: '全阶段', schematic: '原理图评审', layout: '布局评审', pilot: '试产评审' }[meta.gate] || meta.gate || '全阶段';
  const L = [];
  L.push(`# 硬件安全裕量审查报告 · ${design.project.name}`);
  L.push('');
  L.push(`> ${gateLabel} · ${meta.timestamp || nowIso()} · 技能 v${meta.toolVersion} · ${meta.cliVersion ? '嘉立创EDA ' + meta.cliVersion : '离线模式'}`);
  L.push('');
  L.push(`## 结论：${result.verdict}`);
  L.push('');
  L.push(`**体检评分 ${result.score}/100** · ${summaryLine(result)}`);
  L.push('');
  L.push('| 项目 | 值 |');
  L.push('| --- | --- |');
  L.push(`| 器件 / 网络 | ${stats(design).parts} / ${stats(design).nets} |`);
  L.push(`| 板尺寸 / 层数 | ${stats(design).board} / ${stats(design).layers} 层 |`);
  L.push(`| 规则执行 / 跳过 | ${result.rulesRun} / ${result.rulesSkipped} |`);
  L.push(`| 规则跳过 / 待确认 | ${result.skipped.length} / ${by.needs_data || 0} |`);
  L.push('');
  if (design.boards?.length > 1) {
    L.push('### 板卡');
    L.push('');
    L.push('| 板卡 | 器件 | 网络 | 尺寸 / 层数 |');
    L.push('| --- | --- | --- | --- |');
    for (const b of design.boards) {
      L.push(`| ${b.name} | ${b.stats.parts} | ${b.stats.nets} | ${b.stats.board} / ${b.stats.layers} 层 |`);
    }
    L.push('');
  }
  if (meta.live) L.push('> 本次审查通过嘉立创EDA CLI 实际导出网表/BOM/PCB 并执行 DRC，执行记录见 `evidence/`。');
  else if (meta.format === 'eprj2') L.push('> 本次为离线审查：直接解析 `.eprj2`（SQLite + base64/gzip JSONL），未调用客户端；修改建议需在客户端复核。');
  else L.push('> 本次为离线审查：只读取 `.eprj3` 文件，未调用客户端；修改建议需在客户端复核。');
  if (meta.drc) {
    const s = meta.drc.sch, p = meta.drc.pcb;
    L.push(`> 客户端 DRC：原理图 ${s ? (s.ok ? '通过' : `${s.violations} 项`) : '未执行'}；PCB ${p ? (p.ok ? '通过' : `${p.violations} 项`) : '未执行'}。`);
  } else if (meta.drcError) {
    L.push(`> 客户端 DRC 未执行：${meta.drcError}`);
  }
  L.push('');

  const top = fs.filter((f) => ['veto', 'critical', 'major'].includes(f.severity)).slice(0, 5);
  L.push('## 先看这五条');
  L.push('');
  if (!top.length) L.push('没有重大项。仍建议按“资料缺口”补齐后复评。');
  for (const f of top) {
    L.push(`- **[${SEVERITY_LABEL[f.severity]}] ${f.title}**  \n  ${f.judgment || ''}`);
  }
  L.push('');

  L.push('## 逐项发现');
  L.push('');
  if (!fs.length) L.push('无。');
  for (const f of fs) {
    L.push(`### [${SEVERITY_LABEL[f.severity]}] ${f.rule} · ${f.title}`);
    L.push('');
    L.push(`- 位置：${locText(f)}`);
    if (f.observed) L.push(`- 实测/计算：${f.observed}`);
    if (f.limit) L.push(`- 限值：${f.limit}`);
    if (f.margin != null) L.push(`- 裕量比：${Number(f.margin).toFixed(3)}`);
    if (f.formula) L.push(`- 计算：${f.formula}`);
    if (f.evidence?.length) {
      for (const e of f.evidence) {
        L.push(`- 依据：${[e.doc, e.rev, e.locator].filter(Boolean).join(' · ')}${e.quote ? ` —— “${e.quote}”` : ''}${e.confidence ? `（${e.confidence}）` : ''}`);
      }
    }
    if (f.judgment) L.push(`- 老法师判断：${f.judgment}`);
    if (f.consequence) L.push(`- 现场后果：${f.consequence}`);
    if (f.fixes?.length) {
      L.push('- 修法：');
      for (const x of f.fixes) {
        const auto = x.auto ? '（可自动补丁）' : '';
        L.push(`  - ${x.kind === 'set_value' ? `把 ${x.ref} 改为 ${x.value}` : x.kind === 'set_dnp' ? `把 ${x.ref} 标为 DNP` : x.action || x.reason || '人工处理'}${auto}`);
      }
    }
    if (f.verify) L.push(`- 验证：${f.verify}`);
    L.push('');
  }

  L.push('## 资料缺口（这些不是“没问题”，是“还不能下结论”）');
  L.push('');
  if (!result.skipped.length) L.push('无。');
  const groups = {};
  for (const s of result.skipped) {
    const k = s.reason || '其他';
    (groups[k] = groups[k] || []).push(s);
  }
  for (const [reason, items] of Object.entries(groups)) {
    L.push(`### ${reason}（${items.length}）`);
    for (const s of items.slice(0, 20)) L.push(`- ${s.title}${s.detail ? `：${s.detail}` : ''}`);
    if (items.length > 20) L.push(`- ……其余 ${items.length - 20} 项`);
    L.push('');
  }

  if (result.assumptions?.length) {
    L.push('## 工程假设');
    L.push('');
    for (const a of result.assumptions) L.push(`- ${a}`);
    L.push('');
  }

  L.push('## 评审范围与局限');
  L.push('');
  L.push('- 本报告不替代客户端 ERC/DRC；数值规则与客户端规则是两道独立的门。');
  L.push('- 热计算使用数据手册 RθJA 与 IPC-2221 经验公式，未做 CFD；关键热设计仍需实测壳温。');
  L.push('- 电气间隙为焊盘边缘近似，未按最终阻焊/开槽/涂覆建模；安规认证前需按 Gerber 复核。');
  L.push('- 语义审查条目标注为“需工程师复核”，不构成数据手册结论。');
  L.push('');
  L.push('---');
  L.push(`生成：${meta.toolName || '老法师 · master-hw-review'} v${meta.toolVersion} · ${meta.timestamp || nowIso()}`);
  return L.join('\n');
}

function locText(f) {
  const refs = f.location?.refs || [];
  const nets = f.location?.nets || [];
  const xy = f.location?.x != null ? ` @ (${Number(f.location.x).toFixed(0)}, ${Number(f.location.y).toFixed(0)})` : '';
  const board = f.board ? `[${f.board}] ` : '';
  return board + ([refs.join(', '), nets.length ? `网络 ${nets.join(' / ')}` : ''].filter(Boolean).join('；') + xy || '全板');
}

function renderHtml({ design, result, meta }) {
  const fs = sortFindings(result.findings);
  const by = countBy(fs);
  const st = stats(design);
  const gateLabel = { all: '全阶段', schematic: '原理图评审', layout: '布局评审', pilot: '试产评审' }[meta.gate] || meta.gate || '全阶段';
  const card = (f) => `
  <article class="finding sev-${esc(f.severity)}">
    <header><span class="badge">${esc(SEVERITY_LABEL[f.severity])}</span><span class="rule">${esc(f.rule)}</span><h3>${esc(f.title)}</h3></header>
    <dl>
      <dt>位置</dt><dd>${esc(locText(f))}</dd>
      ${f.observed ? `<dt>实测/计算</dt><dd>${esc(f.observed)}</dd>` : ''}
      ${f.limit ? `<dt>限值</dt><dd>${esc(f.limit)}</dd>` : ''}
      ${f.formula ? `<dt>计算</dt><dd><code>${esc(f.formula)}</code></dd>` : ''}
      ${f.judgment ? `<dt>老法师判断</dt><dd>${esc(f.judgment)}</dd>` : ''}
      ${f.consequence ? `<dt>现场后果</dt><dd>${esc(f.consequence)}</dd>` : ''}
      ${f.evidence?.length ? `<dt>依据</dt><dd>${f.evidence.map((e) => esc([e.doc, e.locator].filter(Boolean).join(' · '))).join('<br>')}</dd>` : ''}
      ${f.fixes?.length ? `<dt>修法</dt><dd>${f.fixes.map((x) => esc(x.kind === 'set_value' ? `把 ${x.ref} 改为 ${x.value}` : x.action || x.reason || '人工处理')).join('<br>')}</dd>` : ''}
      ${f.verify ? `<dt>验证</dt><dd>${esc(f.verify)}</dd>` : ''}
    </dl>
  </article>`;

  const sevBars = ['veto', 'critical', 'major', 'minor', 'needs_data'].map((s) => {
    const n = by[s] || 0;
    return `<div class="bar"><span>${SEVERITY_LABEL[s]}</span><b style="background:${SEV_COLOR[s]};width:${Math.min(100, n * 12)}%"></b><em>${n}</em></div>`;
  }).join('');

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>硬件安全裕量审查 · ${esc(design.project.name)}</title>
<style>
:root{--ink:#111827;--muted:#6b7280;--line:#e5e7eb;--bg:#f8fafc;--card:#fff}
*{box-sizing:border-box}body{margin:0;font:15px/1.65 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:var(--ink);background:var(--bg)}
.wrap{max-width:1080px;margin:0 auto;padding:40px 24px 80px}
h1{font-size:30px;margin:0 0 6px}h2{font-size:20px;margin:40px 0 14px;padding-top:18px;border-top:1px solid var(--line)}
h3{font-size:16px;margin:0}
.meta{color:var(--muted);font-size:13px}
.hero{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:24px;margin:22px 0}
.score{display:flex;align-items:baseline;gap:10px}.score b{font-size:46px;line-height:1}.score span{color:var(--muted)}
.verdict{font-size:18px;font-weight:600;margin:8px 0}
.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:18px}
.kpi{background:#f9fafb;border:1px solid var(--line);border-radius:10px;padding:10px 12px}
.kpi span{display:block;color:var(--muted);font-size:12px}.kpi b{font-size:18px}
.bars{margin:18px 0 0}.bar{display:grid;grid-template-columns:70px 1fr 34px;align-items:center;gap:10px;margin:6px 0;font-size:12px;color:var(--muted)}
.bar b{display:block;height:9px;border-radius:9px;min-width:0}.bar em{font-style:normal;text-align:right}
.finding{background:var(--card);border:1px solid var(--line);border-left:5px solid #94a3b8;border-radius:10px;padding:16px 18px;margin:12px 0}
.finding.sev-veto{border-left-color:${SEV_COLOR.veto}}.finding.sev-critical{border-left-color:${SEV_COLOR.critical}}
.finding.sev-major{border-left-color:${SEV_COLOR.major}}.finding.sev-minor{border-left-color:${SEV_COLOR.minor}}
.finding.sev-needs_data{border-left-color:${SEV_COLOR.needs_data}}
.finding header{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.badge{font-size:12px;padding:2px 8px;border-radius:99px;background:#f1f5f9;color:#334155}
.rule{font:12px ui-monospace,monospace;color:var(--muted)}.finding h3{flex-basis:100%}
dl{display:grid;grid-template-columns:110px 1fr;gap:6px 14px;margin:12px 0 0}dt{color:var(--muted);font-size:13px}dd{margin:0}
code{font:12px ui-monospace,monospace;background:#f1f5f9;padding:1px 5px;border-radius:4px}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);font-size:14px}th{background:#f9fafb;color:var(--muted);font-weight:600}
details{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin:8px 0}summary{cursor:pointer;font-weight:600}
footer{margin-top:40px;color:var(--muted);font-size:12px}
@media(max-width:720px){.grid{grid-template-columns:repeat(2,1fr)}dl{grid-template-columns:1fr}}
</style></head><body><div class="wrap">
<h1>硬件安全裕量审查报告</h1>
<div class="meta">${esc(design.project.name)} · ${esc(gateLabel)} · ${esc(meta.timestamp || nowIso())} · 技能 v${esc(meta.toolVersion)} ${meta.cliVersion ? '· 嘉立创EDA ' + esc(meta.cliVersion) : '· 离线模式'}</div>

<section class="hero">
  <div class="score"><b>${result.score}</b><span>/ 100</span></div>
  <div class="verdict">${esc(result.verdict)}</div>
  <div class="meta">${esc(summaryLine(result))} ${meta.live ? '· 已通过 CLI 实际读取工程' : '· 离线读取 .eprj3'}${meta.drc ? ` · 客户端 DRC：原理图 ${meta.drc.sch ? (meta.drc.sch.ok ? '通过' : meta.drc.sch.violations + ' 项') : '未执行'} / PCB ${meta.drc.pcb ? (meta.drc.pcb.ok ? '通过' : meta.drc.pcb.violations + ' 项') : '未执行'}` : ''}</div>
  <div class="grid">
    <div class="kpi"><span>器件 / 网络</span><b>${st.parts} / ${st.nets}</b></div>
    <div class="kpi"><span>板尺寸 / 层数</span><b>${esc(st.board)} / ${st.layers}L</b></div>
    <div class="kpi"><span>规则执行 / 跳过</span><b>${result.rulesRun} / ${result.rulesSkipped}</b></div>
    <div class="kpi"><span>规则跳过 / 待确认</span><b>${result.skipped.length} / ${by.needs_data || 0}</b></div>
  </div>
  <div class="bars">${sevBars}</div>
</section>

<h2>逐项发现</h2>
${fs.length ? fs.map(card).join('') : '<p>未发现硬性问题。</p>'}

<h2>资料缺口</h2>
<p class="meta">这些不是“没问题”，是“还不能下结论”。补齐数据手册/工况后再复评。</p>
${Object.entries(group(result.skipped)).map(([reason, items]) => `
<details><summary>${esc(reason)}（${items.length}）</summary>
<ul>${items.map((s) => `<li>${esc(s.title)}${s.detail ? '：' + esc(s.detail) : ''}</li>`).join('')}</ul></details>`).join('')}

${result.assumptions?.length ? `<h2>工程假设</h2><ul>${result.assumptions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` : ''}

<h2>范围与局限</h2>
<ul>
<li>本报告不替代客户端 ERC/DRC；数值规则与客户端规则是两道独立的门。</li>
<li>热计算使用手册 RθJA 与 IPC-2221 经验公式，未做 CFD；关键热设计仍需实测壳温。</li>
<li>电气间隙为焊盘边缘近似，未按最终阻焊/开槽/涂覆建模；安规认证前需按 Gerber 复核。</li>
<li>语义审查条目标注“需工程师复核”，不构成数据手册结论。</li>
</ul>
<footer>生成：${esc(meta.toolName || 'master-hw-review')} v${esc(meta.toolVersion)} · ${esc(meta.timestamp || nowIso())}</footer>
</div></body></html>`;
}

function group(items) {
  const g = {};
  for (const s of items || []) (g[s.reason || '其他'] = g[s.reason || '其他'] || []).push(s);
  return g;
}

module.exports = { renderMarkdown, renderHtml, sortFindings, countBy, stats };
