<script lang="ts">
  import DoubaoSkillRow from './DoubaoSkillRow.svelte';

  let { canvas = $bindable(), skills, skill, favorites, favorite, choose, preview, expand, visible, notice, refresh, pending } = $props();
  const featured = $derived(skills.filter(s => s.scope === 'plugin' && s.visibility !== 'hidden')
    .sort((a, b) => Number(b.visibility === 'featured') - Number(a.visibility === 'featured') || a.order - b.order)
    .slice(0, 4));
</script>

<div class="vd-welcome" class:vd-hidden={!visible}>
  <div class="vd-welcome-hero">
    <div class="flight"><canvas width="800" height="288" aria-hidden="true" bind:this={canvas}></canvas></div>
    <h2>今天想做什么设计？</h2>
    <p>选择下方技能，或在输入框输入 <kbd>/</kbd></p>
  </div>
  <div>
    <div class="vd-welcome-sec-head">
      <span style="font-weight:500">团队设计技能</span>
      <button type="button" id="welcome-more-skills" class="vd-welcome-link" onclick={expand}>查看全部 <span aria-hidden="true">→</span></button>
    </div>
    <div class="vd-welcome-cards">
      {#each featured as item (item.name)}
        <DoubaoSkillRow {item} selected={item.name === skill} liked={favorites.includes(item.name)} {choose} {favorite} {preview} />
      {:else}
        {#if notice}
          <div class="vd-welcome-recovery">
            <span>{notice}</span>
            <button type="button" disabled={pending} onclick={refresh}>{pending ? '刷新中…' : '刷新技能'}</button>
          </div>
        {:else}
          <p class="vd-empty is-inline">暂无团队技能</p>
        {/if}
      {/each}
    </div>
  </div>
</div>
