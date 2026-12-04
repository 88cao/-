'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { parseValue, parseComponentText, formatEng, edaValue } = require('../scripts/lib/units');

test('engineering values', () => {
  assert.equal(parseValue('10k').value, 10000);
  assert.equal(parseValue('4k7').value, 4700);
  assert.equal(parseValue('4u7').value, 4.7e-6);
  assert.ok(Math.abs(parseValue('100nF').value - 1e-7) < 1e-18);
  assert.ok(Math.abs(parseValue('0.1uF').value - 1e-7) < 1e-18);
  assert.equal(parseValue('10mΩ').value, 0.01);
  assert.equal(parseValue('3V3').value, 3.3);
  assert.equal(parseValue('25V').value, 25);
  assert.equal(parseValue('1.5A').value, 1.5);
});

test('component text', () => {
  const c = parseComponentText('10uF/16V/X5R/0603');
  assert.ok(Math.abs(c.value - 1e-5) < 1e-12);
  assert.equal(c.voltage, 16);
  assert.equal(c.dielectric, 'X5R');
  assert.equal(c.size, '0603');
  const r = parseComponentText('10k 1% 0603');
  assert.equal(r.value, 10000);
  assert.equal(r.tolerance, 0.01);
});

test('format and EDA value', () => {
  assert.equal(formatEng(4700, 'Ω'), '4.7 kΩ');
  assert.equal(edaValue('4.7 kΩ', 'R1'), '4.7k');
  assert.equal(edaValue('10 uF', 'C1'), '10uF');
  assert.equal(edaValue('100 nF', 'C2'), '100nF');
});
