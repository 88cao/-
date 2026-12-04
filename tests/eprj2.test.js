'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDeviceDescription, formatEng } = require('../scripts/lib/units');
const { isEprj2 } = require('../scripts/lib/eprj2');

test('device description (EasyEDA devices table)', () => {
  const cap = parseDeviceDescription('容值:2.2uF;精度:±10%;额定电压:16V;温度系数:X5R;');
  assert.ok(Math.abs(cap.value - 2.2e-6) < 1e-12);
  assert.equal(cap.voltage, 16);
  assert.equal(cap.dielectric, 'X5R');
  assert.equal(cap.tolerance, 0.1);

  const res = parseDeviceDescription('电阻类型:厚膜电阻;阻值:3.3kΩ;精度:±1%;功率:100mW;工作电压:75V;');
  assert.equal(res.value, 3300);
  assert.equal(res.power, 0.1);
  assert.equal(res.voltage, 75);

  const tvs = parseDeviceDescription('极性:双向;反向截止电压(Vrwm):24V;钳位电压:38.9V;峰值脉冲功率(Ppp):200W;');
  assert.equal(tvs.voltage, 24);
});

test('100 pF does not lose trailing zeros', () => {
  assert.equal(formatEng(1e-10, 'F'), '100 pF');
});

test('isEprj2 does not mistake normal files for SQLite', () => {
  assert.equal(isEprj2(__filename), false);
  assert.equal(isEprj2('D:/does-not-exist.eprj2'), false);
});
