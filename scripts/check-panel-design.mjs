import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import * as css from 'css-tree';
import postcss from 'postcss';
import { parse } from 'svelte/compiler';

const controls = new Map([
  ['Button', 'vd-action'],
  ['MiniButton', 'vd-mini-btn'],
  ['IconButton', 'vd-icon-btn'],
]);

// One native element per listed interaction, scoped to its owning component.
// Remove the specific entry when migrating an interaction to a shared component.
const nativeControls = {
  DoubaoApp: [
    '#restore-btn', '#history-drawer-btn', '.vd-conv-title', '.vd-scrim', '.vd-layer-ref', '.vd-draft-chip',
    '.vd-skill-trigger', '.vd-model-btn', '.vd-stop-btn', '.vd-send-btn', '[data-filter]',
    '.vd-drawer-scrim', '.vd-drawer-item-main',
  ],
  DoubaoExecution: ['.vd-exec-toggle'],
  DoubaoMessages: ['.source', '.vd-layer-ref', '.vd-copy-btn'],
  DoubaoNodeLink: ['.vd-layer-ref'],
  DoubaoReplyFile: ['.inline'],
  DoubaoRun: ['.vd-run-model-pick', '.vd-effort-dd-btn', '.vd-effort-opt', '[data-run-perm]'],
  DoubaoSkillList: ['.vd-collapse-btn'],
  DoubaoSkillRow: ['.vd-skill-main', '.vd-like-btn'],
  DoubaoWelcome: ['.vd-welcome-link', '.vd-welcome-card'],
};

// Global reset and dedicated controls. Keep each permission to one declaration.
const legacyAppearance = {
  ':where(.vd-frame) button': 'font color cursor border background padding -webkit-tap-highlight-color',
  'button.vd-layer-ref:hover': 'background color',
  '.vd-segments>button': 'height padding border-radius color font-size font-weight white-space overflow text-overflow transition',
  '.vd-segments>button:hover': 'color',
  '.vd-segments>button.is-active': 'color font-weight',
  '.vd-frame .vd-segments>button:disabled': 'color',
  '.vd-drawer-rename': 'opacity:0',
  '.vd-drawer-item:hover .vd-drawer-rename,.vd-drawer-rename:focus-visible': 'opacity:1',
};

const tokenRoots = new Set([':root', '.vd-frame', '.vd-theme-dark']);
const layout = /^(?:(?:min-|max-)?(?:width|inline-size)|margin(?:-.+)?|flex(?:-.+)?|grid-(?:area|row.*|column.*)|(?:align|justify|place)-self|order|position|inset(?:-.+)?|top|right|bottom|left|z-index)$/;
const colorNames = new Set(css.lexer.getType('named-color').syntax.terms.map(t => t.name));
colorNames.delete('transparent');
const colorFunctions = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'device-cmyk', 'color']);
const dynamic = 'var(--runtime)';
const decode = name => css.ident.decode(name).toLowerCase();

// Read actual Svelte attribute expressions. Script strings and displayed content
// (including examples, SVG path data and user text) aren't panel declarations.
function values(node, bindings, seen = new Set()) {
  const read = part => values(part, bindings, seen);
  if (Array.isArray(node)) {
    return node.reduce((out, part) => {
      const suffixes = read(part);
      return out.flatMap(prefix => suffixes.map(suffix => prefix + suffix));
    }, ['']);
  }
  switch (node?.type) {
    case 'ExpressionTag': return read(node.expression);
    case 'Text': return [node.data];
    case 'Literal': return [String(node.value)];
    case 'TemplateElement': return [node.value.cooked];
    case 'TemplateLiteral': return read(node.quasis.flatMap((part, i) =>
      i < node.expressions.length ? [part, node.expressions[i]] : [part]));
    case 'ConditionalExpression': return [...read(node.consequent), ...read(node.alternate)];
    case 'LogicalExpression': return [...read(node.left), ...read(node.right)];
    case 'BinaryExpression':
      if (node.operator === '+') return read([node.left, node.right]);
      break;
    case 'Identifier':
      if (bindings.has(node.name) && !seen.has(node.name)) {
        return values(bindings.get(node.name), bindings, new Set([...seen, node.name]));
      }
  }
  return [dynamic];
}

function attributesOf(node, bindings) {
  return node.attributes.flatMap(attribute => {
    if (attribute.type !== 'SpreadAttribute') return [attribute];
    const value = attribute.expression;
    const object = value.type === 'Identifier' ? bindings.get(value.name) : value;
    if (object?.type !== 'ObjectExpression') return [];
    return object.properties.filter(p => p.type === 'Property').map(p => ({
      type: 'Attribute', name: p.key.name ?? p.key.value, value: p.value, start: p.start,
    }));
  });
}

function visitElements(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node.attributes) && typeof node.name === 'string') visit(node);
  for (const child of Object.values(node)) visitElements(child, visit);
}

function hasColor(property, value) {
  if (!/^(?:--|(?:-webkit-)?(?:background|border|color|outline|fill|stroke|filter|mask|box-shadow|text-shadow|text-decoration|text-emphasis|column-rule)|.*-color$)/.test(property)) return false;
  const ast = css.parse(value, { context: 'value', parseCustomProperty: true });
  return !!css.find(ast, n =>
    n.type === 'Hash' ||
    (n.type === 'Identifier' && colorNames.has(decode(n.name))) ||
    (n.type === 'Function' && colorFunctions.has(decode(n.name))));
}

function targetsControl(node, names, owner) {
  const matches = child => targetsControl(child, names, owner);
  if (node.type === 'Selector') {
    // In '.vd-action + p', only the paragraph after the sibling combinator is styled.
    const parts = node.children.toArray();
    const sibling = parts.findLastIndex(n => n.type === 'Combinator' && ['+', '~'].includes(n.name));
    return parts.slice(sibling + 1).some(matches);
  }
  if (node.type === 'PseudoClassSelector') {
    const name = decode(node.name);
    if (name === 'not' || name === 'has') return false;
    if (name === 'global' && node.children) {
      const nested = css.parse(node.children.first.value, { context: 'selectorList' });
      return targetsControl(nested, names);
    }
  }
  if (node.type === 'TypeSelector') return !owner && decode(node.name) === 'button';
  if (node.type === 'ClassSelector') return node.name !== owner && names.has('.' + css.ident.decode(node.name));
  if (node.type === 'IdSelector') return names.has('#' + css.ident.decode(node.name));
  if (node.type !== 'AttributeSelector') return node.selector ? matches(node.selector) : node.children?.some(matches);
  const attr = decode(node.name.name);
  if (!node.value || (attr !== 'class' && attr !== 'id')) return false;
  const prefix = attr === 'class' ? '.' : '#';
  const value = node.value.value ?? css.ident.decode(node.value.name);
  return [...names].some(key => {
    if (!key.startsWith(prefix)) return false;
    const candidate = key.slice(1);
    if (node.matcher === '*=') return candidate.includes(value);
    if (node.matcher === '^=') return candidate.startsWith(value);
    if (node.matcher === '$=') return candidate.endsWith(value);
    return value.split(/\s+/).includes(candidate);
  });
}

export function checkPanelDesign(sources) {
  const problems = [];
  const styles = [];
  const names = new Set([...controls.values()].map(name => '.' + name));
  const legacy = new Set(Object.entries(legacyAppearance).flatMap(([selector, properties]) =>
    properties.split(' ').map(property => selector + ' ' + property)));

  for (const [file, source] of Object.entries(sources)) {
    function report(offset, message) {
      const lines = source.slice(0, offset).split('\n');
      problems.push(file + ':' + lines.length + ':' + (lines.at(-1).length + 1) + ' ' + message);
    }
    if (file.toLowerCase().endsWith('.css')) {
      styles.push({ file, text: source, report });
      continue;
    }
    const component = /^src\/components\/(\w+)\.svelte$/.exec(file)?.[1];
    const owner = controls.get(component);
    const specialized = Object.hasOwn(nativeControls, component) ? nativeControls[component] : [];
    const native = new Set(owner ? ['.' + owner] : specialized);
    const tree = parse(source, { filename: file, modern: true });
    const bindings = new Map();
    const aliases = new Set(controls.keys());
    for (const statement of [tree.module, tree.instance].flatMap(s => s?.content.body ?? [])) {
      if (statement.type === 'VariableDeclaration' && statement.kind === 'const') {
        for (const { id, init } of statement.declarations) bindings.set(id.name, init);
      }
      if (statement.type === 'ImportDeclaration' &&
          controls.has(statement.source.value.split('/').at(-1).replace(/\.svelte$/, ''))) {
        for (const item of statement.specifiers) aliases.add(item.local.name);
      }
    }
    if (tree.css) {
      const { start, styles: text } = tree.css.content;
      styles.push({ file, text, owner, report: (offset, message) => report(start + offset, message) });
    }
    visitElements(tree.fragment, node => {
      const shared = aliases.has(node.name);
      const attrs = attributesOf(node, bindings);
      const read = name => attrs.filter(a => a.type === 'Attribute' && a.name === name)
        .flatMap(a => values(a.value, bindings));
      const tags = node.type === 'SvelteElement' ? values(node.tag, bindings) : [node.name];
      const button = read('role').includes('button') || tags.some(tag => /^button$/i.test(tag) ||
        (/^input$/i.test(tag) && read('type').some(value => /^(?:submit|reset|button)$/i.test(value))));
      if (shared || button) {
        const keys = [
          ...read('class').flatMap(value => value.split(/\s+/).map(part => '.' + part)),
          ...read('id').map(id => '#' + id),
        ].filter(key => key.length > 1 && !key.includes(dynamic));
        if (shared) {
          for (const key of keys) names.add(key);
        } else {
          const known = keys.some(key => native.delete(key)) ||
            attrs.some(a => a.type === 'Attribute' && native.delete('[' + a.name + ']'));
          if (!known) report(node.start, 'Use Button, MiniButton or IconButton for an ordinary action.');
        }
      }
      for (const a of attrs) {
        const property = a.type === 'StyleDirective' ? a.name
          : ['fill', 'stroke', 'color'].includes(a.name) ? a.name : '';
        if (!property && a.name !== 'style') continue;
        for (const value of new Set(values(a.value, bindings))) {
          if (!property && value === dynamic) continue;
          const text = property ? property + ':' + value : value;
          styles.push({ file, text, shared, report: (_, message) => report(a.start, message) });
        }
      }
    });
  }

  // Resolve classes/IDs passed at every call site before inspecting any stylesheet.
  for (const { file, text, report, shared, owner } of styles) {
    const root = postcss.parse(text, { from: file });
    function inspect(container, control) {
      let selector;
      if (container.type === 'rule') {
        const ast = css.parse(container.selector, { context: 'selectorList' });
        control ||= targetsControl(ast, names, owner);
        if (file === 'src/v7.css' && container.parent === root) selector = css.generate(ast);
      }
      for (const node of container.nodes ?? []) {
        if (node.nodes) inspect(node, control);
        if (node.type !== 'decl') continue;
        const property = decode(node.prop);
        if (!(tokenRoots.has(selector) && property.startsWith('--')) && hasColor(property, node.value)) {
          report(node.source.start.offset, 'Use a shared theme token such as var(--vd-ink) or var(--vd-hover).');
        }
        if (!control || layout.test(property)) continue;
        const key = selector + ' ' + property;
        if (selector && !node.important && (legacy.delete(key) || legacy.delete(key + ':' + node.value))) continue;
        report(node.source.start.offset, 'Choose a Button, MiniButton or IconButton variant instead of overriding ' + property + '.');
      }
    }
    inspect(root, shared);
  }
  return problems;
}

if (process.argv[1] === import.meta.filename) {
  const src = join(import.meta.dirname, '..', 'src');
  const files = readdirSync(src, { recursive: true }).filter(path => /\.(css|svelte)$/i.test(path));
  const sources = Object.fromEntries(files.map(path => ['src/' + path.split(sep).join('/'), readFileSync(join(src, path), 'utf8')]));
  const problems = checkPanelDesign(sources);
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
  }
}
