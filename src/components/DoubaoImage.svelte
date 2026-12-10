<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';

  let { asset, chatId, token, compact = false }: {
    asset: { id: string; name?: string }; chatId: string; token: string; compact?: boolean;
  } = $props();
  let url = $state(''), error = $state('');
  const imageName = $derived(asset.name || '图片');

  onMount(() => {
    const abort = new AbortController();
    void fetch(`http://localhost:4322/chats/${chatId}/assets/${asset.id}`, {
      headers: { Authorization: 'Bearer ' + token },
      signal: abort.signal,
    }).then(async response => {
      if (!response.ok) throw Error();
      const blob = await response.blob();
      if (!abort.signal.aborted) url = URL.createObjectURL(blob);
    }).catch(() => {
      if (!abort.signal.aborted) error = '图片加载失败。';
    });
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  });
</script>

<figure class:compact>
  {#if error}
    <p role="alert">{error}</p>
  {:else if url}
    <img src={url} alt={imageName} onerror={() => error = '图片无法预览。'} />
    <figcaption>
      <span title={imageName}>{imageName}</span>
      <a href={url} download={imageName} aria-label={`下载图片：${imageName}`} title="下载图片"><Icon name="download" size={14} /></a>
    </figcaption>
  {:else}
    <p class="pending" role="status">正在加载图片…</p>
  {/if}
</figure>

<style>
  figure { margin:0; border:1px solid var(--line); border-radius:8px; background:var(--surface); overflow:hidden; }
  img { display:block; width:100%; max-height:350px; object-fit:contain; background:var(--paper); }
  .compact img { height:150px; }
  figcaption { display:flex; align-items:center; gap:8px; justify-content:space-between; padding:5px 7px 5px 9px; border-top:1px solid var(--line); color:var(--muted); font-size:11px; }
  figcaption span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  a { display:grid; place-items:center; width:28px; height:28px; flex:none; color:var(--ink); border:1px solid var(--line); border-radius:4px; }
  a:hover { background:var(--hover); border-color:var(--line-strong); }
  p { margin:0; padding:10px; font-size:12px; color:var(--danger); }
  .pending { color:var(--muted); }
</style>
