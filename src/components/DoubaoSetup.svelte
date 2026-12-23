<script lang="ts">
  import { tick } from 'svelte';
  import { icon } from '../v7-icons.js';
  import { createSetup, preparationInstruction, validSetup } from '../doubao-onboarding.js';
  import { copyInstruction } from '../doubao-update-help.js';

  let { canvas = $bindable(), team, installTeam, setup, saveSetup, existing, connecting, ready, expired,
    syncDelayed, retrySetupSync, detecting, route, beginPanel, alternate } = $props();
  const modifier = /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl';
  let copying = $state(false), manual = $state(''), message = $state(''), recopied = $state(false);
  let field = $state<HTMLTextAreaElement>();
  const waiting = $derived(!!setup || connecting);
  const copyStep = $derived(team?.enterpriseOnly ? 2 : 1);

  $effect(() => {
    if (!setup) {
      manual = message = '';
      recopied = false;
    }
  });

  $effect(() => {
    if (!recopied) return;
    const timer = setTimeout(() => recopied = false, 1800);
    return () => clearTimeout(timer);
  });

  async function copy() {
    if (copying || connecting) return;
    copying = true;
    message = '';
    try {
      const previous = setup;
      const next = validSetup(previous) ? previous : createSetup();
      const text = preparationInstruction({ team, setup: next });
      try {
        await copyInstruction(text);
        if (previous !== setup || connecting) return;
        manual = '';
        recopied = !!previous;
      } catch {
        if (previous !== setup || connecting) return;
        manual = text;
      }
      if (next !== setup) saveSetup(next);
      await tick();
      field?.select();
    } catch (e) {
      message = e instanceof Error ? e.message : '准备失败，请重试。';
    } finally {
      copying = false;
    }
  }
</script>

<section class="vd-setup vd-scroll" class:enterprise={team?.enterpriseOnly} class:manual={!!manual} class:ready aria-labelledby="setup-title">
  <div class="vd-welcome-hero">
    <div class="flight"><canvas width="800" height="288" bind:this={canvas}></canvas></div>
  </div>

  <div class="stages">
    {#if ready}
      <div class="success" role="status">
        <div class="seal" aria-hidden="true">
          <svg width="58" height="58" viewBox="0 0 58 58" fill="none" stroke="currentColor" stroke-width="1.5">
            <rect x="8" y="8" width="42" height="42" fill="var(--vd-signal-wash)" />
            {#each [5,47] as x}
              {#each [5,47] as y}
                <rect {x} {y} width="6" height="6" fill="var(--vd-paper)" />
              {/each}
            {/each}
            <path d="M18 29.5l7.5 7.5L41 21" pathLength="1" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </div>
        <h2 id="setup-title">设计同桌已就绪</h2>
      </div>
    {/if}
    <div class="guide" inert={ready} aria-hidden={ready}>
      <h2 id={ready ? undefined : 'setup-title'} aria-live="polite">
        {expired ? '准备指令已过期' : syncDelayed ? '连接超时' : existing ? '授权本机连接器' : '开始使用设计同桌'}
      </h2>
      {#if detecting && !waiting}
        <p class="center" role="status">正在检查本机连接…</p>
      {:else if (route || setup?.panel) && (!setup || setup.panel)}
        {#if connecting}
          {#if syncDelayed}
            <button class="action" type="button" onclick={retrySetupSync}>重新连接</button>
          {:else}
            <p class="center" role="status">正在同步对话…</p>
          {/if}
        {:else}
          <button class="action" type="button" onclick={() => beginPanel(route)} disabled={!!setup}>
            {route === 'install' ? '下载 Mac 安装包' : existing ? '允许连接' : '连接设计同桌'}
          </button>
          {#if route === 'install'}<p class="center">适用于 Apple 芯片的 Mac。安装后自动连接。</p>{/if}
          <button class="alternate" type="button" onclick={alternate}>通过豆包工作连接</button>
        {/if}
      {:else}
      <ol aria-label="首次连接步骤">
        {#if team?.enterpriseOnly}
          <li class="optional">
            <span class="marker" aria-hidden="true">1</span>
            <strong>安装团队知识包</strong><span class="optional-label">可选</span>
            <p>{@render installTeam()}</p>
          </li>
        {/if}
        <li class:done={waiting && !manual} aria-current={!waiting || manual ? 'step' : undefined}>
          <span class="marker" aria-hidden="true">{#if waiting && !manual}{@html icon('tick', 14)}{:else}{copyStep}{/if}</span>
          <div class="row">
            <strong>{manual ? '手动复制指令' : waiting ? '指令已复制' : existing ? '复制授权指令' : '复制连接器安装指令'}</strong>
            {#if setup}
              <button class="vd-recopy" type="button" onclick={copy} disabled={copying} aria-live="polite">
                {@html icon(recopied ? 'tick' : 'copy')}{recopied ? '已复制' : '重新复制'}
              </button>
            {/if}
          </div>
          {#if manual}
            <p>自动复制失败，请按 <kbd>{modifier}</kbd> <kbd>C</kbd> 复制。</p>
            <textarea readonly bind:this={field} aria-label="准备指令" onclick={e => e.currentTarget.select()}
              oncopy={() => setTimeout(() => manual = '', 0)} value={manual}></textarea>
          {:else if expired}
            <p role="alert">即使豆包工作已提示安装完成，也请发送新指令以重新授权。无需卸载。</p>
          {/if}
        </li>
        <li aria-current={waiting && !manual ? 'step' : undefined} class:delayed={syncDelayed}>
          <span class="marker" aria-hidden="true">{syncDelayed ? '!' : copyStep + 1}</span>
          <strong>在豆包工作点击「新工作任务」，<br />粘贴并发送指令，{existing ? '完成授权' : '自动执行安装'}</strong>
          {#if syncDelayed}
            <p role="status">暂未同步成功，请确认本机连接器正在运行。</p>
          {:else if connecting}
            <p class="connecting" role="status"><i class="spinner" aria-hidden="true"></i>连接中...</p>
          {:else if waiting && !manual}
            <p>如弹出登录窗口，用飞书或豆包 App 扫码确认。</p>
          {/if}
        </li>
      </ol>

      {#if message}<p role="alert">{message}</p>{/if}
      {#if !waiting}
        <button class="action vd-prepare" type="button" onclick={copy} disabled={copying}>
          {@html icon('copy', 16)}{copying ? '正在复制…' : expired ? '复制新指令' : existing ? '复制授权指令' : '复制安装指令'}
        </button>
      {:else if syncDelayed}
        <button class="action" type="button" onclick={retrySetupSync}>{@html icon('refresh', 15)}重新连接</button>
      {/if}
      {/if}
    </div>
  </div>
</section>

<style>
  .center { text-align:center; margin-top:12px; }
  .alternate { display:block; margin:12px auto; padding:8px; font-size:12px; color:var(--vd-muted); }
  .vd-setup { min-height:0; flex:1; overflow:auto; padding:clamp(4px, 13vh, 95px) 0 24px; }
  .vd-setup.enterprise { padding-top:clamp(4px, 6vh, 48px); }
  .vd-setup.manual { padding-top:12px; }
  .optional strong { color:var(--vd-ink-2); }
  .optional-label { display:inline-block; margin-left:7px; border-radius:5px; padding:1px 5px; background:var(--vd-hover); font-size:10.5px; line-height:16px; }
  .enterprise li:not(:last-child) { padding-bottom:16px; }
  .vd-setup.ready { overflow:hidden; }
  .vd-setup h2 { text-align:center; font-size:21px; font-weight:600; letter-spacing:-.04em; line-height:30px; margin:8px 0 24px; }
  .stages { display:grid; width:min(316px, 88%); margin:0 auto; }
  .stages > div { grid-area:1/1; min-width:0; }
  .guide { transition:opacity .15s, transform .2s var(--ease-soft); }
  .ready .guide { opacity:0; transform:translateY(10px) scale(.97); }
  ol { list-style:none; margin:0 0 18px; padding:20px; background:var(--vd-surface); border-radius:16px;
    box-shadow:inset 0 0 0 1px var(--vd-line-strong),var(--vd-inner-hl); }
  li { position:relative; padding-left:35px; line-height:22px; color:var(--vd-muted); transition:color .2s; }
  li:not(:last-child) { padding-bottom:24px; }
  li:not(:last-child)::after { content:''; width:1px; position:absolute; left:10.5px; top:26px; bottom:4px; background:var(--vd-line-heavy); }
  li.done::after { background:var(--vd-signal-line); }
  .marker { position:absolute; left:0; top:0; width:22px; height:22px; display:grid; place-items:center; border-radius:50%;
    box-shadow:inset 0 0 0 1px var(--vd-line-heavy); font:600 12px/1 var(--font-mono);
    transition:background .25s, color .25s, box-shadow .25s; }
  .done { color:var(--vd-ink-2); }
  .done .marker { box-shadow:none; background:var(--vd-signal-wash); color:var(--vd-signal-text); }
  li[aria-current] { color:var(--vd-ink); }
  li[aria-current] .marker { background:var(--vd-signal); color:var(--vd-signal-ink); box-shadow:0 0 0 4px var(--vd-signal-wash); }
  li.delayed .marker { background:var(--vd-warning); box-shadow:0 0 0 4px var(--vd-warning-wash); }
  .connecting { display:flex; align-items:center; gap:6px; }
  .spinner { width:12px; height:12px; border-radius:50%; border:1.6px solid; border-top-color:transparent; animation:vd-spin .9s linear infinite; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:4px; }
  strong { font-size:13px; font-weight:500; }
  li[aria-current] strong { font-weight:600; }
  p { margin:4px 0 0; font-size:12px; line-height:1.65; color:var(--vd-muted); }
  kbd { display:inline-block; font:500 11px/18px var(--font-mono); min-width:19px; padding:0 4px; text-align:center;
    border-radius:5px; color:var(--vd-ink-2); background:var(--vd-hover); box-shadow:inset 0 -1px 0 var(--vd-line-heavy),inset 0 0 0 1px var(--vd-line-strong); }
  button { display:inline-flex; align-items:center; justify-content:center; gap:7px; border:0; }
  .vd-recopy { color:var(--vd-ink-2); font-size:12px; line-height:16px; padding:6px 8px; margin:-3px -8px -3px 0; border-radius:7px; }
  .vd-recopy:hover { background:var(--vd-hover); }
  .action { width:100%; min-height:42px; border-radius:12px; background:var(--vd-signal); color:var(--vd-signal-ink);
    font-size:14px; font-weight:600; transition:transform .16s var(--ease-out), filter .16s; }
  .action:enabled:hover { filter:brightness(1.08); }
  button:enabled:active { transform:scale(.98); }
  .guide > [role=alert] { color:var(--vd-danger); margin:0 0 10px; }
  textarea { margin-top:8px; display:block; width:100%; height:64px; resize:vertical; border-radius:8px; border:1px solid var(--vd-line-strong); padding:8px; background:var(--vd-paper); color:var(--vd-ink); }

  .success { text-align:center; margin-top:12px; }
  .success h2 { margin-top:12px; animation:vd-rise .45s .38s var(--ease-out) both; }
  .seal { position:relative; margin:auto; width:58px; height:58px; color:var(--vd-signal-text); }
  .seal svg { animation:frame-in .42s .13s var(--ease-spring) both; }
  .seal path { stroke-dasharray:1; animation:draw-check .35s .28s var(--ease-out) both; }
  .seal::before { opacity:0; content:''; position:absolute; inset:6px; border-radius:50%; box-shadow:0 0 32px var(--vd-signal-glow);
    animation:halo .95s .22s var(--ease-out) both; }
  .ready .flight { animation:lift 1.2s var(--ease-soft); }
  @keyframes frame-in { from { opacity:0; transform:scale(.55) rotate(-9deg); } to { opacity:1; transform:none; } }
  @keyframes draw-check { from { stroke-dashoffset:1; } to { stroke-dashoffset:0; } }
  @keyframes halo { 0% { opacity:0; } 35% { opacity:1; } 100% { opacity:0; transform:scale(2.1); } }
  @keyframes lift { 45% { transform:translateY(-7px) scale(1.05); filter:brightness(1.18); } }
  @media (max-height:580px) {
    .vd-setup, .vd-setup.enterprise { padding-top:8px; }
    .flight { height:100px; }
    .enterprise .flight { height:80px; }
    .vd-setup h2 { margin:2px 0 14px; }
  }
</style>
