<script lang="ts">
  import { tick } from 'svelte';
  import { icon } from '../v7-icons.js';
  import DoubaoSkillRow from './DoubaoSkillRow.svelte';

  let { skills, selectedKey = '', favoriteKeys, favorite, choose, query, compact = false, filter = 'all', otherExpanded = $bindable(false) } = $props();
  let list: HTMLElement, index = $state(0), searchExpanded = $state(true);
  const hasTiers = $derived(skills.some(s => s.tier !== 'other'));
  const search = $derived(query.trim().replace(/^\//, '').toLowerCase());
  const collapsible = $derived(hasTiers && filter === 'all');
  const expanded = $derived(!collapsible || (search ? searchExpanded : otherExpanded));
  const groups = $derived.by(() => {
    const liked = [], design = [], other = [];
    for (const skill of skills) {
      if (filter === 'other' && skill.tier !== 'other') continue;
      if (search && ![skill.displayName, skill.name, skill.description, skill.author.split('@')[0], skill.sourceLabel]
        .join(' ').toLowerCase().includes(search)) continue;
      if (favoriteKeys.has(skill.key)) liked.push(skill);
      else if (filter !== 'liked') (skill.tier === 'other' ? other : design).push(skill);
    }
    return [
      { key:'liked', label:'常用收藏', glyph:'heart-fill', items:liked },
      { key:'design', label:'设计技能', glyph:'skill', items:design },
      { key:'other', label:'其他技能', glyph:'chev-right', items:other }
    ].filter(group => group.items.length);
  });
  const rows = $derived(groups.flatMap(group => group.key === 'other' && !expanded ? [] : group.items));
  const highlighted = $derived(rows[Math.min(index, rows.length - 1)]);

  $effect(() => {
    query; filter;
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
      choose(highlighted);
      return;
    }
    index = (index + (e.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length;
    await tick();
    list.querySelector('.is-highlighted')?.scrollIntoView({block:'nearest'});
  }
</script>

<div bind:this={list} id={compact ? 'popover-list' : 'page-list'} class="vd-scroll"
  class:vd-popover-list={compact} class:vd-skills-list={!compact}>
  {#each groups as group (group.key)}
    {@const toggle = group.key === 'other' && collapsible}
    <section class={toggle ? 'vd-other-wrap' : 'vd-sec-block'} data-group={group.key}>
      {#if toggle}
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
      {#if !toggle || expanded}
        <div>
          {#each group.items as item (item.key)}
            <DoubaoSkillRow {item} {compact} {choose} {favorite} selected={selectedKey === item.key} liked={group.key === 'liked'}
              highlighted={compact && item === highlighted} />
          {/each}
        </div>
      {/if}
    </section>
  {:else}
    <div class="vd-empty">没有匹配的技能</div>
  {/each}
</div>
