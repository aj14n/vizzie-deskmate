<script module lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  const placing = new SvelteSet<string>();
  const placed = new SvelteSet<string>();
</script>

<script lang="ts">
  import { CONNECTOR_PORT } from '../doubao-plugin-config.js';
  import { icon } from '../v7-icons.js';
  import { requestPlacement } from '../doubao-placement.js';

  let { asset, chatId, token, compact = false, output = false, attachment = false,
    sendNative, fileKey = '', toast }: {
    asset: { id: string; name?: string; mimeType?: string; bytes?: number; width?: number; height?: number; unsaved?: boolean; fallback?: string };
    chatId: string; token: string; compact?: boolean; output?: boolean; attachment?: boolean;
    fileKey?: string; sendNative?: (message: any) => void; toast?: (text: string) => void;
  } = $props();
  let url = $state(''), error = $state(''), dimensions = $state(''), retry = $state(0);
  let blob: Blob | undefined;
  // Replaying later messages can replace the descriptor without changing the asset.
  const assetId = $derived(asset.id);
  const mime = $derived(asset.mimeType);
  const alternate = $derived(asset.fallback);
  const imageName = $derived(asset.name || '图片');
  const kind = $derived(asset.mimeType?.startsWith('image/')
    ? asset.mimeType.slice(6).toUpperCase().replace('JPEG', 'JPG')
    : imageName.includes('.') ? imageName.split('.').at(-1)?.toUpperCase().slice(0, 4) : 'FILE');
  const key = $derived(fileKey + '/' + chatId + '/' + assetId);
  const shouldPreview = $derived(!asset.unsaved && (!attachment || /^image\/(png|jpeg|webp)$/.test(mime || '')));
  const originalSize = $derived(asset.width && asset.height ? asset.width + ' × ' + asset.height : dimensions);
  const meta = $derived(attachment ? [kind, sizeLabel(asset.bytes)] : [originalSize, kind]);

  function sizeLabel(bytes?: number) {
    if (!bytes) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  $effect(() => {
    if (!shouldPreview) return;
    retry;
    const abort = new AbortController();
    let objectUrl: string;
    url = error = dimensions = '';
    blob = undefined;
    const base = `http://localhost:${CONNECTOR_PORT}/chats/${chatId}/`;
    const options = { headers: { Authorization: 'Bearer ' + token }, signal: abort.signal };
    const fallback = alternate, mimeType = mime;
    void fetch(base + 'assets/' + assetId, options).then(async response => {
      if (fallback && [400, 404].includes(response.status)) response = await fetch(base + 'files/' + fallback, options);
      if (!response.ok) throw Error();
      const data = await response.blob();
      if (abort.signal.aborted) return;
      blob = data.type === 'application/octet-stream' && mimeType ? data.slice(0, data.size, mimeType) : data;
      url = objectUrl = URL.createObjectURL(blob);
    }).catch(() => {
      if (!abort.signal.aborted) error = '图片加载失败。';
    });
    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  });

  $effect(() => {
    if (!output || !sendNative) return;
    let active = true;
    const resource = key;
    void requestPlacement(sendNative, { action: 'lookup', fileKey, chatId, assetId })
      .then(result => {
        if (!active || placing.has(resource)) return;
        if (result.existing) placed.add(resource);
      }).catch(() => {});
    return () => { active = false; };
  });

  async function place() {
    if (!sendNative || placing.has(key)) return;
    const resource = key;
    const locate = placed.has(resource);
    if (!locate && !blob) return;
    placing.add(resource);
    error = '';
    try {
      const ack = await requestPlacement(sendNative, {
        action: locate ? 'locate' : 'place', fileKey, chatId, assetId: asset.id, name: imageName,
        bytes: locate ? undefined : new Uint8Array(await blob!.arrayBuffer()),
      });
      if (ack.missing) {
        placed.delete(resource);
        error = '未找到图层，可重新放入画布。';
      } else {
        placed.add(resource);
        toast?.(ack.existing ? '已定位「' + imageName + '」' : '已放入画布并定位');
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : '图片操作失败，请重试。';
    } finally {
      placing.delete(resource);
    }
  }
</script>

{#snippet download()}
  {#if url}
    <a class="vd-icon-btn is-small" href={url} download={imageName} aria-label={'下载 ' + imageName} title="下载原图">
      {@html icon('download')}
    </a>
  {:else}
    <button type="button" class="vd-icon-btn is-small" disabled={!error} title="重新加载图片"
      aria-label="重新加载图片" onclick={() => retry++}>{@html icon('refresh', 13)}</button>
  {/if}
{/snippet}

{#if output || attachment}
  <div class="vd-msg-att-cell">
    {#if url}
      <img class="vd-msg-att-thumb" src={url} alt="" onerror={() => error = '图片无法预览。'}
        onload={({ currentTarget: img }) => dimensions = img.naturalWidth + ' × ' + img.naturalHeight} />
    {:else}
      <span class="vd-msg-att-badge" data-kind={kind}>{kind}</span>
    {/if}
    <span class="vd-msg-att-meta">
      <span class="vd-msg-att-name" title={imageName}>{imageName}</span>
      <span class="vd-msg-att-sub">{meta.filter(Boolean).join(' · ')}</span>
    </span>
    {#if output}
      <button type="button" class="vd-action is-compact vd-img-canvas-btn" class:is-placed={placed.has(key)}
        disabled={placing.has(key) || !url && !placed.has(key)} onclick={place}
        title={placed.has(key) ? '定位已有图层' : '放入 Figma 画布并定位'}>
        {@html icon('place-canvas')}<span>{placed.has(key) ? '定位图层' : '放入并定位'}</span>
      </button>
      {@render download()}
    {/if}
  </div>
{:else}
  <figure class:compact>
    {#if url}<img src={url} alt={imageName} onerror={() => error = '图片无法预览。'} />{/if}
    <figcaption><span title={imageName}>{imageName}</span>{@render download()}</figcaption>
  </figure>
{/if}
{#if error && !attachment}<div class="vd-copy-error" role="alert">{error}</div>{/if}

<style>
  figure { margin: 0; border: 1px solid var(--vd-line); border-radius: 8px; background: var(--vd-surface); overflow: hidden; }
  figure img { display: block; width: 100%; max-height: 350px; object-fit: contain; background: var(--vd-paper); }
  .compact img { height: 150px; }
  figcaption { display: flex; align-items: center; gap: 8px; justify-content: space-between; padding: 5px 7px; color: var(--vd-muted); font-size: 11px; }
  figcaption span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  a { color: var(--vd-muted); text-decoration: none; }
  a:hover { color: var(--vd-ink); }
</style>
