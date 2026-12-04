#!/usr/bin/env bash
set -euo pipefail

uuid='^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
if [[ ! "$ACTIVE_VERSION" =~ $uuid || ! "$TARGET_VERSION" =~ $uuid || ! "$TARGET_COMMIT" =~ ^[a-f0-9]{40}$ ]]; then
  echo '::error::Provide two Cloudflare version IDs and a full Git commit SHA.'
  exit 1
fi

target="$(npm exec -- wrangler versions view "$TARGET_VERSION" --json)"
if ! jq --exit-status --arg message "GitHub $TARGET_COMMIT" \
  '.annotations["workers/message"] == $message' <<< "$target" > /dev/null; then
  echo '::error::The target Cloudflare version does not match the supplied Git commit.'
  exit 1
fi

deployment="$(npm exec -- wrangler deployments status --json)"
active="$(jq --exit-status --raw-output \
  '.versions | select(length == 1 and .[0].percentage == 100) | .[0].version_id' <<< "$deployment")"
if [[ "$active" == "$TARGET_VERSION" ]]; then
  echo 'The target version is already active.'
elif [[ "$active" == "$ACTIVE_VERSION" ]]; then
  npm exec -- wrangler rollback "$TARGET_VERSION" --message "Restore $TARGET_COMMIT" --yes
else
  echo '::error::The active version changed. Check Cloudflare before retrying.'
  exit 1
fi
