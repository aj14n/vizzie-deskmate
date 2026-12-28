<script>
  import { icon as glyph } from '../v7-icons.js';
  let { children, size = 'normal', tone = 'default', full = false, wrap = false, busy = false,
    disabled = false, icon, type = 'button', class: extra = '', ...attributes } = $props();
</script>

<button {...attributes} {type} class="vd-action is-{size} is-{tone} {extra}"
  class:full class:wrap disabled={disabled || busy} aria-busy={busy || undefined}>
  {#if icon}{@html glyph(icon, size === 'setup' ? 16 : size === 'signin' ? 15 : icon === 'stop' ? 9 : 13)}{/if}
  {@render children()}
</button>

<style>
  .vd-action {
    display: inline-flex; flex: none; align-items: center; justify-content: center;
    min-height: 30px; max-width: 100%; padding: 0 13px; gap: 6px; border-radius: var(--vd-radius-control);
    font: var(--vd-control); white-space: nowrap; color: var(--vd-ink-2); background: var(--vd-hover);
    transition: var(--vd-control-colors), var(--vd-control-press);
  }
  .full { width: 100%; }
  .wrap { white-space: normal; overflow-wrap: anywhere; padding-block: 5px; flex-shrink: 1; }
  .wrap.is-normal { line-height: 1.65; }
  .is-drawer { min-height: 32px; padding: 0; font: 550 12px/18px var(--font-ui); color: var(--vd-ink); }
  .is-compact { min-height: 28px; padding-inline: 10px; font-size: 11.5px; border-radius: var(--vd-radius-compact); }
  .is-setup { min-height: 42px; font-size: 14px; border-radius: 12px; }
  .is-signin { min-height: 36px; font-size: 13px; padding-inline: 18px; border-radius: 10px; }
  .is-primary { background: var(--vd-action); color: var(--vd-action-ink); }
  .is-signal { background: var(--vd-signal); color: var(--vd-signal-ink); }
  .is-quiet { background: transparent; color: var(--vd-muted); padding-inline: 7px; }
  .is-danger { color: var(--vd-danger); background: var(--vd-danger-wash); }
  .is-canvas { color: var(--vd-accent); background: var(--vd-accent-wash); }
  .is-default:enabled:hover, .is-quiet:enabled:hover { background: var(--vd-press); color: var(--vd-ink); }
  .is-primary:enabled:hover { background: var(--vd-action-hover); }
  .is-signal:enabled:hover { transform: translateY(-1px); }
  .is-danger:enabled:hover { background: var(--vd-danger-hover); }
  .is-canvas:enabled:hover { box-shadow: inset 0 0 0 1px var(--vd-accent-line); }
  .vd-action:enabled:active { transform: scale(.96); }
  .vd-action:disabled { opacity: .5; cursor: not-allowed; }
  @media (max-width: 359px) {
    .is-compact { padding-inline: 8px; gap: 4px; }
  }
</style>
