export const PRODUCT = {
  name: "Vanr",
  slug: "vanr",
  storagePrefix: "vanr.",
  runnerName: "vanr-runner",
  runnerDir: ".vanr-runner",
} as const;

export const RUNNER_VERSION = "0.4.0";
export const RUNNER_BUNDLE_NAME = `${PRODUCT.runnerName}.mjs`;
