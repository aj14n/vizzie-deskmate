<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import { icon, mark } from '../v7-icons.js';
  import DoubaoExecution from './DoubaoExecution.svelte';
  import DoubaoImage from './DoubaoImage.svelte';
  import DoubaoReplyFile from './DoubaoReplyFile.svelte';
  import DoubaoNodeLink from './DoubaoNodeLink.svelte';
  import DoubaoQuestion from './DoubaoQuestion.svelte';
  import DoubaoPermission from './DoubaoPermission.svelte';
  import DoubaoText from './DoubaoText.svelte';

  let { messages, skills, chatId, token, state: chatState, executionOpen, interactionTurnActive,
    stopping, synchronized, sendingPermission, permission, permissionOptionLabel, answerQuestion,
    openNode, replyStatusLabel, toast, sendNative, fileKey }: {
    messages: any[]; skills: { name: string; displayName: string }[]; chatId: string; token: string;
    state: string; executionOpen: Record<string, boolean>; interactionTurnActive: boolean;
    stopping: boolean; synchronized: boolean; sendingPermission: string; fileKey: string;
    permission: (id: string, option: string) => Promise<boolean | undefined>;
    permissionOptionLabel: (option: any) => string;
    answerQuestion: (id: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, string>) => Promise<void>;
    openNode: (fileKey: string, nodeId: string) => void;
    replyStatusLabel: (outcome: any) => string;
    toast: (text: string) => void;
    sendNative: (message: any) => void;
  } = $props();

  const sources = new SvelteSet<string>();
  const copyErrors = new SvelteSet<string>();
  const latest = $derived(messages.findLast(reply => reply.done && reply.body.length)?.requestId);

  function completedMeta(reply: any) {
    const { sentAt, finishedAt } = reply;
    if (!finishedAt) return '';
    const date = new Date(finishedAt);
    const pad = (n: number) => String(n).padStart(2, '0');
    const when = date.toDateString() === new Date().toDateString()
      ? pad(date.getHours()) + ':' + pad(date.getMinutes())
      : pad(date.getMonth() + 1) + '-' + pad(date.getDate());
    return (sentAt ? '用时 ' + Math.max(0, Math.round((finishedAt - sentAt) / 1000)) + 's · ' : '') + when;
  }

  async function copy(reply: any) {
    const text = reply.body.map((item: any) => item.text).join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
    try {
      await navigator.clipboard.writeText(text);
      copyErrors.delete(reply.requestId);
      toast('已复制回复');
    } catch {
      copyErrors.add(reply.requestId);
    }
  }
</script>

{#each messages as reply, index (chatId + '/' + reply.requestId)}
  {@const executionKey = chatId + '/' + reply.requestId + '/' + (reply.done ? 'done' : 'active')}
  {@const replyLabel = reply.outcome.reply && reply.outcome.reply !== 'done' && replyStatusLabel(reply.outcome)}
  {@const model = reply.headers.find((item: any) => item.role === 'status')?.model}
  {@const steps = reply.steps.filter((step: any) => step.role !== 'permission')}
  {@const permissions = [...reply.steps.filter((step: any) => step.role === 'permission'), ...reply.permissions]}
  {@const written = ['verified', 'mixed'].includes(reply.outcome.canvas)}
  {@const layers = written ? [...reply.canvas.primary, ...reply.canvas.more] : []}
  {@const live = !reply.done && chatState === 'running'}
  {#each reply.headers.filter((item: any) => item.role === 'user') as message (message.id)}
    {@const nodes = message.selection?.nodes}
    {@const sourceId = chatId + '/' + message.id}
    <div class="vd-msg-user-wrap is-entering" style:--enter-i={Math.min(index * 2, 5)}>
      <div class="vd-msg-user" aria-label="你的消息">
        {#if nodes?.length}
          <div class="vd-msg-source-wrap">
            <button type="button" class="vd-layer-ref vd-msg-source-btn" aria-expanded={sources.has(sourceId)}
              onclick={() => sources.has(sourceId) ? sources.delete(sourceId) : sources.add(sourceId)}>
              {@html icon('layer')}<span>{nodes.length === 1 ? nodes[0].name : nodes.length + ' 个图层'}</span>
              {@html icon('chev-right')}
            </button>
            {#if sources.has(sourceId)}
              <div class="vd-msg-source-list is-fresh">
                {#each nodes as node}
                  <div class="vd-msg-source-item">
                    {@html icon('layer')}<span class="vd-layer-name" title={node.name}>{node.name}</span>
                    <small>{node.type}{#if Number.isFinite(node.width) && Number.isFinite(node.height)} · {Math.round(node.width)}×{Math.round(node.height)}{/if}</small>
                  </div>
                {/each}
              </div>
            {/if}
          </div>
        {/if}
        {#if message.attachments?.length}
          <div class="vd-msg-attachments vd-scroll" class:is-single={message.attachments.length === 1}>
            {#each message.attachments as asset}
              <DoubaoImage {asset} {chatId} {token} attachment />
            {/each}
          </div>
        {/if}
        {#if message.text || message.skill}
          <div>{#if message.skill}<span class="vd-inline-token" title={message.skill}>{@html icon('skill')}<span>{skills.find(skill => skill.name === message.skill)?.displayName || message.skill}</span></span>{/if}<span class="user-text">{message.text || ''}</span></div>
        {/if}
      </div>
    </div>
  {/each}

  {#if model || steps.length || permissions.length || reply.questions.length || reply.body.length || replyLabel || reply.notices.length || written || reply.delivery || reply.images.length || reply.files.length || reply.exports.length}
    <div class="vd-msg-assistant is-entering" style:--enter-i={Math.min(index * 2 + 1, 5)}>
      <div class="vd-msg-author">
        <span class="vd-avatar" class:is-live={live}>{@html mark(20)}</span>
        <span class="vd-author-name">设计同桌</span>
        {#if model}<span class="vd-author-model" title={model}>{model}</span>{/if}
      </div>
      <div class="vd-msg-assistant-text">
        {#if steps.length}
          <DoubaoExecution {steps} current={reply.current} done={reply.done} expanded={!!executionOpen[executionKey]}
            toggle={() => executionOpen[executionKey] = !executionOpen[executionKey]} {chatId} {token} {openNode} />
        {/if}
        {#each permissions as message (message.id)}
          <DoubaoPermission {message} expired={reply.done || chatState === 'cancelling'}
            available={synchronized && interactionTurnActive && !stopping && !sendingPermission}
            choose={permission} {permissionOptionLabel} />
        {/each}
        {#each reply.questions as question (question.id)}
          <DoubaoQuestion {question} expired={reply.done || chatState === 'cancelling'}
            available={synchronized && interactionTurnActive && !stopping} onanswer={answerQuestion} />
        {/each}
        {#if live && !reply.body.length && !steps.length && !permissions.length && !reply.questions.length}
          <div class="vd-thinking">正在处理…</div>
        {/if}
        {#each reply.body as message (message.id)}
          <DoubaoText text={message.text} {openNode} rich
            previewGeneratedImages={reply.done && !reply.images.some((asset: any) => asset.source === 'published')} />
        {/each}
        {#if reply.delivery}
          {@const progress = reply.delivery}
          <div class="vd-delivery" role="status">
            <progress max={progress.total} value={progress.verified} aria-label="已核验成品"></progress>
            <span>{reply.done && progress.verified && progress.verified < progress.total ? '部分完成 · ' : ''}已核验 {progress.verified}/{progress.total} 件{progress.review ? ' · ' + progress.review + ' 件待核对' : ''}{progress.remaining ? ' · ' + progress.remaining + ' 件待完成' : ''}</span>
          </div>
        {/if}
        {#if replyLabel}
          <strong class:attention={reply.outcome.reply !== 'cancelled'}>{replyLabel}</strong>
        {/if}
        {#each reply.notices as notice (notice.id)}
          <div class="attention"><DoubaoText text={notice.text} {openNode} /></div>
        {/each}
        {#if written || reply.images.length || reply.files.length || reply.exports.length}
          <div class="vd-results vd-media-list vd-scroll">
            {#if written}
              <details class="vd-canvas-results">
                <summary>
                  {@html icon('layer')}已写入画布
                  <span class="vd-canvas-count">{layers.length} 个图层</span>{@html icon('chev-right')}
                </summary>
                <div class="vd-node-links">
                  {#each layers as item (item.fileKey + '/' + item.nodeId)}
                    <DoubaoNodeLink name={item.name} fileKey={item.fileKey} nodeId={item.nodeId} {openNode} />
                  {/each}
                </div>
              </details>
            {/if}
            {#each reply.images as asset (asset.id)}
              <DoubaoImage {asset} {chatId} {token} {fileKey} {toast} {sendNative} output />
            {/each}
            {#each reply.exports as file (file.id)}
              <DoubaoReplyFile {file} {chatId} requestId={reply.requestId} {token} exported />
            {/each}
            {#each reply.files as file (file.id)}
              <DoubaoReplyFile {file} {chatId} requestId={reply.requestId} {token} />
            {/each}
          </div>
        {/if}
        {#if reply.done && reply.body.length}
          <div class="vd-reply-footer" class:is-earlier={reply.requestId !== latest} class:is-latest={reply.requestId === latest}>
            <button type="button" class="vd-copy-btn" title="复制回复内容" aria-label="复制回复内容" onclick={() => copy(reply)}>
              {@html icon('copy')}
            </button>
            <span class="vd-reply-meta">{completedMeta(reply)}</span>
            <span class="vd-copy-error" role="alert">{copyErrors.has(reply.requestId) ? '复制失败，请允许访问剪贴板后重试' : ''}</span>
          </div>
        {/if}
      </div>
    </div>
  {/if}
{/each}

<style>
  .vd-msg-user-wrap, .vd-msg-assistant { flex: none; min-width: 0; }
  .user-text { white-space: pre-wrap; }
  .attention { color: var(--vd-danger); }
  .vd-delivery { display:grid; gap:5px; font-size:12px; margin:8px 0; }
  .vd-delivery progress { width:100%; height:5px; accent-color:var(--vd-signal-strong); }
</style>
