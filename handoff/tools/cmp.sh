#!/bin/bash
# usage: SCRATCH=<dir> cmp.sh "commits" "RUNS SEED MINSP" ... – counts of swarm-ways.ts as of each commit (or "work": the working tree) on the same random fleets, two at a time
R=$(cd "$(dirname "$0")/../.." && pwd); S=${SCRATCH:?set SCRATCH to an empty directory outside the repository}; cd "$R" || exit 1; mkdir -p "$S/v"; ln -sfn "$R/node_modules" "$S/node_modules"; vs=$1; shift
W=apps/server/src/realtime/swarm-ways.ts
for v in $vs; do if [ "$v" = work ]; then cp "$W" "$S/v/work.ts"; else git show "$v:$W" > "$S/v/$v.ts" || exit 1; fi; done
for a in "$@"; do for v in $vs; do echo "$v|$a"; done; done | S="$S" xargs -P 2 -d '\n' -I{} bash -c 'x="{}"; v=${x%%|*}; a=${x#*|}; r=$(WAYS="$S/v/$v.ts" SHOW=2 nice -n 10 npx tsx handoff/tools/fleet.mts $a | cut -c1-260 | grep -v "UNTOLD"); echo "$v [$a] $r"'
