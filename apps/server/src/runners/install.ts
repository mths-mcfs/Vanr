import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCT, RUNNER_BUNDLE_NAME } from "@vanr/product";

export interface RunnerBundle {
  bytes: Uint8Array;
  sha256: string;
}

let cached: Promise<RunnerBundle> | null = null;

export interface LoadRunnerBundleOptions {
  envPath?: string;
  prebuiltPath?: string;
  bundleScript?: string;
}

const RUNNER_DIR = fileURLToPath(new URL("../../../runner", import.meta.url));
const PREBUILT = fileURLToPath(new URL(`../../../runner/dist/${RUNNER_BUNDLE_NAME}`, import.meta.url));
const BUNDLE_SCRIPT = fileURLToPath(new URL("../../../runner/src/bundle.ts", import.meta.url));

export async function loadRunnerBundle(opts: LoadRunnerBundleOptions = {}): Promise<RunnerBundle> {
  const envPath = "envPath" in opts ? opts.envPath : process.env.RUNNER_BUNDLE;
  const prebuiltPath = opts.prebuiltPath ?? PREBUILT;
  const bundleScript = opts.bundleScript ?? BUNDLE_SCRIPT;
  let bytes: Uint8Array;
  if (envPath) {
    if (!existsSync(envPath)) {
      throw new Error(
        `Runner bundle not found at ${envPath}. Set RUNNER_BUNDLE or provide the prebuilt bundle.`,
      );
    }
    bytes = new Uint8Array(readFileSync(envPath));
  } else if (existsSync(prebuiltPath)) {
    bytes = new Uint8Array(readFileSync(prebuiltPath));
  } else {
    if (!existsSync(bundleScript)) {
      throw new Error(
        `Runner bundle is required: set RUNNER_BUNDLE or provide the prebuilt bundle at ${prebuiltPath}.`,
      );
    }
    const proc = Bun.spawn([process.execPath, bundleScript, "--stdout"], {
      cwd: opts.bundleScript ? dirname(bundleScript) : RUNNER_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdoutBuf, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
    ]);
    if (code !== 0) {
      throw new Error(`Runner bundle build failed (exit ${code}): ${stderr.trim()}`);
    }
    bytes = new Uint8Array(stdoutBuf);
    if (bytes.byteLength === 0) {
      throw new Error("Runner bundle build produced empty output.");
    }
  }
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function runnerBundle(): Promise<RunnerBundle> {
  cached ??= loadRunnerBundle().catch((err) => {
    cached = null;
    throw err;
  });
  return cached;
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const powershellQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** Normalizes http(s) server URL and rejects credentials or control chars to prevent script injection. */
export function installServerUrl(raw: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the check is for control characters
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error("The server URL has a control character");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("The server URL is not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("The server URL must be http(s)");
  if (url.username || url.password) throw new Error("The server URL must not carry credentials");
  if (url.search || url.hash) throw new Error("The server URL must not have a query or a fragment");
  return url.toString().replace(/\/$/, "");
}

const safeName = (name: string) => {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`Unsafe name in the install script: ${name}`);
  return name;
};

export function installScript(input: { server: string; sha256: string }): string {
  const server = installServerUrl(input.server);
  if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw new Error("The bundle sha256 must be 64 hex characters");
  const homeVar = safeName(`${PRODUCT.slug.toUpperCase()}_RUNNER_HOME`);
  const runnerDir = safeName(PRODUCT.runnerDir);
  const quotedServer = shellQuote(server);
  const quotedInstall = shellQuote(`${server}/api/v1/runners/install.sh`);
  return `#!/bin/sh
# Installs ${safeName(PRODUCT.runnerName)} on this computer and pairs it with ${quotedServer}.
# Usage: curl -fsSL ${quotedInstall} | sh -s -- [--name NAME] [--dir FOLDER] [--no-exec] [--no-service] [--no-pair]
set -eu

SERVER=${quotedServer}
BUNDLE_SHA256=${shellQuote(input.sha256)}
NAME=${shellQuote(PRODUCT.runnerName)}
RUNNER_HOME="\${${homeVar}:-$HOME/${runnerDir}}"
BUNDLE="$RUNNER_HOME/$NAME.mjs"
BIN_DIR="$RUNNER_HOME/bin"

RUNNER_NAME=""
WORKDIR=""
NO_EXEC=0
NO_SERVICE=0
NO_PAIR=0

fail() { echo "$NAME: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --name) RUNNER_NAME="\${2:-}"; shift 2 ;;
    --name=*) RUNNER_NAME="\${1#*=}"; shift ;;
    --dir) WORKDIR="\${2:-}"; shift 2 ;;
    --dir=*) WORKDIR="\${1#*=}"; shift ;;
    --no-exec) NO_EXEC=1; shift ;;
    --no-service) NO_SERVICE=1; shift ;;
    --no-pair) NO_PAIR=1; shift ;;
    -h|--help) echo "options: --name NAME --dir FOLDER --no-exec --no-service --no-pair"; exit 0 ;;
    *) fail "unknown option $1" ;;
  esac
done

RUNTIME=""
if command -v node >/dev/null 2>&1; then
  MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "$MAJOR" -ge 22 ] 2>/dev/null; then RUNTIME="$(command -v node)"; fi
fi
if [ -z "$RUNTIME" ] && command -v bun >/dev/null 2>&1; then RUNTIME="$(command -v bun)"; fi
if [ -z "$RUNTIME" ] && [ -x "$HOME/.bun/bin/bun" ]; then RUNTIME="$HOME/.bun/bin/bun"; fi
[ -n "$RUNTIME" ] || fail "needs Node.js 22+ or Bun (https://nodejs.org or https://bun.sh)"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -r "$1" | cut -d' ' -f1
  else return 1
  fi
}

mkdir -p "$BIN_DIR"
chmod 700 "$RUNNER_HOME"
TMP="$BUNDLE.download"
rm -f "$TMP"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$SERVER/runner/$NAME.mjs" -o "$TMP" || fail "download failed"
elif command -v wget >/dev/null 2>&1; then
  wget -qO "$TMP" "$SERVER/runner/$NAME.mjs" || fail "download failed"
else
  fail "needs curl or wget"
fi

GOT="$(sha256_of "$TMP")" || { rm -f "$TMP"; fail "needs sha256sum, shasum or openssl to check the download"; }
if [ "$GOT" != "$BUNDLE_SHA256" ]; then
  rm -f "$TMP"
  fail "checksum mismatch: expected $BUNDLE_SHA256, got $GOT. Nothing was installed."
fi
mv "$TMP" "$BUNDLE"
chmod 644 "$BUNDLE"

cat > "$BIN_DIR/$NAME" <<LAUNCHER
#!/bin/sh
exec "$RUNTIME" "$BUNDLE" "\\$@"
LAUNCHER
chmod 755 "$BIN_DIR/$NAME"
echo "Installed $NAME in $BIN_DIR (sha256 ok)."

# Without bubblewrap and socat, the runner rejects the agents' commands (the sandbox is mandatory on Linux).
if [ "$(uname -s)" = "Linux" ]; then
  MISSING=""
  command -v bwrap >/dev/null 2>&1 || MISSING="$MISSING bubblewrap"
  command -v socat >/dev/null 2>&1 || MISSING="$MISSING socat"
  if [ -n "$MISSING" ]; then
    echo "Agent commands run isolated and need:$MISSING. Install with: sudo apt install$MISSING (or your distro's package manager)."
  fi
fi

if [ "$NO_PAIR" = 1 ]; then exit 0; fi

if [ -f "$RUNNER_HOME/config.json" ] && grep -q '"token"' "$RUNNER_HOME/config.json"; then
  echo "This computer is already connected. To pair again: $BIN_DIR/$NAME pair --new"
else
  set -- pair --server "$SERVER"
  [ -n "$RUNNER_NAME" ] && set -- "$@" --name "$RUNNER_NAME"
  [ -n "$WORKDIR" ] && set -- "$@" --dir "$WORKDIR"
  [ "$NO_EXEC" = 1 ] && set -- "$@" --no-exec
  "$BIN_DIR/$NAME" "$@" || fail "pairing did not finish"
fi

if [ "$NO_SERVICE" = 0 ] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/$NAME.service" <<UNIT
[Unit]
Description=$NAME
After=network-online.target

[Service]
ExecStart=$BIN_DIR/$NAME start
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now "$NAME.service" && echo "Running as a user service ($NAME.service)."
elif [ "$NO_SERVICE" = 0 ] && [ "$(uname -s)" = "Darwin" ]; then
  PLIST="$HOME/Library/LaunchAgents/$NAME.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<PLIST_END
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$NAME</string>
<key>ProgramArguments</key><array><string>$BIN_DIR/$NAME</string><string>start</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>
PLIST_END
  launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || launchctl load "$PLIST"
  echo "Running as a launch agent ($NAME)."
else
  echo "Start it with: $BIN_DIR/$NAME start"
fi
`;
}

export function installPowerShellScript(input: { server: string; sha256: string }): string {
  const server = installServerUrl(input.server);
  if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw new Error("The bundle sha256 must be 64 hex characters");
  const homeVar = safeName(`${PRODUCT.slug.toUpperCase()}_RUNNER_HOME`);
  const runnerDir = safeName(PRODUCT.runnerDir);
  const runnerName = safeName(PRODUCT.runnerName);
  const quotedServer = powershellQuote(server);
  return `# Installs ${runnerName} on this computer and pairs it with ${quotedServer}.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 [-Name NAME] [-Dir FOLDER] [-NoExec] [-NoService] [-NoPair]
param(
  [string]$Name = '',
  [string]$Dir = '',
  [switch]$NoExec,
  [switch]$NoService,
  [switch]$NoPair
)
$ErrorActionPreference = 'Stop'
$Server = ${quotedServer}
$BundleSha256 = '${input.sha256}'
$RunnerName = ${powershellQuote(runnerName)}
$DirName = ${powershellQuote(runnerDir)}
$HomeDir = $env:${homeVar}
if ([string]::IsNullOrWhiteSpace($HomeDir)) { $HomeDir = Join-Path $HOME $DirName }
$env:${homeVar} = $HomeDir
$Bundle = Join-Path $HomeDir ($RunnerName + '.mjs')
$BinDir = Join-Path $HomeDir 'bin'
$Launcher = Join-Path $BinDir ($RunnerName + '.ps1')
function Fail([string]$Message) { Write-Error ($RunnerName + ': ' + $Message); exit 1 }
function Sha256Of([string]$Path) { (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant() }

$Node = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $Node) { $Node = Get-Command node -ErrorAction SilentlyContinue }
$Runtime = $null
if ($Node) {
  $Major = (& $Node.Source -p "process.versions.node.split('.')[0]" 2>$null)
  if ($LASTEXITCODE -eq 0 -and $Major -match '^[0-9]+$' -and [int]$Major -ge 22) { $Runtime = $Node.Source }
}
if (-not $Runtime) {
  $Bun = Get-Command bun.exe -ErrorAction SilentlyContinue
  if (-not $Bun) { $Bun = Get-Command bun -ErrorAction SilentlyContinue }
  if ($Bun) { $Runtime = $Bun.Source }
}
if (-not $Runtime) {
  $BunPath = Join-Path $HOME '.bun\\bin\\bun.exe'
  if (Test-Path $BunPath) { $Runtime = $BunPath }
}
if (-not $Runtime) { Fail 'needs Node.js 22+ or Bun (https://nodejs.org or https://bun.sh)' }

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$Tmp = $Bundle + '.download'
if (Test-Path $Tmp) { Remove-Item -Force $Tmp }
try {
  Invoke-WebRequest -UseBasicParsing -Uri ($Server + '/runner/' + $RunnerName + '.mjs') -OutFile $Tmp
} catch {
  if (Test-Path $Tmp) { Remove-Item -Force $Tmp }
  Fail ('download failed: ' + $_.Exception.Message)
}
$Got = Sha256Of $Tmp
if ($Got -ne $BundleSha256) {
  Remove-Item -Force $Tmp
  Fail ("checksum mismatch: expected $BundleSha256, got $Got. Nothing was installed.")
}
Move-Item -Force $Tmp $Bundle
$HomeB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($HomeDir))
$RuntimeB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($Runtime))
$BundleB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($Bundle))
$LauncherText = @(
  "\`$env:${homeVar} = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('$HomeB64'))",
  "\`$RuntimePath = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('$RuntimeB64'))",
  "\`$BundlePath = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('$BundleB64'))",
  '& $RuntimePath $BundlePath @args'
)
[System.IO.File]::WriteAllLines($Launcher, [string[]]$LauncherText, [System.Text.UTF8Encoding]::new($true))
Write-Host ('Installed ' + $RunnerName + ' in ' + $BinDir + ' (sha256 ok).')

Write-Host 'No native Windows sandbox yet: for sandboxed commands, validation and ACP harnesses, run vanr-runner inside WSL2 (Linux) with bubblewrap (bwrap) and socat.'

if (-not $NoPair) {
  $ConfigPath = Join-Path $HomeDir 'config.json'
  $Already = $false
  if (Test-Path $ConfigPath) {
    try { $Already = ((Get-Content -Raw -Path $ConfigPath) -match '"token"') } catch { $Already = $false }
  }
  if ($Already) {
    Write-Host 'This computer is already connected. To pair again: run the runner with pair --new.'
  } else {
    $PairArgs = @($Bundle, 'pair', '--server', $Server)
    if (-not [string]::IsNullOrWhiteSpace($Name)) { $PairArgs += @('--name', $Name) }
    if (-not [string]::IsNullOrWhiteSpace($Dir)) { $PairArgs += @('--dir', $Dir) }
    if ($NoExec) { $PairArgs += '--no-exec' }
    & $Runtime @PairArgs
    if ($LASTEXITCODE -ne 0) { Fail 'pairing did not finish' }
  }
}

$PowerShell = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'
$LauncherB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($Launcher))
$StartCmd = "& ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('$LauncherB64'))) start"
$EncodedStart = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($StartCmd))
$LaunchArgs = '-NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + $EncodedStart
if (-not $NoService) {
  $TaskName = "VanrRunner-$env:USERNAME"
  try {
    $Action = New-ScheduledTaskAction -Execute $PowerShell -Argument $LaunchArgs
    $Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $Settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Description 'Vanr runner' -Force -ErrorAction Stop | Out-Null
    Write-Host ('Running at logon as scheduled task ' + $TaskName + '.')
  } catch {
    $Startup = [Environment]::GetFolderPath('Startup')
    if (-not [string]::IsNullOrWhiteSpace($Startup)) {
      $Cmd = Join-Path $Startup ($RunnerName + '.cmd')
      $StartupText = @(
        '@echo off',
        'chcp 65001 >nul',
        ('"' + $PowerShell + '" ' + $LaunchArgs)
      )
      [System.IO.File]::WriteAllLines($Cmd, [string[]]$StartupText, [System.Text.UTF8Encoding]::new($false))
      Write-Host ('Scheduled task unavailable; created ' + $Cmd)
    } else {
      Write-Host ('Start it with: "' + $PowerShell + '" ' + $LaunchArgs)
    }
  }
} else {
  Write-Host ('Start it with: "' + $PowerShell + '" ' + $LaunchArgs)
}
`;
}
