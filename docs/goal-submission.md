# Submitting goals from the main page

Enter a goal and choose its root agent, then select **Submit Goal**. The server
passes the goal text unchanged and the chosen agent ID to the existing runner.
The runner freezes the selected root on the saved request; existing history and
request APIs remain compatible.

The chooser reads the current environment's resolved agent catalog. An agent is
eligible only when its `availableTools` includes both `get_goal` and
`update_goal`, including inherited permissions. Lifecycle injections alone do
not qualify. The catalog default is selected when eligible; otherwise the first
eligible catalog entry is selected. No eligible agents, invalid configuration,
viewer mode, or an active submission leaves the form disabled.

`GET /api/agents` returns only eligible `{ id, name }` entries and the selected
default `rootAgent` (or `null` for an empty eligible list). It does not expose
instructions, skills, source files, or credentials.

`POST /api/requests` accepts `{ "prompt": "Goal text", "rootAgent": "agent-id" }`.
For older callers that omit `rootAgent`, the server uses the same eligible
default as the chooser. Before dispatch, the server reloads the catalog and
rejects unknown or newly ineligible selections. Existing same-origin checks,
explicit production authorization, intake locks, and no-automatic-retry behavior
remain in place. Loading the chooser never starts an agent or makes model calls.

These eligibility rules apply to web submission; CLI root-agent selection is
unchanged. Tool permissions establish capabilities, not a guarantee that an
agent's instructions will cause it to complete a goal correctly.

Offline coverage lives in `tests/web-requests.test.mjs`,
`tests/web-dispatch.test.mjs`, and `tests/browser-launch.mjs`.
