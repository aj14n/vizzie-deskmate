<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { validateElicitationAnswer } from '../../bridge/doubao-elicitation.js';
  import DoubaoInteractionCard from './DoubaoInteractionCard.svelte';
  import { icon } from '../v7-icons.js';

  type Action = 'accept' | 'decline' | 'cancel';
  type Option = { value: string; title: string; description?: string };
  type Field = {
    key: string; title: string; description?: string; required: boolean; minLength: number; maxLength: number;
    default?: string; options?: Option[]; custom?: Field;
  };
  type Question = {
    id: string; canSkip?: boolean; message?: string; fields: Field[];
    resolution?: { action: Action; answers?: string[] };
  };

  let { question, available, expired, onanswer }: {
    question: Question; available: boolean; expired: boolean;
    onanswer: (id: string, action: Action, content?: Record<string, string>) => Promise<void>;
  } = $props();

  // The parent keys this component by request ID. Do not overwrite edits on streamed updates.
  let values = $state<Record<string, string>>(untrack(() => Object.fromEntries(
    question.fields.filter(field => field.default !== undefined).map(field => [field.key, field.default!])
  )));
  let customFields = $state<Record<string, boolean>>({});
  let submitting = $state<Action>();
  let error = $state('');
  const resolution = $derived(question.resolution);
  const result = $derived(resolution?.action === 'accept' ? '已提交回答'
    : resolution?.action === 'decline' ? '已跳过' : resolution || expired ? '已失效' : '');
  const closed = $derived(!!resolution || expired);
  const disabled = $derived(!available || !!submitting);
  const heading = $derived(question.fields[0].title);
  const defaultCustomLabel = /^自定义描述[.…\s]*$/;
  const introduction = $derived(question.message && !/^input requested[.!]?$/i.test(question.message)
    && question.message !== heading ? question.message : '');
  const canSubmit = $derived.by(() => {
    try { return !!validateElicitationAnswer(question, { ...values }); }
    catch { return false; }
  });

  function select(field: Field, value: string) {
    customFields[field.key] = false;
    if (field.custom) delete values[field.custom.key];
    values[field.key] = value;
  }

  async function selectCustom(field: Field) {
    customFields[field.key] = true;
    delete values[field.key];
    await tick();
    document.getElementById(question.id + '-' + field.custom?.key)?.focus();
  }

  function write(key: string, value: string) {
    if (value.trim()) values[key] = value;
    else delete values[key];
  }

  async function respond(action: Action) {
    if (closed || disabled || action === 'accept' && !canSubmit) return;
    error = '';
    submitting = action;
    try {
      await onanswer(question.id, action, action === 'accept' ? { ...values } : undefined);
    } catch (cause) {
      submitting = undefined;
      error = cause instanceof Error ? cause.message : '回答未发送，请重试。';
    }
  }
</script>

<form onsubmit={event => { event.preventDefault(); void respond('accept'); }}>
  <DoubaoInteractionCard {result}>
    {#snippet headerAction()}
      <button class="vd-icon-btn is-small dismiss" type="button" title="关闭提问" aria-label="关闭提问"
        {disabled} onclick={() => respond('cancel')}>{@html icon('close', 14)}</button>
    {/snippet}
    {#snippet children()}
      {#if introduction}<span class="vd-interact-detail">{introduction}</span>{/if}
      {#if closed}
        <span>{heading}</span>
        {#if resolution?.action === 'accept' && resolution.answers?.length}
          <strong>{resolution.answers.join(' · ')}</strong>
        {/if}
      {:else}
        {#each question.fields as field (field.key)}
          <fieldset {disabled}>
            <legend>{field.title}</legend>
            {#if field.description}<span class="vd-interact-detail">{field.description}</span>{/if}
            {#if field.options}
              <div class="vd-interact-options">
                {#each field.options as option (option.value)}
                  {@const chosen = !customFields[field.key] && values[field.key] === option.value}
                  <label class="vd-interact-opt" class:is-chosen={chosen}>
                    <input type="radio" name={question.id + '-' + field.key} value={option.value}
                      checked={chosen} onchange={() => select(field, option.value)} />
                    <span class="vd-radio" aria-hidden="true"></span>
                    <span>{option.title}{#if option.description}<small>{option.description}</small>{/if}</span>
                  </label>
                {/each}
                {#if field.custom}
                  {@const custom = field.custom}
                  <label class="vd-interact-opt" class:is-chosen={customFields[field.key]}>
                    <input type="radio" name={question.id + '-' + field.key}
                      checked={!!customFields[field.key]} onchange={() => selectCustom(field)} />
                    <span class="vd-radio" aria-hidden="true"></span>
                    <span>{defaultCustomLabel.test(custom.title) ? '自己填写' : custom.title}</span>
                  </label>
                  {#if customFields[field.key]}
                    <textarea id={question.id + '-' + custom.key} aria-label={custom.title}
                      placeholder="输入你的答案" rows="2" maxlength={custom.maxLength}
                      value={values[custom.key] || ''} oninput={event => write(custom.key, event.currentTarget.value)}></textarea>
                  {/if}
                {/if}
              </div>
            {:else}
              <textarea aria-label={field.title} placeholder="输入你的答案" rows="2" maxlength={field.maxLength}
                value={values[field.key] || ''} oninput={event => write(field.key, event.currentTarget.value)}></textarea>
            {/if}
          </fieldset>
        {/each}
        {#if error}<span class="vd-copy-error" role="alert">{error}</span>{/if}
      {/if}
    {/snippet}
    {#snippet actions()}
      {#if question.canSkip !== false}
        <button class="vd-action" type="button" {disabled} onclick={() => respond('decline')}>跳过</button>
      {/if}
      <button class="vd-action is-primary" type="submit" disabled={disabled || !canSubmit}>
        {submitting ? '正在提交' : '提交回答'}
      </button>
    {/snippet}
  </DoubaoInteractionCard>
</form>

<style>
  .dismiss { position: absolute; right: 28px; opacity: 0; }
  .dismiss:hover, .dismiss:focus-visible { opacity: 1; }
  fieldset { margin: 0; min-width: 0; padding: 0; border: 0; }
  legend { padding: 0; }
  .vd-interact-options { margin-top: 10px; }
  .vd-interact-opt { position: relative; cursor: pointer; }
  .vd-interact-opt:has(input:focus-visible) { outline: 2px solid var(--vd-signal); outline-offset: 1px; }
  input { position: absolute; width: 1px; height: 1px; opacity: 0; }
  small { display: block; font-size: 11px; color: var(--vd-muted); }
  textarea {
    display: block; width: 100%; min-width: 0; max-width: 100%; resize: vertical;
    margin-top: 6px; padding: 8px 10px; border: 1px solid var(--vd-line-strong);
    border-radius: 8px; background: var(--vd-raised); color: var(--vd-ink); font: inherit;
  }
</style>
