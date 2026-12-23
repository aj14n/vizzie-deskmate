<script lang="ts">
  import { tick } from 'svelte';
  import { icon } from '../v7-icons.js';
  import { isSkillFavorited } from '../v7-catalog.js';
  import DoubaoSkillRow from './DoubaoSkillRow.svelte';

  let { skills, skill, selectedKey = '', accountScope = '', hasTeamConfig = false, favorites, favorite, choose, query, compact = false, tier = 'all', notice = '', otherExpanded = $bindable(false) } = $props();
  let list: HTMLElement, index = $state(0), searchExpanded = $state(true);
  const hasTeamInCatalog = $derived(skills.some(s => s.scope === 'plugin'));
  const expanded = $derived(search ? searchExpanded : (!hasTeamInCatalog || otherExpanded));
  const search = $derived(query.trim().replace(/^\//, '').toLowerCase());
  const matches = $derived(skills.filter(s => {
    if (!search && s.visibility === 'hidden' && !isSkillFavorited(s, favorites, accountScope)) return false;
    if (tier !== 'all' && (s.scope !== 'plugin' || s.tier !== tier)) return false;
    const author = s.tier === 'curated' ? '' : s.author.split('@')[0];
    return [s.displayName,s.name,s.description,author,s.sourceLabel].join(' ').toLowerCase().includes(search);
  }));
  const liked = $derived(matches.filter(s => isSkillFavorited(s, favorites, accountScope)));
  const rest = $derived(matches.filter(s => !isSkillFavorited(s, favorites, accountScope)));
  const team = $derived(rest.filter(s => s.scope === 'plugin')
    .sort((a,b) => Number(b.tier === 'curated') - Number(a.tier === 'curated') || a.order - b.order));
  const other = $derived(rest.filter(s => s.scope !== 'plugin'));
  const rows = $derived([...liked, ...team, ...(expanded ? other : [])]);
  const groups = $derived([
    { key:'liked', label:'常用收藏', glyph:'heart-fill', items:liked, offset:0, show:liked.length },
    { key:'team', label:'团队设计技能', glyph:'skill', items:team, offset:liked.length, show:team.length || (hasTeamConfig && !notice && !search && tier === 'all') },
    { key:'other', label:'豆包其他技能', glyph:'chev-right', items:other, offset:liked.length+team.length, show:other.length }
  ].filter(g => g.show));

  $effect(() => {
    query; tier;
    searchExpanded = true;
    index = 0;
    list.scrollTop = 0;
  });

  export async function keydown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229 || !['ArrowUp', 'ArrowDown','Enter','Tab'].includes(e.key)) return;
    if (e.shiftKey && e.key === 'Tab') return;
    if (!rows.length) { if (e.key === 'Enter') e.preventDefault(); return; }
    e.preventDefault();
    if (e.key === 'Enter' || e.key === 'Tab') {
      const item = rows[Math.min(index, rows.length - 1)];
      if (item.ready) choose(item);
      return;
    }
    index = (index + (e.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length;
    await tick();
    list.querySelector('.is-highlighted')?.scrollIntoView({block:'nearest'});
  }
</script>

<div bind:this={list} id={compact ? 'popover-list' : 'page-list'} class="vd-scroll"
  class:vd-popover-list={compact} class:vd-skills-list={!compact}>
  {#if notice}<p class="vd-empty is-inline">{notice}</p>{/if}
  {#each groups as group (group.key)}
    {@const collapsible = group.key === 'other' && hasTeamInCatalog}
    <section class={collapsible ? 'vd-other-wrap' : 'vd-sec-block'} data-group={group.key}>
      {#if collapsible}
        <button type="button" data-toggle-other="1" aria-expanded={expanded} class="vd-collapse-btn" onclick={() => { if (search) searchExpanded = !searchExpanded; else otherExpanded = !otherExpanded; }}>
          <span class="vd-sec-title">{@html icon(group.glyph)}{group.label}</span>
          <span class="vd-count-chip">{group.items.length}</span>
        </button>
      {:else}
        <div class="vd-sec-head">
          <span class="vd-sec-title">{@html icon(group.glyph)}{group.label}</span>
          <span class="vd-sec-count">{group.items.length}</span>
        </div>
      {/if}
      {#if !group.items.length}
        <p class="vd-empty is-inline">{skills.some(s => s.scope === 'plugin' && isSkillFavorited(s, favorites, accountScope)) ? '此分类的技能都在「常用收藏」中' : '暂无团队技能'}</p>
      {:else if !collapsible || expanded}
        <div>
          {#each group.items as item, i (item.key)}
            <DoubaoSkillRow {item} {compact} {choose} {favorite} selected={selectedKey ? selectedKey === item.key : skill === item.name} liked={group.key === 'liked'}
              index={i+group.offset} highlighted={compact && i+group.offset === Math.min(index, rows.length-1)} />
          {/each}
        </div>
      {/if}
    </section>
  {:else}
    {#if !notice || skills.length}<div class="vd-empty">没有找到匹配的技能，试试换个关键词</div>{/if}
  {/each}
</div>
