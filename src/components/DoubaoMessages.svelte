<script lang="ts">
  import type { Snippet } from 'svelte';
  import MiniButton from './MiniButton.svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { icon, mark } from '../v7-icons.js';
  import DoubaoExecution from './DoubaoExecution.svelte';
  import DoubaoImage from './DoubaoImage.svelte';
  import DoubaoReplyFile from './DoubaoReplyFile.svelte';
  import DoubaoNodeLink from './DoubaoNodeLink.svelte';
  import DoubaoQuestion from './DoubaoQuestion.svelte';
  import DoubaoPermission from './DoubaoPermission.svelte';
  import DoubaoText, { parseLinkedBody } from './DoubaoText.svelte';

  let { messages, answers, skills, chatId, token, state: chatState, executionOpen,
    stopping, synchronized, permission, answerQuestion,
    openNode, toast, requestPlacement, fileKey, pageId,
    fileIndexReady = false, fileIndexFailed = false, retryFiles }: {
    pageId?: string; fileIndexReady?: boolean; fileIndexFailed?: boolean; retryFiles?: () => void;
    answers?: Map<string, any>; messages: any[]; skills: { key: string; displayName: string }[]; chatId: string; token: string;
    state: string; executionOpen: Record<string, boolean>;
    stopping: boolean; synchronized: boolean; fileKey: string;
    permission?: (id: string, option: string) => Promise<void>;
    answerQuestion: (id: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, string>) => Promise<void>;
    openNode: (fileKey: string, nodeId: string) => void;
    toast: (text: string) => void;
    requestPlacement: (message: any) => Promise<any>;
  } = $props();

  const replyLabels: Record<string, string> = {
    cancelled: '已停止', not_sent: '消息未发送', missing_reply: '未收到最终回复', unknown: '本轮结果未知',
    incomplete: '回复未完成', refused: '豆包未接受这项请求', timeout: '连接超时',
  };
  const canRespond = $derived(synchronized && !stopping && ['running', 'waiting_permission', 'waiting_input'].includes(chatState));
  const sources = new SvelteSet<string>();
  const copyErrors = new SvelteSet<string>();
  const latest = $derived(messages.findLast(reply => reply.done && (reply.body.length || reply.links.length))?.requestId);
  const lastFiles = $derived(messages.findLast(reply => reply.fileReferences.length)?.requestId);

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

  async function copy(reply: any, interruptedText: string) {
    const text = interruptedText || [...reply.body.map((item: any) => item.text), ...reply.links].join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
    try {
      await navigator.clipboard.writeText(text);
      copyErrors.delete(reply.requestId);
      toast('已复制回复');
    } catch {
      copyErrors.add(reply.requestId);
    }
  }
</script>

{#snippet resultGroup(title: string, count: string, glyph: 'layer' | 'file', content: Snippet)}
  <details class="vd-results vd-result-group">
    <summary>
      {#if glyph === 'layer'}
        <svg class="vd-layer-icon" aria-hidden="true"><use href="#icon-layer" /></svg>
      {:else}
        {@html icon('page', 14)}
      {/if}
      {title}<span class="vd-result-count">{count}</span>{@html icon('chev-right')}
    </summary>
    {@render content()}
  </details>
{/snippet}

{#each messages as reply, index (chatId + '/' + reply.requestId)}
  {@const executionKey = chatId + '/' + reply.requestId + '/' + (reply.done ? 'done' : 'active')}
  {@const origin = reply.users[0]?.selection}
  {@const offFile = origin?.fileKey && fileKey && fileKey !== origin.fileKey}
  {@const offPage = origin?.pageId && pageId && pageId !== origin.pageId}
  {@const source = offFile ? [origin.fileName, origin.pageName].filter(Boolean).join(' / ') || '打开原文件' : offPage && origin.pageName}
  {@const { model, steps } = reply}
  {@const stopped = reply.status === 'cancelled' || !reply.done && (stopping || chatState === 'cancelling')}
  {@const permissions = stopped ? [] : reply.permissions}
  {@const questions = reply.questions.filter(({ resolution }: any) => !stopped || resolution && (resolution.action !== 'cancel' || resolution.closedByUser))}
  {@const previewGeneratedImages = !reply.images.some((asset: any) => asset.source === 'published')}
  {@const parsed = reply.canvas?.length || reply.published?.size ? parseLinkedBody(reply.body, previewGeneratedImages) : null}
  {@const layers = reply.canvas?.filter((item: { fileKey: string; nodeId: string }) => !parsed?.linked.has(item.fileKey + '/' + item.nodeId)) ?? []}
  {@const files = parsed ? reply.files.filter((file: any) => {
    const ref = reply.fileReferences[file.reference - 1];
    return !ref?.download || !parsed.linked.has(ref.path);
  }) : reply.files}
  {@const unavailable = reply.unavailable}
  {@const failedIndex = fileIndexFailed && reply.requestId === lastFiles}
  {@const fileCount = files.length + reply.exports.length}
  {@const hasOutput = layers.length || reply.images.length || fileCount || unavailable.length}
  {@const missing = reply.status === 'missing_reply'}
  {@const previous = (missing || reply.status === 'timeout' || reply.checkingReplyUntil) && !reply.body.length && !hasOutput && steps.findLast((step: any) => step.role === 'progress')}
  {@const interruptedText = previous && !reply.checkingReplyUntil && reply.interruptedText || ''}
  {@const checking = reply.checkingReplyUntil && !reply.backgroundRunning && !reply.body.length && !hasOutput && !previous && !stopped}
  {@const replyLabel = !reply.checkingReplyUntil && !(missing && (hasOutput || reply.notices.length))
    && replyLabels[reply.status]}
  {@const live = checking || !reply.done && !stopped && chatState === 'running'}
  {#each reply.users as message (message.id)}
    {@const nodes = message.selection?.nodes}
    {@const sourceId = chatId + '/' + message.id}
    <div class="vd-msg-user-wrap is-entering" style:--enter-i={Math.min(index * 2, 5)}>
      <div class="vd-msg-user" aria-label="你的消息">
        {#if source && (nodes?.length || reply.canvas || permissions.length)}
          {#if offFile}
            <a class="source" target="_blank" rel="noreferrer"
              href={'https://www.figma.com/design/' + encodeURIComponent(origin.fileKey) + '/?node-id=' + encodeURIComponent(origin.pageId || '')}>
              {@html icon('page')}<span>{source}</span>
            </a>
          {:else}
            <button type="button" class="source" onclick={() => openNode(origin.fileKey, origin.pageId)}>
              {@html icon('page')}<span>{source}</span>
            </button>
          {/if}
        {/if}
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
          {@const text = message.text || ''}
          {@const offset = Number.isSafeInteger(message.skillOffset) ? message.skillOffset : 0}
          <div class="user-text">{text.slice(0, offset)}{#if message.skill}<span class="vd-inline-token" title={message.skill}>{@html icon('skill')}<span>{skills.find(skill => skill.key === message.skillKey)?.displayName || message.skill}</span></span>{/if}{text.slice(offset)}</div>
        {/if}
      </div>
    </div>
  {/each}

  {#if checking || reply.backgroundRunning || model || steps.length || permissions.length || questions.length || reply.body.length || replyLabel || reply.notices.length || hasOutput || failedIndex}
    <div class="vd-msg-assistant is-entering" style:--enter-i={Math.min(index * 2 + 1, 5)}>
      <div class="vd-msg-author">
        <span class="vd-avatar" class:is-live={live}>{@html mark(20)}</span>
        <span class="vd-author-name">设计同桌</span>
        {#if model}<span class="vd-author-model" title={model}>{model}</span>{/if}
      </div>
      <div class="vd-msg-assistant-text">
        {#snippet execution()}
          <DoubaoExecution {steps} progress={reply.progress} done={reply.done} expanded={!!executionOpen[executionKey]}
            toggle={() => executionOpen[executionKey] = !executionOpen[executionKey]} {chatId} {token} {openNode} />
        {/snippet}
        {#if steps.length}{@render execution()}{/if}
        {#each permissions as message (message.id)}
          <DoubaoPermission {message} selection={origin} choose={canRespond ? permission : undefined} />
        {/each}
        {#each questions as question (question.id)}
          <DoubaoQuestion {question} {answers} expired={reply.done || chatState === 'cancelling'}
            available={canRespond} onanswer={answerQuestion} />
        {/each}
        {#if checking || live && !reply.body.length && !steps.length && !permissions.length && !questions.length}
          <div class="vd-thinking">正在处理…</div>
        {/if}
        {#if previous}
          <div class="previous"><DoubaoText text={interruptedText || previous.text} {openNode} currentFile={fileKey} /></div>
        {/if}
        {#snippet localFile(path: string, label: string, raw: string)}
          {@const ref = reply.published?.get(path)}
          {#if ref?.download}
            <DoubaoReplyFile file={ref.download} {label} {chatId} requestId={reply.requestId} {token} />
          {:else if ref}
            {label}
          {:else}
            {raw}
          {/if}
        {/snippet}
        {#each reply.body as message, i (message.id)}
          <DoubaoText text={message.text} parsed={parsed?.blocks[i]} {openNode} currentFile={fileKey} rich
            {previewGeneratedImages} {localFile} />
        {/each}
        {#if reply.backgroundRunning}
          <div class="vd-thinking">助手正在后台处理</div>
        {/if}
        {#if replyLabel}
          <strong class:attention={reply.status !== 'cancelled'}>{replyLabel}</strong>
        {/if}
        {#each reply.notices as notice (notice)}
          <div class="attention"><DoubaoText text={notice} {openNode} /></div>
        {/each}
        {#if layers.length}
          {#snippet layerList()}
            <div class="vd-node-links" class:single={layers.length === 1}>
              {#each layers as item (item.fileKey + '/' + item.nodeId)}
                <DoubaoNodeLink name={item.name} fileKey={item.fileKey} nodeId={item.nodeId} currentFile={fileKey} {openNode} />
              {/each}
            </div>
          {/snippet}
          {@render resultGroup('已写入画布', layers.length + ' 个图层', 'layer', layerList)}
        {/if}
        {#if reply.images.length}
          <div class="vd-results vd-media-list vd-scroll">
            {#each reply.images as asset (asset.id)}
              <DoubaoImage {asset} {chatId} {token} {fileKey} {toast} {requestPlacement} output={asset.source !== 'canvas' && !asset.pendingPlacement} />
            {/each}
          </div>
        {/if}
        {#snippet fileList()}
          <div class="vd-file-list vd-media-list vd-scroll">
            {#each reply.exports as file (file.id)}
              <DoubaoReplyFile {file} {chatId} requestId={reply.requestId} {token} exported />
            {/each}
            {#each files as file (file.id)}
              <DoubaoReplyFile {file} {chatId} requestId={reply.requestId} {token} />
            {/each}
          </div>
        {/snippet}
        {#if fileCount > 1}
          {@render resultGroup('已交付文件', fileCount + ' 个文件', 'file', fileList)}
        {:else if fileCount}
          <div class="vd-results">{@render fileList()}</div>
        {/if}
        {#if unavailable.length}
          <div class="vd-results vd-media-list vd-scroll">
            {#each unavailable as file (file.reference)}
              <div class="vd-msg-att-cell unavailable">
                <span class="vd-msg-att-name" title={file.name}>{file.name}</span>
                {#if retryFiles && fileIndexReady && !fileIndexFailed}
                  <MiniButton onclick={retryFiles}>重新查找</MiniButton>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
        {#if failedIndex && retryFiles}
          <MiniButton onclick={retryFiles}>重新加载文件</MiniButton>
        {/if}
        {#if reply.done && (reply.body.length || reply.links.length || interruptedText)}
          <div class="vd-reply-footer" class:is-earlier={reply.requestId !== latest} class:is-latest={reply.requestId === latest}>
            <button type="button" class="vd-copy-btn" title="复制回复内容" aria-label="复制回复内容" onclick={() => copy(reply, interruptedText)}>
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
  .previous, .source, .unavailable .vd-msg-att-name { color: var(--vd-muted); }
  .source { display: flex; align-items: center; max-width: 100%; gap: 5px; font: inherit; font-size: 11px; }
  .source span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .source:hover { color: var(--vd-ink); }
  .vd-node-links.single { grid-template-columns: minmax(0, 1fr); }
  .unavailable { justify-content: space-between; }
</style>
