import hljs from './highlight-core.js';
import json from './highlight-json.js';

// Both modules are served from our pinned npm dependency, never a remote CDN.
hljs.registerLanguage('json', json);
const compact = text => text.replace(/"(?:\\[\s\S]|[^"\\])*"|\s+/g,
  token => token.startsWith('"') ? token : '');

/** Prepare complete JSON before clipping. Invalid JSON stays plain text.
 * Preserve numeric spellings, duplicate keys, escapes and key order if a JSON
 * round-trip would change anything besides insignificant whitespace.
 */
export function jsonPresentation(text, force = false) {
  if (!force && !/^\s*[\[{]/.test(text)) return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  const formatted = JSON.stringify(parsed, null, 2);
  if (compact(text) === compact(formatted)) text = formatted;
  const template = document.createElement('template');
  template.innerHTML = hljs.highlight(text, { language: 'json' }).value;
  return {
    text,
    render(target, limit = Infinity) {
      // Only copy text and syntax spans, never elements from recorded content.
      // Clipping text nodes keeps markup balanced even midway through a string.
      let remaining = limit;
      function copy(source, destination) {
        for (const child of source.childNodes) {
          if (remaining <= 0) break;
          if (child.nodeType === Node.TEXT_NODE) {
            const characters = Array.from(child.textContent);
            destination.append(document.createTextNode(characters.slice(0, remaining).join('')));
            remaining -= characters.length;
          } else if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'SPAN') {
            const span = document.createElement('span');
            span.className = [...child.classList].filter(name => /^hljs-[a-z-]+$/.test(name)).join(' ');
            copy(child, span); destination.append(span);
          }
        }
      }
      const fragment = document.createDocumentFragment();
      copy(template.content, fragment);
      target.replaceChildren(fragment);
      target.classList.add('json-highlight');
    },
  };
}
