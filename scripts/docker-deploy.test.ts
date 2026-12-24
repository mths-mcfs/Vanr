import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNNER_VERSION } from "../apps/runner/src/config";
import { RUNNER_UPDATE_PUBLIC_KEYS } from "../apps/runner/src/update";
import { loadConfig } from "../apps/server/src/config";
import { generateUpdateKeys, signManifest, verifyManifest } from "../packages/engine/src/runner-update";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const dockerfile = read("Dockerfile");
const dockerignore = read(".dockerignore");
const composeText = read("docker-compose.yml");
const envText = read(".env.example");
const ci = read(".github/workflows/ci.yml");
const release = read(".github/workflows/release.yml");
const readme = read("README.md");
const packageJson = JSON.parse(read("package.json")) as { packageManager: string };
const runnerPackage = JSON.parse(read("apps/runner/package.json")) as { version: string };
const defaultPort = loadConfig({}).port;

interface ComposeService {
  image?: string;
  build?: { context?: string; dockerfile?: string };
  depends_on?: Record<string, { condition?: string }>;
  environment?: Record<string, string>;
  volumes?: string[];
  ports?: string[];
  healthcheck?: { test?: string[] };
  security_opt?: string[];
}

interface Compose {
  services: Record<string, ComposeService>;
  volumes: Record<string, unknown>;
}

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  if?: string;
  needs?: string[];
  permissions?: Record<string, string>;
  steps?: WorkflowStep[];
}

interface Workflow {
  jobs: Record<string, WorkflowJob>;
}

const compose = Bun.YAML.parse(composeText) as Compose;
const releaseWorkflow = Bun.YAML.parse(release) as Workflow;
const stages = [...dockerfile.matchAll(/^FROM\s+(\S+)(?:\s+AS\s+(\S+))?\s*$/gim)].map((match) => ({
  image: match[1] ?? "",
  name: match[2]?.toLowerCase() ?? null,
}));
const envLines = envText.split("\n").map((line) => line.trim());
const env = new Map(
  envLines
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const index = line.indexOf("=");
      return [line.slice(0, index), line.slice(index + 1)] as const;
    }),
);
const SECRET_NAME = /PASSWORD|SECRET|TOKEN|PRIVATE_KEY|PUBLIC_KEY|API_KEY|SIGNING_KEY/;

const dockerignorePatterns = dockerignore
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith("#"));

function globToRegExp(pattern: string): RegExp {
  let regex = "^";
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern.charAt(index);
    if (char === "*") {
      if (pattern.charAt(index + 1) === "*") {
        if (pattern.charAt(index + 2) === "/") {
          regex += "(?:.*/)?";
          index += 2;
        } else {
          regex += ".*";
          index += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (char === "?") {
      regex += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(char)) {
      regex += `\\${char}`;
    } else {
      regex += char;
    }
  }
  return new RegExp(`${regex}$`);
}

/** Docker ignores a path when the path or any parent directory matches an earlier pattern. */
function dockerignoreIgnores(path: string): boolean {
  let ignored = false;
  const segments = path.split("/");
  const candidates = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  for (const raw of dockerignorePatterns) {
    const negated = raw.startsWith("!");
    const pattern = globToRegExp(negated ? raw.slice(1) : raw);
    if (candidates.some((candidate) => pattern.test(candidate))) ignored = !negated;
  }
  return ignored;
}

const job = (name: string): WorkflowJob => {
  const found = releaseWorkflow.jobs[name];
  if (!found) throw new Error(`missing job ${name} in release.yml`);
  return found;
};

const jobRuns = (name: string): string =>
  (job(name).steps ?? [])
    .map((step) => step.run ?? "")
    .filter(Boolean)
    .join("\n");

const pushTagCondition =
  /github\.event_name\s*==\s*'push'\s*&&\s*startsWith\(github\.ref,\s*'refs\/tags\/v'\)/;

describe("Dockerfile", () => {
  test("uses the packageManager Bun version in a multi-stage build", () => {
    const bunVersion = packageJson.packageManager.replace(/^bun@/, "");
    expect(stages.length).toBeGreaterThanOrEqual(4);
    expect(stages[0]?.image).toBe(`oven/bun:${bunVersion}-slim`);
    expect(stages.map((stage) => stage.name)).toEqual(
      expect.arrayContaining(["base", "deps", "build", "runtime"]),
    );
    expect(dockerfile).toContain("RUN bun install --frozen-lockfile");
    expect(dockerfile).toContain("bun run --cwd apps/web build");
    expect(dockerfile).toContain("bun run --cwd apps/runner build");
  });

  test("runtime is non-root, exposes the configured port and checks /api/v1/health", () => {
    const runtime = dockerfile.slice(dockerfile.indexOf("AS runtime"));
    expect(runtime).toMatch(/^USER\s+(?!root\b|0\b)\S+/m);
    expect([...runtime.matchAll(/^USER\s+(\S+)/gm)].at(-1)?.[1]).toBe("bun");
    expect(runtime).not.toMatch(/^USER\s+(?:root|0)\b/m);
    expect(runtime).toContain(`EXPOSE ${defaultPort}`);
    expect(runtime).toContain(`PORT=${defaultPort}`);
    expect(runtime).toContain("ENV NODE_ENV=production");
    expect(runtime).toContain("WEB_DIST=/app/apps/web/dist");
    expect(runtime).toContain("RUNNER_BUNDLE=/app/apps/runner/dist/vanr-runner.mjs");
    expect(runtime).toContain("bun install --frozen-lockfile --production");
    expect(runtime).toContain("COPY --from=build /app/apps/web/dist");
    expect(runtime).toContain("COPY --from=build /app/apps/runner/dist/vanr-runner.mjs");
    expect(runtime).toContain("COPY packages/engine/drizzle");
  });

  test("healthcheck parses the health JSON and requires database === 'ok'", () => {
    const runtime = dockerfile.slice(dockerfile.indexOf("AS runtime"));
    const healthcheck = runtime.slice(runtime.indexOf("HEALTHCHECK"));
    expect(healthcheck).toMatch(/\/api\/v1\/health/);
    expect(healthcheck).toContain("res.json()");
    expect(healthcheck).toContain("res.ok");
    expect(healthcheck).toMatch(/database\s*===\s*'ok'/);
  });
});

test(".dockerignore excludes VCS, dependencies, tests, build outputs and environment files", () => {
  for (const pattern of [
    ".git",
    "node_modules",
    "**/node_modules",
    "*.test.*",
    "**/*.test.*",
    "playwright-report",
    "test-results",
    "**/.env",
    "**/.env.*",
    "**/.envrc",
    "**/.data",
    "**/vapid.json",
    "**/*.pem",
    "**/*.key",
    "**/*.p12",
    "**/*.pfx",
    "**/*.sqlite*",
    "**/*.db",
    "**/*.sql",
    "**/*.dump",
    "**/backup*",
    "**/backups",
  ]) {
    expect(dockerignorePatterns).toContain(pattern);
  }
  expect(dockerignorePatterns).not.toContain("!.env.example");
});

test(".dockerignore ignores nested environment files, data, keys, databases and backups", () => {
  for (const path of [
    ".env",
    ".env.example",
    "apps/server/.env",
    "apps/server/.env.local",
    "apps/server/.envrc",
    "apps/server/.data/vapid.json",
    "apps/server/.data/db/state",
    "apps/server/vapid.json",
    "foo.pem",
    "certs/foo.key",
    "certs/foo.p12",
    "certs/foo.pfx",
    "data/foo.sqlite3",
    "data/foo.db",
    "backup.sql",
    "dumps/foo.dump",
    "backups/state",
    "backup.tar.gz",
  ]) {
    expect(dockerignoreIgnores(path)).toBe(true);
  }
  expect(dockerignoreIgnores("apps/server/src/config.ts")).toBe(false);
  expect(dockerignoreIgnores("README.md")).toBe(false);
});

test(".dockerignore keeps every Drizzle migration referenced by the journal in the build context", () => {
  const journal = JSON.parse(read("packages/engine/drizzle/meta/_journal.json")) as {
    entries: Array<{ tag: string }>;
  };
  expect(journal.entries.length).toBeGreaterThan(0);
  for (const entry of journal.entries) {
    const path = `packages/engine/drizzle/${entry.tag}.sql`;
    expect(dockerignoreIgnores(path)).toBe(false);
  }
  expect(dockerignoreIgnores("packages/engine/drizzle/meta/_journal.json")).toBe(false);
  for (const path of ["dump.sql", "backups/prod.sql", "apps/server/scratch.sql"]) {
    expect(dockerignoreIgnores(path)).toBe(true);
  }
});

test("apps/runner/package.json version matches RUNNER_VERSION", () => {
  expect(runnerPackage.version).toBe(RUNNER_VERSION);
  expect(RUNNER_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});

describe("docker-compose.yml", () => {
  test("postgres uses the CI pgvector image, persistent volume and pg_isready healthcheck", () => {
    const ciImage = ci.match(/image:\s*(pgvector\/pgvector:\S+)/)?.[1];
    expect(ciImage).toBeDefined();
    const postgres = compose.services.postgres;
    expect(postgres?.image).toBe(ciImage);
    expect(postgres?.environment?.POSTGRES_PASSWORD).toMatch(/^\$\{POSTGRES_PASSWORD:\?/);
    expect(postgres?.environment?.POSTGRES_HOST_AUTH_METHOD).toBeUndefined();
    expect(postgres?.healthcheck?.test?.join(" ")).toContain("pg_isready");
    // Postgres 18 stores PGDATA under /var/lib/postgresql/18/docker; the volume covers the parent.
    expect(postgres?.volumes).toEqual(["postgres_data:/var/lib/postgresql"]);
    expect(compose.volumes).toHaveProperty("postgres_data");
  });

  test("vanr builds locally, waits for healthy Postgres and passes production settings", () => {
    const vanr = compose.services.vanr;
    expect(vanr?.build).toEqual({ context: ".", dockerfile: "Dockerfile" });
    expect(vanr?.depends_on?.postgres?.condition).toBe("service_healthy");
    expect(vanr?.environment?.NODE_ENV).toBe("production");
    expect(vanr?.environment?.EDITION).toBe("selfhost");
    expect(vanr?.environment?.WEB_DIST).toBe("/app/apps/web/dist");
    expect(vanr?.environment?.DATABASE_URL).toMatch(/^postgres:\/\/.*@postgres:5432\//);
    expect(vanr?.environment?.DATABASE_URL).toContain("${POSTGRES_PASSWORD:?");
    expect(vanr?.environment?.PUBLIC_URL).toMatch(/^\$\{PUBLIC_URL:\?/);
    expect(vanr?.environment?.TRUSTED_ORIGINS).toMatch(/^\$\{TRUSTED_ORIGINS:\?/);
    expect(vanr?.environment?.BETTER_AUTH_SECRET).toMatch(/^\$\{BETTER_AUTH_SECRET:\?/);
    expect(vanr?.volumes).toEqual(["vanr_data:/data"]);
    expect(vanr?.ports).toEqual([`127.0.0.1:\${VANR_PORT:-4400}:4400`]);
    expect(vanr?.security_opt).toContain("no-new-privileges:true");
    expect(compose.volumes).toHaveProperty("vanr_data");
  });

  test("contains no hardcoded credentials", () => {
    for (const service of Object.values(compose.services)) {
      for (const [name, value] of Object.entries(service.environment ?? {})) {
        if (SECRET_NAME.test(name)) expect(value).toContain("${");
      }
    }
  });
});

describe(".env.example", () => {
  test("documents the production settings with blank secrets", () => {
    for (const key of [
      "NODE_ENV",
      "EDITION",
      "PORT",
      "DATA_DIR",
      "WEB_DIST",
      "PUBLIC_URL",
      "TRUSTED_ORIGINS",
      "BETTER_AUTH_SECRET",
      "MAIL_PROVIDER",
      "POSTGRES_USER",
      "POSTGRES_DB",
      "POSTGRES_PASSWORD",
    ]) {
      expect(env.has(key)).toBe(true);
    }
    expect(env.get("NODE_ENV")).toBe("production");
    expect(env.get("PORT")).toBe(String(defaultPort));
    expect(env.get("PUBLIC_URL")).toMatch(/^https:\/\//);
    const keys = envLines.filter((line) => line && !line.startsWith("#")).map((line) => line.split("=")[0]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("no secret has a literal value", () => {
    for (const [name, value] of env) {
      if (SECRET_NAME.test(name)) expect([name, value]).toEqual([name, ""]);
    }
  });

  test("keeps VAPID_SUBJECT unset so loadConfig uses the MAIL_FROM fallback", () => {
    expect(env.has("VAPID_SUBJECT")).toBe(false);
    expect(envText).toContain("# VAPID_SUBJECT=");
  });

  test("loadConfig accepts the complete example with required secrets filled", () => {
    const loaded = loadConfig({
      ...Object.fromEntries(env),
      POSTGRES_PASSWORD: "test".repeat(4),
      BETTER_AUTH_SECRET: "test".repeat(8),
      DATABASE_URL: "postgres://vanr:test@postgres:5432/vanr",
      PUBLIC_URL: "https://vanr.example.com",
      TRUSTED_ORIGINS: "https://vanr.example.com",
    });
    expect(loaded.port).toBe(defaultPort);
    expect(loaded.publicUrl).toBe("https://vanr.example.com");
    expect(loaded.edition).toBe("selfhost");
    expect(loaded.db).toEqual({ kind: "postgres", url: "postgres://vanr:test@postgres:5432/vanr" });
    expect(loaded.signupOpen).toBe(false);
    expect(loaded.authRateLimit).toBe(true);
    expect(loaded.mail).toEqual({ provider: "file", dir: "/data/mail", from: "no-reply@example.com" });
    expect(loaded.drive).toEqual({ gotenbergUrl: null, whisperUrl: null });
    expect(loaded.push.subject).toBe("mailto:no-reply@example.com");
    expect(loaded.push.subject.length).toBeGreaterThan(0);
    expect(loaded.runnerSigning).toBeNull();
    expect(loaded.cloud).toBeNull();
    expect(loaded.social).toEqual({ github: null, google: null });
    expect(loaded.integrations.githubApp).toBeNull();
    expect(loaded.integrations.composio).toBeNull();
    expect(loaded.integrations.agentInbox).toBeNull();
    expect(loaded.search).toEqual({ embedder: { kind: "off" }, reranker: null });
  });
});

describe(".github/workflows/release.yml", () => {
  test("build jobs are read-only, secretless dry-runs for tags and workflow_dispatch", () => {
    for (const name of ["build-runner", "build-desktop", "build-docker"]) {
      const build = job(name);
      expect(build.permissions).toEqual({ contents: "read" });
      expect(build.if).toBeUndefined();
      expect(JSON.stringify(build)).not.toContain("RUNNER_SIGNING_KEY");
    }
  });

  test("sensitive publish jobs only run on pushed v* tags with minimal permissions", () => {
    const publishRunner = job("publish-runner-release");
    expect(publishRunner.needs).toEqual(["build-runner"]);
    expect(publishRunner.if).toMatch(pushTagCondition);
    expect(publishRunner.permissions).toEqual({ contents: "write" });

    const signingJobs = Object.entries(releaseWorkflow.jobs)
      .filter(([, value]) => JSON.stringify(value).includes("RUNNER_SIGNING_KEY"))
      .map(([name]) => name);
    expect(signingJobs).toEqual(["publish-runner-release"]);

    const publishDocker = job("publish-docker");
    expect(publishDocker.needs).toEqual(["build-docker"]);
    expect(publishDocker.if).toMatch(pushTagCondition);
    expect(publishDocker.permissions).toEqual({ contents: "read", packages: "write" });
    expect(JSON.stringify(job("build-docker"))).not.toContain("packages");
  });

  test("never overwrites published release assets and gates GHCR latest to stable tags", () => {
    expect(release).not.toContain("--clobber");
    expect(release).toContain("gh release upload");
    const pushStep = (job("publish-docker").steps ?? []).find((step) => step.run?.includes("docker push"));
    const pushRun = pushStep?.run ?? "";
    expect(pushRun).toContain("^v[0-9]+\\.[0-9]+\\.[0-9]+$");
    expect(pushRun.indexOf(":latest")).toBeGreaterThan(pushRun.indexOf("^v[0-9]+\\.[0-9]+\\.[0-9]+$"));
  });

  test("builds the desktop release as stable and uploads artifacts", () => {
    const desktopRuns = jobRuns("build-desktop");
    expect(desktopRuns).toContain("electrobun build --env=stable");
    const desktopSteps = JSON.stringify(job("build-desktop").steps ?? []);
    expect(desktopSteps).toContain("apps/desktop/artifacts");
    expect(desktopSteps).not.toContain("apps/desktop/build");
    expect(ci).toContain("bun run --cwd apps/desktop build");
  });

  test("verifies runner bundle, manifest, package.json and tag versions before signing", () => {
    const buildRun = jobRuns("build-runner");
    expect(buildRun).toContain("node apps/runner/dist/vanr-runner.mjs version");
    expect(buildRun).toContain("apps/runner/package.json");
    expect(buildRun).toContain('url: "/runner/vanr-runner.mjs"');
    const publishRun = jobRuns("publish-runner-release");
    expect(publishRun).toContain("RUNNER_VERSION");
    expect(publishRun).toContain("v$" + "{RUNNER_VERSION}");
    expect(publishRun).toContain("signManifest");
    expect(publishRun).toContain("verifyManifest");
    expect(publishRun).toContain("if (!signingKey)");
    expect(publishRun).toContain('from "./apps/runner/src/update.ts"');
    expect(publishRun).toContain("RUNNER_UPDATE_PUBLIC_KEYS.includes(signingPublicKey)");
    expect(publishRun).toContain("RUNNER_UPDATE_PUBLIC_KEYS.some((key) => verifyManifest(manifest, key))");
    expect(publishRun).not.toContain("verifyManifest(manifest, publicKeyFor(signingKey))");
  });

  test("rejects signatures made with a key that is not pinned in RUNNER_UPDATE_PUBLIC_KEYS", () => {
    expect(RUNNER_UPDATE_PUBLIC_KEYS.length).toBeGreaterThan(0);
    const wrong = generateUpdateKeys();
    const signed = { version: "99.0.0", sha256: "a".repeat(64), size: 123 };
    const manifest = {
      ...signed,
      url: "/runner/vanr-runner.mjs",
      signature: signManifest(signed, wrong.seed),
    };
    expect(verifyManifest(manifest, wrong.publicKey)).toBe(true);
    expect(RUNNER_UPDATE_PUBLIC_KEYS.includes(wrong.publicKey)).toBe(false);
    expect(RUNNER_UPDATE_PUBLIC_KEYS.some((key) => verifyManifest(manifest, key))).toBe(false);
  });

  test("never interpolates GitHub expressions inside run scripts", () => {
    for (const [name, workflowJob] of Object.entries(releaseWorkflow.jobs)) {
      for (const step of workflowJob.steps ?? []) {
        if ((step.run ?? "").includes("${{")) {
          throw new Error(`${name}: run step ${step.name ?? "unnamed"} interpolates a GitHub expression`);
        }
      }
    }
  });

  test("pins every external action to a full commit SHA with a version comment", () => {
    for (const line of `${ci}\n${release}`.split("\n")) {
      const match = line.match(/^\s*-?\s*uses:\s*(\S+)(.*)$/);
      if (!match) continue;
      const ref = match[1] ?? "";
      if (ref.startsWith("./")) continue;
      expect(ref).toMatch(/^[^@\s]+@[0-9a-f]{40}$/);
      expect(match[2] ?? "").toMatch(/# v\d+\.\d+\.\d+/);
    }
  });
});

describe("README.md", () => {
  test("documents the Docker Compose 2.24.0+ prerequisite", () => {
    expect(readme).toContain("Docker Compose **2.24.0+**");
    expect(readme).toContain("env_file.required: false");
  });

  test("warns that SIGNUP_OPEN=false still allows the first account", () => {
    expect(readme).toMatch(/SIGNUP_OPEN=false[\s\S]*first[\s\S]*account/i);
    expect(readme).toMatch(/reverse proxy restricted[\s\S]*loopback[\s\S]*allowlist/i);
  });

  test("uses the correct runner bundle route", () => {
    expect(readme).toContain("`/runner/vanr-runner.mjs`");
    expect(readme).not.toContain("/api/v1/runners/vanr-runner.mjs");
  });

  test("stores backups outside the repository checkout", () => {
    expect(readme).toContain("$HOME/vanr-backups");
    expect(readme).not.toContain("> vanr.sql");
    expect(readme).not.toContain('"$PWD":/backup');
  });

  test("recommends a scoped AppArmor profile instead of a host-wide sysctl workaround", () => {
    expect(readme).toContain("/etc/apparmor.d/bwrap");
    expect(readme).toContain("userns,");
    expect(readme).toContain("host-wide");
    expect(readme).not.toContain("sysctl -w kernel.apparmor_restrict_unprivileged_userns");
  });
});

describe.skipIf(!Bun.which("docker"))("docker compose config", () => {
  test("accepts the compose file with operator-supplied secrets", () => {
    const dir = mkdtempSync(join(tmpdir(), "vanr-compose-"));
    try {
      const envFile = join(dir, ".env");
      writeFileSync(
        envFile,
        [
          `POSTGRES_PASSWORD=${"test".repeat(4)}`,
          `BETTER_AUTH_SECRET=${"test".repeat(8)}`,
          "PUBLIC_URL=https://vanr.example.com",
          "TRUSTED_ORIGINS=https://vanr.example.com",
        ].join("\n"),
      );
      const proc = Bun.spawnSync(
        [
          "docker",
          "compose",
          "-f",
          join(root, "docker-compose.yml"),
          "--env-file",
          envFile,
          "config",
          "--quiet",
        ],
        { cwd: root, stderr: "pipe", env: { PATH: process.env.PATH, HOME: process.env.HOME } },
      );
      expect(proc.stderr.toString()).toBe("");
      expect(proc.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
