#!/usr/bin/env bash
set -euo pipefail

suite_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
dsh_bin=${DSH_BIN:-dsh}
profile=${DSH_NOVEL_PROFILE:-novel}

if [[ $# -gt 0 ]]; then
  echo "Usage: bash novel-suite/scripts/install.sh" >&2
  exit 2
fi
if [[ ! $profile =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ]]; then
  echo "Invalid dsh profile name: $profile" >&2
  exit 2
fi

expected=$(node -p 'require(process.argv[1]).engines.dsh' "$suite_dir/package.json")
version=$("$dsh_bin" --version)
if [[ "$version" != "$expected" ]]; then
  printf 'Expected dsh %s, found %s\n' "$expected" "$version" >&2
  exit 1
fi

profile_dir=$(node -e '
  const { homedir } = require("node:os")
  const { resolve, join } = require("node:path")
  const configured = process.env.DSH_HOME?.trim()
  const home = configured === "~" ? homedir()
    : configured?.startsWith("~/") ? join(homedir(), configured.slice(2))
    : configured || join(homedir(), ".dsh")
  process.stdout.write(resolve(home, "profiles", process.argv[1]))
' "$profile")

archive_name=$(bash "$suite_dir/scripts/pack.sh")
archive="$suite_dir/../dist/$archive_name"
if [[ ! -e "$profile_dir" && ! -L "$profile_dir" ]]; then
  "$dsh_bin" --profile "$profile" --from-default-profile web --dump-config >/dev/null
fi
"$dsh_bin" plugin --profile "$profile" add "$archive"
printf '\nInstalled the plugin and mystery-writing skill in profile %s.\n' "$profile"
printf 'From your manuscript directory run: dsh --profile %s\n' "$profile"
