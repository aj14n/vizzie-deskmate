<script lang="ts">
  import { featuredSkills, isSkillFavorited } from '../v7-catalog.js';
  import { icon } from '../v7-icons.js';
  import DoubaoSkillRow from './DoubaoSkillRow.svelte';

  let { canvas = $bindable(), skills, skill, selectedKey = '', accountScope = '', favorites, favorite, choose, preview, expand, visible,
    showSkills, suggest, disabled } = $props();
  const featured = $derived(featuredSkills(skills, favorites, accountScope));
  const examples = [
    ['inspect', '帮我重新整理图层结构'],
    ['buttons', '帮我创建一组不同状态的按钮'],
    ['layers', '帮我整理当前画布的图层命名'],
  ];
</script>

<div class="vd-welcome" class:vd-hidden={!visible}>
  <div class="vd-welcome-hero">
    <div class="flight"><canvas width="800" height="288" aria-hidden="true" bind:this={canvas}></canvas></div>
    <h2>今天想做什么设计？</h2>
    {#if featured.length}
      <p>选择下方技能，或在输入框输入 <kbd>/</kbd></p>
    {:else}
      <p>直接告诉我你的想法</p>
    {/if}
  </div>
  <div>
    <div class="vd-welcome-sec-head">
      <span>快速开始</span>
      {#if showSkills}
        <button type="button" id="welcome-more-skills" class="vd-welcome-link" onclick={expand}>全部技能 <span aria-hidden="true">→</span></button>
      {/if}
    </div>
    <div class="vd-welcome-cards">
      {#each featured as item (item.key)}
        <DoubaoSkillRow {item} selected={selectedKey ? selectedKey === item.key : item.name === skill} liked={isSkillFavorited(item, favorites, accountScope)} {choose} {favorite} {preview} />
      {:else}
        {#each examples as [symbol, text]}
          <button type="button" class="vd-welcome-card vd-example" {disabled} onclick={() => suggest(text)}>
            <span class="vd-example-icon" aria-hidden="true">{@html icon(symbol, 16)}</span>
            {text}
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M13 3v5a2 2 0 0 1-2 2H3m4-4-4 4 4 4"/>
            </svg>
          </button>
        {/each}
      {/each}
    </div>
  </div>
</div>
