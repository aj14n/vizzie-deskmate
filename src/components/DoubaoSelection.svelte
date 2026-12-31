<script lang="ts">
  import { icon } from '../v7-icons.js';
  import MiniButton from './MiniButton.svelte';
  import IconButton from './IconButton.svelte';

  let { nodes, count, detach, close } = $props();
  const layerLabels: Record<string, string> = {
    FRAME: '画框', COMPONENT: '组件', COMPONENT_SET: '组件集', INSTANCE: '实例', GROUP: '编组',
    TEXT: '文字', RECTANGLE: '矩形', ELLIPSE: '椭圆', VECTOR: '矢量', SECTION: '分区',
    LINE: '直线', STAR: '星形', POLYGON: '多边形', BOOLEAN_OPERATION: '布尔图形', TEXT_PATH: '路径文字', SLICE: '切片',
  };
</script>

<div id="selection-popover" class="vd-popover">
  <div class="vd-popover-head">
    <div class="vd-popover-title-row">
      <strong>当前选区 <span style="font:500 10px/1 var(--font-mono);color:var(--vd-faint)">{count} 个图层</span></strong>
      {#if detach}
        <MiniButton onclick={detach}>不带选区提问</MiniButton>
      {/if}
      <IconButton small icon="close" id="selection-close-btn" label="关闭当前选区" onclick={close} />
    </div>
  </div>
  <div id="selection-list" class="vd-resource-list">
    {#each nodes as layer}
      <div class="vd-resource-row vd-selection-item">
        <span class="vd-thumb">{#if layer.previewDataUrl}<img src={layer.previewDataUrl} alt="" />{:else}{@html icon('layer')}{/if}</span>
        <span class="vd-resource-name" title={layer.name}>{layer.name}</span>
        <small>{layerLabels[layer.type] || layer.type}{#if layer.width != null && layer.height != null} · {Math.round(layer.width)} × {Math.round(layer.height)}{/if}</small>
      </div>
    {/each}
  </div>
</div>
