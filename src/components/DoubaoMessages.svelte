<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import { icon, mark } from '../v7-icons.js';
  import DoubaoExecution from './DoubaoExecution.svelte';
  import DoubaoImage from './DoubaoImage.svelte';
  import DoubaoReplyFile from './DoubaoReplyFile.svelte';
  import DoubaoNodeLink from './DoubaoNodeLink.svelte';
  import DoubaoQuestion from './DoubaoQuestion.svelte';
  import DoubaoPermission from './DoubaoPermission.svelte';
  import DoubaoText, { linkedTargets } from './DoubaoText.svelte';

  let { messages, answers, rejected, recoverDraft, skills, chatId, token, state: chatState, executionOpen, interactionTurnActive,
    stopping, synchronized, sendingPermission, permission, permissionOptionLabel, answerQuestion,
    openNode, replyStatusLabel, toast, sendNative, fileKey, pageId,
    fileIndexReady = false, fileIndexFailed = false, retryFiles }: {
    pageId?: string; fileIndexReady?: boolean; fileIndexFailed?: boolean; retryFiles?: () => void;
    rejected?: Record<string,unknown>; recoverDraft?: (requestId:string) => void;
    answers?: Map<string, any>; messages: any[]; skills: { name: string; displayName: string }[]; chatId: string; token: string;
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
  const latest = $derived(messages.findLast(reply => reply.done && (reply.body.length || reply.links.length))?.requestId);
  const lastFiles = $derived(messages.findLast(reply => reply.fileReferences.length)?.requestId);

  function downloads(reply: any, linked: Set<string> | null) {
    const inline = new Map<string, { id: string; name: string } | null>();
    for (const ref of reply.fileReferences) {
      if (ref.published && linked?.has(ref.path)) inline.set(ref.path, null);
    }
    const cards = reply.files.filter((file: any) => {
      const ref = reply.fileReferences[file.reference - 1];
      if (!ref || ref.name !== file.name || !inline.has(ref.path)) return true;
      inline.set(ref.path, file);
      return false;
    });
    return { cards, inline };
  }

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

{#each messages as reply, index (chatId + '/' + reply.requestId)}
  {@const executionKey = chatId + '/' + reply.requestId + '/' + (reply.done ? 'done' : 'active')}
  {@const origin = reply.headers.find((item: any) => item.role === 'user')?.selection}
  {@const offFile = origin?.fileKey && fileKey && fileKey !== origin.fileKey}
  {@const offPage = origin?.pageId && pageId && pageId !== origin.pageId}
  {@const source = offFile ? [origin.fileName, origin.pageName].filter(Boolean).join(' / ') || '打开原文件' : offPage && origin.pageName}
  {@const model = reply.headers.find((item: any) => item.role === 'status')?.model}
  {@const steps = reply.steps.filter((step: any) => step.role !== 'permission' || step.resolution && !step.withdrawn)}
  {@const stopped = reply.outcome.reply === 'cancelled' || !reply.done && (stopping || chatState === 'cancelling')}
  {@const permissions = stopped ? [] : reply.permissions}
  {@const questions = reply.questions.filter(({ resolution }: any) => !stopped || resolution && (resolution.action !== 'cancel' || resolution.closedByUser))}
  {@const previewGeneratedImages = !reply.images.some((asset: any) => asset.source === 'published')}
  {@const linked = reply.canvas || reply.fileReferences.length ? linkedTargets(reply.body, previewGeneratedImages) : null}
  {@const layers = reply.canvas ? [...reply.canvas.primary, ...reply.canvas.more].filter(item => !linked?.has(item.fileKey + '/' + item.nodeId)) : []}
  {@const { inline: inlineFiles, cards: files } = downloads(reply, linked)}
  {@const unavailable = reply.unavailable}
  {@const failedIndex = fileIndexFailed && reply.requestId === lastFiles}
  {@const hasOutput = layers.length || reply.images.length || files.length || reply.exports.length || unavailable.length}
  {@const missing = reply.outcome.reply === 'missing_reply'}
  {@const previous = (missing || reply.checkingReply) && !reply.body.length && !hasOutput && steps.findLast((step: any) => step.role === 'progress')}
  {@const interruptedText = previous && !reply.checkingReply && reply.interruptedText || ''}
  {@const checking = reply.checkingReply && !reply.body.length && !hasOutput && !previous && !stopped}
  {@const replyLabel = !reply.checkingReply && reply.outcome.reply && reply.outcome.reply !== 'done'
    && !(missing && (hasOutput || reply.notices.length || reply.canvas?.needsReadback)) && replyStatusLabel(reply.outcome)}
  {@const live = checking || !reply.done && !stopped && chatState === 'running'}
  {#each reply.headers.filter((item: any) => item.role === 'user') as message (message.id)}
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
          {@const offset = message.skillOffset || 0}
          <div class="user-text">{text.slice(0, offset)}{#if message.skill}<span class="vd-inline-token" title={message.skill}>{@html icon('skill')}<span>{skills.find(skill => skill.name === message.skill)?.displayName || message.skill}</span></span>{/if}{text.slice(offset)}</div>
        {/if}
      </div>
    </div>
  {/each}

  {#if checking || model || steps.length || permissions.length || questions.length || reply.body.length || replyLabel || reply.notices.length || hasOutput || reply.canvas?.needsReadback || failedIndex}
    <div class="vd-msg-assistant is-entering" style:--enter-i={Math.min(index * 2 + 1, 5)}>
      <div class="vd-msg-author">
        <span class="vd-avatar" class:is-live={live}>{@html mark(20)}</span>
        <span class="vd-author-name">设计同桌</span>
        {#if model}<span class="vd-author-model" title={model}>{model}</span>{/if}
      </div>
      <div class="vd-msg-assistant-text">
        {#if steps.length && !reply.done}
          <DoubaoExecution {steps} current={reply.current} done={reply.done} expanded={!!executionOpen[executionKey]}
            toggle={() => executionOpen[executionKey] = !executionOpen[executionKey]} {chatId} {token} {openNode} />
        {/if}
        {#each permissions as message (message.id)}
          <DoubaoPermission {message} selection={origin} expired={reply.done || chatState === 'cancelling'}
            available={synchronized && interactionTurnActive && !stopping && !sendingPermission}
            choose={permission} {permissionOptionLabel} />
        {/each}
        {#each questions as question (question.id)}
          <DoubaoQuestion {question} {answers} requestId={reply.requestId} expired={reply.done || chatState === 'cancelling'}
            available={synchronized && interactionTurnActive && !stopping} onanswer={answerQuestion} />
        {/each}
        {#if checking || live && !reply.body.length && !steps.length && !permissions.length && !questions.length}
          <div class="vd-thinking">正在处理…</div>
        {/if}
        {#if previous}
          <div class="previous"><DoubaoText text={interruptedText || previous.text} {openNode} currentFile={fileKey} /></div>
        {/if}
        {#snippet localFile(path: string, label: string, raw: string)}
          {@const file = inlineFiles.get(path)}
          {#if file}
            <DoubaoReplyFile {file} {label} {chatId} requestId={reply.requestId} {token} />
          {:else if inlineFiles.has(path)}
            {label}
          {:else}
            {raw}
          {/if}
        {/snippet}
        {#each reply.body as message (message.id)}
          <DoubaoText text={message.text} {openNode} currentFile={fileKey} rich
            {previewGeneratedImages} {localFile} />
        {/each}
        {#if reply.canvas?.needsReadback}
          <div class="attention" role="alert">{reply.uncertainWork ? reply.uncertainWork + '的结果暂时无法确认。'
            : reply.outcome.canvas === 'mixed' ? '其余画布改动暂时无法确认。' : '暂时无法确认画布是否已修改。'}</div>
        {/if}
        {#if replyLabel}
          <strong class:attention={reply.outcome.reply !== 'cancelled'}>{replyLabel}</strong>
          {#if rejected?.[reply.requestId]}
            <button type="button" class="vd-mini-btn" onclick={() => recoverDraft?.(reply.requestId)}>在新对话中编辑</button>
          {/if}
        {/if}
        {#each reply.notices as notice (notice.id)}
          <div class="attention"><DoubaoText text={notice.text} {openNode} /></div>
        {/each}
        {#if hasOutput}
          <div class="vd-results vd-media-list vd-scroll">
            {#if layers.length}
              <div class="vd-node-links" class:single={layers.length === 1}>
                {#each layers as item (item.fileKey + '/' + item.nodeId)}
                  <DoubaoNodeLink name={item.name} fileKey={item.fileKey} nodeId={item.nodeId} currentFile={fileKey} {openNode} />
                {/each}
              </div>
            {/if}
            {#each reply.images as asset (asset.id)}
              <DoubaoImage {asset} {chatId} {token} {fileKey} {toast} {sendNative} output={asset.source !== 'canvas'} />
            {/each}
            {#each reply.exports as file (file.id)}
              <DoubaoReplyFile {file} {chatId} requestId={reply.requestId} {token} exported />
            {/each}
            {#each files as file (file.id)}
              <DoubaoReplyFile {file} {chatId} requestId={reply.requestId} {token} />
            {/each}
            {#each unavailable as file (file.reference)}
              <div class="vd-msg-att-cell unavailable">
                <span class="vd-msg-att-name" title={file.name}>{file.name}</span>
                {#if retryFiles && fileIndexReady && !fileIndexFailed}
                  <button class="vd-mini-btn" type="button" onclick={retryFiles}>重新查找</button>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
        {#if failedIndex && retryFiles}
          <button type="button" class="vd-mini-btn" onclick={retryFiles}>重新加载文件</button>
        {/if}
        {#if steps.length && reply.done}
          <DoubaoExecution {steps} current={reply.current} done expanded={!!executionOpen[executionKey]}
            toggle={() => executionOpen[executionKey] = !executionOpen[executionKey]} {chatId} {token} {openNode} />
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
  .unavailable button { flex: none; }
</style>
