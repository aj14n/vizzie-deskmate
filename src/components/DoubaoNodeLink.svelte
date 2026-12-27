<script lang="ts">
  import { icon } from '../v7-icons.js';
  let { name, fileKey, nodeId, openNode, inline = false, currentFile }: {
    name?: string; fileKey: string; nodeId: string; openNode: (fileKey: string, nodeId: string) => void;
    inline?: boolean; currentFile?: string;
  } = $props();
  const label = $derived(name || '在画布中查看');
</script>

{#if currentFile && currentFile !== fileKey}
  <a class="vd-layer-ref" class:vd-inline-node-ref={inline} class:vd-node-link={!inline} title={'在 Figma 打开「' + label + '」'}
    href={'https://www.figma.com/design/' + encodeURIComponent(fileKey) + '/?node-id=' + encodeURIComponent(nodeId)} target="_blank" rel="noreferrer">
    {@html icon('layer')}<span>{label}</span>
  </a>
{:else}
  <button type="button" class="vd-layer-ref" class:vd-inline-node-ref={inline} class:vd-node-link={!inline}
    title={'在画布定位「' + label + '」'} onclick={() => openNode(fileKey, nodeId)}>
    {@html icon('layer')}<span>{label}</span>
  </button>
{/if}
