// The real runner CLI in its own process, for the journeys that pair one, and the Chrome its browser runs.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { chromium } from "@playwright/test";

const RUNNER_ENTRY = join(import.meta.dirname, "../../runner/src/main.ts");
const PRINT_MS = 30_000;

/**
 * The Chrome the runner's browser launches: Playwright's own headless shell (CI installs only that one),
 * or its full Chromium when that is what this machine has.
 */
export function runnerChrome(): string {
  const full = chromium.executablePath();
  const revision = full.match(/chromium-(\d+)/)?.[1];
  const root = dirname(dirname(dirname(full)));
  const shell = join(root, `chromium_headless_shell-${revision}`);
  if (revision !== undefined && existsSync(shell)) {
    const build = readdirSync(shell).find((name) => name.startsWith("chrome-headless-shell-"));
    if (build !== undefined) {
      const binary = join(
        shell,
        build,
        process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell",
      );
      if (existsSync(binary)) return binary;
    }
  }
  if (existsSync(full)) return full;
  throw new Error(
    `no Chromium for the runner's browser: install it with \`bunx playwright install chromium\``,
  );
}

/**
 * The real runner CLI (`vanr-runner <args>`) in its own process. Its config and work folder live in
 * `home`, so it never reads or writes the machine's own runner.
 */
export function runnerCli(home: string, args: string[], env: Record<string, string> = {}) {
  const child: ChildProcess = spawn("bun", [RUNNER_ENTRY, ...args], {
    cwd: home,
    stdio: ["ignore", "pipe", "pipe"],
    // VANR_RUNNER_HOME is where the CLI keeps its config (see apps/runner/src/config.ts).
    env: { PATH: process.env.PATH, HOME: home, VANR_RUNNER_HOME: join(home, "config"), ...env },
  });
  let output = "";
  const listeners = new Set<() => void>();
  const take = (chunk: Buffer) => {
    output += chunk.toString("utf8");
    for (const listener of listeners) listener();
  };
  child.stdout?.on("data", take);
  child.stderr?.on("data", take);
  const exited = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
  return {
    exited,
    output: () => output,
    /** The first match of `pattern` in what the runner printed; fails if it exits or stays quiet. */
    printed(pattern: RegExp): Promise<RegExpMatchArray> {
      return new Promise((resolve, reject) => {
        const done = () => {
          clearTimeout(timer);
          listeners.delete(check);
        };
        const check = () => {
          const match = output.match(pattern);
          if (match === null) return;
          done();
          resolve(match);
        };
        const timer = setTimeout(() => {
          done();
          reject(new Error(`the runner did not print ${pattern} in ${PRINT_MS} ms:\n${output}`));
        }, PRINT_MS);
        listeners.add(check);
        check();
        void exited.then((code) => {
          if (!listeners.has(check)) return;
          done();
          reject(new Error(`the runner exited (${code}) before it printed ${pattern}:\n${output}`));
        });
      });
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      await exited;
    },
  };
}
