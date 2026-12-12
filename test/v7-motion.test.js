import assert from 'node:assert/strict';
import test from 'node:test';
import { miniStatus, pixel, skillSeed } from '../src/v7-motion.js';

test('V7 art keys use trimmed, case-sensitive identifiers and whole Unicode code points', () => {
  assert.equal(skillSeed(' character-poster '), 3475918274);
  assert.equal(skillSeed('A🦋B'), 2650126469);
  assert.equal(skillSeed('麦位静态素材切图'), 2287361019);
  assert.notEqual(skillSeed('a'), skillSeed('A'));
});

test('the pixel icon stays stable across renames and contains only generated glyphs', () => {
  const name = 'character-poster';
  const icon = pixel({ name, displayName: '人物海报' });
  assert.equal(icon, pixel({ name: ' ' + name, displayName: '海报换人', order: 14 }));
  assert.match(icon, /viewBox="-1 -1 13 13"/);
  assert.match(icon, /<rect /);
  assert.doesNotMatch(pixel({ name: '<script>alert(1)</script>' }), /script/i);
});

test('the compact window maps seven distinct visuals and reuses idle for stopped tasks', () => {
  for (const [mode, label, color] of [
    ['idle', 'Vizzie', '#d4ff3f'],
    ['running', '正在处理', '#d4ff3f'],
    ['waiting_permission', '等待授权', '#ffcb7a'],
    ['waiting_input', '等待回答', '#ffcf87'],
    ['done', '任务完成', '#72edb5'],
    ['failed', '处理失败', '#ff8783'],
    ['interrupted', '连接中断', '#c3b3ff'],
  ]) {
    assert.deepEqual(miniStatus(mode), { mode, label, color });
  }
  assert.deepEqual(miniStatus('cancelled'), { ...miniStatus('idle'), label: '已停止' });
  assert.deepEqual(miniStatus(undefined), miniStatus('idle'));
});
