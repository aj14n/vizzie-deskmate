<script>
  import { CONNECTOR_PORT, DEV_SETUP } from '../doubao-plugin-config.js';
  import { icon } from '../v7-icons.js';

  let {
    connected, pending, detected, label, paired, linkIssue, connectorVersion, updating,
    disconnect, setupAction, recovery, disconnectDisabled,
    latest = false, phase = 'idle',
  } = $props();

  const pluginVersion = DEV_SETUP ? '开发版' : document.querySelector('meta[name=vizzie-panel-version]')?.content || '本地版';
  let confirming = $state(false);
  const local = $derived(connected || linkIssue === 'doubao' || linkIssue === 'account');
  const agent = $derived(connected && !linkIssue);
  $effect(() => { if (!agent || updating || disconnectDisabled) confirming = false; });
  const address = `localhost:${CONNECTOR_PORT}`;
  const connectionDot = $derived(pending ? 'is-waiting' : agent ? 'is-online' : 'is-offline');
  const leftTag = $derived(local ? '已连接' : linkIssue === 'authorization' ? '待授权' :
    paired ? pending ? '重连中' : '未连接' : detected ? '待授权' : '未连接');
  const steps = ['下载并校验', '安装更新', '重新连接'];
  const step = $derived(phase === 'done' ? 3 : phase === 'installing' ? 2 : 1);
  const formatVersion = (value) => String(value).replace(/^v?/, 'v');
</script>

{#snippet conduit(right)}
  {@const pulse = right ? agent : local}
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
      {right ? agent ? '已连接' : linkIssue === 'doubao' ? '重连中' : '未连接' : leftTag}
    </span>
  </div>
{/snippet}

<div id="settings-topo-stage" class="vd-topo-stage" class:is-updating={pending} class:is-unpaired={!pending && !connected} aria-live="polite">
  <div class="vd-topo-top">
    <span class="vd-topo-state"><span class="vd-status-dot {connectionDot}" aria-hidden="true"></span>{label}</span>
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
        {#if local || detected}<span class="vd-hub-ring"></span>{/if}
        <div class="vd-node-tile is-hub" class:is-dim={!local && !detected}>{@html icon('topo-hub')}</div>
        <span class="vd-node-ver" title="连接器版本">{connectorVersion?.replace(/^v/, '') || (local ? '已响应' : '未检测')}</span>
      </div>
      <span class="vd-node-title">本机连接器</span>
    </div>
    {@render conduit(true)}
    <div class="vd-topo-node">
      <div class="vd-node-tile-wrap">
        <div class="vd-node-tile is-ai" class:is-dim={!agent}>{@html icon('topo-doubao')}</div>
      </div>
      <span class="vd-node-title">豆包工作</span>
    </div>
  </div>
</div>

{#snippet moduleLead(symbol, accent, title, subtitle, mono = false)}
  <div class="vd-module-lead">
    <span class="vd-module-ico" class:is-accent={accent}>
      {#if symbol === 'mod-spark'}
        <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1c.9 4.15 2.85 6.1 7 7-4.15.9-6.1 2.85-7 7-.9-4.15-2.85-6.1-7-7 4.15-.9 6.1-2.85 7-7z"/></svg>
      {:else}
        {@html icon(symbol)}
      {/if}
    </span>
    <div class="vd-module-title-wrap">
      <div class="vd-module-title-line"><span>{title}</span></div>
      {#if subtitle}<span class="vd-module-sub" class:is-mono={mono}>{subtitle}</span>{/if}
    </div>
  </div>
{/snippet}

{#if agent || updating}
  <div id="settings-connector-card" class="vd-module-card" aria-live="polite">
    <div class="vd-module-row">
      {@render moduleLead('mod-bridge', false, '本机连接器', connectorVersion && formatVersion(connectorVersion), true)}
      {#if updating}
        <span class="vd-status-pill is-pending">{phase === 'waiting' ? '等待空闲后安装' : '更新中'}</span>
      {:else if latest && connectorVersion}
        <span class="vd-status-pill is-online">✓ 已是最新</span>
      {/if}
    </div>
    {#if updating}
      <div class="vd-progress-wrap">
        <div class="vd-progress-track" aria-hidden="true">
          <div class="vd-progress-bar" style:width={[34, 70, 96][step - 1] + '%'}></div>
        </div>
        <div class="vd-stepper">
          {#each steps as title, i}
            <span class="vd-step-item" class:is-done={i + 1 < step} class:is-active={i + 1 === step} aria-current={i + 1 === step ? 'step' : undefined}>
              <span class="vd-step-dot"></span>0{i + 1} {title}
            </span>
          {/each}
        </div>
      </div>
    {/if}
    {@render recovery?.()}
  </div>
{:else}
  {@render recovery?.()}
{/if}
{#if agent}
  <div id="settings-pair-card" class="vd-module-card">
    <div class="vd-module-row">
      {@render moduleLead('mod-shield', false, '画布权限', '已允许读写当前画布')}
      <button id="settings-unpair-btn" type="button" class="vd-action is-compact is-quiet" class:is-danger={!confirming}
        disabled={updating || disconnectDisabled} onclick={() => confirming = !confirming}>{confirming ? '取消' : '解除授权'}</button>
    </div>
    {#if confirming}
      <div class="vd-service">
        <p role="alert">解除后会清除当前草稿，下次使用需在豆包工作中重新授权。</p>
        <button type="button" class="vd-action is-compact is-danger" disabled={updating || disconnectDisabled} onclick={() => disconnect(true)}>确认解除授权</button>
      </div>
    {/if}
  </div>
{:else if !updating}
  <div id="settings-pair-card" class="vd-module-card">
    <div class="vd-module-row">
      {#if paired}
        {@render moduleLead('mod-shield', false, linkIssue === 'authorization' ? '授权已失效' : '已保留授权', '')}
      {:else if detected}
        {@render moduleLead('mod-shield', true, '本机连接器', connectorVersion && formatVersion(connectorVersion), true)}
      {:else}
        {@render moduleLead('mod-spark', true, '准备设计环境', '使用豆包工作自动连接')}
      {/if}
      {@render setupAction?.()}
    </div>
  </div>
{/if}
