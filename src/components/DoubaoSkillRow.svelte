<script lang="ts">
  import { icon } from '../v7-icons.js';
  import { pixel } from '../v7-motion.js';

  let { item, selected, liked, choose, favorite, compact = true, highlighted = false, preview, index = -1 } = $props();
  let failedIcon = $state('');
  const author = $derived(item.author.split('@')[0].trim());
</script>

<div class="vd-skill-row" class:vd-welcome-card={!!preview} class:is-selected={selected}
  class:is-highlighted={highlighted} data-row-idx={index}>
  <button type="button" class="vd-skill-main" data-welcome-skill={preview ? item.key : undefined}
    data-select={preview ? undefined : item.key} disabled={!item.ready} title={item.ready ? undefined : item.reason || '技能暂不可用'}
    onpointerenter={preview} onpointerleave={preview}
    onfocus={preview} onblur={preview} onclick={() => choose(item)}>
    {#if item.icon && item.icon !== failedIcon}
      <img class="stamp" alt="" src={item.icon} onerror={() => failedIcon = item.icon} />
    {:else}
      <span class="stamp" aria-hidden="true">{@html pixel(item)}</span>
    {/if}
    <span class="vd-skill-text">
      <span class="vd-skill-top">
        <span class="vd-skill-name" title={item.displayName}>{item.displayName}</span>
        {#if item.scope === 'plugin' && item.tier === 'curated'}
          <span class="pill-curated">精选</span>
        {:else if item.scope === 'plugin' && author}
          <span class="vd-skill-author-tag" title={'贡献者：' + author}>{author}</span>
        {:else if item.scope !== 'plugin' && item.sourceLabel}
          <span class="pill-other">{item.sourceLabel}</span>
        {/if}
        {#if item.visibility === 'hidden'}<span class="pill-other">内部</span>{/if}
        {#if !item.ready}<span class="pill-other">不可用</span>{/if}
      </span>
      <span title={item.description} class="vd-skill-desc" class:is-compact={compact}>{item.description}</span>
      {#if !compact}<span class="vd-skill-slug" title={'/' + item.name}>/{item.name}</span>{/if}
    </span>
  </button>
  <button type="button" class="vd-like-btn" class:is-liked={liked} data-like={item.key} title={liked ? '取消收藏' : '收藏并置顶'}
    aria-pressed={liked} aria-label={'收藏「' + item.displayName + '」'} onclick={favorite}>
    {@html icon(liked ? 'heart-fill' : 'heart')}
  </button>
</div>
