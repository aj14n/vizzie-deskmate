<script lang="ts">
  import Icon from './Icon.svelte';

  let { file, chatId, requestId, token, exported = false }: {
    file: { id: string; name: string }; chatId: string; requestId: string; token: string; exported?: boolean;
  } = $props();

  let saving = $state(false), error = $state('');

  async function save() {
    if (saving) return;
    saving = true;
    error = '';
    try {
      const route = exported ? `assets/${file.id}` : `files/${requestId}/${file.id}`;
      const response = await fetch(`http://localhost:4322/chats/${chatId}/${route}`, {
        headers: { Authorization: 'Bearer ' + token },
      });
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

<button type="button" disabled={saving} onclick={save} title={file.name}>
  <Icon name="paperclip" size={14} />
  <span>{file.name}</span>
  <Icon name={saving ? 'spinner' : 'download'} size={14} />
  {saving ? '正在下载…' : '下载'}
</button>
{#if error}<small role="alert">{error}</small>{/if}

<style>
  button { min-height:32px; max-width:100%; display:flex; align-items:center; gap:6px; padding:4px 8px; border:1px solid var(--line); border-radius:5px; background:var(--surface); color:var(--ink); cursor:pointer; font-size:12px; }
  button:enabled:hover { background:var(--hover); border-color:var(--line-strong); }
  button:disabled { color:var(--muted); cursor:default; }
  button :global(svg) { flex:none; }
  span { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; text-align:left; }
  small { color:var(--danger); }
</style>
