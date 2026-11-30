const byId = id => document.getElementById(id);
const sessionKeyPattern = /^[a-f0-9]{64}$/;
const sessionURL = key => `/sessions/${key}`;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function displayDate(value) {
  const date = new Date(value);
  return value != null && Number.isFinite(date.getTime()) ? date.toLocaleString() : '';
}

function sessionBadge(managed) {
  return element('span', managed ? 'Managed' : 'Pi', `badge session-kind${managed ? ' session-kind-managed' : ''}`);
}

function modifiedTime(value) {
  const time = element('time', displayDate(value), 'text-body-secondary small');
  if (time.textContent) time.dateTime = new Date(value).toISOString();
  return time;
}

async function read(url, signal) {
  const response = await fetch(url, { signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Pi sessions are unavailable.');
  return data;
}
