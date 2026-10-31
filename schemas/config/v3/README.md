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
  "instructions": "{{ SUPER }}\n\nCheck accessibility carefully.",
  "availableTools": ["{{ SUPER }}", "update_goal", "spawn_agent", "read", "skill_list", "skill_read"],
  "allowedAgents": ["tester"],
  "allowedSkills": [],
  "prompts": {
    "firstReply": {
      "text": "{{ SUPER }}\nI will also check accessibility.",
      "tools": ["{{ SUPER }}", "skill_list"]
    }
  }
}
```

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
- `model` inherits; if absent throughout the chain it uses `model.json`.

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

## Explicit guidance and data

`instructions` is system guidance. No shared instructions or generic personality
fallback are added. Even the empty base suppresses Pi's default coding personality.
No task/context JSON is silently appended to lifecycle text. Information comes
from explicitly configured injections or tools the model is permitted to call.

| Tool | Result |
| --- | --- |
| `get_goal({})` | Original objective and current goal status |
| `assignment_get({})` | `{"task":"..."}` for the current assignment, including on rollover |
| `agent_type_list({})` | Array of `{id, name}` for the caller's frozen `allowedAgents` |
| `context_get({})` | Latest successful model final-response text in this request, or JSON `null` before any response |
| `skill_list({})` | Metadata for the caller's allowed skills |

`context_get` is deliberately not a metadata object or a per-agent inbox. A clean,
completed model response with no tool calls replaces its request-local value,
including responses followed by a configured `finalAnswer` reminder. Reading
never consumes it. Empty successful responses are empty strings, not null.
Synthetic assistant seeds, text accompanying tool calls, failed/aborted/truncated
responses, and responses whose publication failed do not replace it. Saved native
sessions/inference records remain the durable history; the latest-value cache is
not an additional archive or a crash-resume mechanism.

Execution is sequential: a child response is the latest value when its parent
resumes, and a rollover handover is the latest value when the successor starts.
Later responses replace it. The configured lifecycle text supplies the meaning;
no handoff-type field is added. This contract would need reconsideration before
introducing concurrent agent execution.

## Lifecycle messages

Each entry is `{ "text": "...", "tools": ["get_goal"] }`:

| Name | Delivery |
| --- | --- |
| `firstPrompt` | Initial user message |
| `firstReply` | Synthetic assistant message once per conversation |
| `finalAnswer` | Requests another turn after a clean model final response, at any depth |
| `spawnFinished` | Parent user message after durable child completion |
| `contextLimit` | System message requesting a continuation handover |
| `contextResume` | User message in the successor conversation |

`contextResume` replaces `firstPrompt` on rollover. `firstReply` still runs once
in the new conversation. A parent resuming after a child does not get another
`firstReply`. Blank text permits tools-only messages. Empty text/tools disable
that message's guidance/injections without fallback. An empty `finalAnswer` lets
an assignment return; it does not implicitly complete the whole goal. A nonempty
reminder continues until the model delegates, updates the goal, reaches context
pressure, or execution is interrupted. An empty context-limit message stops
rather than permitting automatic compaction.

Both specialized templates inject `get_goal`, `assignment_get`, and
`agent_type_list` in `firstReply`, and `context_get` in `contextResume` and
`spawnFinished`. They grant model access to `agent_type_list`; use SUPER when
adding permissions to preserve that grant. The worker has no final-answer
reminder, so a final response returns its assignment. The empty base grants and
injects nothing. Overrides replace these defaults unless they include SUPER.

## Injected versus model-callable tools

`availableTools` grants model calls. Lifecycle `tools` requests harness calls.
Either list can contain a tool independently or both can contain it. There is no
hardcoded class of injection-only tools. In the specialized defaults,
`context_get` is injected but not model-callable; adding it to `availableTools`
permits ordinary calls with the same semantics.

Injected tools run with `{}`, in array order, after the associated text.
`firstPrompt` or `contextResume` injections precede `firstReply`. The harness
inserts matching assistant tool calls and real tool results, with fresh call IDs
and `refainery-tool-injection` metadata. Results identify `harness-injection` and
the lifecycle event. These exchanges do not count as model inference.

Validation checks actual executable schemas: tools must exist and accept `{}`.
There is no additional approval list, model-permission check or lifecycle allowlist.
Injections never activate tools for subsequent model calls. Native Pi file/shell
operations are not replaced or proxied. Provider-native web capabilities have no
local executor and cannot be injected. Errors are recorded as error results;
cancellation stops remaining work. No automatic retry/replay occurs after
uncertain execution. Context-limit injections use the handover reserve and may
exhaust it; this remains an operator-controlled tradeoff.

## Goal authority and compatibility

Any granted `update_goal` call finalizes the entire original goal, regardless of
tree position. It disables tools and requires the caller's final summary. Waiting
ancestors are stopped, not falsely marked completed, and do not resume. Any
catalog definition can start a request. A final response with no caller and no
goal update interrupts the unfinished run rather than fabricating success.

New runs retain config schema v3 but freeze **tool protocol v13**, which versions
the explicit-context and capability-based completion contract. V3 configurations
that replaced lifecycle tool arrays must explicitly request the data they need;
there is no old automatic JSON fallback. V2 catalogs retain their legacy prompt
and root-authority behavior. Historical tool protocols through v12 remain readable
without rewriting saved runs. See `docs/agent-trees.md` for execution details.
