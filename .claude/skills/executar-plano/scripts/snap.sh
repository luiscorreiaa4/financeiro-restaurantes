#!/usr/bin/env bash
# Fotografa a árvore de trabalho sem commit e sem tocar no índice real.
#   bash snap.sh                      -> imprime o hash da árvore atual
#   bash snap.sh diff BASE OUT.diff   -> grava o diff BASE..agora
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
idx="$(mktemp -d)/index"
tree() {
  GIT_INDEX_FILE="$idx" git read-tree HEAD
  GIT_INDEX_FILE="$idx" git add -A 2>/dev/null
  GIT_INDEX_FILE="$idx" git write-tree
}
if [ "${1:-}" = "diff" ]; then
  now="$(tree)"
  { echo "# Diff $2..$now (árvore de trabalho, sem commits)"; git diff --stat "$2" "$now"; echo; git diff -U10 "$2" "$now"; } > "$3"
  echo "$3 $now"
else
  tree
fi
