#!/usr/bin/env bash
set -euo pipefail

# SDKs belong only to this container's writable layer, never the image or a
# persistent volume. Always validate the mounted archives, even on a restart
# with already-installed SDKs. Do not fall back to agent-created home copies.
export ALTIVEC_SDK_SHARED_DIR=/sdk-archives
export ALTIVEC_SDK_PROJECT_DIR=/sdk-archives
export ALTIVEC_SDK_ARCHIVE_DIR=/sdk-archives
printf '%s\n' 'refAInery: validating required SDK archives'
altivec-sdk preflight
printf '%s\n' 'refAInery: installing SDKs for this container'
altivec-sdk install
exec node source/main.ts
