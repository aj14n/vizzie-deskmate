<script lang="ts">
  import { icon } from '../v7-icons.js';
  let { name, fileKey, nodeId, openNode, inline = false }: {
    name?: string; fileKey: string; nodeId: string; openNode: (fileKey: string, nodeId: string) => void;
    inline?: boolean;
  } = $props();
  const label = $derived(name || '在画布中查看');
</script>

<button type="button" class="vd-layer-ref" class:vd-inline-node-ref={inline} class:vd-node-link={!inline}
  title={'在画布定位「' + label + '」'} onclick={() => openNode(fileKey, nodeId)}>
  {@html icon('layer')}<span>{label}</span>
</button>
