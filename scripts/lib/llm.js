'use strict';
// Provider-agnostic LLM adapter. The skill must work with whichever model the
// user already pays for, so the only contract is "give me JSON back".
//
// Providers:
//   openai   OpenAI-compatible /chat/completions (OpenAI, DeepSeek, Qwen,
//            Moonshot, vLLM, Ollama, LM Studio, ...)
//   anthropic /v1/messages
//   cli      any command that reads a prompt on stdin (claude -p, codex exec,
//            ollama run, a local script, ...)
//   none     deterministic review only

const { spawnSync } = require('child_process');

const DEFAULT_MODEL = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-sonnet-latest',
  cli: ''
};

function configFromEnv(overrides = {}) {
  const provider = overrides.provider || process.env.MHR_LLM_PROVIDER || 'none';
  return {
    provider,
    model: overrides.model || process.env.MHR_LLM_MODEL || DEFAULT_MODEL[provider] || '',
    baseUrl: overrides.baseUrl || process.env.MHR_LLM_BASE_URL ||
      (provider === 'openai' ? 'https://api.openai.com/v1' : ''),
    apiKey: overrides.apiKey || process.env.MHR_LLM_API_KEY ||
      (provider === 'openai' ? process.env.OPENAI_API_KEY : '') ||
      (provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : '') || '',
    cmd: overrides.cmd || process.env.MHR_LLM_CMD || '',
    temperature: overrides.temperature ?? Number(process.env.MHR_LLM_TEMPERATURE || 0.1),
    timeoutMs: overrides.timeoutMs || Number(process.env.MHR_LLM_TIMEOUT_MS || 120000)
  };
}

function extractJson(text) {
  if (!text) throw new Error('LLM 返回为空');
  let s = String(text).trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const first = s.search(/[[{]/);
  if (first < 0) throw new Error(`LLM 返回中没有 JSON: ${s.slice(0, 200)}`);
  s = s.slice(first);
  // Find the matching end by trying progressively.
  for (let end = s.length; end > 0; end--) {
    const chunk = s.slice(0, end);
    try { return JSON.parse(chunk); } catch { /* keep shrinking */ }
  }
  throw new Error(`LLM 返回 JSON 不完整: ${s.slice(0, 300)}`);
}

async function callOpenAI(cfg, system, user) {
  const url = `${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const body = {
    model: cfg.model,
    temperature: cfg.temperature,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ],
    response_format: { type: 'json_object' }
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(cfg.timeoutMs)
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`LLM HTTP ${res.status}: ${t.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

async function callAnthropic(cfg, system, user) {
  const url = `${(cfg.baseUrl || 'https://api.anthropic.com').replace(/\/$/, '')}/v1/messages`;
  const body = {
    model: cfg.model,
    max_tokens: 8000,
    temperature: cfg.temperature,
    system,
    messages: [{ role: 'user', content: user }]
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': cfg.apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(cfg.timeoutMs)
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`LLM HTTP ${res.status}: ${t.slice(0, 300)}`);
  }
  const data = await res.json();
  return (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
}

function callCli(cfg, system, user) {
  if (!cfg.cmd) throw new Error('MHR_LLM_CMD 未设置（例如 "claude -p" 或 "ollama run qwen2.5"）');
  const prompt = `${system}\n\n${user}`;
  const r = spawnSync(cfg.cmd, {
    input: prompt,
    encoding: 'utf8',
    timeout: cfg.timeoutMs,
    shell: true,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`LLM CLI 退出码 ${r.status}: ${(r.stderr || '').slice(0, 300)}`);
  return r.stdout;
}

async function chat({ system, user, provider, model, baseUrl, apiKey, cmd, temperature, timeoutMs } = {}) {
  const cfg = configFromEnv({ provider, model, baseUrl, apiKey, cmd, temperature, timeoutMs });
  if (cfg.provider === 'none') throw new Error('LLM 未配置（使用 --llm openai|anthropic|cli 或 MHR_LLM_PROVIDER）');
  if (cfg.provider === 'openai') {
    if (!cfg.apiKey && !/localhost|127\.0\.0\.1/.test(cfg.baseUrl)) throw new Error('缺少 API key（MHR_LLM_API_KEY / OPENAI_API_KEY）');
    return extractJson(await callOpenAI(cfg, system, user));
  }
  if (cfg.provider === 'anthropic') {
    if (!cfg.apiKey) throw new Error('缺少 API key（MHR_LLM_API_KEY / ANTHROPIC_API_KEY）');
    return extractJson(await callAnthropic(cfg, system, user));
  }
  if (cfg.provider === 'cli') {
    return extractJson(callCli(cfg, system, user));
  }
  throw new Error(`未知 LLM provider: ${cfg.provider}`);
}

function describe() {
  const c = configFromEnv();
  return {
    provider: c.provider,
    model: c.model,
    baseUrl: c.baseUrl ? redactUrl(c.baseUrl) : '',
    hasKey: !!c.apiKey,
    cmd: c.cmd ? c.cmd.split(/\s+/)[0] : ''
  };
}

function redactUrl(u) {
  try { const x = new URL(u); return `${x.protocol}//${x.host}${x.pathname}`; } catch { return u; }
}

module.exports = { chat, describe, extractJson, configFromEnv };
