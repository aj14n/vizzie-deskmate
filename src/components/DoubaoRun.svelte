<script lang="ts">
  import IconButton from './IconButton.svelte';
  import { onMount, tick } from 'svelte';
  import { icon } from '../v7-icons.js';

  let { models, selected, changeModel, effort = $bindable(), effortLabels, permissions, permissionModes, permissionMode, changePermissionMode, refresh, close } = $props();
  const groups = $derived([
    { agent: 'doubao', label: '豆包工作', models: models.filter(m => (m.agent ?? 'doubao') === 'doubao') },
    { agent: 'codex', label: 'Codex', models: models.filter(m => m.agent === 'codex') },
  ].filter(group => group.models.length));
  const grouped = $derived(groups.length > 1);
  let open = $state(false);
  let panel: HTMLElement, button = $state<HTMLButtonElement>(), menu = $state<HTMLElement>();

  onMount(() => {
    if (!grouped) return;
    const pick = panel.querySelector<HTMLButtonElement>('.vd-run-model-pick[aria-checked="true"]');
    pick?.focus({ preventScroll: true });
    pick?.scrollIntoView({ block: 'nearest' });
  });

  async function toggle() {
    open = !open;
    await tick();
    if (!open || !button || !menu) return;
    const box = panel.getBoundingClientRect(), anchor = button.getBoundingClientRect();
    const below = anchor.bottom - box.top + 4;
    menu.style.right = Math.max(8, box.right - anchor.right) + 'px';
    menu.style.top = (below + menu.offsetHeight > box.height - 6 ? Math.max(6, anchor.top-box.top-menu.offsetHeight-4) : below) + 'px';
  }

  function move(e: KeyboardEvent) {
    if (!['ArrowRight','ArrowDown','ArrowLeft','ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const target = e.target as HTMLElement;
    const buttons = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role=radio]:not(:disabled)')];
    if (!buttons.includes(target as HTMLButtonElement)) return;
    const delta = ['ArrowDown','ArrowRight'].includes(e.key) ? 1 : -1;
    const next = buttons[(buttons.indexOf(target as HTMLButtonElement)+delta+buttons.length)%buttons.length];
    next.focus();
    next.click();
  }
</script>

<svelte:window onkeydowncapture={e => {
  if (open && e.key === 'Escape') { e.preventDefault(); open = false; button?.focus(); }
}} onpointerdown={e => { if (!menu?.contains(e.target as Node) && !button?.contains(e.target as Node)) open = false; }} />

<div id="run-popover" class="vd-popover" class:grouped role="region" aria-labelledby="run-title" bind:this={panel}>
  <div class="vd-popover-head">
    <div class="vd-popover-title-row">
      <strong id="run-title">运行设置</strong>
      <div class="vd-header-actions">
        {@render refresh('run','运行设置')}
        <IconButton id="run-close-btn" small label="关闭运行设置" icon="close" onclick={close} />
      </div>
    </div>
  </div>
  <div class="vd-run-section is-first">
    {#if !grouped}<div class="vd-run-sec-head"><strong>模型选择</strong></div>{/if}
    <div id="run-model-list" class="vd-run-model-list vd-scroll" role="radiogroup" tabindex="-1" aria-label="模型选择" onkeydown={move} onscroll={() => open=false}>
      {#each groups as group (group.agent)}
        <div class="model-block">
          {#if grouped}<div class="model-group">{group.label}</div>{/if}
          {#each group.models as m (m.id)}
            {@const active = m.id === selected?.id && group.agent === (selected?.agent ?? 'doubao')}
            <div class="vd-run-model-row" class:is-selected={active}>
              <button type="button" class="vd-run-model-pick" data-agent={group.agent} data-run-model={m.id} role="radio" aria-checked={active}
                aria-label={grouped ? group.label + ' ' + (m.name || m.id) : undefined}
                tabindex={active ? 0 : -1} onclick={() => { changeModel(m.id, group.agent); open=false; }}>
                {@html icon('run-check')}<span class="vd-run-model-name" title={m.name}>{m.name || m.id}</span>
              </button>
              {#if active && m.efforts?.length}
                <button type="button" class="vd-effort-dd-btn" class:is-open={open} data-effort-toggle="1" bind:this={button}
                  aria-expanded={open} title="选择思考深度" onclick={toggle}>
                  <span>思考 · {effortLabels[effort] || effort}</span>{@html icon('run-chev-9')}
                </button>
              {/if}
            </div>
          {/each}
        </div>
      {:else}
        <div class="vd-empty">暂无可用模型</div>
      {/each}
    </div>
  </div>
  {#if open && selected?.efforts?.length}
    <div id="run-effort-menu" class="vd-effort-menu" role="listbox" aria-label="选择思考深度" bind:this={menu}>
      {#each selected.efforts as value}
        <button type="button" class="vd-effort-opt" class:is-active={value===effort} data-effort-opt={value} role="option" aria-selected={value===effort}
          onclick={() => { effort=value; open=false; button.focus(); }}>
          <span>{effortLabels[value] || value}</span>{@html icon('effort-tick')}
        </button>
      {/each}
    </div>
  {/if}
  {#if permissions?.length}
    <div class="vd-run-section">
      <div class="vd-run-sec-head"><strong>本对话的工具权限</strong></div>
      <div id="run-perm-grid" class="vd-segments" role="radiogroup" tabindex="-1" aria-label="本对话的工具权限" onkeydown={move}>
        {#each Object.keys(permissionModes) as value}
          <button type="button" role="radio" data-run-perm={value} title={permissionModes[value].title} aria-checked={value === permissionMode}
            tabindex={value === permissionMode ? 0 : -1} class:is-active={value === permissionMode} disabled={!permissions.some(p => p.value === value)}
            onclick={() => changePermissionMode(value)}>{permissionModes[value].label}</button>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  .grouped { max-height: min(430px, calc(100dvh - 202px)); }
  .grouped .vd-run-model-list {
    display: block; max-height: 282px; flex: auto; overscroll-behavior: contain; scroll-padding-block: 25px 5px;
  }
  .model-block + .model-block { margin-top: 9px; }
  .model-group {
    position: sticky; top: 0; z-index: 1; background: var(--vd-raised);
    display: flex; align-items: center; gap: 10px; padding: 2px 8px 6px; user-select: none;
    font: 600 11.5px/16px var(--font-ui); color: color-mix(in srgb, var(--vd-muted) 76%, var(--vd-ink));
  }
  .model-group::after { content: ''; height: 1px; background: var(--vd-line); flex: 1; }
  .vd-popover:not(.grouped) .model-block { display: contents; }
  .grouped .vd-run-model-row + .vd-run-model-row { margin-top: 1px; }
  .grouped .vd-run-model-pick { height: 34px; }
  .grouped .vd-run-model-name { font-size: 12.5px; }
  .grouped .vd-run-model-pick:focus-visible { outline: 0; }
  .grouped .vd-run-model-row:has(.vd-run-model-pick:focus-visible) { outline: 1px solid var(--vd-signal-line); outline-offset: -1px; }
  @media (max-height: 460px) {
    .grouped { max-height: calc(100dvh - 148px); }
  }
</style>
