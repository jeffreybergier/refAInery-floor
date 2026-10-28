// Use the pinned Pi Markdown lexer, never its HTML output. Construct an explicit
// allowlist of DOM nodes; raw HTML is text and Markdown images never fetch URLs.
export function renderMarkdown(text) {
  const root = document.createElement('div'); root.className = 'session-markdown';
  const append = (parent, tokens, depth = 0) => {
    for (const token of tokens ?? []) {
      if (depth > 32) { parent.append(document.createTextNode(token.raw ?? token.text ?? '')); continue; }
      const element = (tag, children = token.tokens) => {
        const node = document.createElement(tag); parent.append(node);
        if (children) append(node, children, depth + 1);
        else node.textContent = token.text ?? '';
        return node;
      };
      switch (token.type) {
        case 'space': break;
        case 'paragraph': element('p'); break;
        case 'heading': element(`h${Math.min(6, Math.max(2, Number(token.depth) || 2))}`); break;
        case 'strong': element('strong'); break;
        case 'em': element('em'); break;
        case 'del': element('del'); break;
        case 'codespan': element('code', null); break;
        case 'code': {
          const pre = element('pre', []), code = document.createElement('code');
          code.textContent = token.text; pre.append(code); break;
        }
        case 'blockquote': element('blockquote'); break;
        case 'br': element('br', []); break;
        case 'hr': element('hr', []); break;
        case 'list': {
          const list = element(token.ordered ? 'ol' : 'ul', []);
          if (token.ordered && Number.isSafeInteger(token.start) && token.start > 0) list.start = token.start;
          for (const item of token.items ?? []) {
            const li = document.createElement('li'); list.append(li);
            if (item.task) {
              const check = document.createElement('input'); check.type = 'checkbox'; check.disabled = true; check.checked = !!item.checked; li.append(check);
            }
            append(li, item.tokens, depth + 1);
          }
          break;
        }
        case 'table': {
          const wrapper = element('div', []); wrapper.className = 'table-responsive';
          const table = document.createElement('table'); table.className = 'table table-sm'; wrapper.append(table);
          for (const [index, cells] of [token.header, ...(token.rows ?? [])].entries()) {
            const row = document.createElement('tr'); table.append(row);
            for (const cell of cells ?? []) {
              const td = document.createElement(index === 0 ? 'th' : 'td'); row.append(td); append(td, cell.tokens, depth + 1);
            }
          }
          break;
        }
        case 'link': {
          let url;
          try { const parsed = new URL(token.href); if (['http:', 'https:'].includes(parsed.protocol)) url = parsed.href; } catch { /* relative/unsafe links stay text */ }
          const link = element(url ? 'a' : 'span');
          if (url) { link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'; }
          break;
        }
        case 'image': parent.append(document.createTextNode(`[Image: ${token.text ?? ''}]`)); break;
        case 'text':
          if (token.tokens) append(parent, token.tokens, depth + 1);
          else parent.append(document.createTextNode(token.text ?? ''));
          break;
        default: parent.append(document.createTextNode(token.raw ?? token.text ?? ''));
      }
    }
  };
  try { append(root, globalThis.marked.lexer(String(text), { gfm: true })); }
  catch { root.replaceChildren(document.createTextNode(String(text))); }
  return root;
}
