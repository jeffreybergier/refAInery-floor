# Single-container / native-Pi-tool validation

## Architecture verified

The app service runs the server and executes controller/Pi work through Compose
`exec`. There are no nested worker containers, custom file/shell operations,
Docker socket mounts, or host Node/npm requirements. The root AGENTS.md is the
architecture policy; README.md describes the host mounts and trusted-storage
tradeoff.

## Checks performed

- `python3 refinery.py test build` rebuilt the Altivec-based app image.
- `python3 refinery.py test check --port 18080` passed:
  - TypeScript checking.
  - 226 Node tests, 12 Python launcher tests, and 9 schema checks.
  - Actual mount inspection inside the app: read-only code/config/SDK archives;
    writable storage; image-populated dependencies masking host node_modules;
    no home or Docker socket mounts; no service-level live credentials.
  - Real Pi/faux-provider workflows using built-in read/write/edit/bash tools.
    Native tools read /altivec documentation, write/edit files outside the
    request cwd, return image attachments, inherit a dummy GitHub token, reach
    a loopback HTTP server, and capture 3 MiB of output in a readable spill file.
  - Sequential workers retain container state while receiving fresh Pi sessions.
  - Historical sandbox records remain readable; new runs use execution records
    identifying the shared-container/native-tools model.
  - 17 real Git checkpoints were independently reconstructed; unrelated staging
    and publication-failure recovery barriers remained intact.
  - All workflow/native-session/browser regression checks passed.
- A real Compose `exec` with dummy credentials verified environment forwarding
  and native child-process inheritance, without changing the persistent service
  environment or calling GitHub/OpenRouter.
- `altivec-sdk status` found all three existing archives through the read-only
  `/sdk-archives` mount. SDKs were not extracted or installed during these checks.

- The old production viewer was replaced with the new Compose app service.
  `/api/v1/preview` returned HTTP 200 and all three saved production runs remained
  readable. Production mount checks passed with no home/socket mounts or service
  credentials. No agent run was launched. The disposable test service was stopped.

## Deliberate limitations

No paid model call, real GitHub authentication/push, Apple cross-build, or native
OS/device test was performed. The agent shares writable storage and container
state with the controller; these checks do not establish isolation from agent
modification, secret disclosure, or network exfiltration. Docker/host resource
limits still apply. Normal browser-content sandboxing remains enabled and is
unrelated to agent tool execution.
