#!/usr/bin/env bash
set -euo pipefail
npm run check
npm test
# Keep legacy JSON Schema checks; validate current YAML with the runtime reader.
python3 tests/check-agent-schema.py
node scripts/check-agent-configs.mjs config/agents /config-repo/agents tests/fixtures/config/agents
node scripts/check-provider-config.mjs /config-repo examples/providers.json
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
