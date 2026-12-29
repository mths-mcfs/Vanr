// Signed runner update manifests; without RUNNER_SIGNING_KEY, no manifest or welcome hint is served.
import { compareVersions, signManifest, type UpdateManifest } from "@vanr/engine/runner-update";
import { RUNNER_BUNDLE_NAME, RUNNER_VERSION } from "@vanr/product";
import type { AppDeps } from "../context";
import { runnerBundle } from "./install";

export async function latestManifest(deps: AppDeps): Promise<UpdateManifest | null> {
  const signing = deps.config.runnerSigning;
  if (!signing) return null;
  const bundle = await runnerBundle();
  const signed = { version: RUNNER_VERSION, sha256: bundle.sha256, size: bundle.bytes.byteLength };
  return {
    ...signed,
    url: `/runner/${RUNNER_BUNDLE_NAME}`,
    signature: signManifest(signed, signing.seed),
  };
}

export async function offeredUpdate(
  deps: AppDeps,
  version: string,
): Promise<{ update?: { version: string } }> {
  if (!deps.config.runnerSigning) return {};
  try {
    return compareVersions(RUNNER_VERSION, version) > 0 ? { update: { version: RUNNER_VERSION } } : {};
  } catch {
    // A version outside the x.y.z format: offers nothing (a runner without the updater gets the protocol rejection).
    return {};
  }
}
