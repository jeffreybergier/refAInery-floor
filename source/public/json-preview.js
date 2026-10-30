import { createJSONEditor, ReadonlyValue } from './jsoneditor.js';

const compact = text => text.replace(/"(?:\\[\s\S]|[^"\\])*"|\s+/g,
  token => token.startsWith('"') ? token : '');

// Keep ambiguous/lossy input in the existing plain-text preview instead of
// silently rounding numeric IDs, removing duplicate keys, or changing spelling.
export function structuredValue(text) {
  if (!/^\s*[\[{]/.test(text)) return null;
  try {
    const value = JSON.parse(text);
    return compact(text) === compact(JSON.stringify(value)) ? value : null;
  } catch { return null; }
}

const mounts = new Map();
const editors = new Set();
const observer = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    observer.unobserve(entry.target);
    const mount = mounts.get(entry.target);
    mounts.delete(entry.target);
    mount?.();
  }
}, { rootMargin: '400px' });

// The package offers Ctrl+Click/Enter URL navigation. Keep recorded values
// inert in this viewer, including nested inspection dialogs.
function preventNavigation(event) {
  if ((event.ctrlKey || event.metaKey) && (event.type === 'click' || event.key === 'Enter') &&
    event.target instanceof Element && event.target.closest('.jse-main')) {
    event.preventDefault(); event.stopImmediatePropagation();
  }
}
document.addEventListener('click', preventNavigation, true);
document.addEventListener('keydown', preventNavigation, true);

/** The package owns all columns, cells, nested views and value rendering.
 * Our wrapper only selects a mode and a bounded preview of root rows/fields.
 */
export function structuredPreview(value, text, id) {
  const array = Array.isArray(value);
  const mode = array && value.length > 0 && value.every(row => row && typeof row === 'object' && !Array.isArray(row)) ? 'table' : 'tree';
  const entries = array ? value : Object.entries(value);
  const count = entries.length;
  const limited = array ? value.slice(0, 5) : Object.fromEntries(entries.slice(0, 5));
  const wrapper = document.createElement('div');
  wrapper.className = 'structured-preview jse-theme-dark';
  wrapper.dataset.mode = mode;
  const host = document.createElement('div');
  host.className = 'structured-host'; host.id = id;
  const fallback = document.createElement('pre');
  fallback.className = 'preview-text preview-code';
  fallback.textContent = Array.from(text).slice(0, 1600).join('');
  const status = document.createElement('p');
  status.className = 'structured-status';
  const toggle = document.createElement('button');
  toggle.type = 'button'; toggle.className = 'preview-toggle';
  toggle.setAttribute('aria-controls', id);
  toggle.hidden = count <= 5;
  let expanded = false, editor;
  function updateLabel() {
    const shown = expanded ? count : Math.min(count, 5);
    status.textContent = `${mode === 'table' ? 'Table View' : 'Tree View'} · ${shown} of ${count} ${array ? 'Items' : 'Fields'} · Read Only`;
    toggle.textContent = expanded ? 'Show Less' : 'Show More';
    toggle.setAttribute('aria-expanded', String(expanded));
    // Let the library handle scrolling/virtualization inside larger views.
    host.style.height = `${40 + 28 * Math.max(2, Math.min(shown, 12))}px`;
  }
  updateLabel();
  wrapper.append(host, fallback, status, toggle);
  host.hidden = true; toggle.disabled = true;
  mounts.set(wrapper, () => {
    try {
      host.hidden = false;
      editor = createJSONEditor({ target: host, props: {
        content: { json: limited }, mode, readOnly: true,
        ariaLabel: `Recorded JSON ${id}`,
        mainMenuBar: false, navigationBar: false, statusBar: false,
        flattenColumns: false, truncateTextSize: 1600,
        onRenderValue: props => [{ component: ReadonlyValue, props }],
        onRenderMenu: () => [], onRenderContextMenu: () => false,
      } });
      editors.add(editor);
      fallback.remove(); toggle.disabled = false;
      wrapper.dataset.ready = 'true';
    } catch {
      host.hidden = true; toggle.hidden = true;
      fallback.textContent = text;
      fallback.classList.add('preview-expanded');
      status.textContent = 'Structured view unavailable. Showing saved text.';
    }
  });
  observer.observe(wrapper);
  toggle.addEventListener('click', () => {
    expanded = !expanded;
    editor.updateProps({ content: { json: expanded ? value : limited } });
    updateLabel();
  });
  return wrapper;
}

window.addEventListener('pagehide', event => {
  if (event.persisted) return; // Keep back/forward-cache snapshots usable.
  observer.disconnect(); mounts.clear();
  for (const editor of editors) void editor.destroy();
  editors.clear();
});
