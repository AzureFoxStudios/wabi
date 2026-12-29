#!/usr/bin/env bash
# Synthetic local smoke only. No Wabi accounts, real projects or deployments.
set -euo pipefail
[[ $# == 2 && -n ${REDOT:-} && "$REDOT" = /* && -x "$REDOT" ]] || {
  echo "Set REDOT to an absolute editor binary and pass the sync and dock checkout directories." >&2
  exit 2
}
verify_tree() {
  local folder=$1 expected=$2
  [[ -d "$folder" && "$(git -C "$folder" rev-parse --show-toplevel)" == "$(realpath "$folder")" &&
     "$(git -C "$folder" rev-parse 'HEAD^{tree}')" == "$expected" &&
     -z "$(git -C "$folder" status --porcelain --untracked-files=all)" ]] || {
    echo "Expected a clean checkout of tree $expected" >&2
    exit 2
  }
  echo "Verified $expected"
}
verify_tree "$1" 2dcc7b999e3d2583c3fc7b3738096fccf48edafc
verify_tree "$2" edf1aa7093b703032d714fd705cd0ad10383804d
echo "LOCAL SYNTHETIC ONLY — no real users, AI workers or live Lore"
date -u
uname -srm
"$REDOT" --version
cargo --version
log=$(mktemp -d)
trap 'rm -rf -- "$log"' EXIT
(
  cd "$1"
  cargo test --locked --offline -p wabi-sync --lib engine_ -- --nocapture
) 2>&1 | tee "$log/sync"
for name in engine_source_round_trips_without_caches_or_lost_edits engine_cache_churn_never_enters_the_scan; do
  grep -Fq "$name ... ok" "$log/sync"
done
bash "$2/integrations/redot/smoke.sh" 2>&1 | tee "$log/editor"
for marker in WABI_SCENE_OK WABI_PLAY_OK; do grep -Fxq "$marker" "$log/editor"; done
if grep -q 'SCRIPT ERROR' "$log/editor"; then exit 1; fi
if grep -qE 'ERROR:|leaked' "$log/editor"; then echo "Editor diagnostics present. Review shutdown and runtime output."; fi
echo "Local sync and play assertions passed. Two-user competition gate remains untested."
date -u
