# Inherited agent configuration v3

The application ships `config/agents/agent.json` (empty guidance),
`orchestrator.json`, and `worker.json`. They are templates, not runtime roles.
Environment catalogs list concrete definitions in `agents.json`:

```json
{"schemaVersion":3,"rootAgent":"orchestrator","agents":["orchestrator","tester"]}
```

A concrete `agents/orchestrator.json` can contain:

```json
{
  "schemaVersion": 3,
  "id": "orchestrator",
  "name": "Orchestrator",
  "extends": "builtin:orchestrator",
  "availableTools": ["update_goal", "spawn_agent", "read", "skill_list", "skill_read"],
  "allowedAgents": ["tester"],
  "allowedSkills": [],
  "prompts": {
    "firstReply": {"text": "I will review the goal.", "tools": ["get_goal"]}
  }
}
```

## Inheritance

- Single parent, explicitly named `builtin:<id>` or `config:<id>`.
- `builtin` resolves below the application's `config/agents/`; `config` resolves
  below the selected environment's `agents/`. No arbitrary paths or URLs.
- Extra config files may serve as abstract parents but cannot be spawned unless
  listed in the catalog. Abstract parents may omit a name.
- Omitted fields inherit; strings and arrays replace. Empty strings/arrays clear.
- Each lifecycle object's `text` and `tools` merge independently.
- `id` and `name` never inherit. Concrete agents need their own name.
- Unknown parents, cycles, invalid fields, missing skills and invalid delegation
  fail boot before the server starts and fail intake before accepting a request.
- `model` inherits; if absent throughout the chain it uses `model.json`.

The resolver freezes full effective definitions and ordered `{reference, sha256}`
source records. Historical readers never resolve current source files. No `extends`
field remains in the frozen definition.

## Guidance

`instructions` is literal system guidance. No shared instructions or generic
personality fallback are added. Even the empty base suppresses Pi's default
coding personality. Task/context JSON and tool descriptions are separate.

`prompts` has these objects, each with `text` (string) and `tools` (string array):

| Name | Delivery |
| --- | --- |
| `firstPrompt` | Initial user message, plus task context |
| `firstReply` | Synthetic assistant message once per conversation |
| `finalAnswer` | Active-root continuation or one empty-child-result reminder |
| `spawnFinished` | Parent user message after durable child completion |
| `contextLimit` | System message requesting a continuation handover |
| `contextResume` | User message with context/handover in the successor conversation |

`contextResume` replaces `firstPrompt` on rollover. `firstReply` still runs once
in the new conversation. A parent resuming after a child does not get another
`firstReply`. Blank text permits tools-only messages. Empty text/tools disable
that message without fallback. Empty reminders do not waive goal-completion rules.
An empty context-limit message stops rather than permitting automatic compaction.

## Configured tools

Tools run with `{}`, in array order, after the associated text. `firstPrompt` or
`contextResume` injections precede the first reply. The harness inserts matching
assistant tool calls and real tool results. Each receives a fresh call ID and
`refainery-tool-injection` metadata; results identify `harness-injection` and the
lifecycle event. Injections do not count as model inference.

Validation checks the actual executable tool registry and schemas: the name must
exist and accept `{}`. No separate approval list, model permission, lifecycle
allowlist or duplicate-name restriction applies. Injections never expose tools
for later model calls. Native Pi file/shell operations are not replaced or proxied.
Provider-native web capabilities have no local executor and cannot be injected.
Tool errors are represented as error results. Cancellation stops remaining work;
no automatic retry/replay occurs after uncertain execution.

Both specialized templates inject `get_goal` through `firstReply.tools`; the empty
base injects nothing. Configured context-limit output uses the handover reserve
and may exhaust it. This is an operator-controlled tradeoff, not a forbidden event.

## Compatibility

v2 catalogs and v1 personality fixtures still execute through compatibility paths.
They retain their old prompt conventions. New test/production environments use
v3. Historical storage v3 supports both definition versions; old records require
no rewriting. See `docs/agent-trees.md` in the application for execution semantics.
