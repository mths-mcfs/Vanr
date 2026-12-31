import { afterAll, beforeAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SecretBrowserBinding } from "@vanr/contract";
import type { BrowserPolicy } from "@vanr/core/browser-policy";
import type {
  AgentRef,
  BlockedLoad,
  BrowserActResult,
  BrowserInspectResult,
  OpArgs,
  RunnerFrame,
} from "@vanr/core/runner-protocol";
import type { Access } from "../access";
import { CdpBrowser, sentHook } from "../cdp";
import { findChrome } from "../chrome";
import type { SecretStore, SecretValue } from "../secrets";
import { type AttackSites, SITE_IP, SITE_RANGE, startAttackSites } from "./attack-sites";

export const chrome = findChrome();
export let sites: AttackSites;
export let browser: CdpBrowser;
let n = 0;

export function useGuardBrowser(secrets: () => SecretValue[]): void {
  const home = mkdtempSync(join(tmpdir(), "guard-test-"));
  beforeAll(async () => {
    sites = startAttackSites();
    for (const h of ["site.test", "other.test", "frame.test", "www.itau.com.br"]) sites.dns.set(h, [SITE_IP]);
    browser = new CdpBrowser({
      chrome: chrome ?? "",
      home,
      access: {} as Access,
      secrets: { values: async () => secrets(), known: async () => secrets() } as unknown as SecretStore,
      noSandbox: true,
      maxConcurrentBrowsers: 32,
      resolve: (h) => sites.resolve(h),
      insecureTls: true,
      onBlocked: (agentId, load) => {
        for (const w of blockWaiters.splice(0)) {
          if (w.agentId === agentId && w.match(load)) w.done(load);
          else blockWaiters.push(w);
        }
      },
    });
    if (!chrome) return;
    const warm = agent();
    await browser.handle("live_view.start", warm, { fps: 1, policy: policy() }, () => true);
    await browser.handle("browser.close", warm, {}, () => true);
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
    sites?.stop();
    rmSync(home, { recursive: true, force: true });
  });
}

export const agent = (): AgentRef => ({
  id: `agt_guardtest${String(++n).padStart(8, "0")}`,
  handle: `g${n}`,
});

export const policy = (over: Partial<BrowserPolicy> = {}): BrowserPolicy => ({
  driver: "agent",
  level: "free",
  sites: [],
  privateRanges: [SITE_RANGE],
  ...over,
});

const blockWaiters: {
  agentId: string;
  match: (b: BlockedLoad) => boolean;
  done: (b: BlockedLoad) => void;
}[] = [];
export const blockNoted = (agentId: string, match: (b: BlockedLoad) => boolean = () => true) =>
  new Promise<BlockedLoad>((done) => blockWaiters.push({ agentId, match, done }));

export const frames = new Map<string, string[]>();
export const send = (f: RunnerFrame) => {
  if (f.type === "live_view.frame") frames.set(f.agentId, [...(frames.get(f.agentId) ?? []), f.data]);
  return true;
};
export const delivered = <T>(result: T): T => {
  sentHook(result)?.();
  return result;
};
export const open = (a: AgentRef, url: string, p = policy()) =>
  browser.handle("browser.open", a, { url, policy: p }, send).then(delivered) as Promise<BrowserActResult>;
export const act = (a: AgentRef, args: Omit<OpArgs<"browser.act">, "policy">, p = policy()) =>
  browser.handle("browser.act", a, { ...args, policy: p }, send).then(delivered) as Promise<BrowserActResult>;
export const inspect = (a: AgentRef, args: Omit<OpArgs<"browser.inspect">, "policy">, p = policy()) =>
  browser.handle("browser.inspect", a, { ...args, policy: p }, send) as Promise<BrowserInspectResult>;
export const tap = (
  a: AgentRef,
  step: (method: string, code: string, pass: () => Promise<unknown>) => Promise<unknown>,
) => {
  const s = Reflect.get(browser, "sessions").get(a.id);
  const send = s.cdp.send.bind(s.cdp);
  s.cdp.send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    step(method, String(params.functionDeclaration ?? params.expression ?? ""), () =>
      send(method, params, sessionId),
    );
  const page = s.pages[s.active].sessionId;
  return {
    run: (expression: string) =>
      send("Runtime.evaluate", { expression, returnByValue: true }, page).then(
        (r: { result: { value: unknown } }) => r.result.value,
      ),
    off: () => {
      s.cdp.send = send;
    },
  };
};
export async function until(ok: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await Bun.sleep(20);
}

export const failure = (p: Promise<unknown>) =>
  p.then(
    () => "passed",
    (e: Error & { code?: string }) => `${e.code}: ${e.message}`,
  );

export const binding = (
  sitesList: string[],
  field: SecretBrowserBinding["field"] = "text",
): SecretBrowserBinding => ({
  sites: sitesList,
  field,
});
