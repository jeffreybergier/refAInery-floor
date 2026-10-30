---
name: Development Environment
description: Build and test projects in the AltivecIntelligence container.
---

- Work in the assigned workspace; check `pwd`. Read the project's `AGENTS.md`,
  README, Makefile, and Compose configuration. Do not assume host paths exist.
- For app setup, consult the relevant section of
  `/altivec/templates/AGENTS.md`. `/altivec/AGENTS.md` is for engine work only;
  do not modify the engine for an app task.
- Discover commands with `make help` and `make print-config`; use existing
  targets. New apps start with `altivec-app templates` and `altivec-app new`.
- Before Apple builds, check `altivec-sdk status`; follow the app guide's SDK
  section if missing. Website and portable CLI work need no Apple SDKs.
- Run portable tests first, then affected builds, analysis, and package checks.
  Inspect warnings. Report cross-build and native-device results separately,
  including skipped coverage. Keep generated output under `build/`.
- Read only task-relevant references: `/altivec/docs/make-products.md`,
  `/altivec/docs/app-templates.md`, or `/altivec/docs/deployment.md`.
