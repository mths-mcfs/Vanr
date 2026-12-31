#!/usr/bin/env bash
set -euo pipefail

NAME="vanr-runner"
PORT="${VANR_PORT:-4400}"
SERVER=""
RUNNER_NAME=""
WORKDIR=""
BUNDLE_SRC=""
EXPECTED_SHA256=""
NO_EXEC=0
NO_PAIR=0
NO_SERVICE=0
FRESH=0
PAIR_FLAG_USED=0

usage() {
  cat <<'EOF'
Usage: docker/vps-runner-setup.sh [options]

Installs and pairs vanr-runner on the VPS host against a local Docker Vanr server.

Options:
  --server <url>     Vanr server URL (default: http://127.0.0.1:${VANR_PORT:-4400})
  --bundle <path>    Install vanr-runner.mjs from a local file instead of downloading
  --sha256 <hex>     Verify bundle SHA-256 against this expected 64-char hex digest
  --name <name>      Runner display name used during pairing
  --dir <folder>     Default workspace directory for runner jobs
  --no-exec          Pair with all execution tools disabled
  --new              Force a fresh pairing instead of reusing previous runner ID
  --no-pair          Skip pairing step
  --no-service       Skip installing the persistent systemd user service
  -h, --help         Show this help message
EOF
}

fail() {
  echo "${NAME}: $*" >&2
  exit 1
}

need_value() {
  [[ $# -ge 2 && -n "${2}" ]] || fail "missing value for $1"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server) need_value "$@"; SERVER="$2"; PAIR_FLAG_USED=1; shift 2 ;;
    --server=*) SERVER="${1#*=}"; PAIR_FLAG_USED=1; shift ;;
    --bundle) need_value "$@"; BUNDLE_SRC="$2"; shift 2 ;;
    --bundle=*) BUNDLE_SRC="${1#*=}"; shift ;;
    --sha256) need_value "$@"; EXPECTED_SHA256="$2"; shift 2 ;;
    --sha256=*) EXPECTED_SHA256="${1#*=}"; shift ;;
    --name) need_value "$@"; RUNNER_NAME="$2"; PAIR_FLAG_USED=1; shift 2 ;;
    --name=*) RUNNER_NAME="${1#*=}"; PAIR_FLAG_USED=1; shift ;;
    --dir) need_value "$@"; WORKDIR="$2"; PAIR_FLAG_USED=1; shift 2 ;;
    --dir=*) WORKDIR="${1#*=}"; PAIR_FLAG_USED=1; shift ;;
    --no-exec) NO_EXEC=1; PAIR_FLAG_USED=1; shift ;;
    --new) FRESH=1; shift ;;
    --no-pair) NO_PAIR=1; shift ;;
    --no-service) NO_SERVICE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown option: $1" ;;
  esac
done

if [[ -z "$SERVER" ]]; then
  [[ "$PORT" =~ ^[0-9]+$ ]] || fail "VANR_PORT must be numeric: $PORT"
  SERVER="http://127.0.0.1:${PORT}"
fi
SERVER="${SERVER%/}"
if [[ ! "$SERVER" =~ ^https?://[^[:space:][:cntrl:]]+$ ]]; then
  fail "server URL must be http(s) without whitespace or control characters"
fi
if [[ -n "$EXPECTED_SHA256" && ! "$EXPECTED_SHA256" =~ ^[0-9a-fA-F]{64}$ ]]; then
  fail "expected --sha256 must be 64 hexadecimal characters"
fi
EXPECTED_SHA256="${EXPECTED_SHA256,,}"

RUNTIME=""
if command -v node >/dev/null 2>&1; then
  MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [[ "$MAJOR" =~ ^[0-9]+$ && "$MAJOR" -ge 22 ]]; then
    RUNTIME="$(command -v node)"
  fi
fi
if [[ -z "$RUNTIME" ]] && command -v bun >/dev/null 2>&1; then
  RUNTIME="$(command -v bun)"
fi
if [[ -z "$RUNTIME" && -x "${HOME}/.bun/bin/bun" ]]; then
  RUNTIME="${HOME}/.bun/bin/bun"
fi
[[ -n "$RUNTIME" ]] || fail "needs Node.js 22+ or Bun"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 -r "$1" | awk '{print $1}'
  else
    return 1
  fi
}

RUNNER_HOME="${VANR_RUNNER_HOME:-${HOME}/.vanr-runner}"
[[ "$RUNNER_HOME" == /* ]] || fail "VANR_RUNNER_HOME must be an absolute path: $RUNNER_HOME"
BUNDLE="${RUNNER_HOME}/${NAME}.mjs"
BIN_DIR="${RUNNER_HOME}/bin"
LAUNCHER="${BIN_DIR}/${NAME}"

mkdir -p "$BIN_DIR"
chmod 700 "$RUNNER_HOME"

TMP="$(mktemp "${RUNNER_HOME}/${NAME}.download.XXXXXX")"
HDR="$(mktemp "${RUNNER_HOME}/${NAME}.headers.XXXXXX")"
trap 'rm -f "$TMP" "$HDR"' EXIT

HEADER_SHA256=""
if [[ -n "$BUNDLE_SRC" ]]; then
  [[ -f "$BUNDLE_SRC" ]] || fail "bundle file not found: $BUNDLE_SRC"
  cp "$BUNDLE_SRC" "$TMP"
else
  URL="${SERVER}/runner/${NAME}.mjs"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -D "$HDR" "$URL" -o "$TMP" || fail "download failed from $URL"
  elif command -v wget >/dev/null 2>&1; then
    wget -qS -O "$TMP" "$URL" 2>"$HDR" || fail "download failed from $URL"
  else
    fail "needs curl or wget to download $URL"
  fi
  HEADER_SHA256="$(awk -F': *' 'tolower($1) ~ /^[[:space:]]*x-content-sha256$/ {sub(/\r$/, "", $2); v=tolower($2)} END {print v}' "$HDR")"
fi

[[ -s "$TMP" ]] || fail "bundle is empty"
ACTUAL_SHA256="$(sha256_of "$TMP")" || fail "needs sha256sum, shasum or openssl to verify the bundle"
ACTUAL_SHA256="${ACTUAL_SHA256,,}"

if [[ -n "$EXPECTED_SHA256" && "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]]; then
  fail "checksum mismatch: expected $EXPECTED_SHA256, got $ACTUAL_SHA256"
fi
if [[ -n "$HEADER_SHA256" ]]; then
  [[ "$HEADER_SHA256" =~ ^[0-9a-f]{64}$ ]] || fail "server sent an invalid x-content-sha256 header"
  [[ "$ACTUAL_SHA256" == "$HEADER_SHA256" ]] || fail "checksum mismatch against server header: expected $HEADER_SHA256, got $ACTUAL_SHA256"
fi

mv "$TMP" "$BUNDLE"
chmod 644 "$BUNDLE"

printf '#!/usr/bin/env bash\nexec %q %q "$@"\n' "$RUNTIME" "$BUNDLE" > "$LAUNCHER"
chmod 755 "$LAUNCHER"
echo "Installed ${NAME} in ${LAUNCHER} (sha256 ${ACTUAL_SHA256})."

if [[ "$(uname -s)" == "Linux" ]]; then
  MISSING=""
  command -v bwrap >/dev/null 2>&1 || MISSING="${MISSING} bubblewrap"
  command -v socat >/dev/null 2>&1 || MISSING="${MISSING} socat"
  if [[ -n "$MISSING" ]]; then
    echo "Sandbox dependencies missing:${MISSING}. Install with: sudo apt install${MISSING}"
  fi
fi

if [[ "$NO_PAIR" -eq 0 ]]; then
  ALREADY_PAIRED=0
  if [[ -f "${RUNNER_HOME}/config.json" ]] && grep -q '"token"' "${RUNNER_HOME}/config.json"; then
    ALREADY_PAIRED=1
  fi
  if [[ "$ALREADY_PAIRED" -eq 1 && "$FRESH" -eq 0 ]]; then
    if [[ "$PAIR_FLAG_USED" -eq 1 ]]; then
      fail "runner is already paired in ${RUNNER_HOME}/config.json; pass --new to apply pairing flags"
    fi
    echo "Runner is already paired in ${RUNNER_HOME}/config.json (pass --new to re-pair)."
  else
    PAIR_ARGS=(pair --server "$SERVER")
    [[ -n "$RUNNER_NAME" ]] && PAIR_ARGS+=(--name "$RUNNER_NAME")
    [[ -n "$WORKDIR" ]] && PAIR_ARGS+=(--dir "$WORKDIR")
    [[ "$NO_EXEC" -eq 1 ]] && PAIR_ARGS+=(--no-exec)
    [[ "$FRESH" -eq 1 ]] && PAIR_ARGS+=(--new)
    VANR_RUNNER_HOME="$RUNNER_HOME" "$LAUNCHER" "${PAIR_ARGS[@]}" || fail "pairing did not finish"
  fi
fi

try_enable_linger() {
  local target_user="$1"
  if command -v loginctl >/dev/null 2>&1; then
    if loginctl enable-linger "$target_user" >/dev/null 2>&1; then
      echo "Enabled linger for ${target_user} so the service survives SSH logout."
    else
      echo "Could not enable linger automatically. Run: sudo loginctl enable-linger ${target_user}"
    fi
  else
    echo "loginctl not found. Ensure the user service persists across logouts (e.g. sudo loginctl enable-linger ${target_user})."
  fi
}

if [[ "$NO_SERVICE" -eq 0 ]]; then
  TARGET_USER="${USER:-$(id -un)}"
  try_enable_linger "$TARGET_USER"
  if ! VANR_RUNNER_HOME="$RUNNER_HOME" "$LAUNCHER" service install; then
    echo "If there is no active systemd user session, enable linger first: sudo loginctl enable-linger ${TARGET_USER}" >&2
    fail "service install failed"
  fi
fi
