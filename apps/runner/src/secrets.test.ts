import { describe, expect, test } from "bun:test";
import { maskSecrets, StreamMasker } from "./secrets";

// Mask of the live output: a secret cut between pieces, and a multi-line secret that comes back from a
// terminal with `\r\n`, never show up in clear.
const PEM = "-----BEGIN KEY-----\nAAAASECRETLINE1\nBBBBSECRETLINE2\n-----END KEY-----";
const masks: [string, string][] = [
  [PEM, "[secret PEM]"],
  ["tok_abc123", "[secret TOKEN]"],
];

function stream(chunks: string[], m: [string, string][] = masks): string {
  const masker = new StreamMasker(m);
  return chunks.map((c) => masker.push(c)).join("") + masker.end();
}

test("a secret cut at any point between two pieces comes out masked", () => {
  const text = `before tok_abc123 middle\n${PEM}\nend`;
  for (let i = 0; i <= text.length; i++) {
    const out = stream([text.slice(0, i), text.slice(i)]);
    expect(out).toBe("before [secret TOKEN] middle\n[secret PEM]\nend");
  }
});

test("in a terminal \\n becomes \\r\\n and the secret stays masked, even one character at a time", () => {
  const crlf = `x ${PEM.replace(/\n/g, "\r\n")}\r\n`;
  expect(stream([crlf])).toBe("x [secret PEM]\r\n");
  expect(stream([...crlf])).toBe("x [secret PEM]\r\n");
});

test("without secrets the text goes out at once; what was held goes out at the end", () => {
  const none = new StreamMasker([]);
  expect(none.push("abc")).toBe("abc");
  const m = new StreamMasker(masks);
  const first = m.push("partial tok_ab");
  expect(first + m.end()).toBe("partial tok_ab");
  expect(first.includes("tok_ab")).toBe(false);
});

describe("edge cases", () => {
  test("the end of the stream releases what is held, masked or in clear, and nothing stays held", () => {
    const m = new StreamMasker([["abcdEFGH", "[S]"]]);
    // It holds only where a secret could still start: "abcdEF" could still become one.
    expect(m.push("xx abcdEF")).toBe("xx ");
    expect(m.end()).toBe("abcdEF");
    expect(m.end()).toBe("");
    // A whole secret goes out at once, masked: nothing to wait for.
    expect(m.push("abcdEFGH")).toBe("[S]");
    expect(m.end()).toBe("");
  });

  test("a secret that is the prefix of another: each one is masked, the longer one whole", () => {
    const m: [string, string][] = [
      ["abcd", "[A]"],
      ["abcdEFGH", "[B]"],
    ];
    expect(stream(["x abc", "dEFGH y abcd z"], m)).toBe("x [B] y [A] z");
    expect(stream(["abcd", "EF", "GH"], m)).toBe("[B]");
    expect(stream(["abcd", "EF"], m)).toBe("[A]EF");
  });

  test("secrets of 1 and 2 characters are masked and hold at most one character", () => {
    const m: [string, string][] = [
      ["q", "[Q]"],
      ["zz", "[Z]"],
    ];
    const masker = new StreamMasker(m);
    expect(masker.push("aqz")).toBe("a[Q]");
    expect(masker.push("z!")).toBe("[Z]!");
    expect(masker.end()).toBe("");
  });

  test("several secrets in one piece and across pieces", () => {
    const m: [string, string][] = [
      ["s3cr3t-one", "[1]"],
      ["other-secret", "[2]"],
    ];
    expect(stream(["a s3cr3t-o", "ne b other-sec", "ret c s3cr3t-one"], m)).toBe("a [1] b [2] c [1]");
  });
});

test("property: for any cut of the output into pieces, the stream equals the mask of the whole output", () => {
  const secrets: [string, string][] = [
    ["abcdEFGH", "[S1]"],
    ["abcd", "[S2]"],
    ["EF\nGH", "[S3]"],
    ["ba", "[S4]"],
    ["x", "[S5]"],
  ];
  // What the mask of the whole output is: the same masks, longest first, plus the \r\n form of the multi-line one.
  const ordered: [string, string][] = [...secrets, ["EF\r\nGH", "[S3]"] as [string, string]].sort(
    (a, b) => b[0].length - a[0].length,
  );
  let seed = 12345;
  const rand = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed % n;
  };
  const alphabet = [
    "a",
    "b",
    "c",
    "d",
    "E",
    "F",
    "G",
    "H",
    "\n",
    "\r",
    " ",
    "x",
    "abcdEFGH",
    "EF\nGH",
    "EF\r\nGH",
  ];
  let cuts = 0;
  for (let round = 0; round < 1000; round++) {
    let text = "";
    const parts = 5 + rand(40);
    for (let i = 0; i < parts; i++) text += alphabet[rand(alphabet.length)];
    const expected = maskSecrets(text, ordered);
    for (let k = 0; k < 5; k++) {
      const chunks: string[] = [];
      let at = 0;
      while (at < text.length) {
        const len = 1 + rand(8);
        chunks.push(text.slice(at, at + len));
        at += len;
        cuts++;
      }
      expect([text, stream(chunks, secrets)]).toEqual([text, expected]);
    }
  }
  expect(cuts).toBeGreaterThan(5000);
});

test("property: what is held between two pieces never passes the longest secret minus one, even when secrets overlap themselves", () => {
  const sets: [string, string][][] = [
    [["abab", "[K]"]],
    [
      ["aa", "[A]"],
      ["aaa", "[B]"],
    ],
    [
      ["aba", "[X]"],
      ["bab", "[Y]"],
      ["abab", "[Z]"],
    ],
    [
      ["ab\ncd", "[N]"],
      ["b\nc", "[M]"],
    ],
  ];
  let seed = 99;
  const rand = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed % n;
  };
  const alphabet = ["a", "b", "c", "d", "\n", "\r", "ab", "abab", "aa"];
  let cuts = 0;
  for (const secrets of sets) {
    const longest = Math.max(...secrets.map(([v]) => v.replace(/\n/g, "\r\n").length));
    for (let round = 0; round < 400; round++) {
      let text = "";
      for (let i = 0, n = 3 + rand(30); i < n; i++) text += alphabet[rand(alphabet.length)];
      const masker = new StreamMasker(secrets);
      let out = "";
      let at = 0;
      while (at < text.length) {
        const len = 1 + rand(6);
        const piece = text.slice(at, at + len);
        out += masker.push(piece);
        at += len;
        cuts++;
        // What is held is exactly what came in and did not go out yet (labels aside): bounded.
        const held = (masker as unknown as { held: string }).held;
        expect(held.length).toBeLessThanOrEqual(longest - 1);
      }
      out += masker.end();
      expect([text, out]).toEqual([text, maskSecrets(text, secrets)]);
    }
  }
  expect(cuts).toBeGreaterThan(5000);
});

describe("self-referential and overlapping mask labels", () => {
  test("maskSecrets and StreamMasker are idempotent when a secret value appears inside its own mask label", () => {
    const selfRef: [string, string][] = [["TOKEN", "[secret TOKEN]"]];
    const once = stream(["before TO", "KEN after"], selfRef);
    expect(once).toBe("before [secret TOKEN] after");
    expect(maskSecrets(once, selfRef)).toBe("before [secret TOKEN] after");
    expect(maskSecrets(`${once} TOKEN`, selfRef)).toBe("before [secret TOKEN] after [secret TOKEN]");
    expect(stream([...once], selfRef)).toBe("before [secret TOKEN] after");
  });

  test("label preservation never exempts a secret overlapping past a label or matching inside label boundaries", () => {
    const overlapping: [string, string][] = [
      ["TOKEN", "[secret:TOKEN]"],
      ["TOKEN]tail", "[secret:OTHER]"],
    ];
    // Genuine emitted label with no overlapping secret stays idempotent.
    const emitted = stream(["TO", "KEN"], overlapping);
    expect(emitted).toBe("[secret:TOKEN]");
    expect(maskSecrets(emitted, overlapping)).toBe("[secret:TOKEN]");
    for (let i = 0; i <= "[secret:TOKEN] ok".length; i++) {
      expect(stream(["[secret:TOKEN] ok".slice(0, i), "[secret:TOKEN] ok".slice(i)], overlapping)).toBe(
        "[secret:TOKEN] ok",
      );
    }

    // Secret starting inside the label and extending past `]` is ALWAYS redacted (both batch and every stream cut).
    const leakInput = "[secret:TOKEN]tail";
    expect(maskSecrets(leakInput, overlapping)).toBe("[secret:[secret:OTHER]");
    for (let i = 0; i <= leakInput.length; i++) {
      expect(stream([leakInput.slice(0, i), leakInput.slice(i)], overlapping)).toBe("[secret:[secret:OTHER]");
    }

    // Secrets strictly inside or equal to another label's text are NEVER exempted.
    expect(
      maskSecrets("[secret:TOKEN]", [
        ["TOKEN", "[secret:TOKEN]"],
        ["ret:TOK", "[secret:OTHER]"],
      ]),
    ).toBe("[sec[secret:OTHER]EN]");
    expect(
      maskSecrets("[secret:TOKEN]", [
        ["TOKEN", "[secret:TOKEN]"],
        ["[secret:TOKEN", "[secret:OTHER]"],
      ]),
    ).toBe("[secret:OTHER]]");
    expect(
      maskSecrets("[secret:TOKEN]", [
        ["TOKEN", "[secret:TOKEN]"],
        ["[secret:TOKEN]", "[secret:OTHER]"],
      ]),
    ).toBe("[secret:OTHER]");
  });

  test("distinct credentials sharing a display label never exempt or leak each other in batch or StreamMasker", () => {
    // Case 1: Both credentials match inside their shared display label `[secret:TOKEN]`.
    const sharedOverlap: [string, string][] = [
      ["TOKEN", "[secret:TOKEN]"],
      ["secret:TOKEN", "[secret:TOKEN]"],
    ];
    for (const sample of ["TOKEN", "secret:TOKEN", "[secret:TOKEN]", "x [secret:TOKEN] y"]) {
      const batch = maskSecrets(sample, sharedOverlap);
      expect(batch).not.toContain("TOKEN");
      expect(batch).not.toContain("secret:TOKEN");
      // Double-pass is idempotent and stays leak-free.
      expect(maskSecrets(batch, sharedOverlap)).toBe(batch);
      for (let i = 0; i <= sample.length; i++) {
        expect(stream([sample.slice(0, i), sample.slice(i)], sharedOverlap)).toBe(batch);
      }
    }

    // Case 2: Rotated/multi-agent shared label where credA's label contains credB's raw value.
    const rotatedShared: [string, string][] = [
      ["old-val", "[secret:API_KEY]"],
      ["API_KEY", "[secret:API_KEY]"],
    ];
    for (const sample of [
      "old-val",
      "API_KEY",
      "[secret:API_KEY]",
      "a=old-val b=[secret:API_KEY] c=API_KEY",
    ]) {
      const batch = maskSecrets(sample, rotatedShared);
      expect(batch).not.toContain("old-val");
      expect(batch).not.toContain("API_KEY");
      expect(maskSecrets(batch, rotatedShared)).toBe(batch);
      for (let i = 0; i <= sample.length; i++) {
        expect(stream([sample.slice(0, i), sample.slice(i)], rotatedShared)).toBe(batch);
      }
    }

    // Case 3: Distinct fragments sharing `[secret:TOKEN]` both match inside it.
    const fragments: [string, string][] = [
      ["TO", "[secret:TOKEN]"],
      ["KEN", "[secret:TOKEN]"],
    ];
    const fragOut = maskSecrets("[secret:TOKEN]", fragments);
    expect(fragOut).not.toContain("TO");
    expect(fragOut).not.toContain("KEN");
    for (let i = 0; i <= "[secret:TOKEN]".length; i++) {
      expect(stream(["[secret:TOKEN]".slice(0, i), "[secret:TOKEN]".slice(i)], fragments)).toBe(fragOut);
    }

    // Case 4: Fallback placeholder dynamically avoids colliding with another configured secret.
    const placeholderCollision: [string, string][] = [
      ["old-val", "[secret:API_KEY]"],
      ["API_KEY", "[secret:API_KEY]"],
      ["redacted", "[secret:R]"],
    ];
    const safeOut = maskSecrets("old-val", placeholderCollision);
    expect(safeOut).not.toContain("old-val");
    expect(safeOut).not.toContain("API_KEY");
    expect(safeOut).not.toContain("redacted");
    expect(maskSecrets(safeOut, placeholderCollision)).toBe(safeOut);

    // Case 5: Non-colliding rotated values sharing a label keep their normal display label, and
    // duplicate entries for the exact same raw secret value preserve single-credential idempotency.
    const normalRotation: [string, string][] = [
      ["sk-old-111", "[secret:API_KEY]"],
      ["sk-new-222", "[secret:API_KEY]"],
    ];
    expect(maskSecrets("sk-old-111 sk-new-222", normalRotation)).toBe("[secret:API_KEY] [secret:API_KEY]");

    const duplicateSameValue: [string, string][] = [
      ["TOKEN", "[secret:TOKEN]"],
      ["TOKEN", "[secret:TOKEN]"],
    ];
    expect(maskSecrets("TOKEN", duplicateSameValue)).toBe("[secret:TOKEN]");
    expect(maskSecrets("[secret:TOKEN]", duplicateSameValue)).toBe("[secret:TOKEN]");
  });
});
