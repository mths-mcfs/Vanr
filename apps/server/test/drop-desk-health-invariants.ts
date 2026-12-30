import { plugin } from "bun";

const mutant = process.env.VANR_TEST_DESK_HEALTH_MUTANT;

function replaceOnce(source: string, pattern: RegExp, replacement: string, label: string): string {
  const found = source.match(pattern)?.length ?? 0;
  if (found !== 1) {
    throw new Error(`drop-desk-health-invariants: expected 1 ${label}, found ${found}`);
  }
  return source.replace(pattern, replacement);
}

plugin({
  name: "drop desk health invariants",
  setup(build) {
    if (mutant === "no-platform-fallback") {
      build.onLoad({ filter: /\/src\/models\.ts$/ }, async ({ path }) => {
        let source = await Bun.file(path).text();
        source = replaceOnce(source, /if \(cred\?\.revokedAt\)/g, "if (false)", "revoked credential guard");
        source = replaceOnce(
          source,
          /if \(agent\.credentialId && !cred\)/g,
          "if (false)",
          "missing credential guard",
        );
        console.error("drop-desk-health-invariants: platform fallback guard left out");
        return { contents: source, loader: "ts" };
      });
      return;
    }

    if (mutant === "incident-dedupe") {
      build.onLoad({ filter: /\/src\/desk\/health\.ts$/ }, async ({ path }) => {
        const source = await Bun.file(path).text();
        const next = replaceOnce(
          source,
          /isNull\(deskCredentialHealth\.incidentNotifiedAt\)/g,
          "sql`true`",
          "incidentNotifiedAt null guard",
        );
        console.error("drop-desk-health-invariants: incident dedupe left out");
        return { contents: next, loader: "ts" };
      });
      build.onLoad({ filter: /\/src\/desk\/notify\.ts$/ }, async ({ path }) => {
        const source = await Bun.file(path).text();
        const next = replaceOnce(
          source,
          /dedupeToken: `\$\{groupKey\}:\$\{input\.incidentId\}`/g,
          "dedupeToken: undefined",
          "provider incident dedupeToken",
        );
        return { contents: next, loader: "ts" };
      });
      return;
    }

    if (mutant === "deadline-gate") {
      build.onLoad({ filter: /\/src\/desk\/turn-worker\.ts$/ }, async ({ path }) => {
        const source = await Bun.file(path).text();
        const next = replaceOnce(
          source,
          /if \(deadlineCheck\?\.expired\)/g,
          "if (false)",
          "turn worker deadline gate",
        );
        console.error("drop-desk-health-invariants: deadline gate left out");
        return { contents: next, loader: "ts" };
      });
      build.onLoad({ filter: /\/src\/integrations\/desk-compiler\.ts$/ }, async ({ path }) => {
        const source = await Bun.file(path).text();
        const next = replaceOnce(
          source,
          /if \(turnClock\.deadlineExpired/g,
          "if (false",
          "saveDeskOutcome deadline gate",
        );
        return { contents: next, loader: "ts" };
      });
      return;
    }

    throw new Error(`drop-desk-health-invariants: unknown mutant ${String(mutant)}`);
  },
});
