<script>
  import { CONNECTOR_PORT, DEV_SETUP } from '../doubao-plugin-config.js';
  import { icon } from '../v7-icons.js';

  let { connected, pending, waiting, service, label, doubao, codex } = $props();
  const pluginVersion = DEV_SETUP ? '开发版' : document.querySelector('meta[name=vizzie-panel-version]')?.content || '本地版';
  const local = $derived(service.local);
  const agents = $derived([...(doubao ? ['doubao'] : []), ...(codex ? ['codex'] : [])]);
  const dual = $derived(agents.length === 2);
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
  </div>
{/snippet}

<div id="settings-topo-stage" class="vd-topo-stage" class:is-updating={pending} aria-live="polite">
  <div class="vd-topo-top">
    <span class="vd-topo-state"><span class="vd-status-dot" class:is-waiting={waiting} class:is-online={!pending} aria-hidden="true"></span>
      {!pending && agents.length ? '已连接 ' + agents.length + ' 个 Agent' : label}</span>
    <span class="vd-topo-tel" title={connected ? '本机连接地址 · WebSocket (WS)' : '本机连接地址'}>{address}</span>
  </div>
  <div class="vd-topo-graph" class:dual>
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
    {#if dual}
      <div class="branches" class:live={connected && !pending}>
        <svg viewBox="0 0 100 97" preserveAspectRatio="none" fill="none" aria-hidden="true">
          {#each [6, 91] as y}
            {@const path = 'M0 48.5 H12 C55 48.5 45 ' + y + ' 88 ' + y + ' H100'}
            <path d={path} class="vd-conduit-base" class:is-broken={!connected} vector-effect="non-scaling-stroke" />
            {#if connected}
              <path d={path} class="vd-conduit-pulse" class:is-ai={!pending} class:is-pending={pending} vector-effect="non-scaling-stroke" />
            {/if}
          {/each}
        </svg>
        <i></i><i></i><i></i>
      </div>
    {:else}
      {@render conduit(true)}
    {/if}
    <div class="endpoints">
      {#each agents.length ? agents : ['doubao'] as agent}
        <div class="vd-topo-node">
          <div class="vd-node-tile-wrap">
            <div class="vd-node-tile is-ai" class:is-dim={!connected}>{@html icon('topo-' + agent)}</div>
          </div>
          <span class="vd-node-title">{agent === 'codex' ? 'Codex' : '豆包工作'}</span>
        </div>
      {/each}
    </div>
  </div>
</div>

{#snippet moduleRow(symbol, title, subtitle)}
  <div class="vd-module-card">
    <div class="vd-module-row">
      <div class="vd-module-lead">
        <span class="vd-module-ico">{@html icon(symbol, 15)}</span>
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

<style>
  /* Two 74px nodes on an 85px pitch. Align the split with the tile centers. */
  .endpoints { display: grid; gap: 11.25px; }
  .dual > .vd-topo-node, .dual > :global(.vd-topo-conduit) { margin-top: 42.5px; }
  .branches { position: relative; height: 97px; margin-top: 20px; }
  .branches svg { display: block; width: 100%; height: 100%; overflow: visible; }
  .branches i { position: absolute; top: 50%; left: 0; width: 4px; height: 4px; border-radius: 50%; transform: translate(-50%, -50%); background: var(--vd-line-heavy); }
  .branches.live i { background: var(--vd-success); }
  .branches i:nth-of-type(2) { left: 100%; top: 6px; }
  .branches i:last-child { left: 100%; top: 91px; }
  .branches .vd-conduit-base { stroke-linecap: round; }
  .branches .vd-conduit-pulse:last-child { animation-delay: -.99s; }
</style>
