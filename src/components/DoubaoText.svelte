<script module lang="ts">
  import { doubaoGeneratedImageLinks } from '../doubao-generated-image.js';
  import { figmaNodeTarget, isFigmaNodeLink } from '../../bridge/doubao-reply.js';

  type Layer = { fileKey: string; nodeId: string; name?: string };
  type Part =
    | { type: 'text' | 'block' | 'code'; text: string }
    | { type: 'bold'; children: Part[] }
    | { type: 'images'; hrefs: string[] }
    | { type: 'file'; path: string; label: string; raw: string }
    | { type: 'link'; text: string; href: string; target: Layer | null };

  function tokenize(value: string, imageLinks?: Set<number>): Part[] {
    const parts: Part[] = [];
    const expression = /\x60{3}[^\n]*\n[\s\S]*?\x60{3}|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|<(https?:\/\/[^\s>]+)>|\*\*([^*\n]+)\*\*|\x60([^\x60\n]+)\x60|(https?:\/\/(?:www\.)?figma\.com\/[A-Za-z0-9%_~.?&=+:/;,#@-]+)|\[([^\]\n]+)\]\(((?:\/(?!\/)|[A-Za-z]:[\\/])[^)\r\n]+)\)/gi;
    let start = 0;
    for (const match of value.matchAll(expression)) {
      const [token, label, markdownHref, autolink, bold, code, bareHref, fileLabel, path] = match;
      const gap = value.slice(start, match.index);
      start = match.index + token.length;
      // Only consecutive previews share a scroller. Keep captions and prose in reading order.
      const previous = parts.at(-1);
      const image = markdownHref && imageLinks?.has(match.index);
      if (image && previous?.type === 'images' && !gap.trim()) {
        previous.hrefs.push(markdownHref);
        continue;
      }
      if (gap) parts.push({ type: 'text', text: gap });
      if (token.startsWith('```')) {
        parts.push({ type: 'block', text: token.replace(/^\x60{3}[^\n]*\n/, '').slice(0, -3) });
      } else if (bold) {
        parts.push({ type: 'bold', children: tokenize(bold) });
      } else if (code) {
        parts.push({ type: 'code', text: code });
      } else if (path) {
        parts.push({ type: 'file', path, label: fileLabel, raw: token });
      } else if (image) {
        parts.push({ type: 'images', hrefs: [markdownHref] });
      } else {
        const href = markdownHref || autolink || bareHref.replace(/[.,;:]+$/, '');
        const target = figmaNodeTarget(href);
        if (target || !bareHref && !isFigmaNodeLink(href)) {
          parts.push({ type: 'link', text: label || href, href, target });
          if (bareHref && href.length < bareHref.length) parts.push({ type: 'text', text: bareHref.slice(href.length) });
        } else {
          parts.push({ type: 'text', text: label || token });
        }
      }
    }
    if (start < value.length) parts.push({ type: 'text', text: value.slice(start) });
    return parts;
  }

  type Block = { type: 'paragraph'; parts: Part[] } | { type: 'list'; rows: Part[][] }
    | { type: 'table'; headers: Part[][]; rows: Part[][][] };

  // Preserve fenced content and signed image URLs. Parse only the structured text the panel renders.
  function parseBlocks(text: string, rich: boolean, previewGeneratedImages: boolean): Block[] {
    const value = (text || '').trim();
    const images = previewGeneratedImages ? doubaoGeneratedImageLinks(value) : undefined;
    const result: Block[] = [];
    if (!rich || value.includes('```') || images?.size) {
      return [{ type: 'paragraph' as const, parts: tokenize(value, images) }];
    }
    const lines = value.split(/\r?\n/);
    const bullet = /^\s*[-*+]\s+/;
    const cells = (line: string) => line.trim().slice(1, -1).split('|').map(cell => tokenize(cell.trim()));
    const row = (line: string) => /^\s*\|.+\|\s*$/.test(line);
    const table = (i: number) => row(lines[i]) && /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(lines[i + 1]);
    let i = 0;
    while (i < lines.length) {
      if (!lines[i].trim()) { i++; continue; }
      if (bullet.test(lines[i])) {
        const rows = [];
        while (i < lines.length && bullet.test(lines[i])) rows.push(tokenize(lines[i++].replace(bullet, '')));
        result.push({ type: 'list', rows });
      } else if (table(i)) {
        const headers = cells(lines[i]);
        i += 2;
        const rows = [];
        while (i < lines.length && row(lines[i])) rows.push(cells(lines[i++]));
        result.push({ type: 'table', headers, rows });
      } else {
        const start = i++;
        while (i < lines.length && lines[i].trim() && !bullet.test(lines[i]) && !table(i)) i++;
        result.push({ type: 'paragraph', parts: tokenize(lines.slice(start, i).join('\n')) });
      }
    }
    return result;
  }

  export function linkedTargets(body: { text: string }[], previewGeneratedImages: boolean) {
    const linked = new Set<string>();
    const key = (layer: Layer) => layer.fileKey + '/' + layer.nodeId;
    function collect(parts: Part[]) {
      for (const part of parts) {
        if (part.type === 'link' && part.target) linked.add(key(part.target));
        if (part.type === 'file') linked.add(part.path);
        if (part.type === 'bold') collect(part.children);
      }
    }
    for (const { text } of body) {
      if (!/figma\.com\//i.test(text) && !text.includes('](')) continue;
      for (const block of parseBlocks(text, true, previewGeneratedImages)) {
        if (block.type === 'paragraph') collect(block.parts);
        else if (block.type === 'list') block.rows.forEach(collect);
        else {
          block.headers.forEach(collect);
          for (const row of block.rows) row.forEach(collect);
        }
      }
    }
    return linked;
  }
</script>

<script lang="ts">
  import type { Snippet } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import DoubaoNodeLink from './DoubaoNodeLink.svelte';

  let { text, openNode, previewGeneratedImages = false, rich = false, currentFile, localFile }: {
    localFile?: Snippet<[string, string, string]>;
    text: string; openNode: (fileKey: string, nodeId: string) => void; previewGeneratedImages?: boolean; rich?: boolean; currentFile?: string;
  } = $props();
  const failedPreviews = new SvelteSet<string>();

  const blocks = $derived(parseBlocks(text, rich, previewGeneratedImages));
</script>

{#snippet content(tokens: Part[])}
  {#each tokens as part}
    {#if part.type === 'images'}
      <span class="generated-images vd-media-list vd-scroll">
        {#each part.hrefs as href}
          <span class="generated-image">
            {#if failedPreviews.has(href)}
              <span class="image-error">图片无法预览。</span>
            {:else}
              <img src={href} alt="豆包生成的图片" loading="lazy" referrerpolicy="no-referrer"
                onerror={() => failedPreviews.add(href)} />
            {/if}
            <a {href} target="_blank" rel="noreferrer">打开原图</a>
          </span>
        {/each}
      </span>
    {:else if part.type === 'file'}
      {#if localFile}{@render localFile(part.path, part.label, part.raw)}{:else}{part.raw}{/if}
    {:else if part.type === 'link'}
      {#if part.target && (!currentFile || part.target.fileKey === currentFile)}
        <DoubaoNodeLink name={part.text} fileKey={part.target.fileKey} nodeId={part.target.nodeId} {openNode} inline />
      {:else}
        <a href={part.href} target="_blank" rel="noreferrer">{part.text}</a>
      {/if}
    {:else if part.type === 'bold'}
      <strong>{@render content(part.children)}</strong>
    {:else if part.type === 'code'}
      <code>{part.text}</code>
    {:else if part.type === 'block'}
      <pre><code>{part.text}</code></pre>
    {:else}
      {part.text}
    {/if}
  {/each}
{/snippet}

<div class="text" class:vd-rich-text={rich}>
  {#each blocks as block}
    {#if block.type === 'list'}
      <ul>{#each block.rows as row}<li>{@render content(row)}</li>{/each}</ul>
    {:else if block.type === 'table'}
      <table class="vd-rich-table">
        <thead><tr>{#each block.headers as cell}<th>{@render content(cell)}</th>{/each}</tr></thead>
        <tbody>
          {#each block.rows as row}
            <tr>{#each row as cell}<td>{@render content(cell)}</td>{/each}</tr>
          {/each}
        </tbody>
      </table>
    {:else if rich && !block.parts.some(part => part.type === 'block')}
      <p>{@render content(block.parts)}</p>
    {:else}
      {@render content(block.parts)}
    {/if}
  {/each}
</div>

<style>
  .text { white-space:pre-wrap; overflow-wrap:anywhere; min-width: 0; }
  table { white-space: normal; }
  a { font:inherit; color:var(--vd-accent); text-decoration:underline; }
  .generated-images { display:grid; grid-template-columns:minmax(0,1fr); gap:10px; }
  .generated-image { display:grid; grid-template-columns:minmax(0,1fr); gap:5px; justify-items:start; }
  .generated-image img { display:block; max-width:100%; max-height:calc(var(--vd-media-height) - 1lh - 5px); object-fit:contain; border-radius:8px; }
  .image-error { color:var(--vd-muted); }
  pre { overflow:auto; background:var(--vd-raised); padding:8px; border-radius:5px; white-space:pre-wrap; }
  .text:not(.vd-rich-text) code, pre code { font:11px/1.5 SFMono-Regular,Menlo,monospace; }
</style>
