import { expect, test } from "bun:test";
import type { RunnerAccess } from "@vanr/contract";
import {
  type BrowserActResult,
  type BrowserInspectResult,
  type HarnessTurnResult,
  opArgs,
  type RunnerOp,
  type StoredSecretInfo,
} from "@vanr/core/runner-protocol";
import type { InferenceQueue } from "./inference-queue";
import type { Jobs } from "./jobs";
import type {
  codeEvalOp,
  codeModeOp,
  execOp,
  listOp,
  readOp,
  stagingCreateOp,
  stagingDiffOp,
  stagingDiscardOp,
  stagingPromoteOp,
  stagingWriteOp,
  validateRunOp,
  writeOp,
} from "./ops";
import { PROTOCOL_KEYS } from "./outbound";
import type { SecretStore } from "./secrets";

// Type-level guard: PROTOCOL_KEYS assumes no op result has data-derived keys.

type OpResults = {
  exec: Awaited<ReturnType<typeof execOp>>;
  "code.eval": Awaited<ReturnType<typeof codeEvalOp>>;
  "code.mode": Awaited<ReturnType<typeof codeModeOp>>;
  read: Awaited<ReturnType<typeof readOp>>;
  write: Awaited<ReturnType<typeof writeOp>>;
  list: Awaited<ReturnType<typeof listOp>>;
  "job.start": Awaited<ReturnType<Jobs["start"]>>;
  "job.status": ReturnType<Jobs["status"]>;
  "job.cancel": ReturnType<Jobs["cancel"]>;
  "job.output": ReturnType<Jobs["output"]>;
  "secret.prepare": Awaited<ReturnType<SecretStore["prepare"]>>;
  "secret.store": Awaited<ReturnType<SecretStore["store"]>>;
  "secret.list": { secrets: StoredSecretInfo[] };
  "secret.remove": ReturnType<SecretStore["remove"]>;
  "access.reduce": { access: RunnerAccess };
  "harness.turn": HarnessTurnResult;
  "inference.start": ReturnType<InferenceQueue["start"]>;
  "inference.status": ReturnType<InferenceQueue["status"]>;
  "inference.cancel": ReturnType<InferenceQueue["cancel"]>;
  "browser.open": BrowserActResult;
  "browser.act": BrowserActResult;
  "browser.inspect": BrowserInspectResult;
  "browser.close": { closed: boolean };
  "live_view.start": { streaming: boolean; fps: number };
  "live_view.stop": { streaming: boolean };
  "browser.policy": { applied: boolean | number };
  "live_view.input": { applied: number };
  "validate.run": Awaited<ReturnType<typeof validateRunOp>>;
  "staging.create": ReturnType<typeof stagingCreateOp>;
  "staging.write": ReturnType<typeof stagingWriteOp>;
  "staging.diff": ReturnType<typeof stagingDiffOp>;
  "staging.promote": ReturnType<typeof stagingPromoteOp>;
  "staging.discard": ReturnType<typeof stagingDiscardOp>;
};

type IsAny<T> = 0 extends 1 & T ? true : false;
type Leaf = string | number | boolean | bigint | null | undefined;
type FreeKeys<T> =
  IsAny<T> extends true
    ? true
    : unknown extends T
      ? true
      : T extends Leaf
        ? false
        : T extends readonly (infer E)[]
          ? FreeKeys<E>
          : T extends object
            ? string extends keyof T
              ? true
              : number extends keyof T
                ? true
                : symbol extends keyof T
                  ? true
                  : true extends { [K in keyof T]-?: FreeKeys<T[K]> }[keyof T]
                    ? true
                    : false
            : false;

type KeyRules = never;

type Free = { [K in keyof OpResults]: FreeKeys<OpResults[K]> extends false ? never : K }[keyof OpResults];
const noFreeKeys: [Exclude<Free, KeyRules>] extends [never] ? true : Exclude<Free, KeyRules> = true;
const listed: { [K in RunnerOp]: K extends keyof OpResults ? true : never } = Object.fromEntries(
  Object.keys(opArgs).map((k) => [k, true]),
) as { [K in RunnerOp]: true };

const seesRecord: FreeKeys<{ a: { b: Record<string, string> } }> = true;
const seesUnknown: FreeKeys<{ a: unknown[] }> = true;
const seesIndex: FreeKeys<{ a: { [k: string]: number } }> = true;
const seesNone: FreeKeys<{ a: { b: string; c: number[] } | null }> = false;
type Nest<T, N extends unknown[] = []> = N["length"] extends 20 ? T : { a?: Nest<T, [...N, 0]> | null };
const seesDeep: FreeKeys<Nest<{ list: { b: Record<string, string> }[] }>> = true;
const seesDeepNone: FreeKeys<Nest<{ list: { b: string }[] }>> = false;

test("no op result has keys that come from data, and every op's result is checked", () => {
  expect(noFreeKeys).toBe(true);
  expect(Object.keys(listed).sort()).toEqual(Object.keys(opArgs).sort());
  expect([seesRecord, seesUnknown, seesIndex, seesNone, seesDeep, seesDeepNone]).toEqual([
    true,
    true,
    true,
    false,
    true,
    false,
  ]);
  expect([...PROTOCOL_KEYS]).toEqual(["result:data"]);
});
