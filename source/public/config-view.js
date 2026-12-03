// Read-only settings view: the active agents, the tool catalog the host Pi reports, and the skills it loads.
{
  const dialog = byId('config-dialog'), status = byId('config-status'), body = byId('config-body');

  function badgeList(items, className) {
    const wrap = element('div', null, 'd-flex flex-wrap gap-1');
    wrap.append(...(items.length
      ? items.map(item => element('span', item, `badge ${className}`))
      : [element('span', 'none', 'text-body-secondary small')]));
    return wrap;
  }

  function labeled(label, value) {
    const row = element('div', null, 'mt-2');
    row.append(element('div', label, 'small text-body-secondary mb-1'), value);
    return row;
  }

  function agentItem(agent) {
    const item = element('li', null, 'list-group-item');
    const heading = element('div', null, 'd-flex flex-wrap align-items-baseline gap-2 mb-1');
    heading.append(element('strong', agent.name), element('code', agent.id, 'small text-body-secondary'));
    if (agent.root) heading.append(element('span', 'Root', 'badge config-badge'));
    item.append(heading,
      labeled('Model', element('span', agent.model ?? 'Host default', agent.model ? '' : 'text-body-secondary fst-italic')),
      labeled('Allowed tools', badgeList(agent.availableTools, 'config-badge')),
      labeled('Can delegate to', badgeList(agent.allowedAgents, 'badge session-kind')),
      labeled('Skills', agent.skills === null
        ? element('span', 'Profile default (all discovered)', 'text-body-secondary fst-italic')
        : badgeList(agent.skills, 'config-badge')));
    return item;
  }

  // ── Tool catalog ────────────────────────────────────────────────
  const constraintKeys = ['default', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'additionalProperties'];

  function schemaType(schema) {
    if (!schema || typeof schema !== 'object') return '';
    if (schema.const !== undefined) return JSON.stringify(schema.const);
    if (Array.isArray(schema.enum)) return schema.enum.map(value => JSON.stringify(value)).join(' | ');
    for (const key of ['anyOf', 'oneOf']) {
      if (Array.isArray(schema[key])) return schema[key].map(schemaType).filter(Boolean).join(' | ');
    }
    if (schema.type === 'array') return `${schemaType(schema.items) || 'any'}[]`;
    return schema.type ?? '';
  }

  function schemaRow(name, schema, required) {
    const constraints = schema && typeof schema === 'object'
      ? constraintKeys.filter(key => schema[key] !== undefined)
        .map(key => `${key}: ${JSON.stringify(schema[key])}`).join(', ')
      : '';
    const named = element('td', null, 'align-top'), typed = element('td', null, 'align-top'),
      described = element('td', null, 'align-top');
    named.append(element('code', name),
      element('div', required ? 'required' : 'optional', `small ${required ? 'fw-semibold' : 'text-body-secondary'}`),
      element('div', constraints, 'small text-body-secondary text-break'));
    typed.append(element('code', schemaType(schema) || 'any', 'small'));
    described.append(element('div', schema?.description ?? '', 'small text-break'));
    const row = element('tr');
    row.append(named, typed, described);
    return row;
  }

  function parameterTable(schema) {
    const properties = schema && typeof schema === 'object' ? schema.properties : undefined;
    if (!properties || typeof properties !== 'object' || !Object.keys(properties).length) return null;
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const table = element('table', null, 'table table-sm config-schema-table mb-2');
    const head = element('tr');
    head.append(...['Parameter', 'Type', 'Description'].map(text => element('th', text, 'small')));
    table.append(element('thead', null, null));
    table.tHead.append(head);
    table.append(element('tbody', null, null));
    table.tBodies[0].append(...Object.entries(properties).map(([name, child]) => schemaRow(name, child, required.has(name))));
    return table;
  }

  function toolItem(tool) {
    const item = element('li', null, 'list-group-item');
    const summary = element('summary', null, 'd-flex flex-wrap align-items-baseline gap-2');
    summary.append(element('strong', tool.name),
      element('span', tool.workflow ? 'Workflow' : tool.source, `badge ${tool.workflow ? 'config-badge' : 'session-kind'}`));
    if (tool.scope !== 'unknown') summary.append(element('span', `${tool.scope}/${tool.origin}`, 'small text-body-secondary'));
    summary.append(element('span', tool.grantedBy.length ? `Granted to ${tool.grantedBy.join(', ')}` : 'Not granted to any agent',
      `small ${tool.grantedBy.length ? 'text-body-secondary' : 'text-warning'}`));
    const details = element('details', null, 'config-tool');
    details.append(summary);
    const content = element('div', null, 'pt-2');
    if (tool.description) content.append(element('p', tool.description, 'small mb-2 text-break'));
    for (const guideline of tool.guidelines ?? []) content.append(element('p', `• ${guideline}`, 'small text-body-secondary mb-1'));
    const table = parameterTable(tool.parameters);
    content.append(table
      ? labeled('Parameters', table)
      : element('p', 'No parameter list.', 'small text-body-secondary fst-italic mb-2'));
    details.append(content);
    if (tool.parameters) {
      const raw = element('details', null, 'mt-2');
      raw.append(element('summary', 'JSON Schema', 'small text-body-secondary'),
        element('pre', JSON.stringify(tool.parameters, null, 2), 'config-schema small mb-0'));
      details.append(raw);
    }
    item.append(details);
    return item;
  }

  function skillItem(skill) {
    const item = element('li', null, 'list-group-item');
    const heading = element('div', null, 'd-flex flex-wrap align-items-baseline gap-2 mb-1');
    heading.append(element('strong', skill.name), element('code', skill.invocation, 'small text-body-secondary'),
      element('span', skill.source, 'badge session-kind'));
    if (skill.scope !== 'unknown') heading.append(element('span', skill.scope, 'small text-body-secondary'));
    if (skill.grantedBy.length) heading.append(element('span', `Granted to ${skill.grantedBy.join(', ')}`, 'small text-body-secondary'));
    item.append(heading, element('div', skill.description, 'small text-body-secondary text-break'));
    return item;
  }

  async function load(refresh) {
    dialog.showModal();
    body.replaceChildren();
    status.textContent = 'Loading the active configuration…';
    try {
      const config = await read(`/api/config${refresh ? '?refresh=1' : ''}`);
      const catalog = config.pi?.catalog;
      status.textContent = `Default root: ${config.rootAgent} · Tool catalog ${config.toolCatalogVersion}` +
        (config.pi?.version ? ` · Pi ${config.pi.version}` : '') +
        (catalog ? ` · catalog probed ${displayDate(catalog.probedAt)}` : '');
      const agents = element('ul', null, 'list-group mb-4');
      agents.append(...config.agents.map(agentItem));
      body.append(element('h3', 'Agents', 'h5 mt-3'), agents);

      const tools = element('h3', 'Tools', 'h5'), toolList = element('ul', null, 'list-group mb-4');
      const reload = element('button', 'Re-probe', 'btn btn-sm btn-outline-secondary ms-2');
      reload.addEventListener('click', () => load(true));
      tools.append(reload);
      if (!config.tools) {
        toolList.append(element('li', 'Host Pi is unavailable, so its tool catalog could not be probed.',
          'list-group-item text-body-secondary'));
      } else if (!config.tools.length) {
        toolList.append(element('li', 'Host Pi reported no tools.', 'list-group-item text-body-secondary'));
      } else toolList.append(...config.tools.map(toolItem));
      body.append(tools,
        element('p', 'Every tool the host Pi loads, with the parameter schema it declares to agents. ' +
          'Open a tool for its description and schema; the grant column shows which agents may call it.',
        'small text-body-secondary'), toolList);

      const skills = element('ul', null, 'list-group');
      if (!config.skills.length) skills.append(element('li', 'No profile skills were discovered.', 'list-group-item text-body-secondary'));
      else skills.append(...config.skills.map(skillItem));
      body.append(element('h3', 'Profile Skills', 'h5'),
        element('p', catalog ? 'Skills the host Pi loads for every agent, as Pi itself reports them.'
          : 'Skills the native Pi profile loads for every agent, read from the profile because no catalog probe succeeded.',
        'small text-body-secondary'), skills);
    } catch (error) {
      status.textContent = error.message;
    }
  }

  byId('open-config').addEventListener('click', () => load(false));
  byId('close-config').addEventListener('click', () => dialog.close());
}
