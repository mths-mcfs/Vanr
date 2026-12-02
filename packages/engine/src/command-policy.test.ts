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
const denyPush: CommandRule = { kind: "command", prefix: "git push", action: "deny" };
const DELETERS_IN_FUZZ = [
  "rm -f x",
  "rmdir d",
  "unlink f",
  "git clean -fd",
  "find . -delete",
  "shred f",
  "git reset --hard",
];
const deleterOf = (cmd: string) => DELETERS_IN_FUZZ.find((d) => cmd.includes(d)) as string;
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
    // Quoted text and comments run nothing; the backstop still flags the name, so these ask (the accepted cost).
    const quoted = analyzeCommand("echo 'a; rm -rf /' \"b && rm x\" > out.txt 2>&1");
    expect(quoted.commands).toEqual([["echo", "a; rm -rf /", "b && rm x"]]);
    expect(quoted.deletes).toEqual(["rm (named in the command)"]);
    expect(analyzeCommand("ls # rm -rf everything").deletes).toEqual(["rm (named in the command)"]);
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
    // `prefix`: a command wrapper, valid only before a simple command; `compound`: the result isn't one.
    const wraps: { f: (c: string) => string; prefix?: true; compound?: true }[] = [
      { f: (c: string) => `sudo ${c}`, prefix: true },
      { f: (c: string) => `env A=1 ${c}`, prefix: true },
      { f: (c: string) => `nice -n 3 ${c}`, prefix: true },
      { f: (c: string) => `timeout 9 ${c}`, prefix: true },
      { f: (c: string) => `bash -c '${c}'` },
      { f: (c: string) => `sh -c "${c}"` },
      { f: (c: string) => `(${c})`, compound: true },
      { f: (c: string) => `{ ${c}; }`, compound: true },
      { f: (c: string) => `echo a && ${c}`, compound: true },
      { f: (c: string) => `ls | ${c}`, compound: true },
      { f: (c: string) => `true; ${c}`, compound: true },
      { f: (c: string) => `X=$(${c})`, compound: true },
      { f: (c: string) => `nohup ${c} &`, prefix: true, compound: true },
      { f: (c: string) => `if true; then ${c}; fi`, compound: true },
      // Shell options before the script, and a script from the shell's input.
      { f: (c: string) => `sh -c -- '${c}'` },
      { f: (c: string) => `bash -c -e '${c}'` },
      { f: (c: string) => `bash -c -o errexit '${c}'` },
      { f: (c: string) => `bash -ec '${c}'` },
      { f: (c: string) => `bash <<< '${c}'` },
      // Wrapper options that take a value, written every way.
      { f: (c: string) => `sudo --user root ${c}`, prefix: true },
      { f: (c: string) => `sudo -Hu root ${c}`, prefix: true },
      { f: (c: string) => `sudo -T 5 ${c}`, prefix: true },
      { f: (c: string) => `sudo --user=root -- ${c}`, prefix: true },
      { f: (c: string) => `xargs --delimiter , ${c}`, prefix: true },
      { f: (c: string) => `xargs -tn 1 ${c}`, prefix: true },
      { f: (c: string) => `env -i -u HOME ${c}`, prefix: true },
      { f: (c: string) => `timeout -s KILL 5 ${c}`, prefix: true },
      { f: (c: string) => `stdbuf -oL ${c}`, prefix: true },
      { f: (c: string) => `setsid -w ${c}`, prefix: true },
      { f: (c: string) => `script -qc '${c}' /dev/null` },
      { f: (c: string) => `su -c '${c}' root` },
      { f: (c: string) => `chroot / ${c}`, prefix: true },
    ];
    let seed = 42;
    // The high bits: an LCG's low bits repeat in a short cycle and would leave most wraps undrawn.
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return Math.floor(seed / 2 ** 16) % n;
    };
    const drawn = new Set<number>();
    for (let k = 0; k < 2000; k++) {
      let cmd = deleters[rnd(deleters.length)] as string;
      let quoted = false;
      let simpleCmd = true;
      for (let d = rnd(4); d > 0; d--) {
        const pick = rnd(wraps.length);
        const w = wraps[pick] as (typeof wraps)[number];
        if (w.prefix && !simpleCmd) continue;
        // Quotes don't nest: a wrap that adds quotes goes around a command without any.
        const quotes = /['"]/.test(w.f(""));
        if (quotes && quoted) continue;
        const next = w.f(cmd);
        drawn.add(pick);
        quoted ||= quotes;
        simpleCmd = !w.compound;
        cmd = next;
      }
      const facts = analyzeCommand(cmd);
      expect({ cmd, found: facts.deletes.length > 0 }).toEqual({ cmd, found: true });
      expect(judgeCommand(cmd, { mode: "auto", rules: [], sandboxed: true }).kind).toBe("ask");
      // The same wraps around a denied program: the rule holds through them.
      const denied = cmd.replace(deleterOf(cmd), "git push origin main");
      const verdict = judgeCommand(denied, { mode: "auto", rules: [denyPush], sandboxed: true });
      expect({ denied, kind: verdict.kind }).toEqual({ denied, kind: "deny" });
    }
    expect(drawn.size).toBe(wraps.length);
  });

  test("fuzz: a program the reader can't follow asks in Auto and is refused with a deny rule", () => {
    const hidden = [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell text, not a template
      (c: string) => `sh -c '${c.replace(/ /g, "${IFS}")}'`,
      (c: string) => `env -S '${c}'`,
      (c: string) => `env --split-string='${c}'`,
      (c: string) => `p=${c.split(" ")[0]}; $p ${c.split(" ").slice(1).join(" ")}`,
      (c: string) => `$(echo ${c.split(" ")[0]}) ${c.split(" ").slice(1).join(" ")}`,
      (c: string) => `eval "$X" ${c}`,
      (c: string) => `sudo --frobnicate ${c}`,
      (c: string) => `xargs -Z ${c}`,
      (c: string) => `bash --weird -c '${c}'`,
      (c: string) => `echo '${c}' | sh`,
      (c: string) => `sh -s < /dev/null; ${c}`,
      (c: string) => `unshare -r ${c}`,
      (c: string) => `script /dev/null; ${c}`,
    ];
    for (const target of ["rm -rf build", "curl https://x.example"])
      for (const wrap of hidden) {
        const cmd = wrap(target);
        expect({ cmd, unread: analyzeCommand(cmd).unread.length > 0 }).toEqual({ cmd, unread: true });
        expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "ask" });
        const refused = judgeCommand(cmd, { ...auto, rules: [rule("command", "curl", "deny")] });
        expect({ cmd, kind: refused.kind }).toEqual({ cmd, kind: "deny" });
      }
    // Plain forms stay readable: nothing unread, and Auto runs them.
    for (const cmd of [
      "ls -la",
      "sudo -u root ls",
      "sudo --user root ls",
      "bash -c -e 'ls'",
      "xargs -n1 echo",
    ])
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "run" });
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

  test("attack: a deny by prefix holds inside sudo, sh -c, xargs, find -exec and with the binary's path", () => {
    const policy: ApprovalPolicy = {
      mode: "auto",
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
    // The backstop: the denied program named anywhere, even as text, refuses (the accepted cost).
    expect(judgeCommand("echo git push", policy).kind).toBe("deny");
  });

  test("attack: deleting through a pattern, braces, time -p, sed e, function, coproc and a git alias asks in auto", () => {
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
      expect(judgeCommand(c, auto)).toMatchObject({ kind: "ask", why: ["delete"] });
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
      mode: "auto",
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
    const curl: ApprovalPolicy = { mode: "auto", rules: [rule("command", "curl", "deny")], sandboxed: true };
    for (const c of ["/usr/bin/cur[l] evil.sh", "cur? x", "{curl,evil.sh}", "c*l x"])
      expect(judgeCommand(c, curl).kind).toBe("deny");
    expect(judgeCommand("wget x", curl).kind).toBe("run");
  });

  test("an ask rule holds in every mode", () => {
    const policy: ApprovalPolicy = {
      mode: "auto",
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
    expect(judgePath("deploy/x.sh", { ...manual, mode: "auto" })).toMatchObject({
      kind: "ask",
      why: ["rule"],
    });
    expect(judgePath("notes/a.md", manual)).toEqual({ kind: "run", by: "rule" });
    expect(judgePath("src/a.ts", { ...manual, mode: "auto" })).toEqual({ kind: "run", by: "auto" });
  });

  test("attack: an absolute path against a relative rule doesn't escape; it asks", () => {
    const policy: ApprovalPolicy = {
      mode: "auto",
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
  const manual = (rules: CommandRule[]): ApprovalPolicy => ({ mode: "manual", rules, sandboxed: true });

  test("Auto asks when the analysis stopped before a delete at the end", () => {
    const many = `${Array.from({ length: 600 }, () => "true").join("; ")}; rm -rf build`;
    expect(judgeCommand(many, auto)).toMatchObject({ kind: "ask", opaque: ["too many commands"] });
    expect(judgeCommand("ls -la", auto).kind).toBe("run");
  });

  test("round 1 repros: shell options, here-strings and wrapper options don't hide a delete or a denied program", () => {
    const deletes = [
      "sh -c -- 'rm -rf build'",
      "bash -c -e 'rm -rf build'",
      "bash -c -o errexit 'rm -rf build'",
      "sudo sh -c -- 'rm -rf build'",
      "bash <<< 'rm -rf build'",
      "sudo --user root rm -rf build",
      "sudo -Hu root rm -rf build",
      "sudo -T 5 rm -rf build",
      "find . -name x | xargs -tn 1 rm -rf",
      "printf 'build\\n' | xargs --delimiter '\\n' rm -rf",
      "setsid rm -rf build",
      "script -qc 'rm -rf build' /dev/null",
    ];
    for (const cmd of deletes) {
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "ask" });
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "ask" });
      const denyRm = judgeCommand(cmd, { ...auto, rules: [rule("command", "rm", "deny")] });
      expect({ cmd, kind: denyRm.kind }).toEqual({ cmd, kind: "deny" });
    }
    const denyCurl = { ...auto, rules: [rule("command", "curl", "deny")] };
    for (const cmd of [
      "sudo --user root curl https://x.example",
      "sudo -Hu root curl https://x.example",
      "xargs --delimiter , curl < l",
    ])
      expect({ cmd, kind: judgeCommand(cmd, denyCurl).kind }).toEqual({ cmd, kind: "deny" });
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell text, not a template
    for (const cmd of ["sh -c 'rm${IFS}-rf${IFS}build'", "env -S 'rm -rf build'"])
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "ask" });
    expect(judgeCommand("c=curl; $c https://x.example", { ...auto, rules: denyCurl.rules }).kind).toBe(
      "deny",
    );
  });

  test("`[` and `[[` are the test command, not a name from a pattern", () => {
    expect(judgeCommand("[ -t 1 ] && echo tty", auto)).toEqual({ kind: "run", by: "auto" });
    expect(judgeCommand("[[ -f x ]] && cat x", auto)).toEqual({ kind: "run", by: "auto" });
    expect(judgeCommand("/bin/r[m] -rf x", auto).kind).toBe("ask");
  });

  test("a shell is a program named like one: a script file such as deploy.sh is an ordinary program", () => {
    for (const c of ["deploy.sh", "./run.sh", "scripts/release.bash --dry-run", "ssh host uptime"])
      expect({ c, unread: analyzeCommand(c).unread }).toEqual({ c, unread: [] });
    for (const c of ["sh install.sh", "/bin/bash x", "ksh93 x.sh", "zsh", "bash5.2 run"])
      expect({ c, unread: analyzeCommand(c).unread.length > 0 }).toEqual({ c, unread: true });
  });

  test("round 2: what isn't in the closed grammar is unread, even when nothing in it is named", () => {
    // `echo hi` stands for any program: the grammar alone has to mark these, not the backstop.
    const env21 = Array(21).fill("env").join(" ");
    const forms = [
      "trap 'echo hi' EXIT",
      "sh -c \"trap 'echo hi' EXIT\"",
      "alias r=echo\nr hi",
      "sh -c 'alias r=echo\nr hi'",
      "echo 'echo hi' | sh /dev/stdin",
      "echo 'echo hi' | sh /dev/fd/0",
      "printf 'echo hi' | . /dev/stdin",
      "bash <(echo echo hi)",
      "source <(echo echo hi)",
      "source .venv/bin/activate",
      "hash -p /bin/echo ls; ls hi",
      "PS4='$(echo hi)' bash -xc true",
      "export PROMPT_COMMAND='echo hi'",
      "env BASH_ENV=/tmp/x bash -c true",
      "IFS=,; echo hi",
      "echo hi | sudo -s",
      'rbash -c "$X"',
      "bash install.sh",
      "/usr/local/bin/bash5.2 run.sh",
      `${env21} echo hi`,
      "f() { echo hi; }; f",
      "function f { echo hi; }; f",
      "exec echo hi",
      "builtin echo hi",
      "eval 'echo hi'",
      "enable -f ./x.so x",
      "diff <(sort a) <(sort b)",
    ];
    for (const cmd of forms) {
      expect({ cmd, unread: analyzeCommand(cmd).unread.length > 0 }).toEqual({ cmd, unread: true });
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "ask" });
      const refused = judgeCommand(cmd, { ...auto, rules: [rule("command", "curl", "deny")] });
      expect({ cmd, kind: refused.kind }).toEqual({ cmd, kind: "deny" });
    }
    // The shell's literal `-c` text is read, and so is `rbash -c`.
    expect(analyzeCommand("rbash -c 'rm -rf build'").deletes).toEqual(["rm"]);
    expect(judgeCommand("bash -c 'git status'", auto)).toEqual({ kind: "run", by: "auto" });
  });

  test("the backstop: a deleting or denied program named anywhere never runs, whatever wraps it", () => {
    for (const cmd of ["setpriv rm -rf build", "chpst -u x rm -rf build", "frobnicate --then rm -rf build"]) {
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "ask" });
      const deny = judgeCommand(cmd, { ...auto, rules: [rule("command", "rm", "deny")] });
      expect({ cmd, kind: deny.kind }).toEqual({ cmd, kind: "deny" });
    }
    expect(judgeCommand("frobnicate 'r''m' -rf build", auto).kind).toBe("ask");
    expect(
      judgeCommand("frobnicate x \\curl https://x.example", {
        ...auto,
        rules: [rule("command", "curl", "deny")],
      }).kind,
    ).toBe("deny");
  });

  test("git options that take the next word don't hide the subcommand from a delete or a deny rule", () => {
    const denyClean = { ...auto, rules: [rule("command", "git clean", "deny")] };
    for (const cmd of [
      "git --attr-source HEAD clean -fdx",
      "git --attr-source=HEAD clean -fdx",
      "git --config-env core.x=HOME clean -fdx",
      "git --config-env=core.x=HOME clean -fdx",
    ]) {
      const v = judgeCommand(cmd, auto);
      expect({ cmd, why: v.kind === "ask" ? v.why : v.kind }).toEqual({ cmd, why: ["delete"] });
      expect({ cmd, kind: judgeCommand(cmd, denyClean).kind }).toEqual({ cmd, kind: "deny" });
    }
    for (const cmd of [
      "git --attr-source HEAD reset --hard",
      "git --config-env core.x=HOME push --force origin main",
    ])
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "ask" });
  });

  test("round 5: a compound command whose words name no delete runs", () => {
    for (const cmd of [
      'git checkout -b feat/x && git add . && git commit -m "wip"',
      "git checkout main && ./scripts/test.sh",
      "git checkout feature && npm test -- --run",
      "git checkout main && cd ../other",
      "git checkout -b feat && bun test ./src",
      "git push -u origin feat && docker compose up -d",
      "git push origin HEAD && tail -f logs/app.log",
      "git tag v1.2.0 && docker run -d -p 8080:80 app",
      "git branch --show-current && ls -ld build",
      "mv build.tmp build 2>/dev/null",
      "mv dist/new dist/current && curl -s localhost:3000/health > /dev/null",
      "mv a.txt b.txt; echo ok >/dev/null",
      'kubectl get pods -o wide | grep -v Terminating && echo "nothing to delete"',
      'terraform plan -out plan.tfplan && echo "no destroy expected"',
      'helm list -A && echo "uninstall later"',
      "find . -name '*.ts' | xargs grep -n -- '-delete'",
    ]) {
      expect({ cmd, deletes: analyzeCommand(cmd).deletes }).toEqual({ cmd, deletes: [] });
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "run" });
    }
  });

  test("the round 4 common commands and the round 3 forms keep the round 3 reader's verdicts", () => {
    const denyRm = { ...auto, rules: [rule("command", "rm", "deny")] };
    for (const snapshot of [COMMON_ROUND_4, FORMS_ROUND_3])
      for (const [want, cmds] of Object.entries(snapshot))
        for (const cmd of cmds) {
          const got = `${judgeCommand(cmd, auto).kind}/${judgeCommand(cmd, denyRm).kind}`;
          expect({ cmd, got }).toEqual({ cmd, got: want });
        }
  });

  test("fuzz property: a command naming a denied program as a word is never let through", () => {
    const programs = ["rm", "curl", "wget", "scp"];
    const pieces = [
      (p: string) => `${p} -x y`,
      (p: string) => `echo '${p}'`,
      (p: string) => `setpriv ${p} a`,
      (p: string) => `trap '${p} a' EXIT`,
      (p: string) => `alias q=${p}\nq`,
      (p: string) => `printf '${p} a' | sh /dev/stdin`,
      (p: string) => `bash <(echo ${p})`,
      (p: string) => `X=$(${p} a)`,
      (p: string) => `"${p}" a`,
      (p: string) => `/usr/bin/${p} a`,
      (p: string) => `f() { ${p}; }; f`,
      (p: string) => `unknownwrap --opt ${p}`,
    ];
    const fillers = ["ls", "git status", "npm test", "echo ok", "cd src", "make"];
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return Math.floor(seed / 2 ** 16) % n;
    };
    const seps = ["; ", " && ", " | ", "\n"];
    for (let k = 0; k < 3000; k++) {
      const p = programs[rnd(programs.length)] as string;
      const parts = [fillers[rnd(fillers.length)] as string];
      parts.splice(rnd(2), 0, (pieces[rnd(pieces.length)] as (p: string) => string)(p));
      const cmd = parts.join(seps[rnd(seps.length)] as string);
      for (const mode of ["auto", "manual"] as const) {
        const v = judgeCommand(cmd, { mode, sandboxed: true, rules: [rule("command", p, "deny")] });
        expect({ cmd, mode, kind: v.kind }).toEqual({ cmd, mode, kind: "deny" });
      }
    }
  });

  test("a deny rule refuses a command whose end the analysis didn't read", () => {
    const deny = { ...auto, rules: [rule("command", "git push", "deny")] };
    const many = `${Array.from({ length: 600 }, () => "true").join("; ")}; git push`;
    expect(judgeCommand(many, deny).kind).toBe("deny");
    // Without the denied name, the cut alone refuses under a deny rule.
    const cut = `${Array.from({ length: 600 }, () => "true").join("; ")}; ls`;
    expect(judgeCommand(cut, deny)).toMatchObject({ kind: "deny", unread: ["too many commands"] });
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
    expect(analyzeCommand("command -v rm").commands).toEqual([]);
    expect(analyzeCommand("command -V ls").deletes).toEqual([]);
    expect(analyzeCommand("command rm x").deletes).toEqual(["rm"]);
  });

  test("a name that is a property of every object is just a name", () => {
    expect(() => judgeCommand("constructor x", auto)).not.toThrow();
    expect(judgeCommand("constructor x", auto).kind).toBe("run");
    expect(judgeCommand("python -c 'print(1)'", auto).kind).toBe("ask");
  });

  test("round 10: a rule written with git's global options matches; allow keeps its folder", () => {
    const kindWith = (r: CommandRule, cmd: string, mode: "auto" | "manual" = "auto") =>
      judgeCommand(cmd, { mode, rules: [r], sandboxed: true });
    for (const [prefix, cmd] of [
      ["git -C /srv/prod push", "git -C /srv/prod push origin main"],
      ["git -C /srv/prod push", "sh -c 'git -C /srv/prod push origin main'"],
      ["git -C /srv/prod push", "git push origin main"],
      ["git -C /srv/prod", "git -C /srv/prod push origin main"],
      ["git --git-dir /srv/prod/.git push", "git --git-dir /srv/prod/.git push origin main"],
      ["git -c push.default=current push", "git -c push.default=current push origin HEAD:main"],
      ["git --no-pager log", "git --no-pager log"],
      ["git -C docs status", "git -C docs status"],
    ]) {
      const deny = kindWith(rule("command", prefix as string, "deny"), cmd as string);
      expect({ prefix, cmd, got: deny.kind }).toEqual({ prefix, cmd, got: "deny" });
      const ask = kindWith(rule("command", prefix as string, "ask"), cmd as string);
      expect({ prefix, cmd, got: ask.kind === "ask" ? ask.why : ask.kind }).toEqual({
        prefix,
        cmd,
        got: ["rule"],
      });
    }
    const allowDocs = rule("command", "git -C docs status", "allow");
    expect(kindWith(allowDocs, "git -C docs status", "manual").kind).toBe("run");
    expect(kindWith(allowDocs, "git -C other status", "manual").kind).toBe("ask");
    expect(kindWith(allowDocs, "git status", "manual").kind).toBe("ask");
  });

  test("round 10: a git subcommand from a variable or an alias is unread: it asks, and a deny rule refuses", () => {
    const denyPushClean = { ...auto, rules: [denyPush, rule("command", "git clean", "deny")] };
    for (const cmd of [
      "SUB=clean; git $SUB -fdx",
      "git $SUB origin main",
      'git "$SUB" origin main',
      "git -C . $SUB origin main",
      "git `echo push` origin main",
      "git -c alias.nuke=clean nuke -fdx",
      "git -c alias.nuke='clean -fdx' nuke",
      "git -c alias.NUKE=clean nuke -fdx",
      "X='clean -fdx' git --config-env alias.n=X n",
      "X='clean -fdx' git --config-env=alias.n=X n",
    ]) {
      const v = judgeCommand(cmd, auto);
      expect({ cmd, kind: v.kind, unread: v.kind === "ask" && v.opaque.length > 0 }).toEqual({
        cmd,
        kind: "ask",
        unread: true,
      });
      expect({
        cmd,
        kind: judgeCommand(cmd, { ...auto, mode: "manual", rules: [rule("command", "git", "allow")] }).kind,
      }).toEqual({ cmd, kind: "ask" });
      expect({ cmd, kind: judgeCommand(cmd, denyPushClean).kind }).toEqual({ cmd, kind: "deny" });
    }
    // A literal subcommand, and an alias that isn't the subcommand, read as before.
    for (const cmd of ["git status", "git -c alias.st=status log", "git -c color.ui=never log"])
      expect({ cmd, kind: judgeCommand(cmd, denyPushClean).kind }).toEqual({ cmd, kind: "run" });
  });

  test("round 10: a git config key from a variable is unread: it asks, and a deny rule refuses", () => {
    const denyClean = { ...auto, rules: [rule("command", "git clean", "deny")] };
    for (const cmd of [
      'CFG=alias.n=clean; git -c "$CFG" n -fdx',
      'git --config-env "$CFG" n -fdx',
      "git --config-env=$CFG n -fdx",
      'git -c "$(echo alias.n=clean)" n -fdx',
    ]) {
      const v = judgeCommand(cmd, auto);
      expect({ cmd, kind: v.kind, unread: v.kind === "ask" && v.opaque.length > 0 }).toEqual({
        cmd,
        kind: "ask",
        unread: true,
      });
      expect({ cmd, kind: judgeCommand(cmd, denyClean).kind }).toEqual({ cmd, kind: "deny" });
    }
    // A literal key with a literal value reads as before. With a value from a variable, the quotes are gone by
    // now, so it reads as `-c k=$V`, which can add a word: it asks (round 12, as `git -C "$DIR"`).
    expect(judgeCommand("git -c color.ui=never log", denyClean).kind).toBe("run");
    expect(judgeCommand('git -c "color.ui=$C" log', auto).kind).toBe("ask");
  });

  test("round 11: git autocorrect and a subcommand from a pattern are unread: they ask, and a deny rule refuses", () => {
    const denyClean = { ...auto, rules: [rule("command", "git clean", "deny")] };
    const allowGit = { ...auto, mode: "manual" as const, rules: [rule("command", "git", "allow")] };
    for (const cmd of [
      "git -c help.autocorrect=immediate cleab -fdx",
      "git -c help.autocorrect=5 cleab -fdx",
      "H=immediate git --config-env help.autocorrect=H cleab -fdx",
      "git -c alias.nuke=clean -c help.autocorrect=immediate nkue -fdx",
      "git -c help.autocorrect=immediate psuh origin main",
      "touch clean; git [c]lean -fdx",
      "git cl?an -fdx",
      "touch push; git pu[s]h origin main",
      "bash -c 'git {clean,-fdx}'",
    ]) {
      const v = judgeCommand(cmd, auto);
      expect({ cmd, kind: v.kind, unread: v.kind === "ask" && v.opaque.length > 0 }).toEqual({
        cmd,
        kind: "ask",
        unread: true,
      });
      expect({ cmd, kind: judgeCommand(cmd, allowGit).kind }).toEqual({ cmd, kind: "ask" });
      expect({ cmd, kind: judgeCommand(cmd, { ...auto, rules: [denyPush] }).kind }).toEqual({
        cmd,
        kind: "deny",
      });
      expect({ cmd, kind: judgeCommand(cmd, denyClean).kind }).toEqual({ cmd, kind: "deny" });
    }
    for (const cmd of ["git status", "git add *.ts", "git log -- '*.ts'", "git diff HEAD~1 -- 'src/*'"])
      expect({ cmd, kind: judgeCommand(cmd, denyClean).kind }).toEqual({ cmd, kind: "run" });
  });

  test("round 11: an alias hides the subcommand only when its name is the subcommand used", () => {
    for (const cmd of [
      "git --config-env=alias.st=VAR status --short",
      "git --config-env alias.st=VAR status --short",
      "git -c alias.nuke=clean status",
    ]) {
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "run" });
      expect({ cmd, kind: judgeCommand(cmd, { ...auto, rules: [denyPush] }).kind }).toEqual({
        cmd,
        kind: "run",
      });
    }
    expect(judgeCommand("X='clean -fdx' git --config-env alias.n=X n", auto)).toMatchObject({ kind: "ask" });
  });

  test("round 12: a git option from a pattern or a variable is unread: it asks, and a deny rule refuses", () => {
    const denyClean = { ...auto, rules: [rule("command", "git clean", "deny")] };
    const allowGit = { ...auto, mode: "manual" as const, rules: [rule("command", "git", "allow")] };
    for (const cmd of [
      "git -[C] . clean -fdx",
      "O=C; git -$O . clean -fdx",
      'O=C; git -"$O" . clean -fdx',
      "O=c; git -$O alias.n=clean n -fdx",
      'X=". clean"; git -C $X -fdx',
      "git -C * -fdx",
      "O=C; git -${O} . push origin main",
      "O=C; sudo git -$O . clean -fdx",
      "touch ./-C; sh -c 'git -[C] . clean -fdx'",
    ]) {
      const v = judgeCommand(cmd, auto);
      expect({ cmd, kind: v.kind, unread: v.kind === "ask" && v.opaque.length > 0 }).toEqual({
        cmd,
        kind: "ask",
        unread: true,
      });
      expect({ cmd, kind: judgeCommand(cmd, allowGit).kind }).toEqual({ cmd, kind: "ask" });
      expect({ cmd, kind: judgeCommand(cmd, { ...auto, rules: [denyPush] }).kind }).toEqual({
        cmd,
        kind: "deny",
      });
      expect({ cmd, kind: judgeCommand(cmd, denyClean).kind }).toEqual({ cmd, kind: "deny" });
    }
    for (const cmd of ["git -C src status", "git -c color.ui=never log"])
      expect({ cmd, kind: judgeCommand(cmd, denyClean).kind }).toEqual({ cmd, kind: "run" });
  });

  test("round 13: a variable in a git config value can add the subcommand: it asks, and a deny rule refuses", () => {
    const denyClean = { ...auto, rules: [rule("command", "git clean", "deny")] };
    const allowGit = { ...auto, mode: "manual" as const, rules: [rule("command", "git", "allow")] };
    for (const cmd of [
      'V="y clean"; git -c core.x=$V -fdx',
      'V="y clean"; git -c core.x=${V} -fdx',
      "git -c core.x=$(echo y clean) -fdx",
      "git --config-env core.x=$V -fdx",
      'V="y push"; git -c core.x=$V origin HEAD:main',
    ]) {
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "ask" });
      expect({ cmd, kind: judgeCommand(cmd, allowGit).kind }).toEqual({ cmd, kind: "ask" });
      const deny = cmd.includes("push") ? { ...auto, rules: [denyPush] } : denyClean;
      expect({ cmd, kind: judgeCommand(cmd, deny).kind }).toEqual({ cmd, kind: "deny" });
    }
  });

  test("round 13: only an active shell pattern in a git option is unread; a quoted or plain bracket or brace isn't", () => {
    const pushDenied = { ...auto, rules: [denyPush] };
    for (const cmd of [
      "git -C 'source [archive]' status --short",
      "git --attr-source='HEAD@{0}' check-attr text -- package.json",
      "git --attr-source='HEAD^{tree}' check-attr text -- package.json",
      "git --attr-source=HEAD@{0} check-attr text -- package.json",
      "git --attr-source=HEAD^{tree} check-attr text -- package.json",
      "git -C src\\[x] status",
      "git -c 'core.x=a[b]' status",
      "git -c core.x=a* status",
      "git -C {a\\,clean} status",
      "git --attr-source=HEAD@{0}..HEAD log -1",
      "git --attr-source=HEAD@{1}..HEAD@{0} status",
    ]) {
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "run" });
      expect({ cmd, kind: judgeCommand(cmd, pushDenied).kind }).toEqual({ cmd, kind: "run" });
    }
    for (const cmd of [
      "git -[C] . clean -fdx",
      "git -C * -fdx",
      "git -{C,c} . clean -fdx",
      "git -c c[o]re.x=y status",
      "git -C {.,x} status",
      "git -C {a..c} status",
      // An escaped or quoted `}` or space doesn't end the brace: bash still expands these.
      "git -C {src\\}/..,clean} -fdx",
      'git -C {"x y",clean} -fdx',
      'git -C {"a\\" b",clean} -fdx',
      "git -C {{a},clean} -fdx",
      "bash -c 'git --namespace {x\u00a0y,clean} -fdx'",
      "git -C {x\fy,clean} -fdx",
    ]) {
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "ask" });
      expect({ cmd, kind: judgeCommand(cmd, pushDenied).kind }).toEqual({ cmd, kind: "deny" });
    }
  });

  test("round 14: bash skips a `}` before the first comma, so the brace still expands: it asks, and deny refuses", () => {
    const denyClean = { ...auto, rules: [rule("command", "git clean", "deny")] };
    const pushDenied = { ...auto, rules: [denyPush] };
    const allowGit = { ...auto, mode: "manual" as const, rules: [rule("command", "git", "allow")] };
    for (const cmd of [
      "git -c {x.y=1},clean} -fdx",
      "git -c {x.y=1},push} origin HEAD:main",
      "sh -c 'git -c {x.y=1},clean} -fdx'",
      "sudo git -c {x.y=1},clean} -fdx",
      "xargs git -c {x.y=1},clean} -fdx",
    ]) {
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "ask" });
      expect({ cmd, kind: judgeCommand(cmd, allowGit).kind }).toEqual({ cmd, kind: "ask" });
      expect({ cmd, kind: judgeCommand(cmd, denyClean).kind }).toEqual({ cmd, kind: "deny" });
      expect({ cmd, kind: judgeCommand(cmd, pushDenied).kind }).toEqual({ cmd, kind: "deny" });
    }
  });

  test("round 14: an unmatched `[` or `{` in a git path is plain text", () => {
    const pushDenied = { ...auto, rules: [denyPush] };
    for (const cmd of [
      "git -C source[draft status --short",
      "git -C source{draft,old status --short",
      "git --attr-source=HEAD@{0}..HEAD log -1",
      "git --attr-source=HEAD@{1}..HEAD@{0} status",
    ]) {
      expect({ cmd, kind: judgeCommand(cmd, auto).kind }).toEqual({ cmd, kind: "run" });
      expect({ cmd, kind: judgeCommand(cmd, pushDenied).kind }).toEqual({ cmd, kind: "run" });
    }
  });

  test("round 14: a word full of `{` or `[` is read in bounded time", () => {
    for (const opener of ["a{", "a["]) {
      const start = performance.now();
      expect(judgeCommand(`git -C ${opener.repeat(9996)}`, auto).kind).toBe("ask");
      expect(performance.now() - start).toBeLessThan(200);
    }
  });

  test("round 10: --shallow-file takes the next word, so it doesn't hide git clean", () => {
    const denyClean = { ...auto, rules: [rule("command", "git clean", "deny")] };
    for (const cmd of ["git --shallow-file x clean -fdx", "git -C . --shallow-file x clean -fdx"]) {
      const v = judgeCommand(cmd, auto);
      expect({ cmd, why: v.kind === "ask" ? v.why : v.kind }).toEqual({ cmd, why: ["delete"] });
      expect({ cmd, kind: judgeCommand(cmd, denyClean).kind }).toEqual({ cmd, kind: "deny" });
    }
  });
});

// Verdicts of the round 3 reader in sandboxed Auto / Auto with `deny rm`.
const COMMON_ROUND_4: Record<string, string[]> = {
  "run/run": [
    "npm test",
    "bun test",
    "pytest -q",
    "cargo build --release",
    "go test ./...",
    "git status",
    "git diff --stat",
    "git log --oneline -5",
    'git commit -m "fix: x"',
    "git push origin HEAD",
    "git fetch --all --prune",
    "git rebase origin/main",
    "GIT_EDITOR=true git rebase --continue",
    "PAGER=cat git log -3",
    "git --no-pager log -3",
    "git -c color.ui=always log -3",
    "git -c user.name=bot -c user.email=b@x commit -m x",
    'GIT_SSH_COMMAND="ssh -i ~/.ssh/deploy -o StrictHostKeyChecking=no" git clone git@github.com:o/r.git',
    "EDITOR=nano crontab -e",
    "ls -la",
    "cat package.json",
    "grep -rn TODO src",
    'rg -n "foo" src',
    "sed -i 's/a/b/' file.txt",
    "awk '{print $1}' file.txt",
    "awk -F, '{s+=$3} END {print s}' data.csv",
    "jq '.dependencies' package.json",
    "curl -s https://api.example.com/x | jq .",
    "python3 -m pytest tests",
    'echo "${HOME}"',
    "echo ${VAR:-default}",
    'echo "${PWD##*/}"',
    'echo "${arr[@]}"',
    "echo ${#arr[@]}",
    'echo "${GITHUB_SHA:0:7}"',
    'echo "${@:2}"',
    'echo "${s: -3}"',
    'export PATH="$HOME/.local/bin:$PATH"',
    "NODE_ENV=production npm run build",
    "timeout 30 npm test",
    "for ((i=0;i<3;i++)); do echo $i; done",
    'while read -r l; do echo "$l"; done < list.txt',
    "[ -f .env ] && echo yes",
    "[[ -f .env ]] && echo yes",
    "test -f .env && echo yes",
    "if [[ $x == y ]]; then echo ok; fi",
    "[ $? -ne 0 ] && exit 1",
    "[[ $? -ne 0 ]] && exit 1",
    "[[ $# -eq 0 ]] && echo none",
    '[ "$#" -eq 0 ] && echo none',
    "[[ ${#arr[@]} -gt 0 ]] && echo some",
    "count=0; (( count++ )); echo $count",
    "find . -name '*.log' -mtime +7",
    "find . -name '*.ts' | xargs grep -l foo",
    "find . -name '*.png' | xargs -I{} cp {} out/",
    "ls *.txt | xargs -n1 wc -l",
    "cat urls.txt | xargs -P4 -n1 curl -sO",
    "cat files | xargs -I % sh -c 'echo %; wc -l %'",
    "docker exec app sh -c 'ls /srv'",
    "docker run --rm alpine sh -c 'echo $HOME'",
    "kubectl exec -it pod -- bash -c 'env | sort'",
    "docker compose up -d",
    "ssh deploy@host 'systemctl status app'",
    "tar -czf backup.tgz src",
    "tar -xzf archive.tgz -C out",
    "tar --use-compress-program=zstd -cf a.tar.zst dir",
    "tar -I zstd -cf a.tar.zst dir",
    "sudo apt-get install -y jq",
    "printf '%s\\n' a b c",
    "printf -v now '%(%F)T' -1",
    'read -r -p "name? " name',
    "declare -a list=(a b c)",
    "local -i n=0",
    "let n++",
    "uv run pytest",
    "uv pip install -r requirements.txt",
    "setarch x86_64 ./build.sh",
    "npx prettier --write .",
    "pnpm exec vitest run",
    "bundle exec rspec",
    "poetry run pytest",
    "less README.md",
    "man ls",
    "watch -n 5 kubectl get pods",
    "nohup ./server &",
    "env | grep PATH",
    "echo $PATH | tr ':' '\\n'",
  ],
  "ask/ask": [
    "git -c core.editor=true rebase --continue",
    'git -c core.sshCommand="ssh -i ~/.ssh/k" fetch',
    "git -c core.hooksPath=/dev/null commit -m wip",
    "git -c credential.helper= fetch",
    "node -e 'console.log(process.version)'",
    'cd "$(dirname "${BASH_SOURCE[0]}")" && pwd',
    "for i in $(seq 1 3); do echo $i; done",
    "echo $((1+2))",
    "make -j$(nproc)",
    "python3 -c 'print(1)'",
  ],
  "ask/deny": [
    "for i in 1 2 3; do echo $((i*2)); done",
    "make -j$(( $(nproc) + 1 ))",
    "source .venv/bin/activate && pytest",
    ". ~/.nvm/nvm.sh && nvm use 20",
    "bash scripts/setup.sh",
    "sh ./configure --prefix=/usr",
    "bash -x scripts/ci.sh",
    "sudo -k",
    "sudo -v",
    "sudo -l",
    "sudo -s",
    "mosh host",
    "diff <(sort a.txt) <(sort b.txt)",
  ],
};
const FORMS_ROUND_3: Record<string, string[]> = {
  "run/run": [
    "y=r; x='a[$(${y}m -rf build)]'; [[ x -eq 0 ]]",
    "y=r; x='a[$(${y}m -rf build)]'; (( x ))",
    "y=r; x='a[$(${y}m -rf build)]'; let x",
    "y=r; x='a[$(${y}m -rf build)]'; echo ${!x}",
    "y=r; x='$(${y}m -rf build)'; echo ${x@P}",
    "y=r; printf -v 'a[$(${y}m -rf build)]' 1",
    "y=r; declare -i n; n='a[$(${y}m -rf build)]'",
    "y=r; x='a[$(${y}m -rf build)]'; : ${a[x]}",
    "y=r; printf -v PS4 %s%s '$' '(${y}m -rf build)'; set -x; :",
    "p='$'; y=r; x=\"a[${p}(${y}m -rf build)]\"; (( x ))",
    "bash -c \"y=r; x='a[\\$(\\${y}m -rf build)]'; [[ x -eq 0 ]]\"",
    "sudo bash -c \"y=r; x='a[\\$(\\${y}m -rf build)]'; let x\"",
    "y=r; setarch x86_64 ${y}m -rf build",
    "y=r; linux64 ${y}m -rf build",
    "echo r${u}m -rf build | xargs nice",
    "sh -c 'echo r${u}m -rf build | xargs nice'",
    "echo r${u}m -rf build | xargs env",
    "echo r${u}m -rf build | xargs timeout 5",
    "echo r${u}m -rf build | xargs stdbuf -o0",
    "echo r${u}m -rf build | xargs nohup",
    "echo 'r${u}m -rf build' | xargs -I % sh -c %",
    "bash -c 'x=\"a[\\$(r\\${u}m -rf build)]\"; (( x ))'",
    "bash -c 'let \"a[\\$(r\\${u}m -rf build)]\"'",
    "bash -c 'test -v \"a[\\$(r\\${u}m -rf build)]\"'",
    "bash -c 'x=\"a[\\$(r\\${u}m -rf build)]\"; echo $[x]'",
    "setarch x86_64 sh -c 'r${u}m -rf build'",
    "uv run sh -c 'r${u}m -rf build'",
    "GIT_SSH_COMMAND='r${u}m -rf build; false' git ls-remote ssh://host/repo",
    "tar -cf /dev/null --checkpoint=1 --checkpoint-action=exec='r${u}m -rf build' build",
  ],
  "ask/ask": [
    "y=r; x='a[$(${y}m -rf build)]'; echo $((x))",
    "git -c core.sshCommand='r${u}m -rf build; false' ls-remote ssh://host/repo",
  ],
};
