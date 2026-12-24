import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../apps/server/src/config";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const dockerfile = read("Dockerfile");
const dockerignore = read(".dockerignore");
const composeText = read("docker-compose.yml");
const envText = read(".env.example");
const ci = read(".github/workflows/ci.yml");
const packageJson = JSON.parse(read("package.json")) as { packageManager: string };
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

const compose = Bun.YAML.parse(composeText) as Compose;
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
    expect(runtime).toMatch(/HEALTHCHECK[\s\S]*\/api\/v1\/health/);
  });
});

test(".dockerignore excludes VCS, dependencies, tests, build outputs and environment files", () => {
  const patterns = dockerignore
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  for (const pattern of [
    ".git",
    "node_modules",
    "**/node_modules",
    "*.test.*",
    "**/*.test.*",
    "playwright-report",
    "test-results",
    ".env",
    ".env.*",
  ]) {
    expect(patterns).toContain(pattern);
  }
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
