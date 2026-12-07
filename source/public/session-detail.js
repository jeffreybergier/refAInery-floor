const title = byId('session-title'), status = byId('session-status'), header = byId('session-header');
const entries = byId('session-entries'), branch = byId('branch-tip'), more = byId('session-more');
const liveEntries = byId('session-live-entries'), newMessages = byId('session-new');
const tier = byId('session-tier'), order = byId('session-order'), errors = byId('session-errors'), usage = byId('session-usage');
const branchControl = byId('branch-control'), markReadButton = byId('detail-mark-read');
const followupForm = byId('session-followup'), followupPrompt = byId('followup-prompt');
const followupSend = byId('followup-send'), followupStatus = byId('followup-status');
const key = location.pathname.split('/').pop();
// @relation(RF-SW-FLOOR-056, scope=range_start, role=Implementation)
const query = new URLSearchParams(location.search);
tier.value = /^[1-4]$/.test(query.get('tier')) ? query.get('tier') : '2';
order.value = query.get('order') === 'desc' ? 'desc' : 'asc';
errors.checked = query.get('errors') !== '0';
usage.checked = query.get('usage') === '1';
let chosenTip = /^[1-9]\d{0,8}$/.test(query.get('tip')) ? query.get('tip') : '';
// @relation(RF-SW-FLOOR-056, scope=range_end)
let request, pageState, markRequest, opened = false;
let cursor, busy = false, dirty = false, branchOptions;
let followup = null, sending = false, sendError = '';

// @relation(RF-SW-FLOOR-052, scope=range_start, role=Implementation)
function positionFollowup() {
  const next = order.value === 'desc' ? entries : newMessages;
  if (followupForm.nextElementSibling !== next) next.before(followupForm);
}

function renderFollowup() {
  followupForm.hidden = followup == null || !!chosenTip;
  followupSend.disabled = sending || followup === 'running' || !followupPrompt.value.trim();
  followupStatus.textContent = sending ? 'Sending…' : sendError || (followup === 'running' ? 'Pi is replying…' :
    followup === 'failed' ? 'Pi did not finish successfully. Check the transcript before retrying.' : '');
}

followupPrompt.addEventListener('input', () => { sendError = ''; renderFollowup(); });
followupForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (followupForm.hidden || followupSend.disabled) return;
  const prompt = followupPrompt.value;
  sending = true;
  sendError = '';
  renderFollowup();
  try {
    const response = await fetch(`/api/pi-sessions/${key}/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Refainery-Request': 'submit' },
      body: JSON.stringify({ prompt }),
    });
    if (!response.ok) throw new Error((await response.json()).error);
    if (followupPrompt.value === prompt) followupPrompt.value = '';
  } catch (error) {
    sendError = error.message || 'Could not send the follow-up.';
  } finally {
    sending = false;
    renderFollowup();
    void updateLive();
  }
});

// @relation(RF-SW-FLOOR-052, scope=range_end)

// @relation(RF-SW-FLOOR-053, scope=range_start, role=Implementation)
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const dollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 8 });
const dollarsAndCents = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });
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

// @relation(RF-SW-FLOOR-053, scope=range_end)

let statisticsRevision, statisticsRequest, statisticsData;
let usageByAgent = new Map();
const statisticsStatus = byId('statistics-status'), statisticsScope = byId('statistics-session-scope');
const agentStatus = {
  staged: 'Staged', ready: 'Queued', running: 'Running', waiting: 'Waiting on subagents', complete: 'Completed',
  completed: 'Completed', failed: 'Failed', blocked: 'Blocked', interrupted: 'Interrupted',
};
const statsNumber = value => number.format(value);

function recorded(totals, field, format = statsNumber) {
  const { value, recorded } = totals.metrics[field];
  if (value === null) return totals.records ? 'Not recorded' : '—';
  return format(value) + (recorded < totals.records ? ` (${statsNumber(recorded)} of ${statsNumber(totals.records)} records)` : '');
}

function recordedSpan(ms) {
  if (ms === null) return 'Not recorded';
  if (ms < 1000) return `${statsNumber(ms)} ms`;
  const seconds = Math.floor(ms / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
  return [hours && `${statsNumber(hours)}h`, minutes % 60 && `${minutes % 60}m`, seconds % 60 && `${seconds % 60}s`]
    .filter(Boolean).join(' ');
}

function costMetric(usage) {
  const { recorded: count } = usage.metrics.cost;
  const label = !count ? 'Cost' : usage.providerCostRecords === count ? 'Reported Cost'
    : usage.providerCostRecords ? 'Reported + Estimated Cost' : 'Estimated Cost';
  return [label, recorded(usage, 'cost', value => dollars.format(value))];
}

function tokenBreakdown(usage) {
  return [
    ['Uncached Input', recorded(usage, 'input')], ['Output', recorded(usage, 'output')],
    ['Reasoning (as Recorded)', recorded(usage, 'reasoning')], ['Cache Read', recorded(usage, 'cacheRead')],
    ['Cache Write', recorded(usage, 'cacheWrite')], costMetric(usage),
  ];
}

function statCards(items) {
  const list = element('dl', null, 'statistics-kpis');
  for (const [label, value, note, color] of items) {
    const card = element('div', null, `statistics-kpi statistics-${color}`);
    const detail = element('dd');
    detail.append(element('span', value), element('small', note, 'statistics-note'));
    card.append(element('dt', label), detail);
    list.append(card);
  }
  return list;
}

function chartNode(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

function chartTitle(node, text) {
  const title = chartNode('title');
  title.textContent = text;
  node.append(title);
}

function legendLabel(label, color) {
  const key = element('span', null, 'statistics-key');
  const swatch = element('span', null, `statistics-swatch statistics-${color}`);
  swatch.setAttribute('aria-hidden', 'true');
  key.append(swatch, label);
  return key;
}

const activityDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
const compactNumber = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });

const activityBars = [['responses', 'Assistant Responses', 'cyan'], ['toolCalls', 'Tool Requests', 'amber']];
const activityMarkers = [['toolErrors', 'Tool Errors', 'rose'], ['compactions', 'Compactions', 'violet']];
const delegationEvents = [['subagentSpawns', 'Subagent Spawns', 'mint'], ['subagentReturns', 'Subagent Returns', 'blue']];
const activityLabel = (label, value) => `${label}: ${statsNumber(value)}`;

function delegationChart(spans, first, width) {
  if (!spans.length) return null;
  const laneEnds = [];
  const start = span => Math.min(span.startMs ?? span.endMs, span.endMs ?? span.startMs);
  const x = ms => 420 * (ms - first) / width;
  const chart = chartNode('svg', { preserveAspectRatio: 'none', role: 'img',
    'aria-label': 'Subagents: accepted spawns and reports received' });
  for (const { title, startMs, endMs } of [...spans].sort((a, b) => start(a) - start(b))) {
    const left = start({ startMs, endMs });
    let lane = laneEnds.findIndex(end => x(left) - x(end) > 8);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = Math.max(startMs ?? endMs, endMs ?? startMs);
    const y = lane * 15 + 8;
    const group = chartNode('g');
    const timestamp = ms => ms === null ? 'not plotted' : activityDate.format(new Date(ms));
    chartTitle(group, `${title} · Spawn: ${timestamp(startMs)} · Return: ${timestamp(endMs)}`);
    if (startMs !== null && endMs !== null && startMs <= endMs) {
      group.append(chartNode('line', { x1: x(startMs), x2: x(endMs), y1: y, y2: y, class: 'statistics-stroke' }));
    }
    if (startMs !== null) group.append(chartNode('line', { x1: x(startMs), x2: x(startMs), y1: y - 4, y2: y + 4,
      class: 'statistics-stroke statistics-spawn-tick' }));
    // A non-scaling round cap stays circular when the timeline stretches.
    if (endMs !== null) group.append(chartNode('path', { d: `M ${x(endMs)} ${y} h 0`,
      class: 'statistics-stroke statistics-return-dot' }));
    chart.append(group);
  }
  const height = laneEnds.length * 15 + 1;
  chart.setAttribute('viewBox', `0 0 420 ${height}`);
  chart.setAttribute('height', `${height * .056}rem`);
  const strip = element('div', null, 'statistics-delegations statistics-mint');
  strip.append(element('p', 'Subagents · Spawn → Return', 'statistics-note'), chart);
  return strip;
}

function activityChart({ activity, firstActivity, lastActivity }) {
  if (!activity) return element('p', 'Activity chart data is unavailable.', 'statistics-note statistics-empty');
  const { widthMs, buckets, undated, delegations = [] } = activity;
  const all = [...activityBars, ...activityMarkers, ...delegationEvents];
  const totals = all.map(([field, label, color]) => [field, label, color, buckets.reduce((sum, bucket) => sum + (bucket[field] ?? 0), 0)]);
  const missing = all.filter(([field]) => undated[field]).map(([field, label]) => activityLabel(label, undated[field]));
  const unplotted = missing.length ? `Not plotted (no timestamp): ${missing.join(' · ')}` : '';
  if (!totals.some(([, , , count]) => count)) return element('p', unplotted || 'No saved activity to plot.', 'statistics-note statistics-empty');

  const peak = Math.max(0, ...buckets.map(bucket => Math.max(bucket.responses, bucket.toolCalls)));
  const markers = totals.slice(activityBars.length, activityBars.length + activityMarkers.length).filter(([, , , count]) => count);
  const barHeight = peak ? 100 : 0, laneHeight = 18, chartHeight = barHeight + markers.length * laneHeight;
  const legend = element('div', null, 'statistics-legend');
  for (const [, label, color, count] of [...totals.slice(0, activityBars.length), ...markers]) {
    if (count) legend.append(legendLabel(activityLabel(label, count), color));
  }
  const chart = chartNode('svg', { viewBox: `0 0 420 ${chartHeight}`, height: `${chartHeight * .056}rem`, preserveAspectRatio: 'none', role: 'img',
    'aria-label': `Saved activity per ${recordedSpan(widthMs)} bucket. Bars show counts; markers show which buckets contain each event.` });
  if (peak) for (const y of [1, 50, 99]) chart.append(chartNode('line', { x1: 0, x2: 420, y1: y, y2: y, class: 'statistics-gridline' }));
  const slot = 420 / buckets.length, barWidth = Math.min(16, slot * .34);
  for (const [index, bucket] of buckets.entries()) {
    const group = chartNode('g', { class: 'statistics-bucket' });
    const start = new Date(Date.parse(firstActivity) + index * widthMs);
    const counts = totals.filter(([field]) => bucket[field]).map(([field, label]) => activityLabel(label, bucket[field]));
    chartTitle(group, `${activityDate.format(start)} · ${counts.join(' · ') || 'No plotted activity'}`);
    const center = (index + .5) * slot;
    for (const [series, [field, , color]] of activityBars.entries()) {
      if (!bucket[field]) continue;
      const height = 98 * bucket[field] / peak, x = series ? center + 1 : center - barWidth - 1;
      group.append(chartNode('rect', { x, y: 99 - height, width: barWidth, height, class: `statistics-${color} statistics-fill` }));
    }
    for (const [lane, [field, , color]] of markers.entries()) {
      if (!bucket[field]) continue;
      const y = barHeight + (lane + .5) * laneHeight;
      group.append(chartNode('rect', { x: center - 5, y: y - 5, width: 10, height: 10, rx: 3,
        class: `statistics-${color} statistics-fill` }));
    }
    group.append(chartNode('rect', { x: index * slot, y: 0, width: slot, height: chartHeight, class: 'statistics-hit-area' }));
    chart.append(group);
  }
  const scale = element('div', null, 'statistics-scale');
  scale.setAttribute('aria-hidden', 'true');
  if (peak) scale.append(element('span', compactNumber.format(peak)), element('span', '0'));
  const layout = element('div', null, 'statistics-plot');
  if (chartHeight) layout.append(scale, chart);
  const strip = delegationChart(delegations, Date.parse(firstActivity), widthMs * buckets.length);
  if (strip) layout.append(strip);
  const bounds = element('div', null, 'statistics-times');
  const time = iso => {
    const node = element('time', activityDate.format(new Date(iso)));
    node.dateTime = iso;
    return node;
  };
  bounds.append(time(firstActivity));
  if (lastActivity !== firstActivity) bounds.append(time(lastActivity));
  const caption = `${statsNumber(buckets.length)} ${buckets.length === 1 ? 'bucket' : 'buckets'} · Up to ${recordedSpan(widthMs)} each · Local time` +
    (markers.length ? ' · Markers show presence; hover for counts' : '') + (unplotted ? ` · ${unplotted}` : '');
  const body = element('div');
  body.append(legend, layout, bounds, element('p', caption, 'statistics-note'));
  return body;
}

function tokenChart(usage) {
  const fields = [['Uncached Input', usage.metrics.input, 'violet'], ['Output', usage.tokenMix.output, 'amber'],
    ['Reasoning', usage.tokenMix.reasoning, 'cyan']];
  const total = fields.reduce((sum, [, { value }]) => sum + (value ?? 0), 0);
  const body = element('div');
  const layout = element('div', null, 'statistics-mix-layout');
  const ring = chartNode('svg', { viewBox: '0 0 120 120', class: 'statistics-ring', 'aria-hidden': 'true' });
  const circle = { cx: 60, cy: 60, r: 47, fill: 'none', 'stroke-width': 14, pathLength: 100 };
  ring.append(chartNode('circle', { ...circle, class: 'statistics-ring-track' }));
  const legend = element('dl', null, 'statistics-mix-legend');
  let offset = 0;
  for (const [label, { value, recorded }, color] of fields) {
    const ratio = total && value ? value / total : 0;
    if (ratio) {
      const length = ratio * 100;
      ring.append(chartNode('circle', { ...circle, transform: 'rotate(-90 60 60)', class: `statistics-${color} statistics-stroke`,
        'stroke-dasharray': `${length} ${100 - length}`, 'stroke-dashoffset': -offset }));
      offset += length;
    }
    const row = element('div');
    const name = element('dt');
    name.append(legendLabel(label, color));
    if (value !== null && recorded < usage.records) name.append(element('span', ' · partial', 'statistics-note'));
    const share = ratio > 0 && ratio < .001 ? '<0.1%' : ratio > .999 && ratio < 1 ? '>99.9%' : percent.format(ratio);
    row.append(name, element('dd', value === null ? 'Not recorded' : `${statsNumber(value)}${total ? ` · ${share}` : ''}`));
    legend.append(row);
  }
  const dial = element('div', null, 'statistics-dial');
  const center = element('div', null, 'statistics-dial-value');
  center.setAttribute('aria-hidden', 'true');
  center.append(element('strong', total ? compactNumber.format(total) : '—'), element('span', 'in mix'));
  dial.append(ring, center);
  layout.append(dial, legend);
  const { read, total: input, recorded: cacheRecords } = usage.inputCache;
  const rate = input ? percent.format(read / input) : cacheRecords ? '—' : 'Not recorded';
  const coverage = input && cacheRecords < usage.records
    ? ` · ${statsNumber(cacheRecords)} of ${statsNumber(usage.records)} records` : '';
  const totalInput = usage.totalInput.value === null ? 'Not recorded' : statsNumber(usage.totalInput.value) +
    (cacheRecords < usage.records ? ' · partial' : '');
  body.append(layout, metrics([['Total Input Tokens', totalInput], ['Input Token Cache Rate', rate + coverage]]));
  return body;
}

function renderStatistics(data) {
  const { usage, assistantUsage, otherUsage } = data;
  const cost = usage.metrics.cost;
  const [costLabel] = costMetric(usage);
  const headlineCostLabel = ({ 'Estimated Cost': 'Estimated real cost', 'Reported Cost': 'Reported cost',
    'Reported + Estimated Cost': 'Reported + estimated cost' })[costLabel] ?? costLabel;
  const costNote = cost.value === null ? 'Cost unavailable' : headlineCostLabel + (cost.recorded < usage.records
    ? ` · ${statsNumber(cost.recorded)} of ${statsNumber(usage.records)} records` : '');
  const baseline = data.baseline;
  const notes = [];
  if (baseline?.value != null) {
    notes.push(baseline.stale ? 'Estimated at cached list rates' : 'Estimated at current list rates');
    if (baseline.proxiesUsed?.length) notes.push(`Proxy: ${baseline.proxiesUsed.join(', ')}`);
    if (baseline.priced < baseline.totalRecords || data.missing || data.unreadable) {
      notes.push(`Partial · ${statsNumber(baseline.priced)} of ${statsNumber(baseline.totalRecords)} saved usage records priced`);
    }
  } else notes.push(baseline?.fetchedAt ? 'No saved usage could be priced' : 'Catalog unavailable');
  const cards = statCards([
    ['Recorded Span', recordedSpan(data.spanMs), 'First to last saved activity', 'violet'],
    ['Total Cost', cost.value === null ? '—' : dollars.format(cost.value), costNote, 'mint'],
    ['OpenRouter Baseline', baseline?.value == null ? '—' : dollarsAndCents.format(baseline.value), 'Estimated price if run on OpenRouter', 'cyan'],
  ]);
  if (baseline?.fetchedAt) notes.push(`OpenRouter prices fetched ${displayDate(baseline.fetchedAt)}`);
  cards.lastElementChild.title = notes.join(' · ');
  byId('statistics-headline').replaceChildren(cards);
  byId('statistics-activity-plot').replaceChildren(activityChart(data));
  byId('statistics-token-mix').replaceChildren(tokenChart(usage));
  byId('statistics-usage').replaceChildren(metrics([
    ['First Recorded', data.firstActivity ? displayDate(data.firstActivity) : 'Not recorded'],
    ['Last Recorded', data.lastActivity ? displayDate(data.lastActivity) : 'Not recorded'],
    ['Assistant Tokens', recorded(assistantUsage, 'totalTokens')], ['Other Recorded Tokens', recorded(otherUsage, 'totalTokens')],
    ...tokenBreakdown(usage),
  ]));
  const models = document.createDocumentFragment();
  for (const model of data.byModel) {
    models.append(element('h3', `${model.provider ?? 'Unknown provider'} / ${model.model ?? 'Unknown model'}`),
      metrics([['Recorded Tokens', recorded(model.usage, 'totalTokens')], ...tokenBreakdown(model.usage)]));
  }
  byId('statistics-models').replaceChildren(models.childNodes.length ? models : element('p', 'No model usage recorded.', 'statistics-note'));
  byId('statistics-tools').replaceChildren(data.byTool.length ? metrics(data.byTool.map(({ name, calls }) =>
    [name ?? 'Unknown tool', statsNumber(calls)])) : element('p', 'No tool requests recorded.', 'statistics-note'));
  const warnings = [];
  if (data.missing) warnings.push(`${statsNumber(data.missing)} subagent ${data.missing === 1 ? 'transcript is' : 'transcripts are'} unavailable.`);
  if (data.unreadable) warnings.push(`${statsNumber(data.unreadable)} unreadable ${data.unreadable === 1 ? 'record' : 'records'} skipped.`);
  if (warnings.length) warnings.push('Statistics may be incomplete.');
  statisticsStatus.textContent = warnings.join(' ');
  byId('statistics-dashboard').hidden = byId('statistics-breakdown').hidden = false;
}

function renderStatisticsScope() {
  if (!statisticsData) return;
  const { rollup } = statisticsData;
  const combined = rollup && statisticsScope.value === 'tree';
  byId('statistics-scope-control').hidden = !rollup;
  byId('statistics-agents').hidden = !combined;
  renderStatistics(combined ? rollup : statisticsData);
  if (!combined) return;
  const table = element('table', null, 'statistics-agent-table');
  const headings = table.createTHead().insertRow();
  for (const name of ['Agent', 'Status', 'Recorded Tokens', 'Recorded Cost']) {
    const cell = element('th', name);
    cell.scope = 'col';
    headings.append(cell);
  }
  const rows = table.createTBody();
  for (const agent of rollup.agents) {
    const row = rows.insertRow();
    const name = element('th', null, `statistics-agent-depth-${Math.min(agent.depth, 4)}`);
    name.scope = 'row';
    if (!agent.depth) name.textContent = 'This session';
    else if (agent.key) {
      const link = element('a', agent.title);
      link.href = sessionURL(agent.key);
      name.append(link);
    } else name.textContent = agent.title;
    name.append(element('small', agent.agent, 'statistics-note'));
    row.append(name);
    row.insertCell().textContent = agentStatus[agent.status] ?? agent.status;
    row.insertCell().textContent = agent.usage ? recorded(agent.usage, 'totalTokens') : '—';
    row.insertCell().textContent = agent.usage ? recorded(agent.usage, 'cost', value => dollars.format(value)) : '—';
  }
  byId('statistics-agent-rows').replaceChildren(table);
}

statisticsScope.addEventListener('change', renderStatisticsScope);

async function refreshStatistics(revision) {
  if (statisticsRevision === revision || statisticsRequest?.revision === revision) return;
  statisticsRequest?.controller.abort();
  const pending = statisticsRequest = { revision, controller: new AbortController() };
  byId('session-statistics').hidden = false;
  if (!statisticsRevision) statisticsStatus.textContent = 'Loading statistics…';
  try {
    const data = await read(`/api/pi-sessions/${key}/statistics`, pending.controller.signal);
    if (statisticsRequest !== pending) return;
    statisticsData = data;
    usageByAgent = new Map(data.rollup?.agents.map(agent => [agent.id, agent.usage]));
    renderStatisticsScope();
    for (const card of document.querySelectorAll('[data-delegation]')) delegationCards.get(card)?.render();
    statisticsRevision = data.revision;
  } catch {
    if (statisticsRequest === pending) statisticsStatus.textContent = statisticsRevision
      ? 'Statistics could not refresh. Showing the last available totals.' : 'Statistics are unavailable.';
  } finally {
    if (statisticsRequest === pending) statisticsRequest = null;
  }
}

// @relation(RF-SW-FLOOR-054, scope=range_start, role=Implementation)
function entrySource(line, timestamp) {
  const source = element('span', null, 'transcript-source');
  if (timestamp) {
    const time = modifiedTime(timestamp);
    if (time.textContent) source.append(time, ' · ');
  }
  source.append(`#${line}`);
  return source;
}

// @relation(RF-SW-FLOOR-054, scope=range_end)

// @relation(RF-SW-FLOOR-053, scope=range_start, role=Implementation)
const CACHE_TTL_MS = 5 * 60 * 1000;
function cacheMissNotice(miss) {
  const cost = miss.missedCost >= 0.01 ? ` (~$${miss.missedCost.toFixed(2)})` : '';
  let label = 'Cache miss';
  if (miss.modelChanged) label = 'Cache miss after model switch';
  else if (miss.idleMs >= CACHE_TTL_MS) label = `Cache miss after ${Math.round(miss.idleMs / 60000)}m idle`;
  const notice = element('p', null, 'transcript-cache-miss');
  notice.append(element('strong', label), document.createTextNode(`: ${statsNumber(miss.missedTokens)} tokens re-billed${cost}`));
  return notice;
}

function usageStrip({ line, timestamp, title, context, usage, cacheMiss }, linkedCount = 0) {
  const strip = element('div', null, 'transcript-usage');
  strip.dataset.kind = 'usage';
  const heading = element('header', null, 'transcript-usage-heading');
  heading.append(element('h2', title));
  if (linkedCount) {
    heading.append(element('span', `${linkedCount} linked ${linkedCount === 1 ? 'card' : 'cards'}`, 'transcript-usage-count'));
  }
  if (context) heading.append(element('span', context, 'transcript-context'));
  heading.append(entrySource(line, timestamp));
  strip.append(heading, ...(cacheMiss ? [cacheMissNotice(cacheMiss)] : []), usageView(usage));
  return strip;
}

// @relation(RF-SW-FLOOR-053, scope=range_end)

let nextPreviewId = 0;
const previewUpdates = new WeakMap();
const previewObserver = new ResizeObserver(changes => {
  for (const update of new Set(changes.map(({ target }) => previewUpdates.get(target)))) update?.();
});

function compactBody(card, content) {
  const viewport = element('div', null, 'transcript-preview');
  viewport.id = `transcript-preview-${++nextPreviewId}`;
  const toggle = element('button', 'Show more', 'transcript-preview-toggle');
  toggle.type = 'button';
  toggle.hidden = true;
  toggle.setAttribute('aria-controls', viewport.id);
  let expanded = false;
  const update = () => {
    const clipped = !expanded && content.getBoundingClientRect().height > viewport.getBoundingClientRect().height + 0.5;
    viewport.classList.toggle('transcript-preview-clipped', clipped);
    toggle.hidden = !expanded && !clipped;
  };
  const setExpanded = value => {
    expanded = value;
    viewport.classList.toggle('transcript-preview-expanded', expanded);
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? 'Show less' : 'Show more';
    update();
  };
  toggle.setAttribute('aria-expanded', 'false');
  toggle.addEventListener('click', () => {
    setExpanded(!expanded);
    if (!expanded && !toggle.hidden) toggle.scrollIntoView({ block: 'nearest' });
  });
  // Keyboard navigation must not leave a focused link clipped below the preview.
  viewport.addEventListener('focusin', ({ target }) => {
    if (!expanded && target.getBoundingClientRect().bottom > viewport.getBoundingClientRect().bottom) {
      setExpanded(true);
      target.scrollIntoView({ block: 'nearest' });
    }
  });
  viewport.append(content);
  card.append(viewport, toggle);
  for (const node of [viewport, content]) {
    previewUpdates.set(node, update);
    previewObserver.observe(node);
  }
}

const delegationCards = new WeakMap();

function updateDelegations(timeline, delegations) {
  const byAgent = new Map(delegations?.map(child => [child.id, child]));
  for (const card of timeline.querySelectorAll('[data-delegation]')) {
    const child = byAgent.get(card.dataset.delegation);
    if (child && card.closest('.transcript-timeline') === timeline) delegationCards.get(card)?.update(child);
  }
}

function delegationPanel(item, id, child, params, managed) {
  const panel = element('div', null, 'transcript-delegation-panel');
  const label = element('div', 'Child transcript', 'transcript-delegation-label');
  const badge = element('span', null, 'transcript-context');
  label.append(badge);
  const actions = element('div', null, 'transcript-delegation-actions');
  const link = element('a', 'Open full session ↗');
  const message = element('p', null, 'transcript-status');
  message.setAttribute('role', 'status');
  const timeline = element('div', null, 'transcript-timeline transcript-child-timeline');
  timeline.setAttribute('aria-label', 'Child transcript');
  timeline.setAttribute('role', 'region');
  const moreChild = element('button', 'Load more child entries', 'btn btn-sm btn-outline-secondary');
  const retry = element('button', 'Retry loading child entries', 'btn btn-sm btn-outline-secondary');
  moreChild.type = retry.type = 'button';
  actions.append(link, retry);
  panel.append(label, actions, message, timeline, moreChild);
  item.dataset.delegation = id;
  item.append(panel);

  const desc = params.get('order') === 'desc';
  let request, shown, cursor, pageTip, nextOffset, firstLive, failed;
  const render = () => {
    const tokenUsage = usageByAgent.get(id);
    const tokens = tokenUsage?.metrics.totalTokens.value != null ? `${recorded(tokenUsage, 'totalTokens')} tokens` : '';
    badge.textContent = [child && (agentStatus[child.status] ?? child.status), tokens].filter(Boolean).join(' · ');
    const target = child?.transcript;
    link.hidden = !target;
    if (target) link.href = `${sessionURL(target.key)}?${params}`;
    moreChild.hidden = nextOffset == null;
    moreChild.disabled = !!request;
    retry.hidden = !failed;
    if (!target) message.textContent = 'No saved child transcript available.';
  };
  function update(next) {
    const changed = child?.transcript?.key !== next?.transcript?.key;
    if (changed) {
      request?.abort();
      timeline.removeAttribute('aria-busy');
      request = shown = cursor = pageTip = nextOffset = firstLive = failed = undefined;
      replaceCards(timeline);
      message.textContent = '';
    }
    child = next;
    render();
    refresh();
  }
  function refresh() {
    const target = child?.transcript;
    if (target && target.revision !== shown && target.revision !== failed?.revision) {
      void load(cursor ? 'live' : 'first');
    }
  }
  async function load(mode = 'first', offset = 0) {
    const target = child?.transcript;
    if (!target || request || !item.isConnected) return;
    const pending = request = new AbortController();
    failed = undefined;
    const query = new URLSearchParams(params);
    if (mode === 'more') {
      query.set('offset', offset);
      if (pageTip) query.set('tip', pageTip);
    } else if (mode === 'live') query.set('after', cursor);
    const moveFocus = mode === 'more' && document.activeElement === moreChild;
    render();
    if (mode !== 'live') {
      message.textContent = 'Loading child transcript…';
      timeline.setAttribute('aria-busy', 'true');
    }
    try {
      const data = await read(`/api/pi-sessions/${target.key}?${query}`, pending.signal);
      if (pending.signal.aborted) return;
      const saved = data.summary.managed;
      if (!saved || saved.agentId !== id || saved.sessionId !== target.sessionId ||
          saved.runId !== managed.runId || saved.requestId !== managed.requestId) throw new Error('Saved child transcript is unavailable.');
      const batch = pageView(data, params);
      const first = batch.firstElementChild;
      if (mode === 'more') {
        // Fill the gap before entries that arrived while paging oldest-first.
        timeline.insertBefore(batch, firstLive ?? null);
        nextOffset = data.nextOffset;
        if (nextOffset === null) firstLive = undefined;
      } else {
        if (mode === 'live' && !data.reset) {
          if (desc) timeline.prepend(batch);
          else {
            if (nextOffset !== null && !firstLive) firstLive = first;
            timeline.append(batch);
          }
        } else {
          replaceCards(timeline, batch);
          firstLive = undefined;
          pageTip = data.pageTip;
          nextOffset = data.nextOffset;
        }
        cursor = data.cursor;
        // A burst can require several requests before this revision is fully shown.
        if (!data.deltaMore) shown = target.revision;
      }
      if (moveFocus && first && (document.activeElement === moreChild || document.activeElement === document.body)) {
        first.tabIndex = -1;
        first.focus();
      }
      updateDelegations(timeline, data.delegations);
      message.textContent = timeline.hasChildNodes() ? '' : 'No child entries match this view.';
    } catch (error) {
      if (!pending.signal.aborted) {
        failed = { mode, offset, revision: target.revision };
        message.textContent = error.message;
      }
    } finally {
      if (!pending.signal.aborted) {
        request = undefined;
        timeline.setAttribute('aria-busy', 'false');
        render();
        refresh();
      }
    }
  }
  moreChild.addEventListener('click', () => void load('more', nextOffset));
  retry.addEventListener('click', () => { if (failed) void load(failed.mode, failed.offset); });
  delegationCards.set(item, { update, render, abort: () => request?.abort() });
  render();
  // Start after the transcript page inserts the card, including nested and live pages.
  queueMicrotask(() => void load());
  return panel;
}

function replaceCards(timeline, ...children) {
  for (const card of timeline.querySelectorAll('[data-delegation]')) delegationCards.get(card)?.abort();
  for (const node of timeline.querySelectorAll('.transcript-preview, .transcript-body')) {
    previewObserver.unobserve(node);
    previewUpdates.delete(node);
  }
  timeline.replaceChildren(...children);
}

// @relation(RF-SW-FLOOR-054, scope=range_start, role=Implementation)
function entryView({ line, timestamp, kind, title, context, failed, body, delegationId }, scoped, projection) {
  const item = element('article', null, `transcript-card${failed ? ' transcript-failed' : ''}`);
  item.dataset.kind = kind;
  const heading = element('header', null, 'transcript-card-header');
  heading.append(element('h2', title));
  if (context) heading.append(element('span', context, 'transcript-context'));
  heading.append(entrySource(line, scoped ? undefined : timestamp));
  item.append(heading);
  const panel = delegationId ? delegationPanel(item, delegationId, projection.children.get(delegationId),
    projection.params, projection.managed) : null;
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
    if (panel) {
      const goal = element('div', null, 'transcript-delegation-goal');
      goal.append(element('strong', 'Delegated goal'));
      compactBody(goal, content);
      panel.prepend(goal);
    } else compactBody(item, content);
  }
  return item;
}

// @relation(RF-SW-FLOOR-054, scope=range_end)

// @relation(RF-SW-FLOOR-053, scope=range_start, role=Implementation)
function pageView({ entries: cards, delegations, summary }, params = filters()) {
  const batch = document.createDocumentFragment();
  const projection = { params, managed: summary.managed, children: new Map(delegations?.map(child => [child.id, child])) };
  for (let start = 0; start < cards.length;) {
    const { line } = cards[start];
    let end = start + 1;
    while (cards[end]?.line === line) end++;
    const scoped = cards.slice(start, end);
    const usage = scoped.find(card => card.kind === 'usage');
    if (!usage) {
      for (const card of scoped) batch.append(entryView(card, false, projection));
    } else if (scoped.length === 1) {
      batch.append(usageStrip(usage));
    } else {
      const group = element('div', null, 'transcript-scope');
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', `Pi entry #${line} and its usage`);
      const messages = element('div', null, 'transcript-scope-messages');
      for (const card of scoped) if (card !== usage) messages.append(entryView(card, true, projection));
      const strip = usageStrip(usage, scoped.length - 1);
      if (scoped[0] === usage) group.append(strip, messages);
      else group.append(messages, strip);
      batch.append(group);
    }
    start = end;
  }
  return batch;
}

// @relation(RF-SW-FLOOR-053, scope=range_end)

// @relation(RF-SW-FLOOR-055, scope=range_start, role=Implementation)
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

// @relation(RF-SW-FLOOR-055, scope=range_end)

function renderHeader({ summary, tips, latest, job, followup: nextFollowup, statisticsRevision }) {
  void refreshStatistics(statisticsRevision);
  followup = nextFollowup;
  renderFollowup();
  title.textContent = summary.title;
  document.title = `${summary.title} · refAInery`;
  const metadata = element('div', null, 'transcript-meta');
  // @relation(RF-SW-FLOOR-055, scope=range_start, role=Implementation)
  if (summary.unread) metadata.append(unreadBadge());
  const receipt = element('span', summary.readAt ? `Last read ${displayDate(summary.readAt)}` : 'Never read');
  receipt.id = 'session-receipt';
  // @relation(RF-SW-FLOOR-055, scope=range_end)
  metadata.append(sessionBadge(summary.managed));
  if (summary.managed) metadata.append(element('span', summary.managed.agentId, 'transcript-context'));
  if (job) metadata.append(element('span', job.cancelRequested && ['starting', 'running'].includes(job.status) ? 'Cancelling' : job.status,
    'transcript-context text-capitalize'));
  const modified = element('span', 'Modified ');
  modified.append(modifiedTime(summary.modified));
  metadata.append(modified, receipt);
  header.replaceChildren(metadata, element('p', summary.cwd, 'transcript-workspace'));
  // @relation(RF-SW-FLOOR-055, scope=line, role=Implementation)
  markReadButton.hidden = !summary.unread;
  // @relation(RF-SW-FLOOR-056, scope=range_start, role=Implementation)
  const options = tips.filter(item => item.line !== latest || String(item.line) === chosenTip).map(item => [item.line,
    [item.line === latest ? 'Pinned' : 'Branch', item.id || `line ${item.line}`, displayDate(item.timestamp)].filter(Boolean).join(' · ')]);
  const signature = JSON.stringify(options);
  if (branchOptions !== signature) {
    branchOptions = signature;
    branch.replaceChildren(new Option('Follow latest', ''), ...options.map(([line, label]) => new Option(label, line)));
  }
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

// @relation(RF-SW-FLOOR-056, scope=range_end)

// @relation(RF-SW-FLOOR-057, scope=range_start, role=Implementation)
function updateStatus(data) {
  const count = pageState.count;
  more.hidden = pageState.nextOffset === null;
  const empty = tier.value === '1' && !data.summary.managed ? 'Goal & reports are only available for managed sessions.' : 'No entries match this view.';
  status.textContent = [count ? `${count} ${count === 1 ? 'entry' : 'entries'} shown${more.hidden ? '' : ' · more available'}` : empty,
    data.unreadable ? `${data.unreadable} unreadable JSONL ${data.unreadable === 1 ? 'record' : 'records'} skipped.` : ''].filter(Boolean).join(' · ');
}

// @relation(RF-SW-FLOOR-057, scope=range_end)

// @relation(RF-SW-FLOOR-058, scope=range_start, role=Implementation)
function clearLive() {
  replaceCards(liveEntries);
  liveEntries.hidden = newMessages.hidden = true;
}

function setFirstPage(data, batch) {
  replaceCards(entries, batch);
  clearLive();
  cursor = data.cursor;
  pageState = { tip: data.pageTip, nextOffset: data.nextOffset, count: data.entries.length };
  updateStatus(data);
}

// @relation(RF-SW-FLOOR-058, scope=range_end)

// @relation(RF-SW-FLOOR-057, scope=range_start, role=Implementation)
async function show(offset = 0, refresh = false) {
  request?.abort();
  const pending = request = new AbortController();
  busy = true;
  const params = filters();
  const selectedTip = offset ? pageState?.tip : chosenTip;
  if (selectedTip) params.set('tip', selectedTip);
  if (offset) params.set('offset', offset);
  else if (!refresh) {
    replaceCards(entries);
    clearLive();
    more.hidden = true;
    cursor = pageState = null;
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
      // @relation(RF-SW-FLOOR-055, scope=line, role=Implementation)
      if ((!opened || refresh) && data.summary.unread) void markThisRead();
      opened = true;
    }
    const batch = pageView(data);
    if (!offset) setFirstPage(data, batch);
    else {
      const firstNew = batch.firstElementChild;
      entries.append(batch);
      updateDelegations(entries, data.delegations);
      updateDelegations(liveEntries, data.delegations);
      // @relation(RF-SW-FLOOR-058, scope=range_start, role=Implementation)
      if (data.nextOffset === null && liveEntries.hasChildNodes()) {
        entries.append(...liveEntries.children);
        liveEntries.hidden = true;
      }
      // @relation(RF-SW-FLOOR-058, scope=range_end)
      if (fromMore && firstNew && (document.activeElement === more || document.activeElement === document.body)) {
        firstNew.tabIndex = -1;
        firstNew.focus();
      }
      pageState.nextOffset = data.nextOffset;
      pageState.count += data.entries.length;
      updateStatus(data);
    }
  } catch (error) {
    if (!pending.signal.aborted) status.textContent = error.message;
  } finally {
    if (!pending.signal.aborted) {
      busy = false;
      more.disabled = false;
      entries.setAttribute('aria-busy', 'false');
      if (dirty) void updateLive();
    }
  }
}

// @relation(RF-SW-FLOOR-057, scope=range_end)

// @relation(RF-SW-FLOOR-059, scope=range_start, role=Implementation)
function liveEdge() {
  return order.value === 'desc' ? entries.firstElementChild : (liveEntries.lastElementChild ?? entries.lastElementChild);
}

// @relation(RF-SW-FLOOR-059, scope=range_end)

// @relation(RF-SW-FLOOR-058, scope=range_start, role=Implementation)
async function updateLive() {
  dirty = true;
  if (busy || document.hidden) return;
  dirty = false;
  if (!cursor) { void show(); return; }
  const pending = request = new AbortController();
  busy = true;
  const params = filters();
  if (chosenTip) params.set('tip', chosenTip);
  params.set('after', cursor);
  try {
    const data = await read(`/api/pi-sessions/${key}?${params}`, pending.signal);
    if (pending.signal.aborted) return;
    renderHeader(data);
    if (data.reset) {
      setFirstPage(data, pageView(data));
      return;
    }
    updateDelegations(entries, data.delegations);
    updateDelegations(liveEntries, data.delegations);
    cursor = data.cursor;
    if (data.deltaMore) dirty = true;
    if (data.entries.length) {
      const desc = order.value === 'desc';
      const edge = liveEdge();
      const rect = edge?.getBoundingClientRect();
      const separated = !desc && pageState.nextOffset !== null;
      // @relation(RF-SW-FLOOR-059, scope=range_start, role=Implementation)
      const following = !document.hidden && window.getSelection()?.isCollapsed && (!separated || !liveEntries.hidden) && (!rect ||
        (desc ? rect.top >= 0 && rect.top < innerHeight : rect.bottom >= 0 && rect.bottom <= innerHeight + 32));
      // @relation(RF-SW-FLOOR-059, scope=range_end)
      const batch = pageView(data);
      if (desc) {
        entries.prepend(batch);
        // @relation(RF-SW-FLOOR-059, scope=range_start, role=Implementation)
        if (!following && rect && rect.top < 0) window.scrollBy(0, edge.getBoundingClientRect().top - rect.top);
        if (following && liveEdge().getBoundingClientRect().top < 0) liveEdge().scrollIntoView({ block: 'start' });
        // @relation(RF-SW-FLOOR-059, scope=range_end)
      } else if (separated) {
        liveEntries.hidden = false;
        liveEntries.append(batch);
      } else entries.append(batch);
      pageState.count += data.entries.length;
      // @relation(RF-SW-FLOOR-059, scope=range_start, role=Implementation)
      if (following && !desc) liveEdge()?.scrollIntoView({ block: 'end' });
      if (!following) newMessages.hidden = false;
      // @relation(RF-SW-FLOOR-059, scope=range_end)
    }
    updateStatus(data);
  } catch (error) {
    if (!pending.signal.aborted) status.textContent = error.message;
  } finally {
    if (!pending.signal.aborted) {
      busy = false;
      if (dirty) void updateLive();
    }
  }
}

// @relation(RF-SW-FLOOR-058, scope=range_end)

// @relation(RF-SW-FLOOR-059, scope=range_start, role=Implementation)
newMessages.addEventListener('click', () => {
  const edge = liveEdge();
  if (edge) {
    edge.tabIndex = -1;
    edge.focus({ preventScroll: true });
    edge.scrollIntoView({ block: order.value === 'desc' ? 'start' : 'end' });
  }
  newMessages.hidden = true;
});
// @relation(RF-SW-FLOOR-059, scope=range_end)
// @relation(RF-SW-FLOOR-055, scope=line, role=Implementation)
markReadButton.addEventListener('click', () => void markThisRead());
// @relation(RF-SW-FLOOR-056, scope=range_start, role=Implementation)
byId('detail-refresh').addEventListener('click', () => { chosenTip = ''; rememberView(); void show(0, true); });
for (const control of [tier, order, branch, errors, usage]) control.addEventListener('change', () => {
  if (control === branch) chosenTip = branch.value;
  positionFollowup();
  renderFollowup();
  rememberView();
  void show();
});
// @relation(RF-SW-FLOOR-056, scope=range_end)
// @relation(RF-SW-FLOOR-057, scope=range_start, role=Implementation)
more.addEventListener('click', () => {
  if (pageState?.nextOffset) {
    if (busy) dirty = true;
    void show(pageState.nextOffset);
  }
});
// @relation(RF-SW-FLOOR-057, scope=range_end)
positionFollowup();
void show();
// @relation(RF-SW-FLOOR-058, scope=range_start, role=Implementation)
visibleSessionStream(`/api/pi-sessions/events?key=${key}`, 'session', {
  session({ available }) {
    if (available) void updateLive();
    else {
      statisticsRequest?.controller.abort();
      statisticsRequest = statisticsRevision = statisticsData = undefined;
      usageByAgent.clear();
      byId('session-statistics').hidden = byId('statistics-dashboard').hidden = byId('statistics-breakdown').hidden = true;
      followup = null;
      renderFollowup();
      status.textContent = 'Session not found.';
    }
  },
}, () => void updateLive());
// @relation(RF-SW-FLOOR-058, scope=range_end)
