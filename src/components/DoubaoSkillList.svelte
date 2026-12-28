<script lang="ts">
  import { tick } from 'svelte';
  import GroupHeading from './GroupHeading.svelte';
  import DoubaoSkillRow from './DoubaoSkillRow.svelte';

  let { skills, selectedKey = '', favoriteKeys, favorite, choose, query, compact = false, expanded = $bindable({}) } = $props();
  let list: HTMLElement, index = $state(0), searchExpanded = $state<Record<string, boolean>>({});
  const hasTiers = $derived(skills.some(s => s.tier !== 'other'));
  const search = $derived(query.trim().replace(/^\//, '').toLowerCase());
  const groups = $derived.by(() => {
    const liked = [], design = [], other = [];
    for (const skill of skills) {
      if (search && ![skill.displayName, skill.name, skill.description, skill.author.split('@')[0], skill.sourceLabel]
        .join(' ').toLowerCase().includes(search)) continue;
      if (favoriteKeys.has(skill.key)) liked.push(skill);
      else (skill.tier === 'other' ? other : design).push(skill);
    }
    return [
      { key:'liked', label:'常用收藏', items:liked },
      { key:'design', label:'设计技能', items:design },
      { key:'other', label:'其他技能', items:other }
    ].filter(group => group.items.length).map(group => ({
      ...group,
      open: search ? searchExpanded[group.key] ?? true : expanded[group.key] ?? (group.key !== 'other' || !hasTiers),
    }));
  });
  const rows = $derived(groups.flatMap(group => group.open ? group.items : []));
  const highlighted = $derived(rows[Math.min(index, rows.length - 1)]);

  $effect(() => {
    query;
    searchExpanded = {};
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
    <section class="vd-sec-block" data-group={group.key}>
      <GroupHeading label={group.label} count={group.items.length} expanded={group.open} onclick={() => {
        if (search) searchExpanded[group.key] = !group.open;
        else expanded[group.key] = !group.open;
        index = 0;
      }} />
      {#if group.open}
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
