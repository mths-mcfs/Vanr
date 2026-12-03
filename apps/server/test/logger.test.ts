// The log (src/logger.ts): one JSON line on stderr, with the credentials cut wherever they come in: a field's
// name, the middle of a text, a nested object, an error, its cause or the values of a failed query.
import { test as bunTest, describe, expect } from "bun:test";
import { join } from "node:path";
import { DrizzleQueryError } from "drizzle-orm";
import { log } from "../src/logger";

/**
 * The level is read once, when the first test file of the process loads the logger. So each test here runs again in
 * a process of its own, with the level it needs, whatever the shell asks for and whoever loaded the logger before.
 */
const test = (name: string, run: () => void | Promise<void>) =>
  bunTest(name, async () => {
    if (process.env.VANR_LOGGER_TEST) return run();
    const only = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const proc = Bun.spawn([process.execPath, "test", import.meta.path, "-t", only], {
      env: { ...process.env, LOG_LEVEL: "info", VANR_LOGGER_TEST: "1" },
      stdout: "ignore",
      stderr: "pipe",
    });
    const err = await new Response(proc.stderr).text();
    expect(await proc.exited, err).toBe(0);
    expect(err).toContain(" 1 pass");
  });

/** What one call writes to stderr: the line as it goes out and what it says. */
function logged(run: () => void) {
  const lines: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    run();
  } finally {
    process.stderr.write = write;
  }
  expect(lines).toHaveLength(1);
  const raw = lines[0] ?? "";
  expect(raw.indexOf("\n")).toBe(raw.length - 1);
  return { raw, line: JSON.parse(raw) };
}

const R = "[redacted]";

describe("log", () => {
  test("a line keeps its shape, and ordinary fields and braces come out as they went in", () => {
    const at = new Date("2026-12-03T12:00:00Z");
    const { line } = logged(() =>
      log.warn("job {id} failed", { id: "job_1", n: 2, at, list: [1, null], none: undefined, key: "run:1" }),
    );
    expect(Number.isNaN(Date.parse(line.t))).toBe(false);
    expect(Object.keys(line)).toEqual(["t", "level", "msg", "id", "n", "at", "list", "key"]);
    expect(line).toMatchObject({
      level: "warn",
      msg: "job {id} failed",
      id: "job_1",
      n: 2,
      at: at.toISOString(),
      list: [1, null],
      key: "run:1",
    });
  });

  test("LOG_LEVEL decides what is written; without it or with an unknown one, info and up", async () => {
    const script = `import { log } from ${JSON.stringify(join(import.meta.dir, "../src/logger.ts"))};
      for (const level of ["debug", "info", "warn", "error"]) log[level]("m");`;
    const levels = async (LOG_LEVEL: string) => {
      const proc = Bun.spawn([process.execPath, "-e", script], {
        env: { ...process.env, LOG_LEVEL },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(out).toBe("");
      return err
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l).level);
    };
    expect(await levels("debug")).toEqual(["debug", "info", "warn", "error"]);
    expect(await levels("warn")).toEqual(["warn", "error"]);
    expect(await levels("error")).toEqual(["error"]);
    expect(await levels("loud")).toEqual(["info", "warn", "error"]);
  });

  test("a field whose name says credential loses its value, in any case and at any depth", () => {
    const names = [
      "Cookie",
      "set-cookie",
      "AUTHORIZATION",
      "Proxy-Authorization",
      "password",
      "passphrase",
      "refreshToken",
      "x-csrf-token",
      "clientSecret",
      "apiKey",
      "api_key",
      "X-API-Key",
      "credential",
      "private_key",
      "privateKey",
    ];
    for (const name of names) {
      const { raw, line } = logged(() =>
        log.info("request", { headers: { [name]: "hunter2" }, list: [[{ [name]: ["hunter2"] }]] }),
      );
      expect(raw, name).not.toContain("hunter2");
      expect(line.headers[name]).toBe(R);
    }
    // Whether there is one is not a secret.
    expect(logged(() => log.info("x", { hasToken: true, token: null })).line).toMatchObject({
      hasToken: true,
      token: null,
    });
  });

  test("a credential in the middle of a text is cut, and the rest of the text stays", () => {
    const cases: [string, string][] = [
      ["rejected sk-ant-api03-hunter2_x-y by the API", `rejected ${R} by the API`],
      ["first line\nsk-ant-hunter2", `first line\n${R}`],
      ["key sk-proj-hunter2 is off", `key ${R} is off`],
      ["sent Bearer hunter2.x/y+z= twice", `sent Bearer ${R} twice`],
      ["sent Bearer      hunter2 twice", `sent Bearer      ${R} twice`],
      ["password      =      hunter2 twice", `password      =      ${R} twice`],
      ["signed with whsec_hunter2+/=", `signed with ${R}`],
      ["postgres://vanr:hunter2@db:5432/vanr", `postgres://vanr:${R}@db:5432/vanr`],
      ["GET /cb?state=1&access_token=hunter2&x=1", `GET /cb?state=1&access_token=${R}&x=1`],
      ['Cookie: a="1 hunter2"; session=hunter2', `Cookie: ${R}`],
      ["ANTHROPIC_API_KEY=hunter2 bun start", `ANTHROPIC_API_KEY=${R} bun start`],
      ['{"password":"hunter2 \\" hunter2","user":"ana"}', `{"password":${R}","user":"ana"}`],
      ["token eyJhbGciOi.hunter2.hunter2", `token ${R}`],
      [`-----BEGIN PRIVATE KEY-----\nhunter2\n-----END PRIVATE KEY----- end`, `${R} end`],
    ];
    for (const [text, expected] of cases) {
      const { raw, line } = logged(() => log.error(text, { note: text, deep: [{ a: { b: text } }] }));
      expect(raw).not.toContain("hunter2");
      expect([line.msg, line.note, line.deep[0].a.b]).toEqual([expected, expected, expected]);
    }
    const plain = "task-list in desk-top mode, http://localhost:3000/users/ana@corp.test, tokens spent";
    expect(logged(() => log.info(plain)).line.msg).toBe(plain);
  });

  test("a failed query never shows the values it was given, in the error, its cause or as text", () => {
    const cause = Object.assign(new Error('invalid input syntax for type uuid: "hunter2"'), {
      code: "22P02",
      detail: "Key (password)=(hunter2)",
      where: "unnamed portal parameter $1 = 'hunter2'",
    });
    const query = 'select "id" from "users" where "token" = $1';
    const err = new DrizzleQueryError(query, ["hunter2", "x\n    at hunter2"], cause);
    const wrapped = new Error(`could not sign in: ${err.message}`, { cause: err });
    const { raw, line } = logged(() =>
      log.error(`failed: ${err.message}`, { err, wrapped, text: String(err) }),
    );
    expect(raw).not.toContain("hunter2");
    const message = `Failed query: ${query}\nparams: ${R}`;
    expect(line.err).toMatchObject({ name: "Error", message, code: "22P02" });
    expect(Object.keys(line.err).sort()).toEqual(["cause", "code", "message", "name", "stack"]);
    expect(line.err.stack).toStartWith(`Error: ${message}\n`);
    expect(line.err.stack).toContain("logger.test.ts");
    expect(line.err.cause).toMatchObject({
      message: `invalid input syntax for type uuid: "${R}"`,
    });
    expect(line.wrapped.cause.message).toBe(message);
    expect(line.text).toBe(`Error: ${message}`);

    // The message changed after the stack was taken: the stack still has the values, so it goes.
    const edited = new DrizzleQueryError(query, ["hunter2"]);
    expect(edited.stack).toContain("hunter2");
    edited.message = "gone";
    expect(logged(() => log.error("x", { err: edited })).raw).not.toContain("hunter2");
  });

  test("an error keeps what diagnoses it, redacted, and none of what a library hangs on it", () => {
    const device = "https://push.example/sub/secret-device";
    const known = { code: "ECONN", status: 503, statusCode: 503, errno: -111, syscall: "connect" };
    const rest = { path: device, url: device, body: device, detail: device, response: { url: device } };
    const inner = Object.assign(new Error("Bearer hunter2 refused"), known, rest);
    const err = new AggregateError([inner], "all failed with sk-ant-hunter2", { cause: inner });
    const { raw, line } = logged(() => log.error("provider", { err }));
    expect(raw).not.toContain("hunter2");
    expect(line.err).toMatchObject({ name: "AggregateError", message: `all failed with ${R}` });
    expect(raw).not.toContain("secret-device");
    const { stack, ...shown } = line.err.cause;
    expect(stack).toContain("logger.test.ts");
    expect(shown).toEqual({ name: "Error", message: `Bearer ${R} refused`, ...known });
    expect(line.err.errors).toEqual([line.err.cause]);
    // A cause that isn't an error, and a field that isn't what its name says.
    const odd = Object.assign(new Error("x", { cause: { url: device } }), { code: [device], status: device });
    expect(logged(() => log.error("odd", { err: odd })).raw).not.toContain("secret-device");
  });

  test("a loop, a huge depth or a value that can't be read doesn't break the line or who is logging", () => {
    const loop: Record<string, unknown> = { password: "hunter2" };
    loop.self = loop;
    const err = new Error("loop");
    err.cause = err;
    const shared = { a: 1 };
    let deep: unknown = "hunter2";
    for (let i = 0; i < 5_000; i++) deep = { deep };
    const { raw, line } = logged(() =>
      log.error("odd", {
        loop,
        err,
        twice: [shared, shared],
        deep,
        big: 10n,
        bytes: Buffer.from("hunter2"),
        get broken() {
          throw new Error("no");
        },
        json: {
          toJSON() {
            throw new Error("no");
          },
        },
      }),
    );
    expect(raw).not.toContain("hunter2");
    expect(line).toMatchObject({
      loop: { password: R, self: "[circular]" },
      err: { message: "loop", cause: "[circular]" },
      twice: [shared, shared],
      big: "10",
      bytes: "[7 bytes]",
      broken: "[unreadable]",
      json: "[unreadable]",
    });
  });

  test("a toJSON never runs after the redaction, and fields that can't be listed keep the message", () => {
    const toJSON = () => ({ password: "hunter2" });
    const err = Object.assign(new Error("x"), { toJSON });
    for (const fields of [{ toJSON }, { err }, { nested: { toJSON } }]) {
      const { raw, line } = logged(() => log.error("odd", fields));
      expect(raw).not.toContain("hunter2");
      expect(line.msg).toBe("odd");
    }
    const locked = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("no");
        },
      },
    );
    expect(logged(() => log.error("odd", locked)).line).toMatchObject({ msg: "odd", "…": "[unreadable]" });
  });

  test("a long list is whole up to the limit, and says when it was cut", () => {
    const list = (n: number) => logged(() => log.info("x", { list: Array(n).fill(1) })).line.list;
    expect(list(1_500)).toHaveLength(1_500);
    expect(list(5_000).at(-1)).toBe("[truncated]");
  });

  test("a web of objects (a socket, a response) is cut, not walked to the end, and an error goes without it", () => {
    // Each one points to all the others: the paths through them are more than anyone could walk.
    const web: Record<string, unknown>[] = Array.from({ length: 30 }, (_, i) => ({ i }));
    for (const a of web) for (const [i, b] of web.entries()) a[`to${i}`] = b;
    const err = Object.assign(new Error("socket closed", { cause: new Error("ECONNRESET") }), {
      socket: web[0],
      chunks: Array(100_000).fill("x"),
    });
    expect(logged(() => log.error("mail", { err })).raw).not.toContain("to1");
    const { raw, line } = logged(() => log.error("mail", { err, socket: web[0] }));
    expect(line.err).toMatchObject({ message: "socket closed", cause: { message: "ECONNRESET" } });
    expect(raw).toContain("[truncated]");
    expect(raw.length).toBeLessThan(200_000);
  });
});
