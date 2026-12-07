#!/usr/bin/env bash
# Run deterministic provider contract checks with an isolated home and database environment.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
test_home="$(mktemp -d -t cloudui-contracts.XXXXXXXX)"
trap 'rm -rf -- "$test_home"' EXIT
env -i PATH="$PATH" HOME="$test_home" HUSKY=0 \
  node_modules/.bin/tsx --tsconfig server/tsconfig.json --test --test-concurrency=2 \
  server/modules/file-tree/tests/file-tree.routes.test.ts \
  server/modules/file-tree/tests/file-tree.service.test.ts \
  server/modules/providers/tests/account-usage.test.ts \
  server/modules/providers/tests/codex-sessions.test.ts \
  server/modules/providers/tests/devin-connections.test.ts \
  server/modules/providers/tests/provider.routes.test.ts \
  server/modules/providers/tests/survivor-runs.test.ts \
  server/modules/providers/list/codex/tests/codex-worker.provider.test.ts \
  server/modules/providers/list/codex/tests/codex-app-server-turn.test.ts \
  server/modules/websocket/tests/chat-runs.test.ts \
  server/modules/websocket/tests/chat-queue.test.ts \
  server/modules/websocket/tests/chat-send-ledger.test.ts \
  server/modules/websocket/tests/chat-run-registry.test.ts \
  src/utils/fileReference.test.ts
