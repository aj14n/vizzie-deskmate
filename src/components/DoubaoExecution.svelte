<script lang="ts">
  import DoubaoImage from './DoubaoImage.svelte';
  import DoubaoText from './DoubaoText.svelte';
  import { icon } from '../v7-icons.js';

  let { steps, current, done, expanded, toggle, chatId, token, openNode }: {
    steps: any[]; current: any; done: boolean; expanded: boolean;
    toggle: () => void; chatId: string; token: string; openNode: (fileKey: string, nodeId: string) => void;
  } = $props();

  const statusLabels: Record<string, string> = {
    failed: '失败', in_progress: '处理中', pending: '待处理', completed: '完成', unknown: '结果未知',
  };
  let openImages = $state<Record<string, boolean>>({});
  const currentText = $derived(current?.text?.replace(/\s+/g, ' ').trim());
  const title = $derived(currentText || steps.at(-1)?.text || '处理过程');
  const completed = $derived(steps.filter(step => step.status === 'completed' || step.role === 'progress').length);
</script>

<div class="vd-exec">
  <button type="button" class="vd-exec-toggle" aria-expanded={expanded}
    aria-label={'处理过程：' + title} onclick={toggle}>
    <span class="vd-exec-badge">{@html icon(done && completed === steps.length ? 'tick' : 'layers')}</span>
    <span class="vd-exec-label" title={title}>{title}</span>
    <span class="vd-exec-count">{done && completed === steps.length ? '已完成 ' : ''}{steps.length} 步</span>
    {@html icon('chev-right')}
  </button>
  {#if expanded}
    <ol class="vd-exec-steps is-fresh">
      {#each steps as step, index (step.id)}
        <li style:--step-i={index}>
          <div class="vd-exec-step-row">
            <DoubaoText text={step.text} {openNode} />
            {#if step.role === 'tool' && statusLabels[step.status] && (!done || !['pending', 'in_progress'].includes(step.status))}
              <small class:failed={step.status === 'failed'} class:pending={step.status !== 'completed'}>{statusLabels[step.status]}</small>
            {/if}
          </div>
          {#if step.detail}<pre class="vd-exec-code">{step.detail}</pre>{/if}
          {#if step.images?.length}
            {@const imageKey = step.id + (done ? '/done' : '/active')}
            <details open={!!openImages[imageKey]} ontoggle={(event) => openImages[imageKey] = event.currentTarget.open}>
              <summary>{@html icon('chev-right')}画布预览（{step.images.length} 张）</summary>
              {#if openImages[imageKey]}
                <div class="previews" class:grid={step.images.length > 1}>
                  {#each step.images as asset (asset.id)}
                    <DoubaoImage {asset} {chatId} {token} compact={step.images.length > 1} />
                  {/each}
                </div>
              {/if}
            </details>
          {/if}
        </li>
      {/each}
    </ol>
  {/if}
</div>

<style>
  .vd-exec-step-row small.pending { color: var(--vd-muted); }
  .vd-exec-step-row small.failed { color: var(--vd-danger); }
  details { margin-top: 6px; }
  .previews { display: grid; gap: 5px; padding-top: 5px; }
  .previews.grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
</style>
