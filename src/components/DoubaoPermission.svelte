<script lang="ts">
  import { permissionSummary } from '../../bridge/doubao-reply.js';
  import DoubaoInteractionCard from './DoubaoInteractionCard.svelte';

  type Option = { optionId: string; kind?: string; name?: string };
  let { message, available, choose, permissionOptionLabel, expired = false, selection }: {
    selection?: {fileName?: string; pageName?: string};
    message: { id: string; options: Option[]; tool?: any; resolution?: string };
    available: boolean;
    choose: (id: string, option: string) => void | Promise<boolean | undefined>;
    permissionOptionLabel: (option: Option) => string;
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
