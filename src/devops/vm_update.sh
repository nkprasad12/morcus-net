#!/bin/bash

set -euo pipefail

# Use unresolved dirname so invoking via symlink lands in the deployment dir.
cd "$(dirname "$0")"

if [ ! -d "repo/.git" ]; then
  echo "Error: expected sparse checkout at ./repo/. See README.md for setup instructions." >&2
  exit 1
fi

OLD_HEAD=$(git -C repo rev-parse HEAD)
git -C repo pull --ff-only
NEW_HEAD=$(git -C repo rev-parse HEAD)

if [ "$OLD_HEAD" != "$NEW_HEAD" ]; then
  echo "Updated devops config:"
  git -C repo log --oneline "$OLD_HEAD..$NEW_HEAD" -- src/devops
  ENV_DIFF=$(git -C repo diff "$OLD_HEAD..$NEW_HEAD" -- src/devops/.env.template)
  if [ -n "$ENV_DIFF" ]; then
    echo -e "\nChanges to .env.template (review your .env):"
    echo "$ENV_DIFF"
  fi
fi

docker compose up -d --remove-orphans
