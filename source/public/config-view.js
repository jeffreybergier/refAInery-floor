// Read-only settings view: the active agent configuration and the profile skills every host agent loads.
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

  function skillItem(skill) {
    const item = element('li', null, 'list-group-item');
    item.append(element('strong', skill.name, 'd-block'),
      element('div', skill.description, 'small text-body-secondary text-break'));
    return item;
  }

  byId('open-config').addEventListener('click', async () => {
    dialog.showModal();
    body.replaceChildren();
    status.textContent = 'Loading the active configuration…';
    try {
      const config = await read('/api/config');
      status.textContent = `Default root: ${config.rootAgent} · Tool catalog ${config.toolCatalogVersion}`;
      const agents = element('ul', null, 'list-group mb-4');
      agents.append(...config.agents.map(agentItem));
      body.append(element('h3', 'Agents', 'h5 mt-3'), agents);
      const skills = element('ul', null, 'list-group');
      if (!config.skills.length) skills.append(element('li', 'No profile skills were discovered.', 'list-group-item text-body-secondary'));
      else skills.append(...config.skills.map(skillItem));
      body.append(element('h3', 'Profile Skills', 'h5'),
        element('p', 'Skills the native Pi profile loads for every agent.', 'small text-body-secondary'), skills);
    } catch (error) {
      status.textContent = error.message;
    }
  });
  byId('close-config').addEventListener('click', () => dialog.close());
}
