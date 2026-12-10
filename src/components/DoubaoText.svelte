<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import DoubaoNodeLink from './DoubaoNodeLink.svelte';
  import { figmaNodeTarget, isFigmaNodeLink } from '../../bridge/doubao-reply.js';
  import { doubaoGeneratedImageLinks } from '../doubao-generated-image.js';

  type Part =
    | { type: 'text' | 'block' | 'code'; text: string }
    | { type: 'bold'; children: Part[] }
    | { type: 'image'; href: string }
    | { type: 'link'; text: string; href: string; target: { fileKey: string; nodeId: string } | null };

  let { text, openNode, previewGeneratedImages = false }: {
    text: string; openNode: (fileKey: string, nodeId: string) => void; previewGeneratedImages?: boolean;
  } = $props();
  const failedPreviews = new SvelteSet<string>();

  function tokenize(value: string, imageLinks?: Set<number>): Part[] {
    const parts: Part[] = [];
    const expression = /\x60{3}[^\n]*\n[\s\S]*?\x60{3}|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|<(https?:\/\/[^\s>]+)>|\*\*([^*\n]+)\*\*|\x60([^\x60\n]+)\x60|(https?:\/\/(?:www\.)?figma\.com\/[A-Za-z0-9%_~.?&=+:/;,#@-]+)/gi;
    let start = 0;
    for (const match of value.matchAll(expression)) {
      if (match.index > start) parts.push({ type: 'text', text: value.slice(start, match.index) });
      const [token, label, markdownHref, autolink, bold, code, bareHref] = match;
      if (token.startsWith('```')) {
        parts.push({ type: 'block', text: token.replace(/^\x60{3}[^\n]*\n/, '').slice(0, -3) });
      } else if (bold) {
        parts.push({ type: 'bold', children: tokenize(bold) });
      } else if (code) {
        parts.push({ type: 'code', text: code });
      } else if (markdownHref && imageLinks?.has(match.index)) {
        parts.push({ type: 'image', href: markdownHref });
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
      start = match.index + token.length;
    }
    if (start < value.length) parts.push({ type: 'text', text: value.slice(start) });
    return parts;
  }

  const parts = $derived.by(() => {
    const value = text || '';
    if (!previewGeneratedImages) return tokenize(value.trim());
    const leadingWhitespace = value.length - value.trimStart().length;
    const imageLinks = new Set([...doubaoGeneratedImageLinks(value)].map(index => index - leadingWhitespace));
    return tokenize(value.trim(), imageLinks);
  });
</script>

{#snippet content(tokens: Part[])}
  {#each tokens as part}
    {#if part.type === 'image'}
      <span class="generated-image">
        {#if failedPreviews.has(part.href)}
          <span class="image-error">图片无法预览。</span>
        {:else}
          <img src={part.href} alt="豆包生成的图片" loading="lazy" referrerpolicy="no-referrer"
            onerror={() => failedPreviews.add(part.href)} />
        {/if}
        <a href={part.href} target="_blank" rel="noreferrer">打开原图</a>
      </span>
    {:else if part.type === 'link'}
      {#if part.target}
        <DoubaoNodeLink name={part.text} fileKey={part.target.fileKey} nodeId={part.target.nodeId} {openNode} />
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

<div class="text">{@render content(parts)}</div>

<style>
  .text { white-space:pre-wrap; overflow-wrap:anywhere; }
  a { font:inherit; color:var(--accent); text-decoration:underline; }
  .generated-image { display:grid; gap:5px; justify-items:start; }
  .generated-image img { display:block; max-width:100%; max-height:350px; object-fit:contain; border-radius:8px; }
  .image-error { color:var(--muted); }
  pre { overflow:auto; background:var(--raised); padding:8px; border-radius:5px; white-space:pre-wrap; }
  code { font:11px/1.5 SFMono-Regular,Menlo,monospace; }
</style>
