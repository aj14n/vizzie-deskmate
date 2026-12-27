<script lang="ts">
  import { retryInput } from '../doubao-session.js';
  import { icon } from '../v7-icons.js';

  let { draft, selected, submit, slash, picker, disabled, hasSkills } = $props();
  let node: HTMLDivElement;
  let composing = $state(false);
  const empty = $derived(!draft?.skill && !draft?.prompt);
  let caret: Range | null = null, prefix: Range | null = null;

  function tokenFor(name: string, label: string, key = '') {
    const token = document.createElement('span');
    token.className = 'vd-inline-token';
    token.contentEditable = 'false';
    token.dataset.skill = name;
    if (key) token.dataset.skillKey = key;
    token.innerHTML = icon('skill') + '<span></span>';
    token.lastElementChild!.textContent = token.title = label;
    return token;
  }

  // Only restore from the model on a draft change or when a send clears it.
  // Rewriting the DOM while the IME owns it would reset composition and the caret.
  let current: any, restored: string | undefined;
  let lastExample = '';
  $effect(() => {
    const retryId = retryInput(draft)?.requestId;
    if (current !== draft || restored !== retryId || (empty && node.textContent)) {
      current = draft;
      restored = retryId;
      lastExample = '';
      prefix = caret = null;
      const text = draft?.prompt || '';
      if (draft?.skill) {
        const at = draft.skillOffset || 0;
        node.replaceChildren(text.slice(0, at), tokenFor(draft.skill, selected?.displayName || draft.skill, draft.skillKey || ''), text.slice(at));
      } else node.replaceChildren(text);
    }
    const label = node.querySelector<HTMLElement>('.vd-inline-token');
    if (label && !draft?.skill && !composing) {
      label.remove();
      prefix = caret = null;
    } else if (label && selected && label.title !== selected.displayName) {
      label.lastElementChild!.textContent = label.title = selected.displayName;
    }
  });

  export function focus() { node.focus(); }
  export function resetSlash() { prefix = null; }

  function remember() {
    const sel = window.getSelection();
    if (sel?.rangeCount && node.contains(sel.anchorNode) && node.contains(sel.focusNode)) caret = sel.getRangeAt(0).cloneRange();
  }

  function read() {
    const token = node.querySelector<HTMLElement>('[data-skill]');
    let text = '';
    function collect(el: Node) {
      if (el === token) { draft.skillOffset = text.replace(/\u200b/g, '').length; return; }
      if (el.nodeType === Node.TEXT_NODE) { text += el.textContent; return; }
      if (el.nodeName === 'BR') {
        // Chromium can leave an empty text node after its trailing caret break.
        let next = el.nextSibling;
        while (next?.nodeType === Node.TEXT_NODE && !next.textContent) next = next.nextSibling;
        if (next) text += '\n';
        return;
      }
      if (el !== node && el.nodeName === 'DIV' && el.previousSibling) text += '\n';
      el.childNodes.forEach(collect);
    }
    collect(node);
    draft.prompt = text.replace(/\u00a0/g, ' ').replace(/\u200b/g, '');
    draft.skill = token?.dataset.skill || '';
    draft.skillKey = token?.dataset.skillKey || '';
    remember();
  }

  function input() {
    if (composing || !draft) return;
    read();
    const start = caret?.startContainer;
    const before = start?.nodeType === Node.TEXT_NODE && caret?.collapsed ? start.textContent!.slice(0, caret.startOffset) : '';
    const match = before.match(/(?:^|\s)\/([^\s]*)$/);
    if (hasSkills && match && caret) {
      prefix = caret.cloneRange();
      prefix.setStart(caret.startContainer, caret.startOffset - match[1].length - 1);
      slash(match[1]);
    } else if (prefix) { prefix = null; slash(null); }
  }

  export function suggest(text: string) {
    if (disabled || composing || !draft) return;
    prefix = null;
    node.focus();
    const selection = window.getSelection();
    selection?.selectAllChildren(node);
    // A second example may replace our own untouched suggestion, never the user's draft.
    const replace = !draft.skill && draft.prompt === lastExample;
    if (!replace) selection?.collapseToEnd();
    const addition = !replace && draft.prompt.trim() ? ' ' + text : text;
    if (!document.execCommand('insertText', false, addition)) {
      if (replace) node.replaceChildren(text);
      else node.append(addition);
      selection?.collapse(node, node.childNodes.length);
      read();
    }
    lastExample = text;
  }

  export function insert(item: any) {
    const token = tokenFor(item.name, item.displayName, item.key || '');
    if (prefix && node.contains(prefix.startContainer)) {
      prefix.deleteContents();
      caret = prefix;
    }
    prefix = null;
    const previous = node.querySelector('.vd-inline-token');
    if (previous) previous.replaceWith(token);
    else if (caret && node.contains(caret.startContainer)) {
      caret.deleteContents();
      caret.insertNode(token);
    } else node.prepend(token);
    if (token.nextSibling?.nodeType !== Node.TEXT_NODE || !token.nextSibling.textContent?.startsWith(' ')) token.after(' ');
    node.focus();
    window.getSelection()?.collapse(token.nextSibling, 1);
    read();
  }

  function keydown(e: KeyboardEvent) {
    if (e.isComposing || composing || e.keyCode === 229) return;
    if (picker && !e.shiftKey) {
      picker.keydown(e);
      if (e.defaultPrevented) return;
    }
    if (e.key === 'Backspace' && draft?.skill) {
      remember();
      if (!caret?.collapsed) return;
      const {startContainer: el, startOffset: at} = caret;
      const prev = el === node ? node.childNodes[at-1] : el.previousSibling;
      if (prev instanceof HTMLElement && prev.dataset.skill && (el === node || !at || el.textContent?.slice(0,at) === ' ')) {
        e.preventDefault();
        if (el instanceof Text && at) el.deleteData(0,at);
        prev.remove();
        read();
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
  }
</script>

<svelte:document onselectionchange={remember} />
<div id="prompt-editor" class="vd-editor" class:is-empty={!composing && empty} bind:this={node}
  contenteditable={disabled ? 'false' : 'true'} role="textbox" tabindex="0" aria-label="设计需求" aria-multiline="true"
  data-placeholder={hasSkills ? '描述你的设计需求，或键入 / 选择技能…' : '描述你的设计需求…'} onkeydown={keydown} oninput={input}
  oncompositionstart={() => { composing = true; if (draft) draft.composing = true; }}
  oncompositionend={() => { composing = false; if (draft) delete draft.composing; input(); }}
  onpaste={e => { e.preventDefault(); document.execCommand('insertText', false, e.clipboardData?.getData('text/plain') || ''); }}
  ondrop={e => e.preventDefault()}></div>
