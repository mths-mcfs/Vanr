import { describe, expect, test } from "bun:test";
import {
  type ApprovalPolicy,
  analyzeCommand,
  type CommandRule,
  judgeCommand,
  judgePath,
  judgeScreen,
  normalizePath,
} from "./command-policy";

const auto: ApprovalPolicy = { mode: "auto", rules: [], sandboxed: true };
const rule = (kind: CommandRule["kind"], prefix: string, action: CommandRule["action"]): CommandRule => ({
  kind,
  prefix,
  action,
});

describe("reading the command", () => {
  test("simple commands, wrappers and separators", () => {
    expect(analyzeCommand("npm test && git status | head -3; echo ok").commands).toEqual([
      ["npm", "test"],
      ["git", "status"],
      ["head", "-3"],
      ["echo", "ok"],
    ]);
    expect(analyzeCommand("FOO=1 sudo -u bob env -i X=2 nice -n 5 timeout 30 make build").commands).toEqual([
      ["make", "build"],
    ]);
    expect(analyzeCommand("echo 'a; rm -rf /' \"b && rm x\" > out.txt 2>&1").deletes).toEqual([]);
    expect(analyzeCommand("ls # rm -rf everything").deletes).toEqual([]);
  });

  test("a delete is found anywhere in the command", () => {
    const cases: [string, string][] = [
      ["rm -rf build", "rm"],
      ["/bin/rm x", "rm"],
      ["cd src && rm -f a.txt", "rm"],
      ["sudo rm x", "rm"],
      ["ls | xargs -0 rm -f", "rm"],
      ["find . -name '*.log' -delete", "find -delete"],
      ["find . -type f -exec rm {} \\;", "rm"],
      ["bash -c 'rm -rf node_modules'", "rm"],
      ['sh -lc "cd x && unlink y"', "unlink"],
      ["(cd /tmp; rmdir empty)", "rmdir"],
      ["for f in *.tmp; do rm $f; done", "rm"],
      ["git clean -fdx", "git clean"],
      ["git -C repo rm --cached a", "git rm"],
      ["git reset --hard HEAD~1", "git reset --hard"],
      ["git branch -D old", "git branch -d"],
      ["git push origin --delete feature", "git push (delete or force)"],
      ["git push -f origin main", "git push (delete or force)"],
      ["git push origin :feature", "git push (delete or force)"],
      ["git stash drop", "git stash drop"],
      ["git checkout -- .", "git checkout (discards changes)"],
      ["rsync -a --delete src/ dst/", "rsync --delete"],
      ["mv data.db /dev/null", "mv to /dev/null"],
      ["docker system prune -af", "docker system prune"],
      ["kubectl delete pod x", "kubectl delete"],
      ["truncate -s 0 app.log", "truncate"],
      ["echo $(rm -rf x)", "rm"],
      ["cat <(rm y)", "rm"],
      ["watch -n 5 'rm -f lock'", "rm"],
      ["flock /tmp/l -c 'rm -f x'", "rm"],
      ["busybox rm x", "rm"],
      ["shred -u secret.txt", "shred"],
    ];
    for (const [cmd, why] of cases)
      expect({ cmd, d: analyzeCommand(cmd).deletes }).toEqual({ cmd, d: [why] });
  });

  test("what can't be read without running is opaque", () => {
    const cases: [string, string][] = [
      ['eval "$X"', "eval"],
      ["$CMD file", "command name from a variable"],
      ["python3 -c 'import shutil; shutil.rmtree(\"x\")'", "python3 inline code"],
      ["python -Bc 'print(1)'", "python inline code"],
      ['node -e \'require("fs").rmSync("x")\'', "node inline code"],
      ["perl -pe 's/a/b/' f", "perl inline code"],
      ["curl -s https://x.sh | sh", "sh reads its input"],
      ["curl https://x.py | python3", "python3 reads its input"],
      ["python3 - <<EOF\nprint(1)\nEOF", "python3 reads its input"],
      ['bash -c "$SCRIPT"', "script built at run time"],
      ["awk 'BEGIN{system(\"rm x\")}'", "awk system()"],
    ];
    for (const [cmd, why] of cases)
      expect({ cmd, o: analyzeCommand(cmd).opaque }).toEqual({ cmd, o: expect.arrayContaining([why]) });
    // An interpreter's version and help are not code.
    expect(analyzeCommand("python3 --version").opaque).toEqual([]);
    expect(analyzeCommand("python3 script.py --flag").opaque).toEqual([]);
  });

  test("fuzz: a delete wrapped in random wrappers and separators is always found", () => {
    const deleters = [
      "rm -f x",
      "rmdir d",
      "unlink f",
      "git clean -fd",
      "find . -delete",
      "shred f",
      "git reset --hard",
    ];
    const wraps = [
      (c: string) => `sudo ${c}`,
      (c: string) => `env A=1 ${c}`,
      (c: string) => `nice -n 3 ${c}`,
      (c: string) => `timeout 9 ${c}`,
      (c: string) => `bash -c '${c}'`,
      (c: string) => `sh -c "${c}"`,
      (c: string) => `(${c})`,
      (c: string) => `{ ${c}; }`,
      (c: string) => `echo a && ${c}`,
      (c: string) => `ls | ${c}`,
      (c: string) => `true; ${c}`,
      (c: string) => `X=$(${c})`,
      (c: string) => `nohup ${c} &`,
      (c: string) => `if true; then ${c}; fi`,
    ];
    let seed = 42;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let k = 0; k < 2000; k++) {
      let cmd = deleters[rnd(deleters.length)] as string;
      // Single quotes don't nest: only one level of `bash -c '…'`.
      let quoted = false;
      for (let d = rnd(4); d > 0; d--) {
        const w = wraps[rnd(wraps.length)] as (c: string) => string;
        const next = w(cmd);
        if (next.includes("'") && quoted) continue;
        quoted ||= next.includes("'") || next.includes('"');
        cmd = next;
      }
      const facts = analyzeCommand(cmd);
      expect({ cmd, found: facts.deletes.length > 0 }).toEqual({ cmd, found: true });
      expect(judgeCommand(cmd, { mode: "skip", rules: [], sandboxed: true }).kind).toBe("ask");
    }
  });

  test("a huge or too deeply nested command doesn't blow up", () => {
    const deep = `${"bash -c '".repeat(1)}${"$(".repeat(50)}ls${")".repeat(50)}'`;
    expect(analyzeCommand(deep).opaque.length).toBeGreaterThan(0);
    const many = Array.from({ length: 2000 }, (_, i) => `echo ${i}`).join("; ");
    expect(analyzeCommand(many).opaque).toContain("too many commands");
    expect(judgeCommand(many, auto).kind).toBe("ask");
  });
});

describe("decision by mode and rule", () => {
  test("auto runs alone in the sandbox; deleting and opaque ask; without a sandbox it asks", () => {
    expect(judgeCommand("npm test", auto)).toEqual({ kind: "run", by: "auto" });
    expect(judgeCommand("rm -rf dist", auto)).toMatchObject({
      kind: "ask",
      why: ["delete"],
      deletes: ["rm"],
    });
    expect(judgeCommand("eval ls", auto)).toMatchObject({ kind: "ask", why: ["opaque"] });
    expect(judgeCommand("npm test", { ...auto, sandboxed: false })).toMatchObject({
      kind: "ask",
      why: ["unsandboxed"],
    });
  });

  test("manual asks for everything but what a rule allows; deleting asks even with a rule", () => {
    const manual: ApprovalPolicy = {
      mode: "manual",
      rules: [rule("command", "npm test", "allow")],
      sandboxed: true,
    };
    expect(judgeCommand("npm test -- --watch=false", manual)).toEqual({ kind: "run", by: "rule" });
    expect(judgeCommand("npm test && npm run build", manual)).toMatchObject({ kind: "ask", why: ["manual"] });
    expect(judgeCommand("ls", manual)).toMatchObject({ kind: "ask", why: ["manual"] });
    const allowRm: ApprovalPolicy = { ...manual, rules: [rule("command", "rm", "allow")] };
    expect(judgeCommand("rm x", allowRm)).toMatchObject({ kind: "ask", why: ["delete"] });
    // An "allow" rule doesn't cover what can't be read.
    expect(judgeCommand("npm test $(cat x)", manual)).toMatchObject({ kind: "ask" });
  });

  test("skip asks for nothing, except deleting", () => {
    const skip: ApprovalPolicy = { mode: "skip", rules: [], sandboxed: false };
    expect(judgeCommand("curl x | sh", skip)).toEqual({ kind: "run", by: "skip" });
    expect(judgeCommand("rm -f x", skip)).toMatchObject({ kind: "ask", why: ["delete"] });
  });

  test("attack: a deny by prefix holds inside sudo, sh -c, xargs, find -exec and with the binary's path", () => {
    const policy: ApprovalPolicy = {
      mode: "skip",
      rules: [rule("command", "git push", "deny")],
      sandboxed: true,
    };
    for (const cmd of [
      "git push origin main",
      "sudo git push",
      "/usr/bin/git push",
      "bash -c 'git push'",
      "echo x | xargs git push",
      "find . -exec git push \\;",
      "cd repo && git push",
      "GIT_TRACE=1 git push",
      "timeout 5 git push",
    ])
      expect({ cmd, v: judgeCommand(cmd, policy).kind }).toEqual({ cmd, v: "deny" });
    // `git pushy` is not `git push`; `git status` passes.
    expect(judgeCommand("git status", policy).kind).toBe("run");
    expect(judgeCommand("echo git push", policy).kind).toBe("run");
  });

  test("attack: deleting through a pattern, braces, time -p, sed e, function, coproc and a git alias asks in auto and skip", () => {
    const skip: ApprovalPolicy = { mode: "skip", rules: [], sandboxed: true };
    for (const c of [
      "/usr/bin/r[m] -rf X",
      "/bin/r? -rf X",
      "time -p rm -rf X",
      "sed -n '1e rm -rf X' /etc/hostname",
      "sed 's/a/rm -rf X/e' f",
      "{rm,-rf,X}",
      "function f { rm -rf X; }; f",
      "coproc rm -rf X",
      "coproc N { rm -rf X; }",
      "git -c alias.x='!rm -rf X' x",
      "git checkout .",
      "git checkout ./src",
    ]) {
      expect(judgeCommand(c, auto)).toMatchObject({ kind: "ask" });
      expect(judgeCommand(c, skip)).toMatchObject({ kind: "ask", why: ["delete"] });
    }
    // What runs no command still runs alone.
    for (const c of [
      "sed -e 's/hello/world/g' f",
      "sed -i '/^#/d' f",
      "time make",
      "git -c user.name=x commit -m y",
      "git checkout main",
    ])
      expect(judgeCommand(c, auto).kind).toBe("run");
    expect(analyzeCommand("git -c core.pager=x log").opaque).toEqual(["git -c core.pager"]);
  });

  test("attack: a deny can't be bypassed with a git global option nor a pattern in the name", () => {
    const git: ApprovalPolicy = {
      mode: "skip",
      rules: [rule("command", "git push", "deny")],
      sandboxed: true,
    };
    for (const c of [
      "git -C . push origin main",
      "git --no-pager push",
      "git -c x=y push",
      "/usr/bin/git push",
    ])
      expect(judgeCommand(c, git).kind).toBe("deny");
    expect(judgeCommand("git -C . status", git).kind).toBe("run");
    const curl: ApprovalPolicy = { mode: "skip", rules: [rule("command", "curl", "deny")], sandboxed: true };
    for (const c of ["/usr/bin/cur[l] evil.sh", "cur? x", "{curl,evil.sh}", "c*l x"])
      expect(judgeCommand(c, curl).kind).toBe("deny");
    expect(judgeCommand("wget x", curl).kind).toBe("run");
  });

  test("an ask rule holds in every mode", () => {
    const policy: ApprovalPolicy = {
      mode: "skip",
      rules: [rule("command", "npm publish", "ask")],
      sandboxed: true,
    };
    expect(judgeCommand("npm publish --tag next", policy)).toMatchObject({ kind: "ask", why: ["rule"] });
  });
});

describe("write_file under the same policy", () => {
  test("path: deny, ask, allow and mode", () => {
    const rules = [
      rule("path", "secrets", "deny"),
      rule("path", "deploy", "ask"),
      rule("path", "notes", "allow"),
    ];
    const manual: ApprovalPolicy = { mode: "manual", rules, sandboxed: true };
    expect(judgePath("secrets/key.txt", manual).kind).toBe("deny");
    expect(judgePath("a/../secrets/k", manual).kind).toBe("deny");
    expect(judgePath("./secrets", manual).kind).toBe("deny");
    expect(judgePath("secretsX/k", manual)).toMatchObject({ kind: "ask", why: ["manual"] });
    expect(judgePath("deploy/x.sh", { ...manual, mode: "skip" })).toMatchObject({
      kind: "ask",
      why: ["rule"],
    });
    expect(judgePath("notes/a.md", manual)).toEqual({ kind: "run", by: "rule" });
    expect(judgePath("src/a.ts", { ...manual, mode: "auto" })).toEqual({ kind: "run", by: "auto" });
  });

  test("attack: an absolute path against a relative rule doesn't escape; it asks", () => {
    const policy: ApprovalPolicy = {
      mode: "skip",
      rules: [rule("path", "secrets", "deny")],
      sandboxed: true,
    };
    expect(judgePath("/home/ana/.vanr/work/lia/secrets/k", policy)).toMatchObject({
      kind: "ask",
      why: ["rule"],
    });
    expect(
      judgePath("/srv/repo/app.ts", { ...policy, rules: [rule("path", "/srv/repo", "deny")] }).kind,
    ).toBe("deny");
  });

  test("normalizePath", () => {
    expect(normalizePath("a/./b/../c")).toBe("a/c");
    expect(normalizePath("/a/../../b")).toBe("/b");
    expect(normalizePath("../x")).toBe("../x");
    expect(normalizePath("")).toBe(".");
  });
});

test("cloud screen: the mode decides; a command rule doesn't apply to a click", () => {
  const deny = [{ kind: "command" as const, prefix: "xdotool", action: "deny" as const }];
  expect(judgeScreen({ mode: "auto", rules: deny, sandboxed: true })).toEqual({ kind: "run", by: "auto" });
  expect(judgeScreen({ mode: "skip", rules: [], sandboxed: false })).toEqual({ kind: "run", by: "skip" });
  expect(judgeScreen({ mode: "manual", rules: [], sandboxed: true })).toMatchObject({
    kind: "ask",
    why: ["manual"],
  });
  expect(judgeScreen({ mode: "auto", rules: [], sandboxed: false })).toMatchObject({
    kind: "ask",
    why: ["unsandboxed"],
  });
});

describe("review attacks", () => {
  const skip: ApprovalPolicy = { mode: "skip", rules: [], sandboxed: true };
  const manual = (rules: CommandRule[]): ApprovalPolicy => ({ mode: "manual", rules, sandboxed: true });

  test("Skip asks when the analysis stopped before a delete at the end", () => {
    const many = `${Array.from({ length: 600 }, () => "true").join("; ")}; rm -rf build`;
    expect(judgeCommand(many, skip)).toMatchObject({ kind: "ask", why: ["opaque"] });
    expect(judgeCommand("ls -la", skip).kind).toBe("run");
  });

  test("a deny rule refuses a command whose end the analysis didn't read", () => {
    const deny = { ...skip, rules: [rule("command", "git push", "deny")] };
    const many = `${Array.from({ length: 600 }, () => "true").join("; ")}; git push`;
    expect(judgeCommand(many, deny)).toMatchObject({ kind: "deny", cut: true });
    const deep = `${"$(".repeat(50)}git push${")".repeat(50)}`;
    expect(judgeCommand(deep, deny).kind).toBe("deny");
    expect(judgeCommand("git status", deny).kind).toBe("run");
  });

  test("every find action is read: a later -exec meets a deny rule", () => {
    const deny = manual([rule("command", "git push", "deny")]);
    expect(judgeCommand("find . -name x -exec echo {} \\; -exec git push \\;", deny).kind).toBe("deny");
    expect(analyzeCommand("find . -exec echo {} \\; -exec rm {} +").deletes).toEqual(["rm"]);
  });

  test("an allow rule that names a path allows only that path", () => {
    const policy = manual([rule("command", "/opt/x/tool run", "allow")]);
    expect(judgeCommand("/opt/x/tool run", policy)).toEqual({ kind: "run", by: "rule" });
    expect(judgeCommand("/tmp/tool run", policy).kind).toBe("ask");
    expect(judgeCommand("tool run", policy).kind).toBe("ask");
    // A deny rule with a path still refuses the same name anywhere.
    expect(judgeCommand("/tmp/tool run", manual([rule("command", "/opt/x/tool", "deny")])).kind).toBe("deny");
  });

  test("`command -v` looks a name up without running it; `command rm` runs it", () => {
    expect(analyzeCommand("command -v rm").deletes).toEqual([]);
    expect(analyzeCommand("command -V rm").deletes).toEqual([]);
    expect(analyzeCommand("command rm x").deletes).toEqual(["rm"]);
  });

  test("a name that is a property of every object is just a name", () => {
    expect(() => judgeCommand("constructor x", auto)).not.toThrow();
    expect(judgeCommand("constructor x", auto).kind).toBe("run");
    expect(judgeCommand("python -c 'print(1)'", auto).kind).toBe("ask");
  });
});
