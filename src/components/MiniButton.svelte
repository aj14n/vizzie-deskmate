<script>
  import { icon as glyph } from '../v7-icons.js';
  let { children, emphasis = false, icon, type = 'button', class: extra = '', ...attributes } = $props();
</script>

<button {...attributes} {type} class="vd-mini-btn {extra}" class:emphasis>
  {#if icon}{@html glyph(icon, 12)}{/if}
  {@render children()}
</button>

<style>
  .vd-mini-btn {
    display: inline-flex; align-items: center; justify-content: center; flex: none;
    height: 26px; padding: 0 8px; gap: 5px; border-radius: 8px; white-space: nowrap;
    font: 500 11.5px/16px var(--font-ui); color: var(--vd-muted);
    transition: var(--vd-control-colors);
  }
  .emphasis, .vd-mini-btn:enabled:hover { background: var(--vd-hover); color: var(--vd-ink); }
  .emphasis:enabled:hover { background: var(--vd-press); }
  .vd-mini-btn:disabled, [aria-busy="true"] { opacity: .5; cursor: default; }
</style>
