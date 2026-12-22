#!/usr/bin/env bash
# One-time npm setup for a package whose name npm has never seen.
#
# npm trusted publishing can only be bound to a package that already exists,
# so a new name needs two steps from a package owner, run on their own machine
# with their own npm login. Nothing here reads or stores a token: `npm login
# --auth-type=web` writes to a throwaway user config that is logged out and
# deleted on exit.
#
#   scripts/npm-new-package.sh check   <pkg>...   pack the stubs locally; no login, nothing sent
#   scripts/npm-new-package.sh reserve <pkg>...   claim the names (safe any time)
#   scripts/npm-new-package.sh trust   <pkg>...   bind trusted publishing (just before a release)
#
# <pkg> is a directory under packages/, for example rush-oxfmt-plugin.
#
# reserve, per package:
#   1. publishes a code-free stub, version 0.0.0-reserved, under dist-tag
#      `reserved`, for every name not yet on npm;
#   2. waits for npm to finish processing each new name (it can take minutes),
#      then deprecates the stub so nobody installs it by mistake.
#   Rerunning is safe: it skips whatever is already done.
# trust, per package:
#   3. checks the trusted publisher in a terminal and adds it only if absent:
#      this repo, publish.yml, environment npm-release, staged publishing only;
#   4. sets publishing access to "require 2FA and disallow tokens".
#   Rerun trust after a 2FA setup failure. It skips a matching publisher and
#   stops without changes to a package if its publisher cannot be verified.
# A new trusted publisher expires unless its first publish happens within 2
# days, so run `trust` for a package only when its first real release is next.
# npm can ask for 2FA on reads and writes. Tick "skip 2FA for 5 minutes" on
# the first npm page and most of the rest go through without more prompts.
set -euo pipefail

REG=https://registry.npmjs.org/
REPO=butshouldwe/rush
SCOPE=@butshouldwe
WORKFLOW=publish.yml
ENVIRONMENT=npm-release
STUB_VERSION=0.0.0-reserved
DEPRECATION="Name reservation, not a release. Install a real version."
ROOT=$(cd "$(dirname "$0")/.." && pwd)

MODE=${1:-}
case "$MODE" in check|reserve|trust) ;; *) echo "usage: $0 check|reserve|trust <package-dir>..." >&2; exit 2 ;; esac
shift
[ $# -gt 0 ] || { echo "usage: $0 $MODE <package-dir>..." >&2; exit 2; }
PACKAGES=("$@")
for p in "${PACKAGES[@]}"; do
  case "$p" in */*|.*|'') echo "not a package directory name: $p" >&2; exit 2 ;; esac
  manifest="$ROOT/packages/$p/package.json"
  [ -f "$manifest" ] || { echo "no such package: packages/$p" >&2; exit 2; }
  name=$(node -p 'require(process.argv[1]).name' "$manifest")
  [ "$name" = "$SCOPE/$p" ] || { echo "packages/$p is named $name, expected $SCOPE/$p" >&2; exit 2; }
done

need() { printf '%s\n' "$@" | sort -V | head -n1; }
v=$(npm --version)
if [ "$(need 11.15.0 "$v")" != 11.15.0 ]; then echo "npm $v is too old: npm trust needs 11.15.0 or later" >&2; exit 1; fi

# npm is a native program on Windows: under Git Bash it needs Windows paths.
npath() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s\n' "$1"; fi; }

WORK=$(mktemp -d)
NPM_CONFIG_USERCONFIG="$(npath "$WORK/npmrc")"
export NPM_CONFIG_USERCONFIG
: > "$WORK/npmrc"
# Work from the temp dir, so no .npmrc in the caller's directory is read as
# project config.
cd "$WORK"
LOGGED_IN=0
cleanup() {
  if [ "$LOGGED_IN" = 1 ]; then npm logout --registry="$REG" || echo "WARNING: npm logout failed; run: npm logout --registry=$REG" >&2; fi
  rm -rf -- "$WORK"
}
trap cleanup EXIT

# 200 = the name exists, 404 = absent; anything else stops the run.
exists() {
  local code
  if ! code=$(curl -sS -o "$(npath "$WORK/registry-body")" -w '%{http_code}' "${REG}${SCOPE}%2f$1"); then
    echo "Registry read for $SCOPE/$1 failed. Check your connection and rerun $MODE." >&2
    exit 1
  fi
  case "$code" in
    200) return 0 ;;
    404) return 1 ;;
    *) echo "Registry read for $SCOPE/$1 returned HTTP $code. Check npm's status and rerun $MODE." >&2; exit 1 ;;
  esac
}

# One field of the stub version, read anonymously from the public packument:
# "absent" until that version is readable, then "" or the field's value.
stub_field() { # $1 = package dir name, $2 = field
  curl -s "${REG}${SCOPE}%2f$1?t=$(date +%s)" -o "$(npath "$WORK/packument")" || true
  node -e '
    let d; try { d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch { d = {}; }
    const v = (d.versions || {})[process.argv[2]];
    process.stdout.write(v ? String(v[process.argv[3]] ?? "") : "absent");
  ' "$(npath "$WORK/packument")" "$STUB_VERSION" "$2"
}

make_stub() { # $1 = package dir name
  local name="$SCOPE/$1" dir="$WORK/stub-$1"
  mkdir -p "$dir"
  cat > "$dir/package.json" <<JSON
{
  "name": "$name",
  "version": "$STUB_VERSION",
  "description": "Name reservation for $name. Not a release: the first real version is published from GitHub Actions with provenance.",
  "license": "MIT",
  "homepage": "https://github.com/$REPO/tree/main/packages/$1#readme",
  "repository": { "type": "git", "url": "git+https://github.com/$REPO.git", "directory": "packages/$1" },
  "files": ["README.md"]
}
JSON
  cat > "$dir/README.md" <<MD
# $name (name reservation)

This version contains no code. It reserves the package name so that npm
trusted publishing can be set up for it. Every real release of this package
is published from [$REPO](https://github.com/$REPO) by GitHub Actions, with
npm provenance.

Source: https://github.com/$REPO/tree/main/packages/$1
MD
  npath "$dir"
}

if [ "$MODE" = check ]; then
  for p in "${PACKAGES[@]}"; do
    dir=$(make_stub "$p")
    echo "== $SCOPE/$p"
    npm publish "$dir" --dry-run --ignore-scripts --access=public --tag reserved --registry="$REG"
  done
  [ "$(npm config get userconfig)" = "$NPM_CONFIG_USERCONFIG" ] || { echo "npm is not using the throwaway config" >&2; exit 1; }
  echo "check: nothing was sent to npm."
  exit 0
fi

[ "$(npm config get userconfig)" = "$NPM_CONFIG_USERCONFIG" ] || { echo "npm is not using the throwaway config; stopping before login" >&2; exit 1; }
LOGGED_IN=1
npm login --registry="$REG" --auth-type=web
echo "Logged in as:"
npm whoami --registry="$REG"

# npm deprecate exits 0 without changing anything for a version it cannot see
# yet, and a new name can be readable before its first version is. Wait for
# the stub version itself, up to 20 minutes.
wait_visible() { # $1 = package dir name
  local i
  for i in $(seq 1 80); do
    [ "$(stub_field "$1" version)" != absent ] && return 0
    [ $((i % 6)) = 0 ] && echo "  still processing on npm ($((i * 15 / 60)) min)..."
    sleep 15
  done
  return 1
}

if [ "$MODE" = reserve ]; then
  failed=()
  for p in "${PACKAGES[@]}"; do
    echo
    echo "== publish $SCOPE/$p"
    if exists "$p"; then echo "already on npm"; continue; fi
    dir=$(make_stub "$p")
    # Not captured: npm offers its browser 2FA prompt only when stdin and
    # stdout are a terminal; inside $(...) it fails with EOTP instead.
    if ! npm publish "$dir" --ignore-scripts --access=public --tag reserved --registry="$REG"; then
      echo "publish failed for $SCOPE/$p (if npm says it cannot publish over a previous version, the stub is still processing; rerun later)" >&2
      failed+=("$p")
    fi
    sleep 2
  done
  pending=()
  for p in "${PACKAGES[@]}"; do
    name="$SCOPE/$p"
    case " ${failed[*]-} " in *" $p "*) pending+=("$p"); continue ;; esac
    echo
    echo "== deprecate $name@$STUB_VERSION"
    if ! wait_visible "$p"; then echo "not readable after 20 min; rerun reserve later" >&2; pending+=("$p"); continue; fi
    if [ -n "$(stub_field "$p" deprecated)" ]; then echo "already deprecated"; continue; fi
    npm deprecate "$name@$STUB_VERSION" "$DEPRECATION" --registry="$REG"
    ok=0
    for _ in $(seq 1 20); do
      if [ -n "$(stub_field "$p" deprecated)" ]; then ok=1; break; fi
      sleep 15
    done
    if [ "$ok" = 1 ]; then echo "deprecated (read back from npm)"; else echo "deprecation not visible after 5 min; rerun reserve" >&2; pending+=("$p"); fi
  done
  echo
  if [ ${#pending[@]} -gt 0 ]; then echo "Not finished: ${pending[*]}. Rerun reserve; it skips what is done."; exit 1; fi
  echo "Done. Names reserved; run trust for each package just before its first release."
  exit 0
fi

trust_check_failed() {
  echo "Cannot verify trusted publisher for $1. Check npm's output and the package's Trusted Publisher settings, then rerun trust in a terminal." >&2
  exit 1
}
cp "$ROOT/scripts/npm-trust-list.cjs" ./npm-trust-list.cjs || trust_check_failed "$SCOPE/${PACKAGES[0]}"

for p in "${PACKAGES[@]}"; do
  name="$SCOPE/$p"
  echo
  echo "== trust $name"
  if ! exists "$p"; then
    echo "$name is not readable on npm yet: run reserve first, or wait for npm to finish processing it" >&2; exit 1
  fi
  # npm needs stdin and stdout attached to the terminal for browser 2FA.
  # Preload the reader in npm's Node process; record only the result, not stdout.
  # The paths are relative to the private work dir, including under Git Bash.
  : > trust-result || trust_check_failed "$name"
  if ! NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require=./npm-trust-list.cjs" \
    NPM_TRUST_REPOSITORY="$REPO" NPM_TRUST_FILE="$WORKFLOW" NPM_TRUST_ENVIRONMENT="$ENVIRONMENT" \
    npm trust list "$name" --registry="$REG" --no-json --no-color --loglevel=notice; then
    trust_check_failed "$name"
  fi
  IFS= read -r state < trust-result || trust_check_failed "$name"
  case "$state" in
    match) echo "trusted publisher already set" ;;
    absent) npm trust github "$name" --repo "$REPO" --file "$WORKFLOW" --env "$ENVIRONMENT" --allow-stage-publish --yes --registry="$REG" ;;
    different)
      echo "Trusted publisher for $name does not match $REPO/$WORKFLOW ($ENVIRONMENT, stage only). Review the package's Trusted Publisher settings before retrying; nothing was changed for this package." >&2
      exit 1 ;;
    *) trust_check_failed "$name" ;;
  esac
  if ! npm access set mfa=publish "$name" --registry="$REG"; then
    echo "Could not set publishing 2FA for $name. Safe to rerun trust; a matching trusted publisher will be kept." >&2
    exit 1
  fi
  sleep 2
done

echo
echo "Done. Each new trusted publisher expires unless its first publish happens within 2 days."
