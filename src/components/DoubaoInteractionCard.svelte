<script lang="ts">
  import type { Snippet } from 'svelte';
  import Icon from './Icon.svelte';

  let { permission = false, labelledBy, describedBy, headerAction, children, actions }: {
    permission?: boolean;
    labelledBy?: string;
    describedBy?: string;
    headerAction?: Snippet;
    children: Snippet;
    actions: Snippet;
  } = $props();
</script>

<article class="interaction-card" class:permission aria-label={permission ? undefined : '豆包提问'}
  aria-labelledby={labelledBy} aria-describedby={describedBy}>
  <header>
    <div class="source">
      <span class="source-icon"><Icon name={permission ? 'settings' : 'chat'} size={16} /></span>
      <div><strong>豆包</strong><span>{permission ? '等待授权' : '等你回答'}</span></div>
    </div>
    {@render headerAction?.()}
  </header>
  <div class="content">
    {@render children()}
  </div>
  <footer>
    {@render actions()}
  </footer>
</article>

<style>
  .interaction-card {
    --card-tone: var(--accent);
    --card-wash: var(--accent-wash);
    --card-line: color-mix(in srgb, var(--card-tone) 47%, var(--line));
    --card-tint: color-mix(in srgb, var(--card-wash) 67%, var(--surface));
    min-width: 0;
    overflow: hidden;
    border: 1px solid var(--card-line);
    border-radius: 15px;
    background: var(--surface);
    box-shadow: 0 2px 2px color-mix(in srgb, var(--ink) 4%, transparent),
      0 8px 22px color-mix(in srgb, var(--card-tone) 9%, transparent);
  }
  .permission {
    --card-tone: var(--warning);
    --card-wash: var(--warning-wash);
    --card-line: var(--warning-line);
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 56px;
    padding: 9px 13px 9px 15px;
    border-bottom: 1px solid color-mix(in srgb, var(--card-tone) 16%, var(--line));
    background: var(--card-tint);
  }
  .source { display: flex; align-items: center; gap: 10px; }
  .source div { display: grid; gap: 2px; }
  .source strong { font-size: 12px; font-weight: 690; }
  .source div span { color: var(--card-tone); font-size: 11px; font-weight: 650; }
  .source-icon {
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    border: 1px solid var(--card-line);
    border-radius: 11px;
    background: var(--surface);
    color: var(--card-tone);
  }
  .content { display: grid; gap: 15px; padding: 16px; }
  footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 7px;
    padding: 9px 12px;
    border-top: 1px solid var(--line);
    background: var(--paper);
  }
  footer :global(button) {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    max-width: 100%;
    min-height: 34px;
    padding: 5px 10px;
    color: var(--muted);
    font-size: 12px;
    font-weight: 650;
    overflow-wrap: anywhere;
  }
  .permission footer :global(button:not(.card-primary)) { border-color: var(--line); color: var(--ink); }
  footer :global(button:hover:not(:disabled)) { background: var(--hover); color: var(--ink); }
  footer :global(button:disabled) { opacity: .62; }
  footer :global(button.card-primary) { border-radius: 7px; background: var(--action); color: var(--action-ink); }
  footer :global(button.card-primary:hover:not(:disabled)) { background: var(--action-hover); color: var(--action-ink); }
  footer :global(button.card-primary:disabled) { background: var(--hover); color: var(--muted); opacity: 1; }
</style>
