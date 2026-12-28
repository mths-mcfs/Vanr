import { createHash } from "node:crypto";
import { publicKeyFor } from "@vanr/engine/runner-update";

export const TEST_UPDATE_SEED = createHash("sha256").update("vanr-runner-update-test-key").digest("base64");
export const TEST_UPDATE_PUBLIC_KEY = publicKeyFor(TEST_UPDATE_SEED);
