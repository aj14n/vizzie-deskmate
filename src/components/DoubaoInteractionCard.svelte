<script lang="ts">
  import type { Snippet } from 'svelte';
  import { icon } from '../v7-icons.js';

  let { permission = false, result = '', children, actions, headerAction }: {
    permission?: boolean;
    result?: string;
    children: Snippet;
    actions?: Snippet;
    headerAction?: Snippet;
  } = $props();
  const title = $derived(result || (permission ? '等待授权' : '等待回答'));
</script>

<article class="vd-interact-card" class:is-permission={permission} aria-label={title}>
  <header class="vd-interact-head">
    <div class="vd-interact-source">
      <span class="vd-interact-icon">{@html icon(permission ? 'shield' : 'question')}</span>
      <strong class="vd-interact-state" class:is-done={!!result} class:is-live={!result} aria-live="polite">{title}</strong>
    </div>
    {#if !result}
      {@render headerAction?.()}
      <span class="vd-status-dot is-waiting" aria-hidden="true"></span>
    {/if}
  </header>
  <div class="vd-interact-body">
    {@render children()}
  </div>
  {#if !result && actions}
    <footer class="vd-interact-foot">{@render actions()}</footer>
  {/if}
</article>

<style>
  article { min-width: 0; overflow-wrap: anywhere; }
  footer { flex-wrap: wrap; }
</style>
