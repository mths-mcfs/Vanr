import { describe, expect, test } from "bun:test";
import { plainTerminal } from "./terminal";

describe("terminal output for the model", () => {
  test("strips color, cursor, title and link; applies \\r and \\b", () => {
    expect(plainTerminal("\x1b[32mgreen\x1b[0m\r\nend\r\n")).toBe("green\nend\n");
    expect(plainTerminal("fetching 10%\rfetching 55%\rfetching 100%\r\n")).toBe("fetching 100%\n");
    expect(plainTerminal("abcdef\rXY")).toBe("XYcdef");
    expect(plainTerminal("abc\b\bZ")).toBe("aZc");
    expect(plainTerminal("\x1b]0;title\x07ok \x1b]8;;https://x.example\x1b\\link\x1b]8;;\x1b\\")).toBe(
      "ok link",
    );
    expect(plainTerminal("\x1b[2K\x1b[1G\x1b[?25lready\x1b[?25h")).toBe("ready");
    expect(plainTerminal("\x1b(Bnormal\x1b=\x1b>")).toBe("normal");
    expect(plainTerminal("a\tb\x07\x00c")).toBe("a\tbc");
    expect(plainTerminal("\x1bPdcs\x1b\\x\x1b]no end")).toBe("x");
  });

  test("fuzz: no ESC nor control is left, it never grows, and plain text passes unchanged", () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const parts = [
      "\x1b[",
      "\x1b]",
      "\x1b",
      "\x07",
      "\x1b\\",
      "\r",
      "\b",
      "\n",
      "31m",
      "0;t",
      "ab",
      " ",
      "ç",
      "\x9b",
      "?25h",
      "\t",
    ];
    for (let k = 0; k < 3000; k++) {
      let s = "";
      for (let i = rnd(40); i > 0; i--) s += parts[rnd(parts.length)];
      const p = plainTerminal(s);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the check is that no control is left
      expect({ s, ok: !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(p) && p.length <= s.length }).toEqual({
        s,
        ok: true,
      });
    }
    expect(plainTerminal("line 1\nline 2")).toBe("line 1\nline 2");
  });

  test("a huge, pathological input ends fast", () => {
    // Process CPU, not wall clock: on a loaded machine only the clock grows.
    const cpu = () => {
      const u = process.cpuUsage();
      return (u.user + u.system) / 1000;
    };
    const t0 = cpu();
    plainTerminal(`${" ".repeat(200_000)}x${"\x1b]".repeat(50_000)}`);
    plainTerminal("\x1b[".repeat(100_000));
    plainTerminal(`${"a\r".repeat(100_000)}\n`);
    expect(cpu() - t0).toBeLessThan(2000);
  });
});

test("erasing in the line hides what the command erased", () => {
  expect(plainTerminal("ERROR: failed\r\x1b[2KOK\n")).toBe("OK\n");
  expect(plainTerminal("loading 50%\r\x1b[Kdone\n")).toBe("done\n");
  expect(plainTerminal("\x1b[31mred\x1b[0m\n")).toBe("red\n");
  // `ESC[1K` erases through the cursor's cell; the cursor stays where it was.
  expect(plainTerminal("abc\r\x1b[1K")).toBe(" bc");
  expect(plainTerminal("abcdef\b\b\b\x1b[1Kx")).toBe("   xef");
  expect(plainTerminal("abcdef\b\b\x1b[2Kx")).toBe("    x");
});

test("text that looks like a private-use mark is text", () => {
  expect(plainTerminal("ERRO\uE002OK\uE000\uE001")).toBe("ERRO\uE002OK\uE000\uE001");
});

test("repeated erases stay linear", () => {
  const started = performance.now();
  const out = plainTerminal(`${"a".repeat(50_000)}${"\x1b[1K".repeat(50_000)}${"\x1b[2K".repeat(50_000)}x`);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(out).toBe(`${" ".repeat(50_000)}x`);
});
