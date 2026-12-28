<script>
  import { icon as glyph } from '../v7-icons.js';
  let { icon, label, href, small = false, compact = false, active = false, element = $bindable(), class: extra = '',
    title = label, ...attributes } = $props();
</script>

{#if href}
  <a {...attributes} {href} {title} aria-label={label} class="vd-icon-btn {extra}" class:is-small={small} class:is-compact={compact}>
    {@html glyph(icon, compact ? 12 : small ? 13 : 16)}
  </a>
{:else}
<button {...attributes} type="button" {title} aria-label={label} class="vd-icon-btn {extra}"
  class:is-small={small} class:is-compact={compact} class:is-active={active} bind:this={element}>
  {@html glyph(icon, compact ? 12 : small ? 13 : 16)}
</button>
{/if}

<style>
  .vd-icon-btn {
    display: grid; place-items: center; flex: none; width: 32px; height: 32px;
    color: var(--vd-muted); border-radius: var(--vd-radius-control);
    transition: var(--vd-control-colors), opacity .15s, var(--vd-control-press);
  }
  .is-compact { width: 24px; height: 24px; border-radius: 7px; }
  .is-small { width: 26px; height: 26px; border-radius: 8px; }
  .vd-icon-btn:not(:disabled):hover { background: var(--vd-hover); color: var(--vd-ink); }
  .is-active { background: var(--vd-press); color: var(--vd-ink); }
  .vd-icon-btn:enabled:active { transform: scale(.92); }
  .vd-icon-btn:disabled { color: var(--vd-faint); background: none; cursor: default; }
</style>
