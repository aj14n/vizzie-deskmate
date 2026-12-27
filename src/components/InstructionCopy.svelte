<script>
  import { isLegacyConnector } from '../doubao-connection.js';
  import { copyInstruction, diagnosis } from '../doubao-copy.js';
  import Button from './Button.svelte';
  import MiniButton from './MiniButton.svelte';

  let { monitor, service, mode, copied = false } = $props();
  const labels = { setup: '复制安装指令', repair: '复制修复指令', authorize: '复制授权指令', diagnosis: '复制诊断摘要' };
  const label = $derived(mode === 'setup' && isLegacyConnector(service) ? '复制更新指令' : labels[mode]);
  let busy = $state(false), fallback = $state(''), message = $state('');

  function complete() {
    if (mode === 'diagnosis') copied = true;
    else monitor.copied(mode);
    fallback = '';
  }

  function manualCopy(event) {
    const field = event.currentTarget;
    if (field.selectionStart === 0 && field.selectionEnd === field.value.length) {
      setTimeout(() => { if (!event.defaultPrevented && field.isConnected) complete(); }, 0);
    }
  }

  async function copy() {
    if (busy) return;
    busy = true;
    fallback = message = '';
    let text;
    try {
      text = mode === 'diagnosis' ? diagnosis({
        version: service.version, panelVersion: document.querySelector('meta[name=vizzie-panel-version]')?.content,
      }) : monitor.prepare(mode);
      await copyInstruction(text);
      complete();
    } catch (e) {
      if (text) fallback = text;
      else message = e.message;
    } finally { busy = false; }
  }
</script>

{#if mode === 'setup' && copied}
  <MiniButton icon="copy" disabled={busy} onclick={copy}>重新复制</MiniButton>
{:else}
  <Button size={mode === 'setup' ? 'setup' : 'compact'} full={mode === 'setup'}
    icon="copy" tone={copied || mode === 'diagnosis' ? 'default' : mode === 'setup' ? 'signal' : 'primary'} {busy} onclick={copy}>
    {copied ? mode === 'diagnosis' ? '摘要已复制' : '重新复制' : label}
  </Button>
{/if}
{#if message}<span role="alert">{message}</span>{/if}
{#if fallback}
  <textarea readonly aria-label={label} value={fallback} onfocus={event => event.currentTarget.select()} oncopy={manualCopy}></textarea>
{/if}

<style>
  textarea { flex: 1 0 100%; width: 100%; min-height: 80px; font: var(--vd-meta); resize: vertical;
    background: var(--vd-paper); color: var(--vd-ink-2); border: 1px solid var(--vd-line-strong); border-radius: 8px; }
  [role=alert] { color: var(--vd-danger); font-size: 12px; }
</style>
