'use strict';
// Datasheet fact cards: the only place a number may come from before it is
// used as a hard limit. A card without a citation may still inform the review,
// but rules downgrade its use to "needs confirmation" instead of "violation".

const fs = require('fs');
const path = require('path');
const { readJson, walk } = require('./util');

const CONFIDENCE = ['verified', 'reference', 'draft', 'unverified'];

function norm(s) {
  return String(s || '').toUpperCase().replace(/\s+/g, '').replace(/[_/]/g, '-');
}

class FactStore {
  constructor(cards = []) {
    this.cards = cards;
    this.byKey = new Map();
    for (const c of cards) {
      for (const key of [c.id, c.mpn, ...(c.aliases || [])].filter(Boolean)) {
        const k = norm(key);
        if (!this.byKey.has(k)) this.byKey.set(k, c);
      }
    }
  }

  static load(dir) {
    if (!dir) return new FactStore([]);
    const p = path.resolve(dir);
    if (!fs.existsSync(p)) throw new Error(`事实卡目录不存在: ${p}`);
    const files = fs.statSync(p).isDirectory()
      ? walk(p, (f) => f.endsWith('.json'))
      : [p];
    const cards = [];
    for (const f of files) {
      const data = readJson(f);
      const arr = Array.isArray(data) ? data : [data];
      for (const c of arr) {
        c.__file = f;
        cards.push(c);
      }
    }
    return new FactStore(cards);
  }

  find(part) {
    if (!part) return null;
    const candidates = [part.mpn, part.value, part.partType, part.name, part.comment]
      .filter(Boolean)
      .flatMap((s) => [s, ...String(s).split(/[\s,;]+/)]);
    for (const c of candidates) {
      const hit = this.byKey.get(norm(c));
      if (hit) return hit;
    }
    // Substring match handles "AMS1117-3.3" vs "AMS1117-3.3/TR" etc.
    for (const c of candidates) {
      const n = norm(c);
      if (n.length < 4) continue;
      for (const [k, card] of this.byKey) {
        if (k.length < 4) continue;
        if (n.includes(k) || k.includes(n)) return card;
      }
    }
    return null;
  }

  require(part, paths) {
    const card = this.find(part);
    if (!card) return { card: null, missing: ['fact-card'] };
    const missing = [];
    for (const p of paths) {
      const v = getPath(card, p);
      if (v == null || (typeof v === 'number' && !Number.isFinite(v))) missing.push(p);
    }
    return { card, missing };
  }

  all() { return this.cards; }
}

function getPath(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function validateCard(card) {
  const errors = [];
  const warnings = [];
  if (!card || typeof card !== 'object') return { errors: ['not an object'], warnings };
  if (!card.id && !card.mpn) errors.push('缺少 id 或 mpn');
  if (!card.confidence) errors.push('缺少 confidence（verified/reference/draft/unverified）');
  else if (!CONFIDENCE.includes(card.confidence)) errors.push(`confidence 非法: ${card.confidence}`);
  if (!Array.isArray(card.source) || card.source.length === 0) {
    if (card.confidence === 'verified') errors.push('verified 卡必须有 source 引用');
    else warnings.push('没有 source 引用，审查结论只能降级为“待确认”');
  } else {
    for (const s of card.source) {
      if (!s.doc) warnings.push('source 缺少 doc 名称');
      if (!s.locator && !s.page) warnings.push(`source "${s.doc || '?'}" 缺少 locator/page，无法定位原文`);
      if (card.confidence === 'verified' && !s.quote) errors.push(`verified 卡 source "${s.doc || '?'}" 缺少 quote 原文`);
    }
  }
  if (!card.category) warnings.push('缺少 category，按位号推断');
  return { errors, warnings };
}

function cardCoverage(card, paths) {
  const missing = [];
  for (const p of paths) {
    if (getPath(card, p) == null) missing.push(p);
  }
  return { complete: missing.length === 0, missing };
}

module.exports = { FactStore, getPath, validateCard, cardCoverage, CONFIDENCE };
