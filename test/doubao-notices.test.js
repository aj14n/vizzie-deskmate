import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('bundled notices preserve the license text from shipped browser dependencies', async () => {
  const notices = await fs.readFile(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8');
  for (const license of [
    '@noble/hashes/LICENSE', 'sax/LICENSE.md', 'yaml/LICENSE',
    'svelte/LICENSE.md', 'esm-env/LICENSE', 'clsx/license', 'style-inject/LICENSE',
    'jszip/LICENSE.markdown', 'lie/license.md', 'immediate/LICENSE.txt', 'setimmediate/LICENSE.txt', 'pako/LICENSE',
  ]) {
    const original = await fs.readFile(new URL('../node_modules/' + license, import.meta.url), 'utf8');
    const shipped = license === 'jszip/LICENSE.markdown' ? original.split(/^GPL version 3$/m)[0] : original;
    const text = shipped.replaceAll('\r\n', '\n').trim();
    assert.ok(text && notices.includes(text), license);
  }
  assert.ok(notices.includes('Jean-loup Gailly and Mark Adler'));
  assert.ok(notices.includes('Forbes Lindesay'));
});
