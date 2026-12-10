<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import { readUpdateInteractions } from '../doubao-update-interactions.js';
  import DoubaoQuestion from './DoubaoQuestion.svelte';

  let { api, permissionCard }: {
    api: (route: string, body?: any, signal?: AbortSignal) => Promise<any>;
    permissionCard: Snippet<[any, boolean, (id: string, option: string) => void]>;
  } = $props();

  let tasks = $state<any[]>([]), responding = $state(false), error = $state('');
  let active = false, request: AbortController | undefined;

  async function refresh() {
    if (!active || request || responding) return;
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const result = await readUpdateInteractions(api, tasks, controller.signal);
      if (active && !controller.signal.aborted) tasks = result;
    } catch {
      // A restarting bridge is expected to drop reads. Expired decisions are refused by the bridge.
    } finally { clearTimeout(timeout); request = undefined; }
  }

  async function respond(chat: string, kind: 'permission' | 'answer', body: any) {
    if (responding || !active) throw Error('请等待当前操作完成。');
    responding = true;
    error = '';
    request?.abort();
    try {
      await api('/chats/' + encodeURIComponent(chat) + '/' + kind, body, AbortSignal.timeout(5000));
      if (active) tasks = tasks.filter(task => task.id !== chat);
    } catch (cause) {
      if (active) error = cause instanceof Error ? cause.message : '未能提交，请重试。';
      throw cause;
    } finally {
      responding = false;
      void refresh();
    }
  }

  onMount(() => {
    active = true;
    void refresh();
    const timer = setInterval(refresh, 3000);
    return () => { active = false; request?.abort(); clearInterval(timer); };
  });
</script>

{#each tasks as task (task.id)}
  <section class="waiting-task" aria-label={task.title}>
    <h2>{task.title || '等待处理的任务'}</h2>
    {#each task.permissions as decision (decision.id)}
      {@render permissionCard(decision, !responding, (id, optionId) => {
        void respond(task.id, 'permission', { id, optionId }).catch(() => {});
      })}
    {/each}
    {#each task.questions as question (question.id)}
      <DoubaoQuestion {question} expired={false} available={!responding}
        onanswer={(id, action, content) => respond(task.id, 'answer', { id, action, content })} />
    {/each}
  </section>
{/each}
{#if error}<p role="status">{error}</p>{/if}

<style>
  .waiting-task { display:grid; gap:8px; margin-top:10px; }
  h2 { margin:0; color:var(--ink); font-size:13px; }
  p { color:var(--muted); font-size:12px; }
</style>
