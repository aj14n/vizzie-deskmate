import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { doubaoGeneratedImageLinks } from '../src/doubao-generated-image.js';

const origin = 'https://p5-flow-imagex-sign.byteimg.com';
const url = origin + '/fixture.webp?fixture=1';
const link = href => `[Image](${href})`;
const image = link(url);

test('Doubao generated images occupy their own Markdown paragraphs', () => {
  assert.deepEqual([...doubaoGeneratedImageLinks(image)], [0]);
  const reply = `生成完成。\r\n\r\n  ${image}\r\n\r\n${image}\r\n\r\n请查收。`;
  assert.deepEqual([...doubaoGeneratedImageLinks(reply)], [reply.indexOf(image), reply.lastIndexOf(image)]);

  for (const text of [
    `查看 ${image}`, `${image} 已生成`, `查看\n${image}`, `- ${image}`,
    `    ${image}`, `> ${image}`, `**${image}**`, `\\${image}`,
    `[Reference](${url})`, `<${url}>`,
    '```markdown\n\n' + image + '\n\n```', '~~~\n\n' + image, '````\n```\n\n' + image,
  ]) {
    assert.equal(doubaoGeneratedImageLinks(text).size, 0);
  }
});

test('the preview accepts only the observed Doubao HTTPS origin allowed by the manifest', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../public/manifest.json', import.meta.url)));
  assert.deepEqual(new Set(manifest.networkAccess.allowedDomains), new Set([
    'http://localhost:4322', 'http://localhost:4324', 'ws://localhost:4322', origin,
  ]));
  for (const href of [
    'https://example.test/fixture.webp',
    url.replace('https:', 'http:'), url.replace('p5-', 'p6-'),
    url.replace('.com/', '.com.example.test/'), url.replace('.com/', '.com:444/'),
    url.replace('.com/', '.com@host.test/'), url.replace('https://', 'https://user@'),
    url.replace('.com/', '.com\\\\host.test/'), url.replace('/fixture.webp', '/a\\\\image'),
  ]) {
    assert.equal(doubaoGeneratedImageLinks(link(href)).size, 0);
  }
});
