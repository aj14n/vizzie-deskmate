<script lang="ts">
  import { tick } from 'svelte';
  import { icon } from '../v7-icons.js';

  let { models, model, changeModel, effort = $bindable(), effortLabels, permissions, permissionMode, changePermissionMode, refresh, close } = $props();
  const selected = $derived(models.find(m => m.id === model));
  const options = [
    { value: 'ask_always', label: '始终询问', title: '每次调用工具前均需确认' },
    { value: 'ask_risky', label: '按需确认', title: '高风险修改操作前弹窗确认' },
    { value: 'always_allow', label: '全部允许', title: '自动允许当前会话所有工具调用' }
  ];
  let open = $state(false);
  let panel: HTMLElement, button = $state<HTMLButtonElement>(), menu = $state<HTMLElement>();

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

<div id="run-popover" class="vd-popover" role="region" aria-labelledby="run-title" bind:this={panel}>
  <div class="vd-popover-head">
    <div class="vd-popover-title-row">
      <strong id="run-title">运行设置</strong>
      <div class="vd-header-actions">
        {@render refresh('run','运行设置')}
        <button id="run-close-btn" type="button" class="vd-icon-btn is-small" aria-label="关闭运行设置" onclick={close}>{@html icon('close')}</button>
      </div>
    </div>
  </div>
  <div class="vd-run-section is-first">
    <div class="vd-run-sec-head"><strong>模型选择</strong></div>
    <div id="run-model-list" class="vd-run-model-list vd-scroll" role="radiogroup" tabindex="-1" aria-label="模型选择" onkeydown={move} onscroll={() => open=false}>
      {#each models as m (m.id)}
        <div class="vd-run-model-row" class:is-selected={m.id === model}>
          <button type="button" class="vd-run-model-pick" data-run-model={m.id} role="radio" aria-checked={m.id===model}
            tabindex={m.id===model ? 0 : -1} onclick={() => { changeModel(m.id); open=false; }}>
            {@html icon('run-check')}<span class="vd-run-model-name" title={m.name}>{m.name || m.id}</span>
          </button>
          {#if m.id === model && m.efforts?.length}
            <button type="button" class="vd-effort-dd-btn" class:is-open={open} data-effort-toggle="1" bind:this={button}
              aria-expanded={open} title="选择思考深度" onclick={toggle}>
              <span>思考 · {effortLabels[effort] || effort}</span>{@html icon('run-chev-9')}
            </button>
          {/if}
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
        {#each options as option}
          <button type="button" role="radio" data-run-perm={option.value} title={option.title} aria-checked={option.value === permissionMode}
            tabindex={option.value === permissionMode ? 0 : -1} class:is-active={option.value === permissionMode} disabled={!permissions.some(p => p.value === option.value)}
            onclick={() => changePermissionMode(option.value)}>{option.label}</button>
        {/each}
      </div>
    </div>
  {/if}
</div>
