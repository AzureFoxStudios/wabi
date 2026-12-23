#!/usr/bin/env bash
# The old name of the one command for every check: docs/testing/RUN_THE_CHECKS.md
exec node "$(dirname "$0")/check.mjs" "$@"
