#!/usr/bin/env bash
set -euo pipefail

suite_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
destination=${1:-"$suite_dir/../dist"}
mkdir -p -- "$destination"
destination=$(cd -- "$destination" && pwd -P)

stage=$(mktemp -d "${TMPDIR:-/tmp}/dsh-novel-pack.XXXXXXXX")
trap 'node -e '\''require("node:fs").rmSync(process.argv[1], { recursive: true, force: true })'\'' "$stage"' EXIT

if [[ -x "$suite_dir/node_modules/.bin/tsc" ]]; then
  "$suite_dir/node_modules/.bin/tsc" -p "$suite_dir/tsconfig.build.json" --outDir "$stage/lib"
else
  npm exec --yes --package=typescript@6.0.3 -- tsc -p "$suite_dir/tsconfig.build.json" --outDir "$stage/lib"
fi

node "$suite_dir/scripts/render-patch.mjs" package > "$stage/cordis.patch.yml"
cp -- "$suite_dir/package.json" "$suite_dir/README.md" "$stage/"
cp -R -- "$suite_dir/skills" "$stage/skills"
(cd -- "$stage" && npm pack --cache "$stage/npm-cache" --ignore-scripts --pack-destination "$destination")
