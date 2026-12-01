const title = byId('session-title'), status = byId('session-status'), header = byId('session-header');
const entries = byId('session-entries'), branch = byId('branch-tip'), more = byId('session-more');
const tier = byId('session-tier'), order = byId('session-order'), errors = byId('session-errors'), usage = byId('session-usage');
const branchControl = byId('branch-control'), markReadButton = byId('detail-mark-read');
const key = location.pathname.split('/').pop();
const query = new URLSearchParams(location.search);
tier.value = /^[1-4]$/.test(query.get('tier')) ? query.get('tier') : '2';
order.value = query.get('order') === 'desc' ? 'desc' : 'asc';
errors.checked = query.get('errors') !== '0';
usage.checked = query.get('usage') === '1';
let chosenTip = /^[1-9]\d{0,8}$/.test(query.get('tip')) ? query.get('tip') : '';
let request, pageState, markRequest, opened = false;

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const dollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 8 });
const metric = (label, value, format = value => number.format(value)) => value == null ? [] : [[label, format(value)]];

function metrics(items) {
  const list = element('dl', null, 'transcript-metrics');
  for (const [label, value] of items) {
    const item = element('div');
    item.append(element('dt', label), element('dd', value));
    list.append(item);
  }
  return list;
}

function usageView({ tokens, cost, durationMs, stopReason }) {
  const el = element('div', null, 'transcript-usage-body');
  const headline = [
    ...metric('Input', tokens.input), ...metric('Cache read', tokens.cacheRead), ...metric('Cache write', tokens.cacheWrite),
    ...metric('Output', tokens.output), ...metric('Total tokens', tokens.totalTokens),
    ...metric(cost?.totalFromProvider ? 'Reported cost' : 'Est. cost', cost?.total, value => dollars.format(value)),
    ...metric('Elapsed', durationMs, value => value < 1000 ? `${number.format(value)} ms` : `${number.format(value / 1000)} s`),
  ];
  if (headline.length) el.append(metrics(headline));
  const breakdown = [
    ...metric('Reasoning (in output)', tokens.reasoning), ...metric('Image tokens (in output)', tokens.imageOutput),
    ...metric('1h cache write (in cache write)', tokens.cacheWrite1h),
    ...metric('Est. input cost', cost?.input, value => dollars.format(value)), ...metric('Est. output cost', cost?.output, value => dollars.format(value)),
    ...metric('Est. cache read cost', cost?.cacheRead, value => dollars.format(value)), ...metric('Est. cache write cost', cost?.cacheWrite, value => dollars.format(value)),
    ...metric('Stop reason', stopReason, value => value),
  ];
  if (breakdown.length && headline.length) {
    const more = element('details', null, 'transcript-usage-breakdown');
    more.append(element('summary', 'Breakdown'), metrics(breakdown));
    el.append(more);
  } else if (breakdown.length) el.append(metrics(breakdown));
  return el;
}

function entrySource(line, timestamp) {
  const source = element('span', null, 'transcript-source');
  if (timestamp) {
    const time = modifiedTime(timestamp);
    if (time.textContent) source.append(time, ' · ');
  }
  source.append(`#${line}`);
  return source;
}

function usageStrip({ line, timestamp, title, context, usage }, linkedCount = 0) {
  const strip = element('div', null, 'transcript-usage');
  strip.dataset.kind = 'usage';
  const heading = element('header', null, 'transcript-usage-heading');
  heading.append(element('h2', title));
  if (linkedCount) {
    heading.append(element('span', `${linkedCount} linked ${linkedCount === 1 ? 'card' : 'cards'}`, 'transcript-usage-count'));
  }
  if (context) heading.append(element('span', context, 'transcript-context'));
  heading.append(entrySource(line, timestamp));
  strip.append(heading, usageView(usage));
  return strip;
}

function entryView({ line, timestamp, kind, title, context, failed, body }, scoped = false) {
  const item = element('article', null, `transcript-card${failed ? ' transcript-failed' : ''}`);
  item.dataset.kind = kind;
  const heading = element('header', null, 'transcript-card-header');
  heading.append(element('h2', title));
  if (context) heading.append(element('span', context, 'transcript-context'));
  heading.append(entrySource(line, scoped ? undefined : timestamp));
  item.append(heading);
  if (body.length) {
    const content = element('div', null, 'transcript-body');
    for (const block of body) {
      if (block.format === 'html') {
        const prose = element('div', null, 'transcript-prose');
        // Only the server's restricted Markdown renderer produces this field.
        prose.innerHTML = block.html;
        content.append(prose);
      } else if (block.format === 'plain') {
        content.append(element('pre', block.text, 'transcript-plain'));
      } else if (block.format === 'image') {
        const image = element('img', null, 'transcript-image');
        image.alt = 'Image attached in Pi';
        image.loading = 'lazy';
        image.decoding = 'async';
        image.src = `data:${block.mimeType};base64,${block.data}`;
        content.append(image);
      }
    }
    item.append(content);
  }
  return item;
}

function pageView(cards) {
  const batch = document.createDocumentFragment();
  for (let start = 0; start < cards.length;) {
    const { line } = cards[start];
    let end = start + 1;
    while (cards[end]?.line === line) end++;
    const scoped = cards.slice(start, end);
    const usage = scoped.find(card => card.kind === 'usage');
    if (!usage) {
      for (const card of scoped) batch.append(entryView(card));
    } else if (scoped.length === 1) {
      batch.append(usageStrip(usage));
    } else {
      const group = element('div', null, 'transcript-scope');
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', `Pi entry #${line} and its usage`);
      const messages = element('div', null, 'transcript-scope-messages');
      for (const card of scoped) if (card !== usage) messages.append(entryView(card, true));
      const strip = usageStrip(usage, scoped.length - 1);
      if (scoped[0] === usage) group.append(strip, messages);
      else group.append(messages, strip);
      batch.append(group);
    }
    start = end;
  }
  return batch;
}

function markThisRead() {
  if (markRequest) return markRequest;
  markReadButton.disabled = true;
  markRequest = markSessionRead(key).then(({ readAt }) => {
    header.querySelector('.session-unread')?.remove();
    markReadButton.hidden = true;
    const receipt = byId('session-receipt');
    if (receipt) receipt.textContent = `Last read ${displayDate(readAt)}`;
  }).catch(error => { status.textContent = error.message; }).finally(() => {
    markReadButton.disabled = false;
    markRequest = null;
  });
  return markRequest;
}

function renderHeader({ summary, tips, latest }) {
  title.textContent = summary.title;
  document.title = `${summary.title} · refAInery`;
  const metadata = element('div', null, 'transcript-meta');
  if (summary.unread) metadata.append(unreadBadge());
  const receipt = element('span', summary.readAt ? `Last read ${displayDate(summary.readAt)}` : 'Never read');
  receipt.id = 'session-receipt';
  metadata.append(sessionBadge(summary.managed));
  if (summary.managed) metadata.append(element('span', summary.managed.agentId, 'transcript-context'));
  const modified = element('span', 'Modified ');
  modified.append(modifiedTime(summary.modified));
  metadata.append(modified, receipt);
  header.replaceChildren(metadata, element('p', summary.cwd, 'transcript-workspace'));
  markReadButton.hidden = !summary.unread;
  const follow = element('option', 'Follow latest');
  follow.value = '';
  branch.replaceChildren(follow, ...tips.filter(item => item.line !== latest || String(item.line) === chosenTip).map(item => {
    const option = element('option', [item.line === latest ? 'Pinned' : 'Branch', item.id || `line ${item.line}`,
      displayDate(item.timestamp)].filter(Boolean).join(' · '));
    option.value = item.line;
    return option;
  }));
  branch.value = chosenTip;
  branchControl.hidden = branch.options.length < 2;
}

function filters() {
  const params = new URLSearchParams({ tier: tier.value, order: order.value, errors: errors.checked ? '1' : '0' });
  if (usage.checked) params.set('usage', '1');
  return params;
}

function rememberView() {
  const params = filters();
  if (params.get('tier') === '2') params.delete('tier');
  if (params.get('order') === 'asc') params.delete('order');
  if (params.get('errors') === '1') params.delete('errors');
  if (chosenTip) params.set('tip', chosenTip);
  history.replaceState(history.state, '', `${location.pathname}${params.size ? `?${params}` : ''}`);
}

async function show(offset = 0, refresh = false) {
  request?.abort();
  const pending = request = new AbortController();
  const params = filters();
  const selectedTip = offset ? pageState?.tip : chosenTip;
  if (selectedTip) params.set('tip', selectedTip);
  if (offset) params.set('offset', offset);
  else {
    entries.replaceChildren();
    more.hidden = true;
    pageState = null;
  }
  const fromMore = offset && document.activeElement === more;
  more.disabled = true;
  entries.setAttribute('aria-busy', 'true');
  status.textContent = offset ? 'Loading more entries…' : 'Loading transcript…';
  try {
    const data = await read(`/api/pi-sessions/${key}?${params}`, pending.signal);
    if (pending.signal.aborted) return;
    if (!offset) {
      renderHeader(data);
      if ((!opened || refresh) && data.summary.unread) void markThisRead();
      opened = true;
    }
    const batch = pageView(data.entries);
    const firstNew = batch.firstElementChild;
    entries.append(batch);
    if (fromMore && firstNew && (document.activeElement === more || document.activeElement === document.body)) {
      firstNew.tabIndex = -1;
      firstNew.focus();
    }
    const count = (pageState?.count ?? 0) + data.entries.length;
    pageState = { tip: data.tip, nextOffset: data.nextOffset, count };
    more.hidden = data.nextOffset === null;
    const empty = tier.value === '1' && !data.summary.managed ? 'Goal & reports are only available for managed sessions.' : 'No entries match this view.';
    status.textContent = [count ? `${count} ${count === 1 ? 'entry' : 'entries'} shown${more.hidden ? '' : ' · more available'}` : empty,
      data.unreadable ? `${data.unreadable} unreadable JSONL ${data.unreadable === 1 ? 'record' : 'records'} skipped.` : ''].filter(Boolean).join(' · ');
  } catch (error) {
    if (!pending.signal.aborted) status.textContent = error.message;
  } finally {
    if (!pending.signal.aborted) {
      more.disabled = false;
      entries.setAttribute('aria-busy', 'false');
    }
  }
}

markReadButton.addEventListener('click', () => void markThisRead());
byId('detail-refresh').addEventListener('click', () => { chosenTip = ''; rememberView(); void show(0, true); });
for (const control of [tier, order, branch, errors, usage]) control.addEventListener('change', () => {
  if (control === branch) chosenTip = branch.value;
  rememberView();
  void show();
});
more.addEventListener('click', () => { if (pageState?.nextOffset) void show(pageState.nextOffset); });
void show();
