// The upstream standalone bundle injects static CSS. Allow exactly that CSS,
// rather than weakening the viewer CSP with unsafe-inline or patching the bundle.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parse } from 'acorn';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export function styleHashes(source) {
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const nodes = [];
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type) nodes.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  }
  visit(ast);
  const injectors = new Set(nodes.filter(node => node.type === 'FunctionDeclaration' &&
    source.slice(node.start, node.end).includes('"text/css"') &&
    source.slice(node.start, node.end).includes('createElement("style")')).map(node => node.id.name));
  if (injectors.size !== 1) throw new Error('Review upstream JSON editor style injection before upgrading');
  // Upstream appends an empty style element before filling its text content.
  const styles = [''];
  for (const node of nodes) {
    if (node.type === 'CallExpression' && injectors.has(node.callee.name)) {
      const css = node.arguments[0]?.value;
      if (typeof css !== 'string') throw new Error('JSON editor has nonliteral CSS');
      styles.push(css);
    }
    // The included vanilla-picker also inserts a single static stylesheet.
    if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression' &&
      node.left.property.name === 'textContent' && typeof node.right.value === 'string' &&
      node.right.value.startsWith('.picker_wrapper')) styles.push(node.right.value);
  }
  if (styles.length < 2) throw new Error('No JSON editor styles found');
  return [...new Set(styles.map(css => `'sha256-${createHash('sha256').update(css).digest('base64')}'`))];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const source = await readFile(new URL('../node_modules/vanilla-jsoneditor/standalone.js', import.meta.url), 'utf8');
  const directory = new URL('../node_modules/.refainery-ui/', import.meta.url);
  await mkdir(directory, { recursive: true });
  await writeFile(new URL('jsoneditor-style-hashes.json', directory), JSON.stringify(styleHashes(source)) + '\n');
}
