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

`workflow.ts` exports `createWorkflowExtension(Type, availableTools, host, allowedAgents, descriptions, legacyDescription?)`.
The backend injects TypeBox, a caller-bound persistence callback, and the tool
wording from the run's frozen configuration. The separate config repo provides
text as data in `guidance.json`, not executable extensions.

The adapter also reads **`toolOnlyLoopPrompt`** from the run's frozen configuration
and steers it into the same conversation after 20 consecutive completed tool-only
rounds.
Any non-whitespace answer text resets the per-instance streak; thinking, tool
results and harness messages do not. Compaction/delegation preserve it, and a
suspended parent receives a due prompt only when resumed. Completed assignments
are never restarted. Each intervention resets the interval, not the conversation,
and is saved as a visible `refainery-tool-loop-check` custom message. No tool
names, descriptions, execution behavior or total-call budget are changed.

- `get_goal({childOffset?, childLimit?})` reads the caller's assigned objective,
  status, original request, destination and exact direct-child results. Results
  are newest first, default page size 10, maximum 50. Reads do not consume them.
- `agent_type_list({})` lists `{id, name}` for the caller's frozen allowed agents.
- `update_goal({status, report})` accepts `complete`, `blocked`, or `paused` and a
  required nonblank report. It submits only the caller's assignment and terminates
  immediately. Children return to their parents; only the root closes the request.
  There is no subsequent final-answer inference. Reports are not independent
  correctness checks; paused is intended only at the user's explicit request.
- `get_task` and `context_get` are retired. Mandatory `spawnFinished` event data
  carries the exact submitted child result without a getter injection.
- `spawn_agent` saves the next task and yields. Catalog agents use only `agent`,
  `title` (1–128 characters), and `task`. Models belong to agent definitions;
  `allowedAgents` limits delegation choices. The result is `{agentID, title}`,
  echoing the exact supplied title alongside the new instance ID. Internal yield
  signaling is unchanged. Retired personality/model/assignment/rationale
  arguments are rejected; there is no two-role execution path.

Inherited catalog execution uses `refainery-tools-v14`. V2 JSON catalogs pass
`scopedGoals = false` and retain `refainery-tools-v11`; saved older runs are history.
Configured lifecycle injections use
the same tool schemas/executors with `{}`, independently of model permissions;
see `schemas/config/v3/README.md`.
`update_plan` is removed, including its active bookkeeping; old records remain readable. `create_goal` is not exposed; intake
creates the root goal and delegation creates child goals. All v14 agents submit
through `update_goal`; sessions end with `goal-submitted` or `interrupted`.
No `finish_request` remains. A root submission plus durable tool-result/session
publication produces a completed run or a stopped blocked/paused run. Such runs
retain phase `waiting-for-user` and block fresh intake until recovery/archive.
There is no automatic resume or user-answer ingestion. Old calls are rejected
for new execution, but saved historical runs remain readable.

All workflow tools execute sequentially. `spawn_agent` and v14 `update_goal`
return Pi's termination flag after the backend acknowledges durable state. Delegation and goal updates
cannot share a batch with another tool. Errors become failed tool results, never
fabricated success. Default file loading registers no tools. Permission checks,
mutation idempotency, sequential scheduling and publication remain backend-owned.
There is no separate plan state or single-assignment limit; handover
headings and completion verification are instructions, not validation gates.
The startup goal exchange uses the same goal-read handler but is harness-seeded
assistant/tool history, visibly marked as such, not an extra inference.

The web factory also accepts an optional `enabled()` predicate. The adapter uses
it to suppress provider-native web tools after goal submission (and during legacy
v2 context handoff/final summary) so those capabilities cannot bypass the loadout. The faux
transport passes an empty web allowlist and never exercises paid web services.

## Skill tools

`skills.ts` exports `createSkillsExtension(Type, skills, allowedSkills, descriptions)`
and is frozen alongside the other extension sources. Skill tool descriptions
come from the run's frozen configuration. Each session binds the calling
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

The container checks types against pinned Pi 1.5.0 declarations, tests provider
mappings and workflow registration, then runs actual Pi sessions using the faux
provider and native Pi tools. The faux transport omits native web capabilities.
No host Node installation, 1Password or model service is needed. Third-party
declaration checking remains skipped for the existing upstream NodeNext/optional
dependency issues; extension implementation code is strictly checked.

Schema builders/types are imported directly from the pinned `typebox` package;
Pi 1.5 no longer exports them from the published `pi-ai` root module. Pi's runtime
validates tool arguments through pi-schema. Our tool schemas remain plain JSON
Schema; the backend still independently validates workflow mutations.
