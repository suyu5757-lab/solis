#!/usr/bin/env bash
set -euo pipefail

# Thin wrapper around scripts/sync-app.ts (directory-whitelist sync with SHA-256 verification).
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec npx tsx "$REPO_ROOT/scripts/sync-app.ts" "$@"
