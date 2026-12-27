<script>
  import Button from './Button.svelte';
  import InstructionCopy from './InstructionCopy.svelte';
  import { icon } from '../v7-icons.js';

  let { action, service, monitor } = $props();
  const titles = {
    repair: '本机连接未恢复', authorize: '本机授权已失效', retry: '更新暂未完成',
    wait: '正在等待豆包空闲', incompatible: '请重新打开兼容版本的设计同桌',
  };
  const done = { repair: '修复指令已复制', authorize: '授权指令已复制' };
  const blocked = $derived(action === 'retry' && ({
    service_disabled: ['后台启动已关闭', /^Win/.test(navigator.platform) ? '请联系设备管理员启用计划任务' : '请在系统设置中允许设计同桌在后台运行'],
    policy_blocked: ['设备策略限制了更新', '请联系设备管理员解除限制'],
  })[service.update.issue]);
  const instruction = $derived(action === 'repair' || action === 'authorize');
  const symbol = $derived(action === 'authorize' ? 'mod-shield' : action === 'wait' ? 'topo-doubao' : 'mod-bridge');
  const copied = $derived(instruction && service.setup?.mode === action && service.setup.copied);
</script>

<div class="vd-service vd-module-card" role="status">
  <div class="vd-module-row" class:diagnostics={action === 'repair' && service.diagnosis}>
    <div class="vd-module-lead">
      <span class="vd-module-ico" class:done={copied}>{@html icon(copied ? 'tick' : symbol, 16)}</span>
      <div class="vd-module-title-wrap">
        <div class="vd-module-title-line" class:vd-thinking={action === 'wait'}>{blocked ? blocked[0] : copied ? done[action] : titles[action]}</div>
        {#if instruction || blocked}<span class="vd-module-sub">{blocked ? blocked[1] : '发给本机的 AI 助手执行'}</span>{/if}
      </div>
    </div>
    {#if instruction}
      <InstructionCopy mode={action} {monitor} {service} {copied} />
      {#if action === 'repair' && service.diagnosis}
        <InstructionCopy mode="diagnosis" {monitor} {service} />
      {/if}
    {:else if action === 'retry'}
      <Button tone="primary" size="compact" icon="refresh" busy={service.retrying} onclick={monitor.retryUpdate}>{service.retrying ? '重试中…' : blocked ? '重新连接' : '立即重试'}</Button>
    {/if}
  </div>
</div>

<style>
  .vd-service { flex: none; margin: 0 12px 9px; }
  .vd-module-row { padding: 12px; gap: 8px; flex-wrap: wrap; }
  .vd-module-ico { color: var(--vd-warning); background: var(--vd-warning-wash); }
  .vd-module-ico.done { color: var(--vd-signal); background: var(--vd-signal-wash); }
  .vd-module-title-line { line-height: 19px; }
  .vd-module-lead { flex: 1; }
  .diagnostics { justify-content: flex-end; }
  .diagnostics .vd-module-lead { flex-basis: 100%; }
  .vd-module-sub { font-size: 11.5px; line-height: 1.55; text-wrap: balance; }
  @media (max-width: 359px) {
    .vd-module-row { padding: 11px 10px; }
    .vd-module-lead { gap: 8px; }
    .vd-module-sub { font-size: 11px; }
  }
</style>
