#!/usr/bin/env bash
set -euo pipefail
npm run check
npm test
# Validate active definitions independently; .orig.json files are review copies.
shopt -s nullglob extglob
python3 tests/check-agent-schema.py config/agents/!(*.orig).json
python3 tests/check-agent-schema.py /config-repo/agents/!(*.orig).json
python3 tests/check-agent-schema.py tests/fixtures/config/agents/!(*.orig).json
# Disposable storage never resets or rewrites interactive runs.
node tests/container-layout.mjs
export REFAINERY_CHECK_STORAGE
REFAINERY_CHECK_STORAGE=$(mktemp -d /tmp/refainery-check-XXXXXX)
trap 'rm -rf "$REFAINERY_CHECK_STORAGE"' EXIT
node tests/integration.mjs
node tests/integration-agents.mjs
node tests/browser-pi-export.mjs
node tests/browser-launch.mjs
node tests/browser-timeline.mjs
node tests/performance-timeline.mjs
