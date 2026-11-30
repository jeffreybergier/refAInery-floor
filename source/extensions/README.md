# Pi RPC workflow extension

`host-pi.ts` is explicitly loaded in each Pi RPC worker. Its application sources
are frozen with the run. The service user's normal Pi extensions and skills
also load, but are not frozen by refAInery. Extensions are trusted code. See
[host setup](../../docs/host-pi.md) for trust and executable allowlist details.

`workflow.ts` defines the scoped goal and delegation tools. Backend calls bind
requests to one run, agent and session. The backend validates grants, schemas,
terminal-call exclusivity and idempotency, then persists accepted mutations.
A terminal tool ends the phase; a child only starts after its parent's call and
result are durable. See [agent trees](../../docs/agent-trees.md).

`skills.ts` exposes configured workflow skills to `skill_list` and `skill_read`
without filesystem access in the tool handler. Each worker sees copies of only
its frozen allowed files. These are separate from native Pi profile skills.
Configured lifecycle injections use the same workflow handlers without granting
the corresponding tool to the model.

`host-pi.ts` registers config-declared named tools and invokes only executables
mapped in the local allowlist. It also records lifecycle injections and the
visible `refainery-tool-loop-check` reminder in Pi's native session. The reminder
is configured by `guidance.toolOnlyLoopPrompt` and can intervene after 20
consecutive tool-only rounds without changing assignment state.

Run `npm run check`, `npm test` and `npm run test:host` from the app checkout.
The host test suite exercises the installed Pi CLI in a temporary profile with a
loopback model fixture, never a live provider.
