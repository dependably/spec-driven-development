#!/usr/bin/env bash
# Fallback installer for the sdd-* skills, for setups not using Claude Code
# plugins. Prefer the plugin install (see README.md) — it updates and
# uninstalls as one bundle. This script copies the same skills onto disk.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/plugins/spec-driven-development"
SKILLS=(sdd-init sdd-spec-advisor sdd-implement sdd-spec-review sdd-backfill sdd-housekeeping sdd-rag-init)

scope=personal
action=install

for arg in "$@"; do
  case "$arg" in
    --project)   scope=project ;;
    --personal)  scope=personal ;;
    --uninstall) action=uninstall ;;
    -h|--help)
      cat <<'EOF'
Usage: ./install.sh [--personal | --project] [--uninstall]

  --personal   install into ~/.claude/skills           (default; all repos)
  --project    install into ./.claude/skills           (this repo only)
  --uninstall  remove the sdd-* skills and shared files from that location

Prefer the plugin install where possible:
  /plugin marketplace add ./spec-driven-development
  /plugin install spec-driven-development@sdd
EOF
      exit 0 ;;
    *)
      echo "install.sh: unknown option '$arg' (try --help)" >&2
      exit 2 ;;
  esac
done

if [ "$scope" = project ]; then
  BASE="$(pwd)/.claude"
else
  BASE="$HOME/.claude"
fi
DEST="$BASE/skills"
SHARED="$BASE/sdd-shared"

if [ "$action" = uninstall ]; then
  removed=0
  for s in "${SKILLS[@]}"; do
    if [ -d "$DEST/$s" ]; then rm -rf "${DEST:?}/$s"; removed=$((removed + 1)); fi
  done
  rm -rf "${SHARED:?}"
  echo "Removed $removed skill(s) from $DEST and shared files from $SHARED."
  exit 0
fi

[ -d "$SRC/skills" ] || { echo "install.sh: cannot find $SRC/skills — run this from the repo checkout." >&2; exit 1; }

mkdir -p "$DEST" "$SHARED"
cp -R "$SRC/templates" "$SRC/reference" "$SHARED/"

# Skills reference ${CLAUDE_PLUGIN_ROOT} for their templates and reference
# files. Outside a plugin install that variable is unset, so point those
# references at the shared directory this script just populated.
for s in "${SKILLS[@]}"; do
  rm -rf "${DEST:?}/$s"
  cp -R "$SRC/skills/$s" "$DEST/$s"
  # shellcheck disable=SC2016
  perl -pi -e "s|\\\$\\{CLAUDE_PLUGIN_ROOT\\}|$SHARED|g" "$DEST/$s/SKILL.md"
done

cat <<EOF
Installed ${#SKILLS[@]} skills into $DEST
Shared templates + reference in $SHARED

Next:
  1. Register the RAG MCP server        (README.md step 3)
  2. Add sdd.config.yml to your repo    cp $SHARED/templates/sdd.config.yml sdd.config.yml
  3. Start a work item                  ask for sdd-spec-advisor
EOF
