'use strict';
// Engineering-notation parsing/formatting. Values are normalized to SI base units
// (ohm, farad, henry, ampere, volt, watt, second, hertz). Unit symbols are only
// hints for the formatter; the numeric part is what the rules consume.

const MULT = {
  p: 1e-12, n: 1e-9, u: 1e-6, U: 1e-6, 'µ': 1e-6, 'μ': 1e-6, m: 1e-3,
  k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12
};

const UNIT_ALIASES = [
  // longest first
  ['ohms', 'Ω'], ['ohm', 'Ω'], ['Ω', 'Ω'], ['R', 'Ω'], ['r', 'Ω'],
  ['farads', 'F'], ['farad', 'F'], ['F', 'F'], ['f', 'F'],
  ['henry', 'H'], ['H', 'H'], ['h', 'H'],
  ['amps', 'A'], ['amp', 'A'], ['A', 'A'], ['a', 'A'],
  ['volts', 'V'], ['volt', 'V'], ['V', 'V'], ['v', 'V'],
  ['watts', 'W'], ['watt', 'W'], ['W', 'W'], ['w', 'W'],
  ['seconds', 's'], ['second', 's'], ['sec', 's'], ['s', 's'],
  ['hertz', 'Hz'], ['Hz', 'Hz'], ['hz', 'Hz']
];

function unitHint(raw) {
  const s = String(raw).trim();
  if (!s) return '';
  // Try suffixes after the numeric part, e.g. 100nF, 4u7H, 10kΩ
  const m = s.match(/(?:[0-9.]|p|n|u|µ|μ|m|k|K|M|G|R|r)([A-Za-zΩµμ]+)$/);
  if (!m) return '';
  const suffix = m[1];
  for (const [alias, canon] of UNIT_ALIASES) {
    if (suffix === alias) return canon;
  }
  return suffix;
}

/**
 * Parse a human value into SI base units.
 * Accepts: 10k, 4k7, 4.7k, 4u7, 100nF, 0.1uF, 1M, 2R2, 10mΩ, 1.5A, 25V, 3V3.
 */
function parseValue(raw) {
  if (raw == null) return { value: NaN, unit: '', raw, ok: false };
  if (typeof raw === 'number') return { value: raw, unit: '', raw: String(raw), ok: Number.isFinite(raw) };
  let s = String(raw).trim().replace(/\s+/g, '');
  s = s.replace(/^±/, '').replace(/^\+/, '');
  if (!s) return { value: NaN, unit: '', raw, ok: false };

  // 3V3 / 1V8 rail shorthand (before unit stripping)
  let rail = s.match(/^(\d+)V(\d+)$/i);
  if (rail) return { value: Number(`${rail[1]}.${rail[2]}`), unit: 'V', raw, ok: true };

  // Strip one trailing unit symbol. Case matters: F/H/V/A/W are units,
  // k/M/m/u/n/p are multipliers.
  let unit = '';
  const um = s.match(/(ohms?|ohm|Ω|Hz|F|H|V|A|W)$/);
  if (um) {
    const rawUnit = um[0];
    unit = rawUnit === 'ohms' || rawUnit === 'ohm' || rawUnit === 'Ω' ? 'Ω' : rawUnit;
    s = s.slice(0, -rawUnit.length);
  }

  // 4k7 / 2R2 / 4u7: multiplier letter is the decimal point
  let m = s.match(/^(\d*)([pnuµUmkKMGR])(\d+)$/);
  if (m) {
    const mult = m[2] === 'R' || m[2] === 'r' ? 1 : (MULT[m[2]] ?? 1);
    const v = Number(`${m[1] || '0'}.${m[3]}`) * mult;
    return { value: v, unit, raw, ok: Number.isFinite(v) };
  }

  // 10k / 1M / 100n / 0.1u
  m = s.match(/^([0-9]*\.?[0-9]+)([pnuµUmkKMGTR])?$/);
  if (m) {
    let v = Number(m[1]);
    if (m[2]) v *= (m[2] === 'R' ? 1 : (MULT[m[2]] ?? 1));
    return { value: v, unit, raw, ok: Number.isFinite(v) };
  }

  const n = Number(s);
  return { value: n, unit, raw, ok: Number.isFinite(n) };
}

function suffixLength(s, canon) {
  if (canon === 'Ω') {
    const m = s.match(/(ohms?|ohm|Ω|R|r)$/);
    return m ? m[1].length : 0;
  }
  const m = s.match(new RegExp(`(${canon}|${canon.toLowerCase()})$`));
  return m ? m[1].length : 0;
}

function formatEng(value, unit = '', digits = 3) {
  if (!Number.isFinite(value)) return '—';
  if (value === 0) return `0 ${unit}`.trim();
  const abs = Math.abs(value);
  const steps = [
    [1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']
  ];
  for (const [scale, prefix] of steps) {
    if (abs >= scale * 0.999) {
      const v = value / scale;
      let str = Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(digits);
      if (str.includes('.')) str = str.replace(/\.?0+$/, '');
      return `${str} ${prefix}${unit}`.replace(/\s+/, ' ').trim();
    }
  }
  return `${value} ${unit}`.trim();
}

function parsePercent(raw) {
  if (raw == null) return NaN;
  const s = String(raw).trim();
  if (s.endsWith('%')) return Number(s.slice(0, -1)) / 100;
  const v = Number(s);
  return Number.isFinite(v) ? v : NaN;
}

// BOM comments like "10uF/16V/X5R/0603" or "4.7k 1% 0603" or "100nF 50V X7R"
const DIELECTRICS = ['C0G', 'NP0', 'X7R', 'X5R', 'X6S', 'X7S', 'Y5V', 'Z5U', 'X8R'];

function parseComponentText(text) {
  const out = { value: NaN, unit: '', voltage: NaN, dielectric: null, tolerance: NaN, size: null, temp: null, raw: text || '' };
  if (!text) return out;
  const s = String(text).replace(/[，,;]/g, ' ');
  const tokens = s.split(/[\s/]+/).filter(Boolean);

  for (const t of tokens) {
    const up = t.toUpperCase();
    if (DIELECTRICS.includes(up) && !out.dielectric) { out.dielectric = up; continue; }
    if (/^\d{4}$/.test(t) && !out.size) { out.size = t; continue; } // 0603 etc.
    if (/^\d{2,4}V$/i.test(t)) { out.voltage = parseValue(t).value; continue; }
    if (/%$/.test(t) && !Number.isFinite(out.tolerance)) { out.tolerance = parsePercent(t); continue; }
    const v = parseValue(t);
    if (v.ok && !Number.isFinite(out.value) && /[pnuµUmkKMGTR]|[0-9]/.test(t)) {
      out.value = v.value;
      out.unit = v.unit || '';
    }
  }
  // "10uF16V" merged token
  if (!Number.isFinite(out.value)) {
    const m = s.match(/([0-9.]+(?:[pnuµUmkKMGTR][0-9]+)?[pnuµUmkKMGTR]?)\s*([A-Za-zΩ]+)?/);
    if (m) { const v = parseValue(m[1]); if (v.ok) out.value = v.value; }
  }
  if (!Number.isFinite(out.voltage)) {
    const m = s.match(/(\d+(?:\.\d+)?)\s*V\b/i);
    if (m) out.voltage = Number(m[1]);
  }
  return out;
}

const SIZE_POWER = {
  '0201': 0.05, '0402': 0.0625, '0603': 0.1, '0805': 0.125, '1206': 0.25,
  '1210': 0.5, '2010': 0.75, '2512': 1.0
};

/**
 * Parse the Chinese device description stored in EasyEDA's devices table,
 * e.g. "容值:100nF;精度:±10%;额定电压:50V;温度系数:X7R;".
 * These fields are the *actual purchased part*, while the schematic Value may
 * have been edited independently — the difference is a BOM defect.
 */
function parseDeviceDescription(text) {
  const out = {
    value: NaN, unit: '', voltage: NaN, dielectric: null, tolerance: NaN,
    power: NaN, current: NaN, vf: NaN, vr: NaN, vout: NaN, vinMin: NaN, vinMax: NaN,
    raw: text || ''
  };
  if (!text) return out;
  const s = String(text).replace(/\s+/g, '');
  const num = (re, unit = '') => {
    const m = s.match(re);
    if (!m) return NaN;
    const v = parseValue(m[1] + unit);
    return v.ok ? v.value : NaN;
  };
  const cap = s.match(/容值[:：]([0-9.]+(?:[pnuµUmkKMGTR][0-9]+)?[pnuµUmkKMGTR]?[A-Za-z]*)/);
  if (cap) { const v = parseValue(cap[1]); if (v.ok) { out.value = v.value; out.unit = v.unit; } }
  const res = s.match(/阻值[:：]([0-9.]+(?:[kKmM])?Ω?)/);
  if (res) { const v = parseValue(res[1]); if (v.ok) { out.value = v.value; out.unit = v.unit || 'Ω'; } }
  const ind = s.match(/电感值[:：]([0-9.]+(?:[pnuµUmkKMGTR][0-9]+)?[pnuµUmkKMGTR]?H)/);
  if (ind) { const v = parseValue(ind[1]); if (v.ok) { out.value = v.value; out.unit = v.unit; } }
  out.voltage = num(/额定电压[:：]([0-9.]+)V/);
  if (!Number.isFinite(out.voltage)) out.voltage = num(/工作电压[:：]([0-9.]+)V/);
  if (!Number.isFinite(out.voltage)) out.voltage = num(/直流反向耐压\(?Vr\)?[:：]([0-9.]+)V/i);
  if (!Number.isFinite(out.voltage)) out.voltage = num(/反向截止电压\(?Vrwm\)?[:：]([0-9.]+)V/i);
  const diel = s.match(/温度系数[:：]([A-Za-z0-9]+)/) || s.match(/材质\(温度系数\)[:：]([A-Za-z0-9]+)/);
  if (diel) out.dielectric = diel[1].toUpperCase();
  const tol = s.match(/精度[:：]±?([0-9.]+)%/);
  if (tol) out.tolerance = Number(tol[1]) / 100;
  out.power = num(/功率[:：]([0-9.]+)mW/) / 1000;
  out.current = num(/电流[:：]([0-9.]+)A/);
  if (!Number.isFinite(out.current)) out.current = num(/整流电流[:：]([0-9.]+)A/);
  out.vf = num(/正向压降\(?Vf\)?[:：]([0-9.]+)mV/);
  out.vr = num(/直流反向耐压\(?Vr\)?[:：]([0-9.]+)V/i);
  out.vout = num(/输出电压[:：]([0-9.]+)V/);
  const vin = s.match(/工作电压[:：]([0-9.]+)V~([0-9.]+)V/) || s.match(/工作电压[:：]([0-9.]+)V-([0-9.]+)V/);
  if (vin) { out.vinMin = Number(vin[1]); out.vinMax = Number(vin[2]); }
  return out;
}

const E24 = [1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0, 3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1];

const SIZE_CAP_MAX_V = {
  '0402': 50, '0603': 50, '0805': 100, '1206': 200, '1210': 200, '1812': 250
};

function nearestE24(v) {
  if (!Number.isFinite(v) || v <= 0) return v;
  const exp = Math.floor(Math.log10(v));
  const base = v / 10 ** exp;
  let best = E24[0];
  for (const e of E24) if (Math.abs(e - base) < Math.abs(best - base)) best = e;
  return best * 10 ** exp;
}

/** Convert any engineering string into the compact form EasyEDA accepts. */
function edaValue(raw, ref = '') {
  const v = parseValue(raw).value;
  if (!Number.isFinite(v)) return String(raw == null ? '' : raw).replace(/\s+/g, '');
  const prefix = String(ref).match(/^([A-Za-z]+)/)?.[1]?.toUpperCase() || '';
  if (prefix === 'R' || prefix === 'RN' || prefix === 'RP' || prefix === 'RV') {
    const e = nearestE24(v);
    if (e >= 1e6) return `${+(e / 1e6).toFixed(1)}M`;
    if (e >= 1e3) return `${+(e / 1e3).toFixed(1)}k`;
    return `${+e.toFixed(2)}`;
  }
  if (prefix === 'C') {
    if (v >= 1e-3) return `${+(v * 1e3).toFixed(1)}mF`;
    if (v >= 1e-6) return `${+(v * 1e6).toFixed(1)}uF`;
    if (v >= 1e-9) return `${+(v * 1e9).toFixed(0)}nF`;
    return `${+(v * 1e12).toFixed(0)}pF`;
  }
  if (prefix === 'L') {
    if (v >= 1e-3) return `${+(v * 1e3).toFixed(1)}mH`;
    if (v >= 1e-6) return `${+(v * 1e6).toFixed(1)}uH`;
    return `${+(v * 1e9).toFixed(0)}nH`;
  }
  if (v >= 1e6) return `${+(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${+(v / 1e3).toFixed(1)}k`;
  return `${+v.toFixed(3)}`;
}

module.exports = {
  parseValue, formatEng, parsePercent, parseComponentText, parseDeviceDescription, unitHint, edaValue, nearestE24,
  SIZE_POWER, SIZE_CAP_MAX_V, DIELECTRICS
};
