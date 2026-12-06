// @relation(RF-SW-FLOOR-085, scope=range_start, role=Implementation)
const runSections = ['Needs attention', 'In progress', 'Recent runs'];
const runSection = item => {
  const status = runStatus(item);
  if (['blocked', 'failed', 'interrupted'].includes(status)) return runSections[0];
  if (isActiveStatus(status) || ['queued', 'ready', 'staged'].includes(status)) return runSections[1];
  return runSections[2];
};

function filterSessionUnits(sessions, scope, query, unreadOnly) {
  const matches = item => (!unreadOnly || item.unread) && sessionSearchable(item, query);
  return runUnits(sessions).flatMap(unit => {
    if ((scope === 'managed' && !unit.item.managed) || (scope === 'pi' && unit.item.managed)) return [];
    const children = unit.children.filter(matches);
    if (!matches(unit.item) && !children.length) return [];
    const forcedOpen = !!(query || unreadOnly) && children.length > 0;
    return [{ ...unit, forcedOpen, open: !!unit.children.length && (forcedOpen || expandedRuns.has(unit.id)) }];
  });
}

function shortTime(value) {
  const time = modifiedTime(value);
  if (time.dateTime) {
    const date = new Date(value);
    time.title = time.textContent;
    time.textContent = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric',
      ...(date.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) }).format(date);
  }
  return time;
}

function runProgress(run) {
  if (!run?.spawned) return '';
  return [`${run.done}/${run.spawned} subagents completed`,
    ...['active', 'failed', 'blocked', 'interrupted', 'skipped'].filter(state => run[state]).map(state => `${run[state]} ${state}`)].join(' · ');
}

function listControl(text, className, action) {
  const button = element('button', text, `btn btn-sm ${className}`);
  button.type = 'button';
  button.dataset.action = action;
  return button;
}

function previewLine(label, text) {
  const preview = element('p', null, 'session-preview');
  preview.append(element('strong', `${label}: `), document.createTextNode(text));
  return preview;
}

// @relation(RF-SW-FLOOR-061, scope=range_start, role=Implementation)
function sessionRow(item, { children, headingLevel, id, open, forcedOpen } = {}, markSession) {
  const run = isRootSession(item), child = isChildSession(item);
  const row = element('article', null, `session-row ${run ? 'session-row--run' : child ? 'session-row--child' : 'session-row--pi'}`);
  if (child) row.style.setProperty('--session-depth', Math.min(item.managed.depth ?? 1, 4));
  row.dataset.key = item.key;
  const headingText = run ? item.managed.run?.objective || item.title
    : child ? item.managed.title || item.title
    : (item.hasCustomTitle ? item.title : item.promptPreview || item.title);
  const header = element('div', null, 'session-card-header');
  const heading = element(`h${headingLevel ?? 3}`, null, 'session-card-heading');
  const link = element('a', headingText, 'session-link stretched-link');
  link.href = sessionURL(item.key);
  heading.append(link);
  header.append(heading);
  const status = run ? runStatus(item) : item.managed?.status;
  if (status || (run && item.job?.cancelRequested)) {
    const cancelling = run && item.job?.cancelRequested && !terminalStatus(status);
    header.append(element('span', cancelling ? 'Cancelling' : statusLabel(status),
      `badge session-status session-status-${cancelling ? 'waiting' : status}${isActiveStatus(status) ? ' session-status-live' : ''}`));
  }
  // @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
  if (item.unread) {
    const unread = element('span', null, 'session-unread');
    unread.title = 'Unread';
    unread.append(element('span', 'Unread', 'visually-hidden'));
    header.append(unread);
  }
  row.append(header);
  if (run && item.managed.report) row.append(previewLine('Outcome', item.managed.report));
  if (!item.managed && item.promptPreview && headingText !== item.promptPreview) row.append(previewLine('Prompt', item.promptPreview));
  if (!item.managed && item.answerPreview) row.append(previewLine('Latest answer', item.answerPreview));

  const footer = element('div', null, 'session-card-footer');
  const metadata = element('div', null, 'session-metadata');
  const progress = run && runProgress(item.managed.run);
  const duration = run && jobDuration(item.job);
  if (progress) metadata.append(element('span', progress));
  if (duration) metadata.append(element('span', `${duration} from submission`));
  if (run && (item.managed.run?.agent || item.job?.rootAgent)) metadata.append(element('span', item.managed.run?.agent || item.job.rootAgent));
  if (child) metadata.append(element('span', item.managed.kind || agentLabel(item)));
  if (child && item.managed.report) row.title = item.managed.report;
  metadata.append(shortTime(item.modified));
  footer.append(metadata);
  const actions = element('div', null, 'session-actions');
  if (children?.length) {
    const toggle = listControl(open ? 'Hide transcripts' : 'Show transcripts', 'btn-outline-secondary', 'transcripts');
    toggle.setAttribute('aria-expanded', String(open));
    if (!forcedOpen) toggle.addEventListener('click', () => {
      open ? expandedRuns.delete(id) : expandedRuns.add(id);
      renderList();
    });
    else { toggle.textContent = 'Matching transcripts shown'; toggle.disabled = true; }
    actions.append(toggle);
  }
  // @relation(RF-SW-FLOOR-063, scope=range_start, role=Implementation)
  if (item.unread) {
    const mark = listControl('Mark read', 'btn-outline-secondary', 'read');
    mark.setAttribute('aria-label', `Mark ${item.title} as read`);
    mark.addEventListener('click', () => markSession(item, mark));
    actions.append(mark);
  }
  // @relation(RF-SW-FLOOR-063, scope=range_end)
  if (actions.childElementCount) footer.append(actions);
  row.append(footer);
  return row;
}
// @relation(RF-SW-FLOOR-061, scope=range_end)

function sessionUnitNode(unit, markSession) {
  const card = sessionRow(unit.item, unit, markSession);
  if (!unit.open) return card;
  const wrap = element('div', null, 'session-run');
  const box = element('div', null, 'session-children');
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', 'Spawned agent transcripts');
  box.append(...unit.children.map(child => sessionRow(child, { headingLevel: unit.headingLevel + 1 }, markSession)));
  wrap.append(card, box);
  return wrap;
}
// @relation(RF-SW-FLOOR-085, scope=range_end)
