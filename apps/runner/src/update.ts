import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import {
  compareVersions,
  type UpdateManifest,
  updateManifest,
  verifyManifest,
} from "@vanr/engine/runner-update";
import { PRODUCT } from "@vanr/product";
import { RUNNER_VERSION } from "./config";

export const RUNNER_UPDATE_PUBLIC_KEY = "UxlTUh+tn+rWXx/RoZ4Z4cL6xSzPDTyHxazD/EXmd4c=";
export const RUNNER_UPDATE_PUBLIC_KEYS: readonly string[] = [RUNNER_UPDATE_PUBLIC_KEY];
const UPDATE_KEYS_ENV = `${PRODUCT.slug.toUpperCase()}_RUNNER_UPDATE_PUBLIC_KEY`;
const UPDATE_KEYS_ENV_MULTI = `${UPDATE_KEYS_ENV}S`;

export type UpdateErrorCode =
  | "off"
  | "unreachable"
  | "bad_manifest"
  | "unsigned"
  | "bad_key"
  | "bad_signature"
  | "downgrade"
  | "bad_bundle"
  | "broken_bundle"
  | "not_installed";

export class UpdateError extends Error {
  constructor(
    readonly code: UpdateErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface UpdateOptions {
  server: string;
  bundlePath: string | null;
  current?: string;
  publicKey?: string;
  publicKeys?: readonly string[];
  fetch?: typeof fetch;
  runtime?: string;
}

function validUpdatePublicKey(raw: string, source: string): string {
  const key = raw.trim();
  if (!key) throw new UpdateError("bad_key", `The update public key from ${source} is empty`);
  const bytes = Buffer.from(key, "base64");
  if (bytes.length !== 32 || bytes.toString("base64") !== key) {
    throw new UpdateError(
      "bad_key",
      `The update public key from ${source} is not canonical base64 of exactly 32 bytes`,
    );
  }
  return key;
}

/** Env key list overrides built-in key for revocation; empty/malformed fails closed. */
export function trustedUpdatePublicKeys(
  opts: Pick<UpdateOptions, "publicKey" | "publicKeys"> = {},
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (opts.publicKeys?.length) {
    return [...new Set(opts.publicKeys.map((k) => validUpdatePublicKey(k, "the publicKeys option")))];
  }
  if (opts.publicKey) return [validUpdatePublicKey(opts.publicKey, "the publicKey option")];
  const configured = [UPDATE_KEYS_ENV, UPDATE_KEYS_ENV_MULTI].filter((name) => env[name] !== undefined);
  if (configured.length > 0) {
    const keys: string[] = [];
    for (const name of configured) {
      const raw = env[name] ?? "";
      const entries = raw
        .split(/[\s,]+/)
        .map((k) => k.trim())
        .filter(Boolean);
      if (entries.length === 0) {
        throw new UpdateError("bad_key", `The update public key list in ${name} is empty`);
      }
      for (const entry of entries) keys.push(validUpdatePublicKey(entry, name));
    }
    return [...new Set(keys)];
  }
  return [...RUNNER_UPDATE_PUBLIC_KEYS];
}

export function runningBundle(argv: string[] = process.argv): string | null {
  const script = argv[1];
  return script?.endsWith(".mjs") ? script : null;
}

export async function checkUpdate(opts: UpdateOptions): Promise<UpdateManifest | null> {
  const doFetch = opts.fetch ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${opts.server}/api/v1/runners/runner/latest`, {
      headers: { accept: "application/json" },
    });
  } catch (err) {
    throw new UpdateError("unreachable", `Could not reach the server: ${String(err)}`);
  }
  if (res.status === 404) throw new UpdateError("off", "The server does not offer runner updates");
  if (!res.ok) throw new UpdateError("unreachable", `The server answered ${res.status}`);
  const parsed = updateManifest.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new UpdateError("bad_manifest", "The update manifest is not valid");
  const m = parsed.data;
  if (!m.signature) throw new UpdateError("unsigned", "The update is not signed; rejecting it");
  const keys = trustedUpdatePublicKeys(opts);
  if (!keys.some((key) => verifyManifest(m, key)))
    throw new UpdateError(
      "bad_signature",
      "The update signature does not match this runner's key; rejecting it",
    );
  const order = compareVersions(m.version, opts.current ?? RUNNER_VERSION);
  if (order === 0) return null;
  if (order < 0)
    throw new UpdateError(
      "downgrade",
      `The server offers ${m.version}, older than ${opts.current ?? RUNNER_VERSION}`,
    );
  return m;
}

async function installUpdate(m: UpdateManifest, opts: UpdateOptions): Promise<string> {
  if (!opts.bundlePath || !existsSync(opts.bundlePath))
    throw new UpdateError("not_installed", "This runner runs from source; update it with git");
  const doFetch = opts.fetch ?? fetch;
  const res = await doFetch(`${opts.server}${m.url}`).catch((err) => {
    throw new UpdateError("unreachable", `Could not download the update: ${String(err)}`);
  });
  if (!res.ok) throw new UpdateError("unreachable", `The server answered ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (bytes.byteLength !== m.size || sha256 !== m.sha256)
    throw new UpdateError("bad_bundle", "The downloaded bundle does not match the signed manifest");
  const next = `${opts.bundlePath}.new.mjs`;
  writeFileSync(next, bytes, { mode: 0o644 });
  chmodSync(next, 0o644);
  // Verify new bundle executes and prints the signed version before swapping.
  const check = spawnSync(opts.runtime ?? process.execPath, [next, "version"], {
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: process.env.PATH ?? "" },
  });
  if (check.status !== 0 || check.stdout.trim() !== m.version) {
    rmSync(next, { force: true });
    throw new UpdateError(
      "broken_bundle",
      `The new bundle did not start (${check.stderr?.trim().slice(0, 300) ?? ""})`,
    );
  }
  copyFileSync(opts.bundlePath, `${opts.bundlePath}.prev`);
  renameSync(next, opts.bundlePath);
  return m.version;
}

export function rollbackUpdate(bundlePath: string | null): boolean {
  if (!bundlePath || !existsSync(`${bundlePath}.prev`)) return false;
  renameSync(`${bundlePath}.prev`, bundlePath);
  return true;
}

export async function update(opts: UpdateOptions): Promise<string | null> {
  const m = await checkUpdate(opts);
  if (!m) return null;
  return installUpdate(m, opts);
}
