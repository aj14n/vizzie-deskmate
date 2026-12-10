<script lang="ts">
  import { tick } from 'svelte';
  import { validateElicitationAnswer } from '../../bridge/doubao-elicitation.js';
  import DoubaoInteractionCard from './DoubaoInteractionCard.svelte';
  import Icon from './Icon.svelte';

  type Action = 'accept' | 'decline' | 'cancel';
  type Option = { value: string; title: string; description?: string };
  type Field = {
    key: string; title: string; description?: string; required: boolean; minLength: number; maxLength: number;
    options?: Option[]; custom?: Field;
  };
  type Question = {
    id: string; message?: string; fields: Field[];
    resolution?: { action: Action; answers?: string[] };
  };

  let { question, available, expired, onanswer }: {
    question: Question; available: boolean; expired: boolean;
    onanswer: (id: string, action: Action, content?: Record<string, string>) => Promise<void>;
  } = $props();

  let values = $state<Record<string, string>>({});
  let customFields = $state<Record<string, boolean>>({});
  let submitting = $state<Action>();
  let error = $state('');
  const resolution = $derived(question.resolution);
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

{#if closed}
  <article class="receipt" aria-label="提问记录">
    <span class="receipt-icon" class:accepted={resolution?.action === 'accept'}>
      <Icon name={resolution?.action === 'accept' ? 'tick' : 'chat'} size={14} />
    </span>
    <div>
      <div class="receipt-title">
        <strong>{heading}</strong>
        <span>{resolution?.action === 'accept' ? '已回答' : resolution?.action === 'decline' ? '已跳过' : '已失效'}</span>
      </div>
      {#if resolution?.answers?.length}<p>{resolution.answers.join(' · ')}</p>{/if}
    </div>
  </article>
{:else}
  <form onsubmit={event => { event.preventDefault(); void respond('accept'); }}>
    <DoubaoInteractionCard>
      {#snippet headerAction()}
        <button class="dismiss" type="button" title="关闭提问" aria-label="关闭提问"
          {disabled} onclick={() => respond('cancel')}><Icon name="close" size={14} /></button>
      {/snippet}
      {#snippet children()}
        {#if introduction}<p class="introduction">{introduction}</p>{/if}
        {#each question.fields as field (field.key)}
          <fieldset {disabled}>
            <legend>{field.title}</legend>
            {#if field.description}<p class="field-description">{field.description}</p>{/if}
            {#if field.options}
              <div class="choices">
                {#each field.options as option (option.value)}
                  <label class="choice" class:selected={!customFields[field.key] && values[field.key] === option.value}>
                    <input type="radio" name={question.id + '-' + field.key} value={option.value}
                      checked={!customFields[field.key] && values[field.key] === option.value} onchange={() => select(field, option.value)} />
                    <span class="indicator" aria-hidden="true"></span>
                    <span class="option">
                      <strong>{option.title}</strong>
                      {#if option.description}<span>{option.description}</span>{/if}
                    </span>
                  </label>
                {/each}
                {#if field.custom}
                  {@const custom = field.custom}
                  <label class="choice custom" class:selected={customFields[field.key]}>
                    <input type="radio" name={question.id + '-' + field.key}
                      checked={!!customFields[field.key]} onchange={() => selectCustom(field)} />
                    <span class="indicator" aria-hidden="true"></span>
                    <span class="option"><strong>{defaultCustomLabel.test(custom.title) ? '自己填写' : custom.title}</strong></span>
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
        {#if error}<p class="answer-error" role="alert">{error}</p>{/if}
      {/snippet}
      {#snippet actions()}
        <button type="button" {disabled} onclick={() => respond('decline')}>跳过</button>
        <button class="card-primary" type="submit" disabled={disabled || !canSubmit}>
          {submitting ? '正在提交' : '提交并继续'}
          <Icon name={submitting ? 'spinner' : 'arrow-right'} size={14} />
        </button>
      {/snippet}
    </DoubaoInteractionCard>
  </form>
{/if}

<style>
  button.dismiss { display: grid; place-items: center; width: 30px; height: 30px; padding: 0; color: var(--muted); }
  button.dismiss:hover:not(:disabled) { background: var(--hover); color: var(--ink); }
  button.dismiss:disabled { opacity: .62; }
  .introduction, .field-description, .answer-error { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
  .field-description { margin: -2px 0 9px; }
  fieldset { margin: 0; min-width: 0; padding: 0; border: 0; }
  legend { display: block; padding: 0; margin: 0 0 11px; color: var(--ink); font-size: 16px; font-weight: 680; line-height: 1.43; overflow-wrap: anywhere; }
  .choices { display: grid; gap: 6px; }
  .choice {
    position: relative;
    display: flex;
    align-items: center;
    gap: 11px;
    min-height: 43px;
    padding: 9px 11px;
    border: 1px solid var(--line);
    border-radius: 9px;
    background: var(--raised);
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
  }
  .choice:hover { border-color: var(--card-line); }
  .choice.selected { background: var(--card-tint); border-color: var(--accent); box-shadow: inset 2px 0 var(--accent); }
  .choice:has(input:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
  .choice input { position: absolute; width: 1px; height: 1px; opacity: 0; }
  .indicator { display: grid; place-items: center; width: 15px; height: 15px; flex: none; border: 1px solid var(--line-strong); border-radius: 50%; }
  .selected .indicator { border-color: var(--accent); }
  .selected .indicator::after { content: ''; width: 7px; height: 7px; border-radius: 50%; background: var(--accent); }
  .option { display: grid; gap: 3px; min-width: 0; overflow-wrap: anywhere; }
  .option strong { font-size: 13px; font-weight: 650; line-height: 1.45; }
  .option span { color: var(--muted); font-size: 12px; line-height: 1.45; }
  .choice.custom:not(.selected) { background: transparent; color: var(--muted); }
  .choice.custom .option strong { font-weight: 500; }
  fieldset:disabled .choice { cursor: default; }
  textarea {
    display: block;
    width: 100%;
    min-width: 0;
    max-width: 100%;
    resize: vertical;
    padding: 8px 10px;
    border: 1px solid var(--line-strong);
    border-radius: 8px;
    background: var(--raised);
    color: var(--ink);
    font: inherit;
    font-size: 13px;
  }
  .answer-error { color: var(--danger); }
  .receipt {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: start;
    gap: 9px;
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--surface);
    font-size: 12px;
  }
  .receipt-icon { display: grid; place-items: center; width: 23px; height: 23px; border-radius: 7px; background: var(--hover); color: var(--muted); }
  .receipt-icon.accepted { color: var(--success); }
  .receipt-title { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; line-height: 1.5; }
  .receipt-title strong { font-weight: 620; overflow-wrap: anywhere; }
  .receipt-title span { flex: none; color: var(--muted); font-size: 11px; }
  .receipt p { color: var(--muted); overflow-wrap: anywhere; margin: 3px 0 0; }
  @media (prefers-reduced-motion: reduce) { .choice { transition: none; } }
</style>
