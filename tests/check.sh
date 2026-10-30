#!/usr/bin/env bash
set -euo pipefail
npm run check
npm test
# Validate all selected environment overlays; an unmatched glob is not a filename.
shopt -s nullglob
python3 tests/check-agent-schema.py /config-repo/test/agents/*.json
# Disposable storage never resets or rewrites interactive runs.
node tests/container-layout.mjs
mkdir -p /storage-repo/test/.checks
export REFAINERY_CHECK_STORAGE
REFAINERY_CHECK_STORAGE=$(mktemp -d /storage-repo/test/.checks/run-XXXXXX)
trap 'rm -rf "$REFAINERY_CHECK_STORAGE"' EXIT
node tests/integration.mjs
node tests/integration-git.mjs
node tests/integration-agents.mjs
node tests/browser-pi-export.mjs
node tests/browser-launch.mjs
node tests/browser-timeline.mjs
