#!/usr/bin/env bash
set -euo pipefail

# Build the fork's separately installed MACRA app. The updater key must be
# available in TAURI_SIGNING_PRIVATE_KEY when createUpdaterArtifacts is enabled.
export APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:--}"
export VITE_APP_NAME="${VITE_APP_NAME:-Ship Studio (MACRA build)}"
export SHIP_STUDIO_RELEASES_REPOSITORY="${SHIP_STUDIO_RELEASES_REPOSITORY:-martincrandon/ship-studio}"
export SHIP_STUDIO_RELEASE_ARTIFACT_PREFIX="${SHIP_STUDIO_RELEASE_ARTIFACT_PREFIX:-ShipStudioMACRA}"
export SHIP_STUDIO_APP_BUNDLE_NAME="${SHIP_STUDIO_APP_BUNDLE_NAME:-Ship Studio (MACRA build).app}"
export SHIP_STUDIO_POSTHOG_API_KEY=""
export SHIP_STUDIO_POSTHOG_HOST=""
export SHIP_STUDIO_SENTRY_DSN=""
export VITE_SENTRY_DSN=""

pnpm tauri build \
  --config src-tauri/tauri.macra.conf.json \
  "$@"
