import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPanelDesign } from '../scripts/check-panel-design.mjs';

const page = 'src/components/Feature.svelte';
const theme = 'src/v7.css';

test('new templates use shared controls, including nested branches and dynamic element names', () => {
  const issues = checkPanelDesign({
    'src/pages/deep/Feature.svelte': `<script>const tag = "but" + "ton";</script>
<!-- <button>example</button> -->
{#each rows as row}
  {#if row.visible}<button class="vd-action">Retry</button>{/if}
  <svelte:element this={tag} />
  <input type="submit" />
  <svelte:element this={headingFor(row)} />
  <svelte:element this={row.action ? 'button' : row.tag} />
  <svelte:element this={row.tag} role="button" />
{/each}`,
  });
  assert.equal(issues.length, 5);
  assert.match(issues[0], /^src\/pages\/deep\/Feature.svelte:4:20 .*Button, MiniButton or IconButton/);
  assert.match(issues[1], /:5:3 /);
  assert.match(issues[2], /:6:3 /);
  assert.match(issues[3], /:8:3 /);
  assert.match(issues[4], /:9:3 /);
});

test('native exceptions apply to one interaction in its owner, never a file or a total count', () => {
  const send = '<button class="vd-send-btn" id="send-btn">Send</button>';
  const app = 'src/components/DoubaoApp.svelte';
  const button = 'src/components/Button.svelte';
  const control = '<button class="vd-action {extra}">Retry</button>';
  assert.deepEqual(checkPanelDesign({ [app]: send, [button]: control }), []);
  assert.deepEqual(checkPanelDesign({ [app]: '<Button>New</Button>' }), []);
  const issues = checkPanelDesign({
    [app]: send + '\n' + send + '\n<button>Do more</button>',
    [button]: control + '\n<button>Open</button>',
    'src/nested/Button.svelte': control,
    [page]: send,
  });
  assert.equal(issues.length, 5);
  assert.match(issues[0], /DoubaoApp.svelte:2:1 /);
  assert.match(issues[2], /components\/Button.svelte:2:1 /);
  assert.match(issues[3], /nested\/Button.svelte:1:1 /);
});

test('theme colors belong in global variables, including fallbacks and nested colors', () => {
  const issues = checkPanelDesign({
    [theme]: `:root { --vd-base: #abc }
.vd-theme-dark { --vd-accent: oklch(51% .3 200) }
.home { --local: #abcd }
:root { background: white }
.home { border: 1px solid var(--vd-line, #abc123ff) }
@media (width > 1px) { .home { box-shadow: 1px 1px 2px RGB(255 0 0 / 50%); } }`,
    'src/new/palette.css': ':root { --vd-local: rebeccapurple }',
    [page]: `<span />
<style>
  .item { background: linear-gradient(transparent, hsl(0 0% 50%)) }
  .item { outline: 1px solid color-mix(in srgb, var(--vd-base), red) }
</style>`,
  });
  assert.equal(issues.length, 7);
  for (const issue of issues) assert.match(issue, /:\d+:\d+ .*var\(--vd-ink\)/);
  assert.match(issues[0], /^src\/v7.css:3:9 /);
  assert.match(issues[5], /Feature.svelte:3:11 /);
});

test('Svelte style directives, interpolated strings and literal branches cannot bypass the color check', () => {
  const issues = checkPanelDesign({
    [page]: `<script>const ink = "#abc"; const label = "blue";</script>
<span style:color={on ? ink : 'var(--vd-ink)'}>{label}</span>
<span style="border:1px solid {ready ? 'var(--vd-line)' : 'red'}"></span>
<span style={'background:' + 'rgb(1 2 3)'}></span>
<svg><path d="M0 0" fill="#fff"/></svg>`,
  });
  assert.equal(issues.length, 4);
  assert.match(issues[0], /Feature.svelte:2:7 /);
});

test('page styles cannot restyle public controls via aliases, attributes, selectors or nesting', () => {
  const issues = checkPanelDesign({
    [theme]: `.dialog .role-action:hover { height:32px }
:is(.foo, [class~="vd-mini-btn"]) { padding-inline:4px }
#accept { border-radius: 7px }
.panel { & .vd-icon-btn { color: var(--vd-ink) } }
.panel button:disabled { cursor:default }
.dialog .vd-\\61 ction { min-height: 32px }`,
    [page]: `<script>import Action from './Button.svelte';</script>
<Action class="role-action" id="accept" style="width:100%; height:26px" />
<style>.pane :global(.vd-action) { background:var(--vd-hover) }</style>`,
  });
  assert.equal(issues.length, 8);
  for (const issue of issues) assert.match(issue, /variant instead of overriding/);
  assert.ok(issues.some(issue => /Feature.svelte:2:.*height/.test(issue)));
  assert.ok(issues.some(issue => /Feature.svelte:3:.*background/.test(issue)));
});

test('only the existing history rename affordance controls visibility outside the button', () => {
  const rename = '<IconButton class="vd-drawer-rename" />';
  const reveal = '.vd-drawer-item:hover .vd-drawer-rename, .vd-drawer-rename:focus-visible { opacity: 1 }';
  const hide = '.vd-drawer-rename { opacity: 0 }';
  assert.deepEqual(checkPanelDesign({ [page]: rename, [theme]: hide + reveal }), []);
  const issues = checkPanelDesign({
    [page]: rename + '\n<Button style="opacity:0">Retry</Button>',
    [theme]: `.vd-action:disabled { opacity:1 !important }
.vd-drawer-rename { opacity:.2 }
@media (width < 400px) { ${hide} }`,
  });
  assert.equal(issues.length, 4);
  for (const issue of issues) assert.match(issue, /overriding opacity/);
});

test('layout, component variants, global tokens, quoted examples and content stay editable', () => {
  assert.deepEqual(checkPanelDesign({
    [theme]: `:root { --vd-hover: #0003; --vd-ink: white }
.vd-frame { --vd-line: rgba(0, 0, 0, 0.5) }
.view .slot { margin-inline: 4px; justify-self: start; width:100% }
.view:has(.vd-action) { padding: 4px; background:var(--vd-hover) }
.vd-action + p { color:var(--vd-ink) }
.example { content: "#fff .vd-action"; background: url(#fff) }
.icon { stroke: currentColor; fill: transparent; }
.home { color: color-mix(in srgb, var(--vd-ink) 50%, transparent) }`,
    [page]: `<script>const example = '<button style="color:red">Sample</button>';</script>
<MiniButton class="slot" style="margin:8px; width:100%">{example}</MiniButton>
<p style:color={userColor}>#fff</p><span style:width={size + 'px'}></span>`,
    'src/components/MiniButton.svelte': `<button class="vd-mini-btn {extra}">More</button>
<style>.vd-mini-btn { height:26px; background:var(--vd-hover) }</style>`,
  }), []);
});

test('spreads and nested CSS can neither smuggle controls nor change a different component', () => {
  const issues = checkPanelDesign({
    [page]: `<script>const attrs = {class:'alert',style:'background:#fff'};</script>
<div {...{role:'button'}}>Open</div>
<IconButton {...attrs} />`,
    'src/components/Button.svelte': `<button class="vd-action">OK</button>
<style>:global(.vd-mini-btn){ border-width:2px }</style>`,
    [theme]: `.alert { @media (width < 400px) { height:44px } }
.panel [class*="icon-btn"] { border-radius:0 }`,
  });
  assert.equal(issues.length, 6);
  assert.ok(issues.some(issue => /ordinary action/.test(issue)));
  assert.ok(issues.some(issue => /theme token/.test(issue)));
  for (const property of ['height', 'background', 'border-width', 'border-radius']) {
    assert.ok(issues.some(issue => issue.endsWith('overriding ' + property + '.')));
  }
});

test('a legacy declaration is local to one rule and cannot mask new page styling', () => {
  const old = '.vd-segments > button { height: 28px }';
  assert.deepEqual(checkPanelDesign({ [theme]: old }), []);
  assert.deepEqual(checkPanelDesign({ [theme]: '' }), []);
  const issues = checkPanelDesign({ [theme]: old + old, 'src/another.css': old });
  assert.equal(issues.length, 2);
  assert.match(issues[1], /another.css:1:/);
});
