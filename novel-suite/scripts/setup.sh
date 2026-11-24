#!/bin/sh
# Link novel-suite/node_modules to the deepseek-harness workspace: one symlink
# per @deepseek-ai package (harness packages/ and vendor/), plus the third-party
# packages novel-suite itself consumes (typescript, @types/node, zod). Type
# checking resolves harness workspace packages through tsconfig paths into
# src/, but the vendored framework packages (@deepseek-ai/cordis,
# @deepseek-ai/schemastery) have no paths mapping and resolve through these
# links into vendor lib/ types, so `npm run typecheck` requires the harness
# build (PLAN P0); runtime resolution also works through these links once the
# harness is built, or through tsx's tsconfig-paths support.
#
# Idempotent: correct links are kept, stale links are refreshed, and a
# non-symlink collision fails loud instead of being deleted. Re-run any time
# the harness checkout moves or gains packages.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
HARNESS=${DSH_HARNESS_DIR:-"$ROOT/../deepseek-harness"}
NODE_MODULES="$ROOT/node_modules"

if [ ! -f "$HARNESS/package.json" ]; then
  echo "setup.sh: not a deepseek-harness checkout (missing package.json): $HARNESS" >&2
  echo "setup.sh: override the location with DSH_HARNESS_DIR=<path>" >&2
  exit 1
fi

mkdir -p "$NODE_MODULES"

created=0
refreshed=0
kept=0

# link_one <package-name> <target-directory>
#   target must be the real directory carrying the package's package.json.
link_one() {
  _name=$1
  _target=$2
  _link="$NODE_MODULES/$_name"
  _parent=$(dirname "$_link")
  if [ ! -d "$_parent" ]; then
    mkdir -p "$_parent"
  fi
  if [ -L "$_link" ]; then
    _current=$(readlink "$_link")
    if [ "$_current" = "$_target" ]; then
      kept=$((kept + 1))
      return 0
    fi
    rm "$_link"
    refreshed=$((refreshed + 1))
  elif [ -e "$_link" ]; then
    echo "setup.sh: refusing to replace non-symlink $_link (remove it manually, then rerun)" >&2
    exit 1
  else
    created=$((created + 1))
  fi
  ln -s "$_target" "$_link"
}

# One @deepseek-ai package per harness workspace package.json, vendored
# framework packages included (@deepseek-ai/cordis and @deepseek-ai/schemastery
# live under vendor/, not packages/).
for pkg in "$HARNESS"/packages/*/*/package.json "$HARNESS"/vendor/*/package.json; do
  [ -f "$pkg" ] || continue
  name=$(node -e "process.stdout.write(String(require(process.argv[1]).name))" "$pkg")
  dir=$(dirname "$pkg")
  link_one "$name" "$dir"
done

# resolve_from <package-spec> <resolve-from-directory>
#   Prints the real directory of the package Node resolves from that
#   directory. Used for third-party packages that live in the harness's own
#   node_modules rather than in the workspace listing.
resolve_from() {
  _spec=$1
  _from=$2
  node -e '
    const resolved = require.resolve(process.argv[1] + "/package.json", { paths: [process.argv[2]] })
    process.stdout.write(require("path").dirname(resolved))
  ' "$_spec" "$_from"
}

# typescript and @types/node resolve from the harness root (root devDependencies).
for spec in typescript @types/node; do
  dir=$(resolve_from "$spec" "$HARNESS") || {
    echo "setup.sh: cannot resolve $spec from the harness checkout at $HARNESS" >&2
    exit 1
  }
  link_one "$spec" "$dir"
done

# zod resolves from the package that declares it (storage-domain), because the
# harness root does not hoist it.
zod_dir=$(resolve_from zod "$HARNESS/packages/storage/storage-domain") || {
  echo "setup.sh: cannot resolve zod from the harness checkout at $HARNESS" >&2
  exit 1
}
link_one "zod" "$zod_dir"

# Expose the linked packages' executables through node_modules/.bin so
# `npm run` finds them (npm does not create shims for manually linked
# packages). Typescript ships tsc/tsserver; the other linked third-party
# packages have no bin entries.
node -e '
  const fs = require("fs")
  const path = require("path")
  const nodeModules = process.argv[1]
  for (const link of ["typescript", "zod"]) {
    const real = fs.realpathSync(path.join(nodeModules, link))
    const manifest = JSON.parse(fs.readFileSync(path.join(real, "package.json"), "utf8"))
    const bins = typeof manifest.bin === "string"
      ? { [manifest.name.split("/").pop()]: manifest.bin }
      : manifest.bin ?? {}
    const binDir = path.join(nodeModules, ".bin")
    fs.mkdirSync(binDir, { recursive: true })
    for (const [binName, relative] of Object.entries(bins)) {
      const shim = path.join(binDir, binName)
      // Stale shims are replaced every run; ENOENT simply means first run.
      try {
        fs.unlinkSync(shim)
      } catch (error) {
        if (error.code !== "ENOENT") throw error
      }
      fs.symlinkSync(path.join(real, relative), shim)
    }
  }
' "$NODE_MODULES"

echo "setup.sh: node_modules links ready at $NODE_MODULES (created $created, refreshed $refreshed, kept $kept)"
