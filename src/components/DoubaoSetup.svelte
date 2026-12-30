<script>
  import { isLegacyConnector } from '../doubao-connection.js';
  import { icon, mark } from '../v7-icons.js';
  import Button from './Button.svelte';
  import InstructionCopy from './InstructionCopy.svelte';
  import WindowsHelp from './WindowsHelp.svelte';
  let { service, monitor, canvas = $bindable() } = $props();
  const windows = /^Win/i.test(navigator.platform);
  let selected = $state();
  const mode = $derived(selected ?? (windows && service.setup?.mode === 'repair' ? 'repair' : 'setup'));
  const upgrade = $derived(isLegacyConnector(service));
  const copied = $derived(service.setup?.mode === mode && service.setup.copied);
  const waiting = $derived(service.stage === 'migrating');
  const changed = $derived(service.stage === 'changed');
  const login = $derived(service.login?.state);
  const scanning = $derived(['starting', 'waiting', 'expired'].includes(login));
  const expired = $derived(login === 'expired');
  const labels = { waiting_permission: '等待授权', waiting_input: '等待回答', cancelling: '正在停止' };
  const title = $derived(changed ? '豆包账号已切换' : expired ? '二维码已过期' : scanning ? '扫码登录豆包工作'
    : login === 'cancelled' ? '已取消登录' : login === 'failed' ? '登录未完成' : '登录已失效');
</script>

<section class="vd-setup vd-scroll" aria-live="polite">
  <div class="steps">
    {#if service.stage === 'setup' || waiting || service.stage === 'updating'}
      <div class="flight"><canvas width="800" height="288" aria-hidden="true" bind:this={canvas}></canvas></div>
      {#if waiting}
        <h2>{service.tasks.some(task => task.state.startsWith('waiting_')) ? '更新前还有任务待处理' : '任务完成后自动更新'}</h2>
        <div class="vd-module-card tasks">
          {#each service.tasks as task (task.id)}
            <div class="vd-module-row">
              <div class="vd-module-lead">
                <span class="vd-module-ico">{@html icon(task.state === 'waiting_permission' ? 'mod-shield' : task.state === 'waiting_input' ? 'question' : 'layers', 14)}</span>
                <span class="task-title" title={task.title}>{task.title}</span>
              </div>
              <span class="vd-status-pill" class:is-pending={task.state.startsWith('waiting_')}>{labels[task.state] || '正在执行'}</span>
            </div>
          {/each}
          <div class="vd-interact-foot">
            <Button size="compact" tone="danger" icon="stop" wrap onclick={monitor.stop}>
              {service.tasks.length === 1 ? '停止并更新' : '停止全部 ' + service.tasks.length + ' 项任务并更新'}
            </Button>
          </div>
        </div>
      {:else if service.stage === 'updating'}
        <h2>正在更新设计同桌</h2>
        <div class="vd-progress-track"><div class="vd-progress-bar"></div></div>
      {:else if windows}
        <h2>{mode === 'repair' ? '修复设计同桌连接器' : upgrade ? '更新设计同桌连接器' : '开始使用设计同桌'}</h2>
        <p>保留配对、对话和作品，默认等待已有任务完成。</p>
        <div class="prepare windows">
          {#key mode}
            <InstructionCopy {mode} {monitor} {service} {copied} full />
          {/key}
          {#if copied}
            <span role="status">{service.setup.commandOnly ? '命令已复制，请在本机 PowerShell 中执行' : '指令已复制，请发给本机的 AI 助手执行'}</span>
          {/if}
          <Button size="compact" tone="quiet" onclick={() => selected = mode === 'setup' ? 'repair' : 'setup'}>
            {mode === 'setup' ? '已有安装？修复连接器' : '返回安装或更新'}
          </Button>
          <WindowsHelp />
        </div>
      {:else}
        <h2>{upgrade ? '更新设计同桌连接器' : '开始使用设计同桌'}</h2>
        {#if upgrade}<p>已有对话和作品将保留。</p>{/if}
        <div class="vd-module-card guide">
          <div class:current={!copied}>
            <i>{#if copied}{@html icon('tick', 12)}{:else}1{/if}</i>
            {#if copied}
              指令已复制
              <span class="again"><InstructionCopy mode="setup" {monitor} {service} {copied} /></span>
            {:else if upgrade}复制更新指令
            {:else}复制连接器安装指令{/if}
          </div>
          <div class:current={copied}><i>2</i><span>在本机的 AI 助手中粘贴并发送指令</span></div>
        </div>
        {#if !copied}
          <div class="prepare"><InstructionCopy mode="setup" {monitor} {service} {copied} /></div>
        {/if}
      {/if}
    {:else}
      {#if !scanning}
        <div class="gate" aria-hidden="true">
          <div class="vd-node-tile is-hub">{@html mark(46)}</div>
          <svg width="84" height="16" fill="none">
            <path d="M3 8H81" class="vd-conduit-base" stroke-dasharray="3 4" />
            <circle cx="3" cy="8" r="2" class="vd-conduit-dot is-live" />
            <circle cx="81" cy="8" r="2" class="vd-conduit-dot is-ai" />
          </svg>
          <span class="shield">{@html icon('mod-shield', 15)}</span>
          <div class="vd-node-tile is-ai">{@html icon('topo-doubao', 23)}</div>
        </div>
      {/if}
      <h2>{title}</h2>
      {#if scanning}
        <div class="scan" class:expired>
          {#if service.login?.image}<img src={service.login.image} alt="豆包工作登录二维码" />
          {:else if !expired}<span class="vd-thinking">正在加载…</span>{/if}
          {#if expired}<div class="refresh"><Button tone="primary" size="compact" icon="refresh" onclick={monitor.login}>刷新二维码</Button></div>{/if}
        </div>
        {#if !expired}
          <p>用飞书或豆包 App 扫码，在手机上确认。</p>
          <div class="cancel"><Button tone="quiet" onclick={monitor.cancelLogin}>取消登录</Button></div>
        {/if}
      {:else}
        {#if changed}<p>请在豆包工作中切回原账号，再重新连接。</p>{/if}
        <div class="signin">
          <Button size="signin" tone="primary" icon={changed ? 'refresh' : 'topo-doubao'} onclick={changed ? monitor.check : monitor.login}>
            {changed ? '重新连接' : !login ? '登录豆包工作' : '重新登录'}
          </Button>
        </div>
      {/if}
    {/if}
  </div>
</section>

<style>
  .vd-setup { flex: 1; display: flex; min-height: 0; overflow-y: auto; padding-bottom: 36px; }
  .steps { margin: auto; width: 100%; display: flex; flex-direction: column; align-items: center; text-align: center; }
  h2 { font: 600 21px/30px var(--font-display); margin: 0; letter-spacing: -.04em; text-wrap: balance; }
  .flight { width: 100%; height: 137px; margin-bottom: 6px; }
  .prepare, .vd-module-card, p { width: min(316px, 88%); }
  .vd-module-card { margin-top: 20px; text-align: left; }
  .guide { display: grid; gap: 20px; padding: 20px; font: 500 13px/22px var(--font-ui); }
  .guide > div { display: flex; align-items: flex-start; gap: 12px; position: relative; }
  i { font: 600 12px/22px var(--font-mono); width: 22px; height: 22px; display: grid; place-items: center; flex: none;
    border-radius: 50%; box-shadow: inset 0 0 0 1px var(--vd-line-heavy); }
  .current i { background: var(--vd-signal); color: var(--vd-signal-ink); box-shadow: 0 0 0 4px var(--vd-signal-wash); }
  .guide > div:first-child i::after { content: ''; position: absolute; top: 27px; left: 11px; height: 11px; width: 1px; background: var(--vd-line-heavy); }
  .guide > div:not(.current) { color: var(--vd-muted); }
  .again { margin-left: auto; }
  .prepare { margin-top: 18px; }
  .windows { display: grid; justify-items: center; gap: 10px; font: var(--vd-meta); }
  .tasks .vd-module-row { gap: 6px; padding: 12px; }
  .tasks .vd-module-row + .vd-module-row { border-top: 1px solid var(--vd-line); }
  .tasks .vd-module-ico { width: 26px; height: 26px; border-radius: 8px; }
  .task-title { font: var(--vd-control); text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
  .vd-status-pill { flex: none; font-size: 10.5px; }
  .vd-progress-track { width: 72%; margin: 22px auto; }
  .gate { width: min(336px, 100%); height: 121px; margin-bottom: 10px; display: flex; align-items: center;
    justify-content: center; position: relative; isolation: isolate; }
  .gate::before, .gate::after { content: ''; position: absolute; inset: 0; z-index: -1; }
  .gate::before { background: radial-gradient(var(--vd-line-heavy) .8px, transparent 1.1px) center/12px 12px;
    mask-image: radial-gradient(closest-side, var(--vd-paper) 25%, transparent); }
  .gate::after { background: radial-gradient(closest-side at 29% 50%, var(--vd-signal-wash), transparent),
    radial-gradient(closest-side at 72% 50%, color-mix(in srgb, var(--vd-success) 9%, transparent), transparent); }
  .shield { width: 24px; height: 24px; position: absolute; display: grid; place-items: center; border-radius: 8px;
    color: var(--vd-warning); background: var(--vd-raised); box-shadow: 0 0 0 4px var(--vd-paper), inset 0 0 0 1px var(--vd-warning-line); }
  .scan { width: 184px; height: 184px; margin: 21px auto 7px; display: grid; place-items: center; position: relative;
    border-radius: 14px; background: var(--vd-action-hover); box-shadow: 0 0 0 5px var(--vd-hover); overflow: hidden; }
  .scan img { display: block; width: 100%; }
  .expired { background: var(--vd-raised); }
  .expired img { filter: blur(3px); opacity: .22; }
  .refresh { position: absolute; }
  .cancel { margin-top: 14px; }
  .signin { margin-top: 23px; }
  p { color: var(--vd-muted); font-size: 12px; line-height: 1.65; margin: 8px 0 0; text-wrap: balance; }
</style>
