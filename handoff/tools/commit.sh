#!/bin/bash
# usage: commit.sh <message file>: stages everything, runs the secret checks, commits, pushes
cd "$(dirname "$0")/../.." || exit 1
# The person's private address is not written here (the repository is public): PRIVATE_EMAIL gives it.
[ -n "$PRIVATE_EMAIL" ] || { echo "set PRIVATE_EMAIL to the address that must not be committed"; exit 1; }
git add -A
bad=0
[ "$(git diff --cached | grep -c 'eyJ[A-Za-z0-9_-]\{20,\}')" = 0 ] || { echo "token-like string staged"; bad=1; }
[ "$(git diff --cached | grep -ciF "${PRIVATE_EMAIL%%@*}")" = 0 ] || { echo "e-mail staged"; bad=1; }
[ "$(git diff --cached | grep -ciE 'claude-(opus|sonnet|haiku|fable)-[0-9]')" = 0 ] || { echo "model id staged"; bad=1; }
[ -z "$(grep -rnE 'TEMP-(TRACE|FORCE)' apps/ packages/ --include=*.ts --include=*.tsx | grep -v node_modules)" ] || { echo "trace left"; bad=1; }
[ -z "$(git diff --cached --name-only | grep -E 'zz-|\.orig$|\.rej$')" ] || { echo "debug file staged"; bad=1; }
[ $bad = 0 ] || exit 1
git status --short
git commit -q -F "$1" || exit 1
for i in 1 2 3 4; do git push -u origin claude/determined-mendel-ctkhjr 2>&1 | tail -2 && [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/claude/determined-mendel-ctkhjr)" ] && echo pushed && break; sleep $((2**i)); done
git log --oneline -1
