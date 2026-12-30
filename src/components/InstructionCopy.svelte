<script>
  import { isLegacyConnector } from '../doubao-connection.js';
  import { copyInstruction } from '../doubao-copy.js';
  import Button from './Button.svelte';
  import MiniButton from './MiniButton.svelte';

  let { monitor, service, mode, copied, full = false } = $props();
  const windows = /^Win/i.test(navigator.platform);
  const actions = { setup: '安装', repair: '修复', authorize: '授权' };
  const action = $derived(mode === 'setup' && isLegacyConnector(service) ? '更新' : actions[mode]);
  const label = $derived((windows ? '复制 AI ' : '复制') + action + '指令');
  let busy = $state(false), fallback = $state(''), message = $state(''), commandOnly = $state(false);

  function complete() {
    monitor.copied(mode, commandOnly);
    fallback = '';
  }

  function manualCopy(event) {
    const field = event.currentTarget;
    if (field.selectionStart === 0 && field.selectionEnd === field.value.length) {
      setTimeout(() => { if (!event.defaultPrevented && field.isConnected) complete(); }, 0);
    }
  }

  async function copy(manual = false) {
    if (busy) return;
    commandOnly = manual;
    busy = true;
    fallback = message = '';
    let text;
    try {
      text = monitor.prepare(mode, commandOnly);
      await copyInstruction(text);
      complete();
    } catch (e) {
      if (text) fallback = text;
      else message = e.message;
    } finally { busy = false; }
  }
</script>

{#if windows}
  <div class="choices" class:full>
    <Button size={full ? 'setup' : 'compact'} {full} icon="copy" tone={full ? 'signal' : 'primary'}
      {busy} onclick={() => copy()}>{label}</Button>
    <Button size={full ? 'normal' : 'compact'} {full} icon="copy" {busy} onclick={() => copy(true)}>复制 PowerShell 命令</Button>
  </div>
{:else if mode === 'setup' && copied}
  <MiniButton icon="copy" disabled={busy} onclick={() => copy()}>重新复制</MiniButton>
{:else}
  <Button size={mode === 'setup' ? 'setup' : 'compact'} full={mode === 'setup'}
    icon="copy" tone={copied ? 'default' : mode === 'setup' ? 'signal' : 'primary'} {busy} onclick={() => copy()}>
    {copied ? '重新复制' : label}
  </Button>
{/if}
{#if message}<span role="alert">{message}</span>{/if}
{#if fallback}
  <textarea readonly aria-label={commandOnly ? '复制 PowerShell 命令' : label} value={fallback} onfocus={event => event.currentTarget.select()} oncopy={manualCopy}></textarea>
{/if}

<style>
  .choices { display: flex; flex-wrap: wrap; gap: 6px; justify-content: center; width: 100%; }
  .choices.full { gap: 10px; }
  textarea { flex: 1 0 100%; width: 100%; min-height: 80px; font: var(--vd-meta); resize: vertical;
    background: var(--vd-paper); color: var(--vd-ink-2); border: 1px solid var(--vd-line-strong); border-radius: 8px; }
  [role=alert] { color: var(--vd-danger); font-size: 12px; }
</style>
