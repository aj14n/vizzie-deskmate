<script lang="ts">
  import { CONNECTOR_PORT } from '../doubao-plugin-config.js';
  import { icon } from '../v7-icons.js';

  let { file, chatId, requestId, token, exported = false, label }: {
    label?: string;
    file: { id: string; name: string; fallback?: string }; chatId: string; requestId: string; token: string; exported?: boolean;
  } = $props();

  const extension = $derived(file.name.includes('.') ? file.name.split('.').at(-1)?.toUpperCase().slice(0, 4) : 'FILE');
  let saving = $state(false), error = $state('');

  async function save() {
    if (saving) return;
    saving = true;
    error = '';
    try {
      const route = exported ? `assets/${file.id}` : `files/${requestId}/${file.id}`;
      const base = `http://localhost:${CONNECTOR_PORT}/chats/${chatId}/`;
      const headers = { Authorization: 'Bearer ' + token };
      let response = await fetch(base + route, { headers });
      if (file.fallback && [400, 404].includes(response.status)) response = await fetch(base + 'files/' + file.fallback, { headers });
      if (response.status === 404) {
        error = '文件无法下载，可能已更改或被移除。';
        return;
      }
      if (!response.ok) throw Error();
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = file.name;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      error = '下载失败，请重试。';
    } finally {
      saving = false;
    }
  }
</script>

{#if label}
  <button class="inline" type="button" disabled={saving} onclick={save} title={'下载 ' + file.name}>
    {label}{@html icon('download', 12)}
  </button>
{:else}
  <div class="vd-msg-att-cell">
    <span class="vd-msg-att-badge" data-kind={extension}>{extension}</span>
    <span class="vd-msg-att-meta">
      <span class="vd-msg-att-name" title={file.name}>{file.name}</span>
    </span>
    <button class="vd-icon-btn is-small" type="button" disabled={saving} onclick={save}
      title={saving ? '正在下载…' : '下载文件'} aria-label={'下载 ' + file.name}>
      {@html icon('download')}
    </button>
  </div>
{/if}
{#if error}<span class="vd-copy-error" role="alert">{error}</span>{/if}

<style>
  .inline { color: var(--vd-accent); font: inherit; text-decoration: underline; overflow-wrap: anywhere; }
</style>
