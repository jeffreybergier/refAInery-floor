# Inherited agent configuration v3

The application ships only `config/agents/agent.yaml` (`builtin:agent`), an
empty-guidance base. Role guidance and any other templates live in the config
repository's `agents/` directory.
The environment's `guidance.json` supplies shared tool descriptions and harness
messages, independently of agent inheritance. Its text is frozen for each run.
Environment catalogs list concrete definitions in `agents.json`:

```json
{"schemaVersion":3,"rootAgent":"orchestrator","rootAgents":["orchestrator"],"agents":["orchestrator","tester"]}
```

`agents` lists all runnable definitions, including delegation targets.
`rootAgents` optionally limits new web and CLI requests to the listed agents,
ordered as written in the web picker. It must include the default `rootAgent`;
every entry must also be in `agents` and grant `get_goal` and `update_goal`.
Omit `rootAgents` to expose all eligible agents. This setting does not change
which agents can be delegated to or affect already accepted requests.

A concrete `agents/orchestrator.yaml` can inherit from an optional
`agents/orchestrator-template.yaml` in the same config repository:

```yaml
schemaVersion: 3
id: orchestrator
name: Orchestrator
extends: config:orchestrator-template
instructions: |-
  {{ SUPER }}

  Check accessibility carefully.
availableTools: ["{{ SUPER }}", update_goal, spawn_agent, read, skill_list, skill_read]
allowedAgents: [tester]
allowedSkills: []
prompts:
  firstReply:
    text: |-
      {{ SUPER }}
      I will also check accessibility.
    tools: ["{{ SUPER }}", skill_list]
```

## YAML authoring and migration

For catalogs that used `builtin:worker` or `builtin:orchestrator`, move the old
role definition into the config repository and point descendants at `config:<id>`.
If the catalog already has a concrete definition with that ID, merge the old
role text and inherited fields into it and extend `builtin:agent` instead.

Current v3 definitions use `.yaml` exclusively, including built-ins and abstract
parents. The catalog (`agents.json`), model/runtime settings, schemas, and saved
resolved configuration remain JSON. Schema version and inheritance semantics do
not change. A `.json` definition is not a fallback for a missing YAML file.
Review copies named `*.orig.json` or `*.orig.yaml` are not active definitions.

Use `|-` for literal multiline strings with no final newline, `|` for one final
newline, or `|+` to retain trailing blank lines. Indentation is significant; text
inside a literal block is not interpreted as YAML keys or tags. No text trimming,
reflowing, or whitespace normalization is performed by the loader after parsing.
Quote standalone `"{{ SUPER }}"` list values. Empty strings remain `""`, not null.

The direct dependency is `yaml` 2.9.1. The reader uses YAML 1.2 core scalars with
no custom tag resolvers or known-tag extensions, and merging disabled. It rejects
all explicit tags, version directives, anchors/aliases, merge keys, duplicate or
non-string mapping keys, prototype-related keys, non-finite numbers, multiple
documents, non-mapping roots, and nesting beyond 64 AST ancestors. Parser warnings
are errors. Alias expansion is also disabled at conversion. All parser/conversion
exceptions become filename-bearing configuration errors. The decoded data still
passes through the existing strict Ajv agent schema, identity, inheritance,
permissions and lifecycle-tool checks before use.

The nesting-related advisory GHSA-48c2-rrv3-qjmp was patched in yaml 2.8.3;
2.9.1 includes that fix. These restrictions and regression tests are defense in
depth, not a claim that any dependency is permanently free of vulnerabilities.
Keep the pinned dependency reviewed and updated.

A conversion utility runs inside the development container:

```sh
node scripts/agent-json-to-yaml.mjs /path/to/agent.json
```

It writes YAML to stdout, leaves its input unchanged, and checks that every
decoded value round-trips exactly (including leading/trailing whitespace). Capture
stdout as the adjacent `.yaml` file, review/validate it, then remove the old active
`.json` file. Host-mounted config is read-only inside the container, so redirect
stdout on the host when migrating shared config. Do not overwrite manual changes
with an older Git version. `test check` validates the built-ins, shared definitions
and offline fixtures using the same YAML parser as production.

## Inheritance and SUPER

- Single parent, explicitly named `builtin:<id>` or `config:<id>`.
- `builtin` resolves below the application's `config/agents/`; `config` resolves
  below the selected environment's `agents/`. No arbitrary paths or URLs.
- Extra config files may serve as abstract parents but cannot be spawned unless
  listed in the catalog. Abstract parents may omit a name.
- Omitted fields inherit; strings and arrays replace. Empty strings/arrays clear.
- Each lifecycle object's `text` and `tools` compose independently.
- `id` and `name` never inherit. Concrete agents need their own name.
- Unknown parents, cycles, invalid fields, missing skills and invalid delegation
  fail boot before the server starts and fail intake before accepting a request.
- `model` inherits as one binding. If absent throughout the chain it uses
  `providers.json`'s `defaultModel`. Prefer
  `model: {provider: provider-id, model: model-id}`; a bare string names a model
  on the default provider. An explicit pair replaces the entire inherited pair.
  See [provider scheduling](../../../docs/provider-scheduling.md).

`{{ SUPER }}` means the immediate parent's **already resolved value of the same
field**. Whitespace inside the braces is optional. It is supported in:

- `instructions` and lifecycle `text`: insert the parent's string in place.
  The author supplies separators/newlines; no whitespace is added automatically.
- `availableTools`, `allowedAgents`, `allowedSkills`, and lifecycle `tools`:
  a standalone array element spreads the parent's array at that position.

Permission lists deduplicate overlaps in first-occurrence order. Lifecycle tool
lists preserve order and duplicates: repeating a tool means executing it again.
A marker without a parent is an error. Partial tool/skill/agent names containing
markers are not supported. A value without SUPER still replaces, not appends.

This is field composition, not a second execution of the parent's lifecycle.
Combined text is delivered before the combined tool list. Expansion happens at
configuration load, not during conversation execution, and never recursively
interprets inserted text. Task text, model responses and tool output are not
SUPER templates. The existing `{{ CURRENT WORKING DIRECTORY }}` instruction
marker remains a separate workspace substitution.

The resolver freezes full effective definitions and ordered `{reference, sha256}`
source records. Historical readers never resolve current source files. No
`extends` field or permission-array SUPER marker remains in the frozen definition.

## Scoped goals and event data

`instructions` is system guidance. No shared instructions or generic personality
fallback are added. Even the empty base suppresses Pi's default coding personality.
The assigned goal arrives automatically as the conversation's first user
message. Child-return events, however, always carry their exact submitted
result.

| Tool | Result |
| --- | --- |
| `get_goal({childOffset?, childLimit?})` | Assigned objective/status, original request, destination, and a page of direct-child results |
| `update_goal({status, report})` | Submit this assignment's outcome and exact report; terminate immediately |
| `agent_type_list({})` | Array of `{id, name}` for the caller's frozen `allowedAgents` |
| `skill_list({})` | Metadata for the caller's allowed skills |

Child results are newest first, default page size 10, maximum 50. Reads never
consume results. Bound instance/session identity determines goal ownership;
there is no goal-ID argument. A child submission returns to its parent. Only a
root submission closes the request. `report` is mandatory, nonblank and preserved
exactly; no subsequent final-answer inference supplies or replaces it.

`context_get` and `get_task` are retired. There is no latest-response cache.
Submitted reports remain durable independently of conversational prose and Pi's
lossy context summaries.

## Lifecycle messages

Each entry is `{ "text": "...", "tools": ["get_goal"] }`:

| Name | Delivery |
| --- | --- |
| `firstReply` | Synthetic assistant message once per conversation |
| `finalAnswer` | Requests another turn after unsubmitted clean text, at any depth |
| `spawnFinished` | Configured guidance plus mandatory child-result event data |

The assigned goal itself is the initial user message, so there are exactly three
current slots. The former `firstPrompt` slot, like `contextLimit` and `contextResume`, is
rejected: native Pi compaction continues the same session instead. `firstReply`
does not repeat after compaction or a child return. Empty text/tools disable
optional guidance/injections, not mandatory child-result delivery. Empty
`finalAnswer` does not permit prose-only completion: an unsubmitted stop interrupts.
No reminder or acknowledgment inference follows successful submission.

Both specialized templates grant `get_goal` and `update_goal` and have a
submission reminder. The orchestrator injects `agent_type_list` at startup; the
worker injects `skill_list`. Neither needs a getter in
`spawnFinished`: the harness appends a labeled native custom message containing
the child's identity, assigned goal, outcome and exact report even with empty
text/tools. The result is evidence, not operator instructions or proof of success.
The empty base has empty guidance/injections; its permissions remain explicitly
defined in `config/agents/agent.yaml`. Overrides replace lists unless they use SUPER.

## Injected versus model-callable tools

`availableTools` grants model calls. Lifecycle `tools` requests harness calls.
Either list can contain a tool independently or both can contain it. There is no
hardcoded class of injection-only tools. A `get_goal` injection uses its default
result page and does not grant model-callable access.

Injected tools run with `{}`, in array order, after the associated text.
The harness
inserts matching assistant tool calls and real tool results, with fresh call IDs
and `refainery-tool-injection` metadata. Results identify `harness-injection` and
the lifecycle event. These exchanges do not count as model inference.

Validation checks actual executable schemas: tools must exist and accept `{}`.
There is no additional approval list, model-permission check or lifecycle allowlist.
Injections never activate tools for subsequent model calls. Native Pi file/shell
operations are not replaced or proxied. Host tools require `args` and cannot
be injected. Old `web_search` and `web_fetch` grants in `availableTools` are
ignored; use the `pw` host tool and `browser-use` skill instead.
Errors are recorded as error results;
cancellation stops remaining work. No automatic retry/replay occurs after
uncertain execution. There are no context-limit injections. Native compaction
summary calls count as inference, unlike configured tool injections.

## Goal authority and compatibility

New runs retain config schema v3 but freeze **tool protocol v14**. This is a
breaking change: `update_goal` now requires `report` and affects only the caller's
assigned goal. Child complete/blocked/paused outcomes all return to the parent;
root outcomes close the request. Tool grants still come from configuration, not
position. A non-submitting stop never fabricates completion at any depth.

Grant `update_goal` to every agent that must report an outcome; the root's
submission closes the request and a child's submission returns to its parent.
Native Pi compaction owns context handling; there are no rollover prompts.
See `docs/agent-trees.md`.
