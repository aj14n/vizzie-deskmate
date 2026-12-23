<script lang="ts">
  import { onMount } from 'svelte';
  import { readUpdateInteractions, stopUpdateTask } from '../doubao-update-interactions.js';
  import DoubaoPermission from './DoubaoPermission.svelte';
  import DoubaoQuestion from './DoubaoQuestion.svelte';

  let { api, showActive = false, onIssue }: {
    showActive?: boolean;
    api: (route: string, body?: any, signal?: AbortSignal) => Promise<any>;
    onIssue?: (cause: any) => void;
  } = $props();

  let tasks = $state<any[]>([]), responding = $state(false), error = $state('');
  let active = false, request: AbortController | undefined;
  const lifetime = new AbortController();

  async function refresh() {
    if (!active || request || responding) return;
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const result = await readUpdateInteractions(api, tasks, controller.signal, showActive);
      if (active && !controller.signal.aborted) tasks = result;
    } catch (cause: any) {
      if (active && (cause?.issue === 'account_changed' || cause?.status === 401)) {
        tasks = [];
        onIssue?.(cause);
      }
      // A restarting bridge is expected to drop reads. Expired decisions are refused by the bridge.
    } finally { clearTimeout(timeout); request = undefined; }
  }

  async function respond(task: {id:string;seq:number}, kind: 'permission' | 'answer' | 'cancel', body?: any) {
    if (responding || !active) throw Error('请等待当前操作完成。');
    responding = true;
    error = '';
    request?.abort();
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]);
      if (kind === 'cancel') await stopUpdateTask(api, task, signal);
      else await api('/chats/' + encodeURIComponent(task.id) + '/' + kind, body, signal);
      if (active) tasks = tasks.filter(row => row.id !== task.id);
    } catch (cause: any) {
      if (active) {
        if (cause?.issue === 'account_changed' || cause?.status === 401) {
          tasks = [];
          onIssue?.(cause);
        } else error = cause instanceof Error ? cause.message : '未能提交，请重试。';
      }
      throw cause;
    } finally {
      responding = false;
      if (active) void refresh();
    }
  }

  onMount(() => {
    active = true;
    void refresh();
    const timer = setInterval(refresh, 3000);
    return () => { active = false; lifetime.abort(); request?.abort(); clearInterval(timer); };
  });
</script>

{#each tasks as task (task.id)}
  <section class="waiting-task" aria-label={task.title}>
    <div class="task-title">
      <h2>{task.title || '进行中的任务'}</h2>
      {#if showActive && Number.isSafeInteger(task.seq)}
        <button type="button" class="vd-action is-compact is-quiet" disabled={responding}
          onclick={() => void respond(task, 'cancel').catch(() => {})}>停止任务</button>
      {/if}
    </div>
    {#each task.permissions as decision (decision.id)}
      <DoubaoPermission message={decision} available={!responding}
        choose={(id, optionId) => void respond(task, 'permission', { id, optionId }).catch(() => {})} />
    {/each}
    {#each task.questions as question (question.id)}
      <DoubaoQuestion {question} expired={false} available={!responding}
        onanswer={(id, action, content) => respond(task, 'answer', { id, action, content })} />
    {/each}
  </section>
{/each}
{#if error}<p role="status">{error}</p>{/if}

<style>
  .waiting-task { display:grid; gap:8px; margin-top:10px; }
  .task-title { display:flex; align-items:center; justify-content:space-between; gap:8px; }
  .task-title button { flex:none; }
  h2 { margin:0; color:var(--ink); font-size:13px; }
  p { color:var(--muted); font-size:12px; }
</style>
