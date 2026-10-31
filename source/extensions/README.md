# Reviewed Pi extensions

`web-search.ts` adapts the operator's local
`~/.pi/agent/extensions/pi-web-search-server.ts`, inspected on 2026-10-25.
It retains that extension's provider-native mappings, but separates permissions
and defaults to granting nothing. It contains no credentials or host paths used
at runtime. The original personal extension was not modified.

## Capabilities, not local tool registrations

This extension modifies provider request payloads. It does not call
`registerTool` and does not implement a local search/fetch client:

| Personality capability ID | OpenRouter mapping | OpenAI Responses mapping |
| --- | --- | --- |
| `web_search` | `openrouter:web_search` | `web_search` |
| `web_fetch` | `openrouter:web_fetch` | Unsupported |

These mappings are inherited from the local extension, not a claim that every
model/provider supports them. Live capability and billing verification remain
part of the Pi spike. Provider-native searches/fetches may incur separate charges.
Search/fetch results are untrusted external content, not workflow instructions.

Search/fetch and native read/write/edit/bash permissions come from each agent's
`availableTools`. The backend constructs native tools from those grants; this
extension supplies neither native tools nor implicit role-based permissions.

## Explicit session-scoped loading

The backend must import `createWebSearchExtension` and pass the frozen
personality's `availableTools` and selected model transport (`provider`, `api`).
Supply the resulting factory through the SDK's explicit extension factory list.
Directly loading the default export enables no web capabilities; it only removes
recognized native web tools already present at this hook.

Factory construction rejects unsupported requested web capabilities and duplicate
allowlist IDs. The backend still owns validation of all other IDs against the
complete catalog. Native capabilities must not be treated as local registered
Pi tools or passed blindly to active-tool selection.

The hook preserves local function declarations and permitted existing native-tool
options, removes recognized denied native web declarations, and avoids duplicates.
A provider/transport mismatch adds nothing and removes recognized native web
declarations; the backend must reject such model changes rather than silently
continue with a different capability set. Malformed payloads are left untouched
for transport validation, not treated as valid requests.

This is not a security boundary against other extensions, shell access, or new
provider tool types. The backend must disable ambient extension discovery, load
only reviewed extensions in a controlled order, validate the final permissions,
and prohibit unauthorized model/transport changes. Do not also load the original
unconditional personal extension. Freeze the reviewed extension code and its
version with the run, together with the personality and tool catalog version.

The application's supervised runner now imports this named factory from a frozen
copy, with explicit session-scoped permissions. It does not load the personal
extension or discover ambient extensions. Live native web behavior remains
unverified; the deterministic first milestone deliberately avoids web calls.

## Workflow tools

`workflow.ts` exports `createWorkflowExtension(Type, availableTools, host, allowedAgents)`.
The backend injects TypeBox from its pinned Pi SDK and a caller-bound persistence
callback. This avoids runtime module resolution from the separate config repo.

- `get_goal({})` reads the immutable objective and current status when granted.
- `assignment_get({})` returns only `{task}` for the current assignment.
- `agent_type_list({})` lists `{id, name}` for the caller's frozen allowed agents.
- `context_get({})` reads the request's latest successful model final-response
  text, or null before any response. Reads do not consume it. Synthetic assistant
  messages, text with tool calls, failed/truncated responses and failed publication
  do not update the cache. The native transcript remains the durable history.
- `update_goal({status})` accepts `complete`, `blocked`, or `paused` from any
  granted instance at any depth. After persistence it allows the caller's final
  customer response, not further tools. Suspended ancestors stop without
  fabricated completion. This is not an independent correctness check.
- `spawn_agent` saves the next task and yields. Catalog agents use only `agent`,
  `title` (1–128 characters), and `task`. Models belong to agent definitions;
  `allowedAgents` limits delegation choices. The result is `{agentID, title}`,
  echoing the exact supplied title alongside the new instance ID. Internal yield
  signaling is unchanged. Retired personality/model/assignment/rationale
  arguments are rejected; there is no two-role execution path.

Inherited catalog execution uses `refainery-tools-v13`. V2 JSON catalogs retain
`refainery-tools-v11`; old personality runs are read-only history. Configured lifecycle injections use
the same tool schemas/executors with `{}`, independently of model permissions;
see `schemas/config/v3/README.md`.
`update_plan` is removed, including its active bookkeeping; old records remain readable. `create_goal` is not exposed; intake
creates the goal. Workers use ordinary final responses, not `finish_task`.
The harness records their stop reason as `final-response` or `context-limit`.
No `finish_request` remains. A goal update plus a durable final summary/session
produces a completed run or a stopped blocked/paused run. Blocked/paused runs
retain phase `waiting-for-user` and block fresh intake until recovery/archive.
There is no automatic resume or user-answer ingestion. Old calls are rejected
for new execution, but saved historical runs remain readable.

All workflow tools execute sequentially. `spawn_agent` alone returns Pi's termination
flag, after the backend acknowledges durable state. Delegation and goal updates
cannot share a batch with another tool. Errors become failed tool results, never
fabricated success. Default file loading registers no tools. Permission checks,
mutation idempotency, sequential scheduling and publication remain backend-owned.
There is no separate plan state or single-assignment limit; handover
headings and completion verification are instructions, not validation gates.
The startup goal exchange uses the same goal-read handler but is harness-seeded
assistant/tool history, visibly marked as such, not an extra inference.

The web factory also accepts an optional `enabled()` predicate. The adapter uses
it to suppress provider-native web tools during context handoff and final summary
so those capabilities cannot bypass an empty local-tool loadout. The faux
transport passes an empty web allowlist and never exercises paid web services.

## Skill tools

`skills.ts` exports `createSkillsExtension(Type, skills, allowedSkills)` and is
frozen alongside the other extension sources. Each session binds the calling
personality's allowed filenames to copies of the run's saved skill contents.
`skill_list` returns only allowed metadata; `skill_read` returns the exact file
including frontmatter and rejects any filename outside that allowlist. Read
errors direct callers to `skill_list` and exact returned filenames; an empty
allowlist produces an explicit no-skills-enabled error. V3 configurations grant
these tools explicitly, independently of file or shell tools, and may inject
`skill_list` without making it model-callable. Neither tool performs
I/O, executes scripts, or uses Pi's native skill loader.

`source/backend/skills.ts` loads the flat config `skills/` directory at startup
and run preflight. Skill filenames, YAML name/description metadata, personality
references, and tool policy are validated before serving or dispatch. The whole
configuration, including skill contents, is saved with each run. Editing config
files cannot change a running session's skills.

## Offline checks

Run `python3 refinery.py test check` from the application repository. Extensions
and their tests now live with the application; configuration directories contain
only environment data. Both environments load these same implementations.

The container checks types against pinned Pi 1.4.0 declarations, tests provider
mappings and workflow registration, then runs actual Pi sessions using the faux
provider and native Pi tools. The faux transport omits native web capabilities.
No host Node installation, 1Password or model service is needed. Third-party
declaration checking remains skipped for the existing upstream NodeNext/optional
dependency issues; extension implementation code is strictly checked.
