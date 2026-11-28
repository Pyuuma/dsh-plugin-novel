#!/usr/bin/env bash
set -euo pipefail

suite_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
mode=${1:-}
case "$mode" in
  doctor|launch|source-doctor|source) shift ;;
  *)
    echo "Usage: bash dsh.sh {doctor|launch|source-doctor|source} [project-directory] [-- dsh-args...]" >&2
    exit 2 ;;
esac
project_dir=${DSH_NOVEL_PROJECT_ROOT:-"$PWD"}
if [[ $# -gt 0 && "$1" != -- ]]; then
  project_dir=$1
  shift
fi
if [[ ${1:-} == -- ]]; then shift; fi
project_dir=$(cd -- "$project_dir" && pwd -P)
export DSH_NOVEL_PROJECT_ROOT="$project_dir"

if [[ "$mode" == source* ]]; then
  harness_dir=${DSH_HARNESS_DIR:-"$suite_dir/../deepseek-harness"}
  harness_dir=$(cd -- "$harness_dir" && pwd -P)
  if [[ ! -f "$harness_dir/apps/cli/lib/bin.js" ]]; then
    echo "dsh-novel: build the DeepSeek Harness checkout before launching source mode" >&2
    exit 1
  fi
  cli=(node "$harness_dir/apps/cli/lib/bin.js")
  overlay=$(mktemp "${TMPDIR:-/tmp}/dsh-novel-overlay.XXXXXXXX")
  trap 'node -e '\''require("node:fs").unlinkSync(process.argv[1])'\'' "$overlay"' EXIT
  node "$suite_dir/scripts/render-patch.mjs" source > "$overlay"
  profile=(--profile web --patch "$overlay")
else
  cli=("${DSH_BIN:-dsh}")
  profile=(--profile "${DSH_NOVEL_PROFILE:-novel}")
fi

cd -- "$project_dir"
if [[ "$mode" == *doctor ]]; then
  version=$("${cli[@]}" --version)
  if [[ "$version" != "0.2.2-rc.3" ]]; then
    printf 'dsh-novel: expected dsh 0.2.2-rc.3, found %s\n' "$version" >&2
    exit 1
  fi
  config=$("${cli[@]}" "${profile[@]}" --dump-config)
  for row in novel-story-canon novel-archive-commands novel-archive-tools novel-dispatch-logic-audit novel-blind-reader novel-writing-skill preset-novel-writer preset-novel-auditor preset-novel-reader; do
    if ! grep -Fxq -- "- id: $row" <<< "$config"; then
      printf 'dsh-novel: active profile composition is missing %s\n' "$row" >&2
      exit 1
    fi
  done
  printf 'dsh %s\nProject: %s\nArchive override: %s\n' \
    "$version" "$project_dir" "${DSH_NOVEL_ARCHIVE_ROOT:-<dsh home>}"
  printf 'Novel suite rows present in the profile configuration.\n'
elif [[ "$mode" == source ]]; then
  "${cli[@]}" "${profile[@]}" "$@"
else
  exec "${cli[@]}" "${profile[@]}" "$@"
fi
