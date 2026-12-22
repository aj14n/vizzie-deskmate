<script lang="ts">
  import { permissionSummary } from '../../bridge/doubao-reply.js';
  import DoubaoInteractionCard from './DoubaoInteractionCard.svelte';

  type Option = { optionId: string; kind?: string; name?: string };
  const livePermissionLabels: Record<string, string> = {
    allow_once: '允许本次', allow_always: '始终允许', reject_once: '拒绝', reject_always: '始终拒绝',
  };
  function permissionOptionLabel(option: Option) {
    const fallback = livePermissionLabels[option.kind ?? option.optionId ?? ''];
    const name = option.name?.trim();
    if (!name) return fallback || option.optionId || '未知选项';
    if (/^(?:allow|reject|deny)(?: once| always)?$|^always (?:allow|reject|deny)$/i.test(name)) return fallback || name;
    return name;
  }

  let { message, available, choose, expired = false, selection }: {
    selection?: {fileName?: string; pageName?: string};
    message: { id: string; options: Option[]; tool?: any; resolution?: string };
    available: boolean;
    choose: (id: string, option: string) => void | Promise<boolean | undefined>;
    expired?: boolean;
  } = $props();
  let submitting = $state(false);
  const operation = $derived(permissionSummary(message.tool, selection));
  const input = $derived(message.tool?.rawInput);
  const result = $derived(message.resolution || (expired ? '确认已失效' : ''));
  const options = $derived([...message.options].sort((a, b) =>
    Number(a.kind === 'allow_once') - Number(b.kind === 'allow_once')));

  async function submit(optionId: string) {
    if (submitting || result || !available) return;
    submitting = true;
    // Hold the buttons until the event stream confirms this decision, even if HTTP finishes first.
    if (!await choose(message.id, optionId)) submitting = false;
  }
</script>

<DoubaoInteractionCard permission {result}>
  <strong>{operation.text}</strong>
  {#if operation.detail}<span class="vd-interact-detail">{operation.detail}</span>{/if}
  {#if operation.command && !result}
    <pre class="vd-exec-code">{operation.command}</pre>
  {:else if input != null && (typeof input !== 'object' || Object.keys(input).length)}
    <details>
      <summary>操作详情</summary>
      <pre class="vd-exec-code">{typeof input === 'string' ? input : JSON.stringify(input, null, 2)}</pre>
    </details>
  {/if}
  {#snippet actions()}
    {#each options as option}
      <button type="button" class="vd-action" class:is-primary={option.kind === 'allow_once'}
        disabled={!available || submitting || !!result} onclick={() => submit(option.optionId)}>
        {permissionOptionLabel(option)}
      </button>
    {/each}
  {/snippet}
</DoubaoInteractionCard>

<style>
  .vd-interact-detail { white-space: pre-wrap; }
  .vd-action { height: auto; min-height: 30px; max-width: 100%; white-space: normal; }
</style>
