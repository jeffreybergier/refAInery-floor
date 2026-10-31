# Inherited agent configuration validation

Validated in the shared Compose test container with no paid model or GitHub calls.

Commands:

```sh
python3 refinery.py test build
python3 refinery.py test check
```

Results:

- Image build and TypeScript check passed.
- 243 Node tests passed, including 10 inheritance/lifecycle tests.
- 16 Python launcher tests and 9 schema tests passed.
- Container layout, real Pi/native-tool integration, catalog delegation,
  context rollover and independent Git checkpoint reconstruction passed.
- Pi-export, request UI and timeline Chromium checks passed.
- All four existing production runs loaded through the historical readers;
  production had no queued requests. This was read-only inspection.

New coverage in `tests/inheritance.test.mjs`:

- Single-parent resolution, local identity, field clearing and array replacement.
- Per-message text/tools inheritance and ordered source-hash provenance.
- Missing parents, cycles, invalid fields, escaping symlinks and tool-schema errors.
- Actual server boot fails before model setup or listening for invalid injection.
- Empty base suppresses hidden/default personality instructions and goal seeding.
- Inactive tools execute as operator injections without becoming model-callable.
- Repeated tools execute in order; results have exactly paired calls and persist.
- Initial, first-reply, continuation and child-finished injections.
- Context-limit injections while model tools are disabled; successor resume injection.
- OpenRouter-compatible wire serialization preserves undeclared injected tool
  history without exposing the tools. HTTP is mocked; this is not live acceptance.
- Mid-run config edits cannot affect frozen instructions/injections. Historical
  readers work after source config removal.
- Native executor errors are real paired error results, not manufactured success.
- Cleared reminders never fabricate root completion.

Current test and production catalogs use config v3 / tool protocol v12. Legacy
execution fixtures and historical readers remain supported. The old TypeScript
role prompts do not supply guidance to v3 runs. Production inference and
provider-side acceptance of the new lifecycle combinations remain untested.
