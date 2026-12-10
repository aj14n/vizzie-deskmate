<script lang="ts">
  import DoubaoImage from './DoubaoImage.svelte';
  import DoubaoText from './DoubaoText.svelte';
  import Icon from './Icon.svelte';

  let { steps, current, done, expanded, toggle, chatId, token, openNode }: {
    steps: any[]; current: any; done: boolean; expanded: boolean;
    toggle: () => void; chatId: string; token: string; openNode: (fileKey: string, nodeId: string) => void;
  } = $props();

  const statusLabels: Record<string, string> = {
    failed: '失败', in_progress: '处理中', pending: '待处理',
  };
  let openImages = $state<Record<string, boolean>>({});
  const currentText = $derived(current?.text.replace(/\s+/g, ' ').trim());
</script>

<div class="execution">
  <button type="button" class="toggle" aria-expanded={expanded}
    aria-label={currentText ? `处理过程：${currentText}` : undefined} onclick={toggle}>
    <Icon name={done ? 'layers' : 'spinner'} size={13} />
    <span class="label" title={currentText}>{currentText || '处理过程'}</span>
    <Icon name="chevron-down" size={12} />
  </button>
  {#if expanded}
    <ol>
      {#each steps as step (step.id)}
        <li>
          <div class="step">
            <DoubaoText text={step.text} {openNode} />
            {#if step.role === 'tool' && statusLabels[step.status] && (!done || step.status === 'failed')}
              <small>{statusLabels[step.status]}</small>
            {/if}
          </div>
          {#if step.detail}<pre><code>{step.detail}</code></pre>{/if}
          {#if step.images?.length}
            {@const imageKey = step.id + (done ? '/done' : '/active')}
            <details open={!!openImages[imageKey]} ontoggle={(event) => openImages[imageKey] = event.currentTarget.open}>
              <summary>画布预览（{step.images.length} 张）</summary>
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
  .execution { color:var(--muted); background:var(--surface); border:1px solid var(--line); border-radius:6px; font-size:12px; }
  .toggle { width:100%; min-height:30px; display:flex; align-items:center; background:none; border:0; color:inherit; text-align:left; gap:6px; padding:6px 9px; cursor:pointer; }
  .toggle:hover { background:var(--hover); }
  .toggle :global(svg) { flex:none; }
  .toggle[aria-expanded="true"] :global(svg:last-child) { transform:rotate(180deg); }
  .label { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  small { font-size:11px; flex:none; }
  ol { margin:0; padding:0; list-style:none; }
  li { padding:7px 9px 7px 27px; border-top:1px solid var(--line); }
  .step { display:flex; align-items:baseline; justify-content:space-between; gap:6px; }
  pre { margin:6px 0 0; padding:6px; background:var(--raised); white-space:pre-wrap; overflow-wrap:anywhere; }
  details { margin-top:6px; }
  summary { cursor:pointer; width:fit-content; }
  .previews { display:grid; gap:5px; padding-top:5px; }
  .previews.grid { grid-template-columns:repeat(2, minmax(0, 1fr)); }
</style>
