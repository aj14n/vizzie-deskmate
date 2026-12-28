<script lang="ts">
  import { icon } from '../v7-icons.js';

  let { label, count, expanded, onclick }: {
    label: string; count: number; expanded: boolean; onclick: () => void;
  } = $props();
</script>

<button type="button" class="vd-group-heading" aria-expanded={expanded} {onclick}>
  {label}<span>({count})</span>{@html icon('chev-right')}
</button>

<style>
  .vd-group-heading {
    display: flex; align-items: center; width: 100%; height: 28px; flex: none;
    padding: 0 var(--vd-group-end, 13px) 0 8px; border-radius: var(--vd-radius-compact);
    font: 600 11px/16px var(--font-ui); color: var(--vd-muted);
    transition: var(--vd-control-colors);
  }
  .vd-group-heading:hover { background: var(--vd-hover); color: var(--vd-ink); }
  span { margin-left: 6px; margin-right: auto; font-weight: 500; opacity: .86; }
</style>
