<script lang="ts">
  import { onMount } from 'svelte';
  import { preparationInstruction } from '../doubao-onboarding.js';
  import { copyInstruction } from '../doubao-update-help.js';
  import { watchPanel } from '../doubao-panel-setup.js';

  let {base, setup, pairing, team, alternate, connected, cancel, retry, download} = $props();
  let dialog: HTMLDialogElement;
  let copied = $state(false), copyError = $state(false);
  async function copy() {
    try {
      await copyInstruction(preparationInstruction({team,setup}));
      copied = true;
      copyError = false;
    } catch { copyError = true; }
  }
  let step = $state.raw<{phase:string; number?:string; image?:string}>({phase:'preparing'});
  let stop: (cancel?:boolean) => void;
  onMount(() => {
    if (setup.panel === 'install') step = {phase:'download'};
    if (setup.panel === 'assistant') step = {phase:'assistant'};
    dialog.showModal();
    stop = watchPanel(base,setup,value => step = value,connected,pairing);
    return () => stop();
  });
  function leave() { stop(true); cancel(); }
</script>

<dialog bind:this={dialog} aria-label="连接设计同桌" oncancel={leave}>
  <div aria-live="polite">
    {#if step.phase === 'assistant'}
      <h2>{copied ? '指令已复制' : '通过豆包工作连接'}</h2>
      <p>{copyError ? '暂时无法复制，请再试一次。' : '在豆包工作新建任务，粘贴并发送指令。完成后这里会自动连接。'}</p>
      <button class="vd-action" onclick={copy}>{copied ? '重新复制' : '复制连接指令'}</button>
    {:else if step.phase === 'download'}
      <h2>打开浏览器里的下载项</h2>
      <p>点击刚下载的 .pkg 文件，按 Mac 提示完成安装。这里会自动继续。</p>
      <button onclick={download}>重新下载</button>
    {:else if step.phase === 'confirm'}
      <h2>确认是你发起的连接</h2>
      <strong>{step.number}</strong>
      <p>核对 Mac 弹窗中的数字，一致后点「允许连接」。</p>
    {:else if step.phase === 'scan'}
      <h2>扫码登录豆包工作</h2>
      <img src={'data:image/png;base64,' + step.image} alt="豆包登录二维码" />
      <p>用飞书或豆包 App 扫码，在手机上确认。</p>
    {:else if step.phase === 'preparing'}
      <h2>正在连接设计同桌…</h2>
      <p>首次准备可能需要几分钟，完成后自动继续。</p>
    {:else}
      <h2>{step.phase === 'expired' ? '本次连接已过期' : step.phase === 'cancelled' ? '已取消授权' :
        step.phase === 'busy' ? '已有连接请求' : '暂时无法连接'}</h2>
      <p>{step.phase === 'busy' ? '请先处理当前的连接请求，稍后再试。' : '可以在这里重新连接。'}</p>
      <button class="vd-action" onclick={() => { stop(true); retry(); }}>{step.phase === 'expired' ? '刷新登录' : '重新连接'}</button>
    {/if}
  </div>
  {#if setup.panel !== 'assistant' && ['failed','download'].includes(step.phase)}
    <button onclick={() => { stop(true); alternate(); }}>通过豆包工作连接</button>
  {/if}
  <button onclick={leave}>取消</button>
</dialog>

<style>
  dialog { width:min(320px,90vw); max-height:94vh; padding:26px 22px 16px; border:1px solid var(--vd-line-strong);
    border-radius:18px; text-align:center; color:var(--vd-ink); background:var(--vd-paper); }
  dialog::backdrop { background:rgb(0 0 0 / 36%); }
  h2 { font-size:17px; line-height:1.5; font-weight:600; margin:0; }
  strong { display:block; font:600 32px/1.3 var(--font-mono); letter-spacing:.1em; margin:16px 0; }
  p { font-size:13px; line-height:1.65; color:var(--vd-muted); margin:10px 0 16px; }
  img { width:min(212px,100%); display:block; margin:14px auto; background:white; }
  button:not(.vd-action) { color:var(--vd-muted); padding:8px 12px; }
  div button:not(.vd-action) { color:var(--vd-signal-text); }
</style>
