import assert from 'node:assert/strict';
import test from 'node:test';
import { miniStatus } from '../src/v7-motion.js';
import { pixel, skillForm, skillSeed } from '../src/v7-skill-art.js';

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
  assert.match(icon, /^<svg\b[^>]*>\s*<[a-z]+\b[\s\S]*<\/svg>$/i);
  assert.notEqual(icon, pixel({ name: 'other-skill' }));
  assert.doesNotMatch(pixel({ name: '<script>alert(1)</script>' }), /script/i);
});

test('the compact window returns to idle without declaring completed work', () => {
  for (const [mode, label] of [
    ['idle', 'Vizzie'],
    ['running', '正在处理'],
    ['waiting_permission', '等待授权'],
    ['waiting_input', '等待回答'],
    ['failed', '处理失败'],
    ['interrupted', '连接中断'],
  ]) {
    const status = miniStatus(mode);
    assert.equal(status.mode, mode);
    assert.equal(status.label, label);
    assert.match(status.color, /^#[0-9a-f]{6}$/i);
  }
  assert.deepEqual(miniStatus('done'), miniStatus('idle'));
  assert.equal(miniStatus('cancelled').mode, 'idle');
  assert.equal(miniStatus('cancelled').label, '已停止');
  assert.deepEqual(miniStatus(undefined), miniStatus('idle'));
});

test('all twelve skill motifs supply a complete, ordered set of finite samples', () => {
  for (let seed = 0; seed < 12; seed++) {
    const { form } = skillForm(seed);
    assert.equal(form.length, 2304);
    assert.ok(form.every(({ x, y, z, order }, i) =>
      [x, y, z, order].every(Number.isFinite) && (!i || form[i - 1].order <= order)));
  }
});
