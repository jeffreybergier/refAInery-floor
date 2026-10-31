const compact = text => text.replace(/"(?:\\[\s\S]|[^"\\])*"|\s+/g,
  token => token.startsWith('"') ? token : '');

// Preserve ambiguous/lossy input as source text, including duplicate keys and
// numeric IDs that cannot be represented faithfully by JavaScript numbers.
export function structuredValue(text) {
  if (!/^\s*[\[{]/.test(text)) return null;
  try {
    const value = JSON.parse(text);
    return compact(text) === compact(JSON.stringify(value)) ? value : null;
  } catch { return null; }
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function scalar(value) {
  const text = value === null ? 'null' : String(value);
  const wrapper = node('span', 'structured-value');
  const content = node('span', value === null ? 'structured-muted' : '');
  const clipped = Array.from(text).slice(0, 1600).join('');
  content.textContent = clipped;
  wrapper.append(content);
  if (clipped.length < text.length) {
    const toggle = node('button', 'preview-toggle', 'Show More');
    toggle.type = 'button'; toggle.setAttribute('aria-expanded', 'false');
    let expanded = false;
    toggle.addEventListener('click', () => {
      expanded = !expanded;
      content.textContent = expanded ? text : clipped;
      toggle.textContent = expanded ? 'Show Less' : 'Show More';
      toggle.setAttribute('aria-expanded', String(expanded));
    });
    wrapper.append(document.createTextNode(' '), toggle);
  }
  return wrapper;
}

// Inspired by Strappy-Cocoa's toolJSONHTML family: normal document tables,
// not editor widgets. Recorded keys and values are always inert text nodes.
function render(value, depth = 0, rootExpanded) {
  if (value === null || typeof value !== 'object') return scalar(value);
  const array = Array.isArray(value);
  const entries = array ? value : Object.entries(value);
  if (!entries.length) return node('span', 'structured-muted', array ? 'Empty array' : 'Empty object');
  // Deep structures are built only on disclosure, avoiding unbounded recursion.
  if (depth >= 3) {
    const details = node('details', 'structured-nested');
    details.append(node('summary', '', `${entries.length} ${array ? 'items' : 'fields'}`));
    details.addEventListener('toggle', () => {
      if (details.open && details.childElementCount === 1) details.append(render(value));
    });
    return details;
  }
  const wrapper = node('div', 'structured-collection');
  const scroll = node('div', 'structured-table-wrap');
  const status = node('p', 'structured-status');
  const toggle = node('button', 'preview-toggle', 'Show More');
  toggle.type = 'button'; toggle.hidden = rootExpanded !== undefined || entries.length <= 5;
  let expanded = rootExpanded ?? false;
  function update() {
    const shown = expanded ? entries : entries.slice(0, 5);
    const records = array && value.every(object);
    const matrix = array && value.every(Array.isArray);
    const columns = records ? [...new Set(shown.flatMap(Object.keys))]
      : matrix ? Array.from({ length: shown.reduce((max, row) => Math.max(max, row.length), 0) }, (_, i) => String(i))
      : [array ? 'Index' : 'Field', 'Value'];
    const table = node('table', 'structured-table');
    const head = node('thead', '');
    const headers = node('tr', '');
    for (const column of columns) {
      const th = node('th', '', column); th.scope = 'col'; headers.append(th);
    }
    head.append(headers); table.append(head);
    const body = node('tbody', '');
    for (const [index, entry] of shown.entries()) {
      const row = node('tr', '');
      if (records || matrix) {
        for (const column of columns) {
          const cell = node('td', '');
          cell.append(Object.hasOwn(entry, column) ? render(entry[column], depth + 1)
            : node('span', 'structured-muted', '—'));
          row.append(cell);
        }
      } else {
        const key = node('th', '', array ? String(index) : entry[0]); key.scope = 'row';
        const cell = node('td', ''); cell.append(render(array ? entry : entry[1], depth + 1));
        row.append(key, cell);
      }
      if (!columns.length) row.append(node('td', 'structured-muted', matrix ? 'Empty array' : 'Empty object'));
      body.append(row);
    }
    table.append(body); scroll.replaceChildren(table);
    status.textContent = `${shown.length} of ${entries.length} ${array ? 'Items' : 'Fields'}`;
    status.hidden = entries.length <= 5;
    toggle.textContent = expanded ? 'Show Less' : 'Show More';
    toggle.setAttribute('aria-expanded', String(expanded));
  }
  toggle.addEventListener('click', () => { expanded = !expanded; update(); });
  update(); wrapper.append(scroll, status, toggle);
  return wrapper;
}

export function structuredPreview(value, _text, id) {
  const wrapper = node('div', 'structured-preview');
  const host = node('div', 'structured-host'); host.id = id;
  const toggle = node('button', 'preview-toggle', 'Show More');
  toggle.type = 'button'; toggle.setAttribute('aria-controls', id);
  let expanded = false;
  function update() {
    host.replaceChildren(render(value, 0, expanded));
    // A clipped sample must not leave invisible controls in the tab order.
    // Expansion rebuilds the interactive nested disclosures from the same data.
    if (!expanded) {
      for (const button of host.querySelectorAll('button')) button.remove();
      for (const details of host.querySelectorAll('details')) {
        details.replaceWith(node('span', 'structured-muted', details.querySelector('summary').textContent));
      }
    }
    wrapper.classList.toggle('is-expanded', expanded);
    toggle.textContent = expanded ? 'Show Less' : 'Show More';
    toggle.setAttribute('aria-expanded', String(expanded));
  }
  toggle.addEventListener('click', () => { expanded = !expanded; update(); });
  update(); wrapper.append(host, toggle);
  return wrapper;
}
