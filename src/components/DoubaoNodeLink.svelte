<script lang="ts">
  import Icon from './Icon.svelte';

  let { name, fileKey, nodeId, openNode }: {
    name?: string; fileKey: string; nodeId: string; openNode: (fileKey: string, nodeId: string) => void;
  } = $props();
  const label = $derived(name || '在画布中查看');
</script>

<button type="button" class="secondary" title={label} onclick={() => openNode(fileKey, nodeId)}>
  <Icon name="frame" size={13} /><span>{label}</span>
</button>

<style>
  .secondary { display:inline-flex; align-items:center; gap:5px; min-height:28px; max-width:100%; padding:3px 7px; border:1px solid var(--line); border-radius:5px; background:var(--surface); color:var(--ink); cursor:pointer; font:inherit; text-align:left; }
  .secondary:hover { background:var(--hover); border-color:var(--line-strong); }
  .secondary :global(svg) { flex:none; }
  span { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
</style>
