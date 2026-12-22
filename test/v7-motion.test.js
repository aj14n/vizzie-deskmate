import assert from 'node:assert/strict';
import test from 'node:test';
import { miniStatus, pixel, skillSeed } from '../src/v7-motion.js';

test('V7 art keys use trimmed, case-sensitive identifiers and whole Unicode code points', () => {
  assert.equal(skillSeed(' sample-banner '), 2680558492);
  assert.equal(skillSeed('A🦋B'), 2650126469);
  assert.equal(skillSeed('示例图标导出'), 4061170559);
  assert.notEqual(skillSeed('a'), skillSeed('A'));
});

test('the pixel icon stays stable across renames and contains only generated glyphs', () => {
  const name = 'sample-banner';
  const icon = pixel({ name, displayName: '示例横幅' });
  assert.equal(icon, pixel({ name: ' ' + name, displayName: '横幅改色', order: 14 }));
  assert.match(icon, /viewBox="-1 -1 13 13"/);
  assert.match(icon, /<rect /);
  assert.doesNotMatch(pixel({ name: '<script>alert(1)</script>' }), /script/i);
});

test('the compact window returns to idle without declaring completed work', () => {
  for (const [mode, label, color] of [
    ['idle', 'Vizzie', '#d4ff3f'],
    ['running', '正在处理', '#d4ff3f'],
    ['waiting_permission', '等待授权', '#ffcb7a'],
    ['waiting_input', '等待回答', '#ffcf87'],
    ['failed', '处理失败', '#ff8783'],
    ['interrupted', '连接中断', '#c3b3ff'],
  ]) {
    assert.deepEqual(miniStatus(mode), { mode, label, color });
  }
  assert.deepEqual(miniStatus('done'), miniStatus('idle'));
  assert.deepEqual(miniStatus('cancelled'), { ...miniStatus('idle'), label: '已停止' });
  assert.deepEqual(miniStatus(undefined), miniStatus('idle'));
});
