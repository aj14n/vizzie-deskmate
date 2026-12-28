<script lang="ts">
  import DoubaoImage from './DoubaoImage.svelte';
  import DoubaoText from './DoubaoText.svelte';
  import { icon } from '../v7-icons.js';

  let { steps, progress, done, expanded, toggle, chatId, token, openNode }: {
    steps: any[]; progress?: string; done: boolean; expanded: boolean;
    toggle: () => void; chatId: string; token: string; openNode: (fileKey: string, nodeId: string) => void;
  } = $props();

  const statusLabels: Record<string, string> = {
    failed: '失败', in_progress: '处理中', pending: '待处理', completed: '完成', unknown: '结果未知',
  };
  let openImages = $state<Record<string, boolean>>({});
  const completed = $derived(done && steps.every(step => step.status === 'completed' || step.role === 'progress' || !!step.resolution));
  const active = $derived(steps.findLast(step => step.role === 'tool' &&
    (step.status === 'pending' || step.status === 'in_progress')));
  const title = $derived(done ? '处理过程' : progress?.trim() || active?.text?.trim() || '正在处理…');
  const count = $derived((completed ? '已完成 ' : '') + steps.length + ' 步');
</script>

<div class="vd-exec">
  <button type="button" class="vd-exec-toggle" aria-expanded={expanded} aria-label={title + '，' + count} onclick={toggle}>
    <span class="vd-exec-badge">{@html icon(completed ? 'tick' : 'layers', 11)}</span>
    <span class="vd-exec-label" title={title}>{title}</span>
    <span class="vd-exec-count">{count}</span>
    {@html icon('chev-right')}
  </button>
  {#if expanded}
    <ol class="vd-exec-steps vd-scroll" aria-label="处理过程">
      {#each steps as step (step.id)}
        <li>
          {#if step.role === 'permission'}
            <details>
              <summary>{@html icon('chev-right')}{step.resolution} · {step.text}</summary>
              <pre class="vd-exec-code">{step.tool?.title}{step.tool?.rawInput != null ? '\n' + JSON.stringify(step.tool.rawInput, null, 2) : ''}</pre>
            </details>
          {:else}
            <div class="vd-exec-step-row">
              <DoubaoText text={step.text} {openNode} />
              {#if step.role === 'tool' && statusLabels[step.status] && (!done || !['pending', 'in_progress'].includes(step.status))}
                <small class:failed={step.status === 'failed'} class:pending={step.status !== 'completed'}>{statusLabels[step.status]}</small>
              {/if}
            </div>
            {#if step.detail}<pre class="vd-exec-code">{step.detail}</pre>{/if}
          {/if}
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
