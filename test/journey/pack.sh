#!/bin/sh
# Packs this version into <out>/current, and the same code numbered one patch higher into <out>/next,
# for "nudgedeck update" to find. Usage: test/journey/pack.sh <out>
set -eu
repo=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$1/current" "$1/next"
out=$(cd "$1" && pwd)
cd "$repo"
npm pack --silent --pack-destination "$out/current" >/dev/null
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xzf "$out"/current/nudgedeck-*.tgz -C "$work"
cd "$work/package"
npm version patch --no-git-tag-version >/dev/null
sed -i.bak "s/\"version\": \"[^\"]*\"/\"version\": \"$(node -p 'require("./package.json").version')\"/" plugins/claude-code/.claude-plugin/plugin.json
rm plugins/claude-code/.claude-plugin/plugin.json.bak
# The copy is already built and has no compiler; npm runs "prepare" even when told to ignore scripts.
npm pkg delete scripts.prepare
npm pack --silent --pack-destination "$out/next" >/dev/null
