#!/usr/bin/env bash
set -eu -o pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
root=$(cd "$here/../.." && pwd -P)
scratch=$(mktemp -d /tmp/chat-test.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
cd "$scratch"
local_node() {
  env -i PATH="$PATH" HOME="$scratch" TMPDIR="$scratch" SCRATCH="$root" \
    CHANNEL_ROOT="$root" DOC_TEST_STAGE="$root" DOC_TEST_RECEIPT="$scratch/receipt.json" TSX_DISABLE_CACHE=1 \
    node --require="$here/deny-network.cjs" --import="$root/apps/ai-bff/node_modules/tsx/dist/loader.mjs" "$@"
}
local_node --test --test-reporter=spec "$here/accept.mjs" "$here/worker.integration.mjs"
local_node "$here/snapshot.mjs"
for mode in candidate serve; do
  env -i PATH="$PATH" HOME="$scratch" TMPDIR="$scratch" SCRATCH="$root" CHANNEL_ROOT="$root" \
    node "$here/entrypoints.mjs" "$mode"
done
