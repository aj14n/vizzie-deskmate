<script lang="ts">
  import { isActiveTaskState } from '../../bridge/doubao-operation-contract.js';
  import Button from './Button.svelte';
  import IconButton from './IconButton.svelte';

  let { drawer, closeDrawer, newChat, canOpen, canCreate, groups, activeId,
    renaming, titleInput, select, editTitle } = $props();

  const stateLabels: Record<string, string> = {
    connecting: '正在准备', running: '处理中', waiting_permission: '等待授权', waiting_input: '等你回答',
    cancelling: '正在停止', finishing: '处理中', failed: '处理失败', interrupted: '连接中断',
    cancelled: '已停止',
  };

  function historyTime(time: number) {
    const date = new Date(time);
    const pad = (value: number) => String(value).padStart(2,'0');
    const today = new Date().setHours(0,0,0,0);
    if (time >= today) return pad(date.getHours()) + ':' + pad(date.getMinutes());
    if (time >= today - 86400000) return '昨天';
    return pad(date.getMonth() + 1) + '-' + pad(date.getDate());
  }
</script>

{#if drawer}<button type="button" id="history-scrim" class="vd-drawer-scrim" aria-label="收起历史对话" tabindex="-1" onclick={closeDrawer}></button>{/if}
<aside id="history-drawer" class="vd-history-drawer" aria-label="历史对话" aria-hidden={!drawer} inert={!drawer}
  class:is-open={drawer} class:is-entering={drawer}>
  <div class="vd-drawer-head"><strong>历史对话</strong></div>
  <div class="vd-drawer-new-wrap">
    <Button id="drawer-new-chat" size="drawer" full icon="plus" disabled={!canCreate} onclick={newChat}>新对话</Button>
  </div>
  <div id="history-list" class="vd-drawer-list vd-scroll">
    {#each groups as group (group.label)}
      {#if group.label}<div class="vd-drawer-group-label">{group.label}</div>{/if}
      {#each group.items as chat (chat.local ?? chat.id)}
        <div class="vd-drawer-item" class:is-active={!chat.local && chat.id === activeId}>
          {#if drawer && renaming===chat.id}
            {@render titleInput(chat.id,chat.title)}
          {:else}
            {@const title = chat.title}
            <button type="button" class="vd-drawer-item-main" data-chat-id={chat.id} disabled={!canOpen} onclick={() => select(chat)}>
              <span class="vd-drawer-item-title" title={title}>{title}</span>
              {#if !chat.local}
                <span class="vd-drawer-item-meta">
                  {#if stateLabels[chat.state]}
                    {@const working = isActiveTaskState(chat.state) && !chat.state.startsWith('waiting_')}
                    <span class={working ? 'vd-work-ring' : 'vd-status-dot'}
                      class:is-waiting={chat.state.startsWith('waiting_')} class:is-error={['failed','interrupted'].includes(chat.state)}
                      class:is-stopped={chat.state==='cancelled'} role="img" title={stateLabels[chat.state]} aria-label={stateLabels[chat.state]}>
                      {#if working}
                        <svg width="12.6" height="12.6" viewBox="0 0 28 28" aria-hidden="true">
                          <circle cx="14" cy="14" r="11" pathLength="100" />
                        </svg>
                      {/if}
                    </span>
                  {/if}
                  {#if chat.state?.startsWith('waiting_')}<span>{stateLabels[chat.state]}</span>{/if}
                  <span>{historyTime(chat.updatedAt)}</span>
                </span>
              {/if}
            </button>
            {#if !chat.local}
              <IconButton compact class="vd-drawer-rename" label="重命名对话" icon="pencil" onclick={() => editTitle(chat.id)} />
            {/if}
          {/if}
        </div>
      {/each}
    {:else}
      <div class="vd-empty">暂无历史对话</div>
    {/each}
  </div>
</aside>
