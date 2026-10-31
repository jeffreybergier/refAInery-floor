# Agent catalog v2

Validate `agents.json` against `catalog.schema.json`, and each explicitly listed
`agents/<id>.json` against `agent.schema.json`. Runtime preflight additionally
checks ID/file correspondence, root completion capability, delegation references,
spawn capability/allowlist consistency, runtime limits and available skills.

Unlike v1 personality overlays, definitions contain complete specialization
instructions and have no role field or harness-specific orchestrator identity.
Every agent can own a plan or delegate if granted the corresponding tools. Root
position alone governs request completion. Config controls agent behavior, not
container filesystem isolation.

Optional `model` selects a model ID for that definition; omission inherits the
run's `model.json` default. Preflight validates all selected models and freezes
their resolved context limits. Calling agents cannot override model selection:
`spawn_agent` accepts only `agent`, `title` (1–128 characters), and `task`.
Use `allowedAgents` to restrict access to model-backed definitions.

See [the main guide](../../../docs/agent-trees.md) for field semantics and examples.
