import { describe, expect, test } from "bun:test";
import { join } from "node:path";

interface Service {
  image: string;
  profiles?: string[];
  command?: string[];
  environment?: Record<string, string>;
  networks?: string[];
  ports?: string[];
  healthcheck?: { test: string[] };
}

const dir = join(import.meta.dir, "..", "docker");
const composeFile = join(dir, "docker-compose.extras.yml");
const envFile = join(dir, ".env.extras.example");
const compose = Bun.YAML.parse(await Bun.file(composeFile).text()) as { services: Record<string, Service> };
const services = Object.entries(compose.services);
const env = new Map(
  (await Bun.file(envFile).text())
    .split("\n")
    .filter((line) => /^\w+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
);
const SECRET = /PASSWORD|SECRET|KEY|TOKEN/;

describe("docker-compose.extras.yml", () => {
  test("starts nothing without a profile", () => {
    const profiles = services.map(([name, service]) => [name, service.profiles]);
    expect(Object.fromEntries(profiles)).toEqual({
      whisper: ["whisper"],
      "whisper-model": ["whisper"],
      activepieces: ["connectors"],
      "activepieces-db": ["connectors"],
      "activepieces-redis": ["connectors"],
    });
  });

  test.each(services)("%s runs a pinned image", (_name, { image }) => {
    expect(image).toMatch(/:(v?\d+\.\d+\.\d+\S*|main-[0-9a-f]{40})$/);
  });

  test.each(services)("%s publishes ports on loopback only", (_name, { ports = [] }) => {
    for (const port of ports) expect(port).toStartWith("127.0.0.1:");
  });

  test("only Activepieces reaches its database and Redis", () => {
    const reach = services.filter(([, { networks = [] }]) => networks.includes("activepieces"));
    expect(reach.map(([name]) => name)).toEqual(["activepieces", "activepieces-db", "activepieces-redis"]);
    expect(compose.services["activepieces-db"]?.networks).toEqual(["activepieces"]);
    expect(compose.services["activepieces-redis"]?.networks).toEqual(["activepieces"]);
  });

  test("the services Vanr calls publish a port and have a health check", () => {
    const { whisper, activepieces } = compose.services;
    expect(whisper?.ports).toHaveLength(1);
    expect(activepieces?.ports).toHaveLength(1);
    expect(whisper?.healthcheck?.test.at(-1)).toBe("http://127.0.0.1:8080/health");
  });

  test("whisper converts audio, detects the language and answers on /inference", () => {
    const command = compose.services.whisper?.command ?? [];
    expect(command).toContain("--convert");
    expect(command[command.indexOf("--language") + 1]).toBe("auto");
    expect(command).not.toContain("--inference-path");
    expect(command).not.toContain("--request-path");
  });

  test("whisper defaults to a multilingual model", () => {
    const { command = [] } = compose.services.whisper ?? {};
    expect(command[command.indexOf("--model") + 1]).toMatch(
      /^\/models\/ggml-\$\{WHISPER_MODEL:-small\}\.bin$/,
    );
    expect(env.get("WHISPER_MODEL")).toBe("small");
  });

  test("Activepieces runs the Community Edition", () => {
    expect(compose.services.activepieces?.environment?.AP_EDITION).toBe("ce");
  });

  test("no secret has a value, in the services or in the example", () => {
    const secrets = services.flatMap(([, { environment = {} }]) =>
      Object.entries(environment).filter(([name]) => SECRET.test(name)),
    );
    expect(secrets.map(([name]) => name).sort()).toEqual([
      "AP_ENCRYPTION_KEY",
      "AP_JWT_SECRET",
      "AP_POSTGRES_PASSWORD",
      "POSTGRES_PASSWORD",
    ]);
    for (const [, value] of secrets) expect(value).toMatch(/^\$\{AP_\w+:-\}$/);
    for (const [name, value] of env) if (SECRET.test(name)) expect([name, value]).toEqual([name, ""]);
  });

  test("Activepieces refuses to start without its keys", () => {
    const [script = ""] = compose.services.activepieces?.command ?? [];
    const guard = script.replaceAll("$$", "$").replace("exec ./docker-entrypoint.sh", "echo started");
    const run = (vars: Record<string, string>) => {
      const proc = Bun.spawnSync(["sh", "-c", guard], { env: vars, stderr: "pipe" });
      return { ok: proc.success, out: proc.stdout.toString().trim(), err: proc.stderr.toString() };
    };
    expect(run({ AP_ENCRYPTION_KEY: "x", AP_JWT_SECRET: "x" })).toMatchObject({ ok: true, out: "started" });
    expect(run({ AP_ENCRYPTION_KEY: "x", AP_JWT_SECRET: "" })).toMatchObject({ ok: false, out: "" });
    expect(run({ AP_ENCRYPTION_KEY: "", AP_JWT_SECRET: "x" }).err).toContain("AP_ENCRYPTION_KEY");
  });
});

describe.skipIf(!Bun.which("docker"))("docker compose config", () => {
  const config = (...args: string[]) => {
    const proc = Bun.spawnSync(["docker", "compose", "-f", composeFile, ...args, "config", "--quiet"], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stderr: "pipe",
    });
    return { code: proc.exitCode, stderr: proc.stderr.toString() };
  };

  test.each([
    ["whisper alone, with no settings", ["--env-file", "/dev/null", "--profile", "whisper"]],
    [
      "both profiles, with the example",
      ["--env-file", envFile, "--profile", "whisper", "--profile", "connectors"],
    ],
  ])(
    "accepts %s without a warning",
    (_name, args) => {
      expect(config(...args)).toEqual({ code: 0, stderr: "" });
    },
    15_000,
  );
});

test("the restore drill counts only a recovered copy, always stops it, and fails if it didn't count", async () => {
  const text = await Bun.file(join(dir, "pgbackrest.conf.example")).text();
  // To the end of the drill's block, so that its exit status is the one a scheduler sees.
  const steps = text.match(/^# +rc=0\n[\s\S]*?(?=\n#\n)/m)?.[0].replace(/^# +/gm, "") ?? "";
  const run = (recovery: string, start = "true") => {
    const psql = `psql() { case "$*" in *pg_is_in_recovery*) ${recovery};; *) echo counted;; esac; }; export -f psql`;
    const pgCtl = `pg_ctl() { case "$*" in *stop) echo stopped;; *) ${start};; esac; }`;
    const script = `${psql}\n${pgCtl}\n${steps.replace("600 sh", "3 bash")}`;
    const proc = Bun.spawnSync(["bash", "-c", script], { env: { PATH: process.env.PATH } });
    return { ok: proc.success, out: proc.stdout.toString().trim() };
  };
  expect(run("[ $SECONDS -ge 1 ] && echo f || echo t")).toEqual({ ok: true, out: "counted\nstopped" });
  expect(run("echo t")).toEqual({ ok: false, out: "stopped" });
  expect(run("echo f", "false")).toEqual({ ok: false, out: "stopped" });
}, 20_000);

test("pgbackrest.conf.example holds no credential and names the stanza its commands use", async () => {
  const text = await Bun.file(join(dir, "pgbackrest.conf.example")).text();
  const settings = text.split("\n").filter((line) => line && !line.startsWith("#"));
  expect(settings).toContain("[vanr]");
  expect(settings.filter((line) => /pass|key|secret|token/i.test(line))).toEqual([]);
  expect(text).toContain("archive_mode = on");
  expect(text).toContain("archive_command = 'pgbackrest --stanza=vanr archive-push %p'");
  expect(new Set(text.match(/--stanza=\S+/g))).toEqual(new Set(["--stanza=vanr"]));
});
