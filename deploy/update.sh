#!/usr/bin/env bash
# Pull-based deploy: rebuild and restart the compose stack when origin/main
# has a new commit whose CI job ("ci" in .github/workflows/ci.yml) passed.
# Run from a systemd timer (see deploy/jamelato-update.{service,timer}).
#
# Env: GITHUB_REPO (owner/name, default Pikqi/jamelato), BRANCH (default
# main), GITHUB_TOKEN (needed only for a private repo), CI_CHECK (default ci),
# STATE_DIR (default $REPO/.deploy-state).
set -euo pipefail

REPO_DIR=$(cd "$(dirname "$0")/.." && pwd)
GITHUB_REPO=${GITHUB_REPO:-Pikqi/jamelato}
BRANCH=${BRANCH:-main}
CI_CHECK=${CI_CHECK:-ci}
STATE_DIR=${STATE_DIR:-$REPO_DIR/.deploy-state}
mkdir -p "$STATE_DIR"
cd "$REPO_DIR"

git fetch -q origin "$BRANCH"
target=$(git rev-parse "origin/$BRANCH")
short=${target:0:7}

# deployed = last successful deploy; skipped = a commit that failed CI or
# its deploy — not retried until a new commit lands (delete the file to retry).
[ "$(cat "$STATE_DIR/deployed" 2>/dev/null)" = "$target" ] && exit 0
[ "$(cat "$STATE_DIR/skipped" 2>/dev/null)" = "$target" ] && exit 0

auth=()
[ -n "${GITHUB_TOKEN:-}" ] && auth=(-H "Authorization: Bearer $GITHUB_TOKEN")
run=$(curl -fsSL "${auth[@]}" \
  -H 'Accept: application/vnd.github+json' \
  "https://api.github.com/repos/$GITHUB_REPO/commits/$target/check-runs?check_name=$CI_CHECK" |
  jq -r '.check_runs | max_by(.id) // {} | "\(.status // "missing") \(.conclusion // "")"')
read -r status conclusion <<<"$run"

if [ "$status" != completed ]; then
  echo "$short: CI $status, waiting"
  exit 0
fi
if [ "$conclusion" != success ]; then
  echo "$short: CI $conclusion, skipping"
  echo "$target" >"$STATE_DIR/skipped"
  exit 0
fi

echo "$short: CI passed, deploying"
git reset -q --hard "$target"
if docker compose up --build -d --wait; then
  echo "$target" >"$STATE_DIR/deployed"
  docker image prune -f >/dev/null
  echo "$short: deployed"
else
  echo "$target" >"$STATE_DIR/skipped"
  echo "$short: deploy failed" >&2
  exit 1
fi
