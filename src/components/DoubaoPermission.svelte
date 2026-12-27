<script lang="ts">
  import Button from './Button.svelte';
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

  let { message, choose, selection }: {
    selection?: {fileName?: string; pageName?: string};
    message: { id: string; options: Option[]; tool?: any };
    choose?: (id: string, option: string) => Promise<void>;
  } = $props();
  const operation = $derived(permissionSummary(message.tool, selection));
  const input = $derived(message.tool?.rawInput);
  const options = $derived([...message.options].sort((a, b) =>
    Number(a.kind === 'allow_once') - Number(b.kind === 'allow_once')));
</script>

<DoubaoInteractionCard permission>
  <strong>{operation.text}</strong>
  {#if operation.detail}<span class="vd-interact-detail">{operation.detail}</span>{/if}
  {#if operation.command}
    <pre class="vd-exec-code">{operation.command}</pre>
  {:else if input != null && (typeof input !== 'object' || Object.keys(input).length)}
    <details>
      <summary>操作详情</summary>
      <pre class="vd-exec-code">{typeof input === 'string' ? input : JSON.stringify(input, null, 2)}</pre>
    </details>
  {/if}
  {#snippet actions()}
    {#each options as option}
      <Button wrap tone={option.kind === 'allow_once' ? 'primary' : 'default'}
        disabled={!choose} onclick={() => choose?.(message.id, option.optionId)}>
        {permissionOptionLabel(option)}
      </Button>
    {/each}
  {/snippet}
</DoubaoInteractionCard>

<style>
  .vd-interact-detail { white-space: pre-wrap; }
</style>
