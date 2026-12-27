<script>
  import { CONNECTOR_PORT, DEV_SETUP } from '../doubao-plugin-config.js';
  import { icon } from '../v7-icons.js';

  let { connected, pending, service, label } = $props();
  const pluginVersion = DEV_SETUP ? '开发版' : document.querySelector('meta[name=vizzie-panel-version]')?.content || '本地版';
  const local = $derived(service.local);
  const leftTag = $derived(service.stage === 'authorize' ? '待授权' : local ? '已连接' : '未连接');
  const address = `localhost:${CONNECTOR_PORT}`;
</script>

{#snippet conduit(right)}
  {@const pulse = right ? connected : local}
  {@const dot = !pulse ? '' : pending ? 'is-pending' : right ? 'is-ai' : 'is-live'}
  <div class="vd-topo-conduit">
    <svg class="vd-conduit-svg" viewBox="0 0 64 16" fill="none" aria-hidden="true">
      <line x1="3" y1="8" x2="61" y2="8" class="vd-conduit-base" class:is-broken={!pulse} />
      {#if pulse}
        <line x1="3" y1="8" x2="61" y2="8" class="vd-conduit-pulse" class:is-pending={pending} class:is-ai={right && !pending} />
      {/if}
      <circle cx="3" cy="8" r="2" class="vd-conduit-dot {dot}" />
      <circle cx="61" cy="8" r="2" class="vd-conduit-dot {dot}" />
    </svg>
    <span class="vd-conduit-tag" class:is-broken={!pulse && !pending} title={right ? '连接器与豆包工作的通信协议 · ACP' : undefined}>
      {right ? connected ? '已连接' : label : leftTag}
    </span>
  </div>
{/snippet}

<div id="settings-topo-stage" class="vd-topo-stage" class:is-updating={pending} aria-live="polite">
  <div class="vd-topo-top">
    <span class="vd-topo-state"><span class="vd-status-dot {pending ? 'is-waiting' : 'is-online'}" aria-hidden="true"></span>{label}</span>
    <span class="vd-topo-tel" title={connected ? '本机连接地址 · WebSocket (WS)' : '本机连接地址'}>{address}</span>
  </div>
  <div class="vd-topo-graph">
    <div class="vd-topo-node">
      <div class="vd-node-tile-wrap">
        <div class="vd-node-tile">{@html icon('topo-figma')}</div>
        <span class="vd-node-ver" title="插件版本">{pluginVersion}</span>
      </div>
      <span class="vd-node-title">Figma 插件</span>
    </div>
    {@render conduit(false)}
    <div class="vd-topo-node">
      <div class="vd-node-tile-wrap">
        {#if local}<span class="vd-hub-ring"></span>{/if}
        <div class="vd-node-tile is-hub" class:is-dim={!local}>{@html icon('topo-hub')}</div>
        <span class="vd-node-ver" title="连接器版本">{service.version?.replace(/^v/, '') || (local ? '已响应' : '未检测')}</span>
      </div>
      <span class="vd-node-title">本机连接器</span>
    </div>
    {@render conduit(true)}
    <div class="vd-topo-node">
      <div class="vd-node-tile-wrap">
        <div class="vd-node-tile is-ai" class:is-dim={!connected}>{@html icon('topo-doubao')}</div>
      </div>
      <span class="vd-node-title">豆包工作</span>
    </div>
  </div>
</div>

{#snippet moduleRow(symbol, title, subtitle)}
  <div class="vd-module-card">
    <div class="vd-module-row">
      <div class="vd-module-lead">
        <span class="vd-module-ico">{@html icon(symbol, 16)}</span>
        <div class="vd-module-title-wrap">
          <div class="vd-module-title-line">{title}</div>
          <span class="vd-module-sub">{subtitle}</span>
        </div>
      </div>
    </div>
  </div>
{/snippet}

{#if local}{@render moduleRow('mod-bridge', '本机连接器', service.version || '已响应')}{/if}
{#if connected}{@render moduleRow('mod-shield', '画布权限', '已允许读写当前画布')}{/if}
