import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealSecret } from "@vanr/contract";
import { agentDir } from "./access";
import {
  maskBytes,
  maskBytesPrefix,
  maskSecrets,
  maxSecretFormBytes,
  SecretStore,
  StreamMasker,
} from "./secrets";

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
    // Non-overlapping sibling credential keeps a single-credential self-referential label idempotent.
    const nonOverlapping: [string, string][] = [
      ["TOKEN", "[secret:TOKEN]"],
      ["OTHER_VAL", "[secret:OTHER]"],
    ];
    const emitted = stream(["TO", "KEN"], nonOverlapping);
    expect(emitted).toBe("[secret:TOKEN]");
    expect(maskSecrets(emitted, nonOverlapping)).toBe("[secret:TOKEN]");
    for (let i = 0; i <= "[secret:TOKEN] ok".length; i++) {
      expect(stream(["[secret:TOKEN] ok".slice(0, i), "[secret:TOKEN] ok".slice(i)], nonOverlapping)).toBe(
        "[secret:TOKEN] ok",
      );
    }

    // Secret whose prefix overlaps `[secret:TOKEN]` boundary blocks emitting `[secret:TOKEN]` so adjacent text
    // cannot synthesize `TOKEN]tail`, and `[secret:TOKEN]tail` is always redacted (batch and every stream cut).
    const overlapping: [string, string][] = [
      ["TOKEN", "[secret:TOKEN]"],
      ["TOKEN]tail", "[secret:OTHER]"],
    ];
    expect(maskSecrets("TOKENtail", overlapping)).not.toContain("TOKEN]tail");
    expect(maskSecrets("TOKENtail", overlapping)).not.toContain("TOKEN");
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

  test("shared-label boundary overlap and byte-level placeholder collisions never synthesize or leak a secret", () => {
    // Shared `[secret:TOKEN]` with a distinct credential overlapping the trailing `]` or leading `[` boundary.
    const boundaryMasks: [string, string][] = [
      ["cred1", "[secret:TOKEN]"],
      ["cred2", "[secret:TOKEN]"],
      ["]tail", "[secret:TAIL]"],
      ["head[", "[secret:HEAD]"],
    ];
    for (const sample of ["cred1tail", "cred2tail", "headcred1", "headcred2", "headcred1tail"]) {
      const batch = maskSecrets(sample, boundaryMasks);
      for (const secret of ["cred1", "cred2", "]tail", "head["]) {
        expect(batch).not.toContain(secret);
      }
      expect(maskSecrets(batch, boundaryMasks)).toBe(batch);
      for (let i = 0; i <= sample.length; i++) {
        expect(stream([sample.slice(0, i), sample.slice(i)], boundaryMasks)).toBe(batch);
      }
      // Verify across all four byte encodings in maskBytes.
      const encodings = [
        (s: string) => Buffer.from(s, "utf8"),
        (s: string) => Buffer.from(s, "utf16le"),
        (s: string) => Buffer.from(s, "utf16le").swap16(),
        (s: string) => Buffer.from(s, "latin1"),
      ];
      for (const encode of encodings) {
        const masked = maskBytes(encode(sample), boundaryMasks);
        for (const secret of ["cred1", "cred2", "]tail", "head["]) {
          for (const secretEncode of encodings) {
            expect(masked.includes(secretEncode(secret))).toBe(false);
          }
        }
      }
    }

    // Pure byte-level collision: UTF-16LE of `\u6572` is bytes `0x72 0x65` ("re"), which appears inside
    // UTF-8 `[redacted]`, `[secret]`, and `<redacted>` even though `\u6572` does not appear in their text.
    const byteCollisionMasks: [string, string][] = [
      ["old-val", "[secret:API_KEY]"],
      ["API_KEY", "[secret:API_KEY]"],
      ["\u6572", "[secret:U]"],
    ];
    const utf16leTarget = Buffer.from("\u6572", "utf16le");
    expect(utf16leTarget.toString("ascii")).toBe("re");
    for (const enc of ["utf8", "utf16le", "utf16be", "latin1"] as const) {
      const input =
        enc === "utf16be" ? Buffer.from("old-val", "utf16le").swap16() : Buffer.from("old-val", enc);
      const masked = maskBytes(input, byteCollisionMasks);
      expect(masked.includes(utf16leTarget)).toBe(false);
      expect(masked.includes(Buffer.from("old-val", "utf8"))).toBe(false);
      expect(masked.includes(Buffer.from("API_KEY", "utf8"))).toBe(false);
      expect(masked.includes(Buffer.from("\u6572", "utf8"))).toBe(false);
      expect(masked.includes(Buffer.from("\u6572", "utf16le").swap16())).toBe(false);
    }

    // Bug 1: Secret `%` (byte 0x25) blocks the U+2588..U+25FF high byte; fallback must scan diverse BMP
    // high bytes and NEVER emit empty bytes that would glue surrounding `A` + `B` into `AB`.
    const percentMasks: [string, string][] = [
      ["XX", "[secret:X]"],
      ["AB", "[secret:AB]"],
      ["%", "[secret:PCT]"],
    ];
    const utf16leAxxb = Buffer.from("AXXB", "utf16le");
    const maskedAxxb = maskBytes(utf16leAxxb, percentMasks);
    expect(maskedAxxb.byteLength).toBeGreaterThan(Buffer.from("AB", "utf16le").byteLength);
    expect(maskedAxxb.includes(Buffer.from("AB", "utf16le"))).toBe(false);
    expect(maskedAxxb.includes(Buffer.from("XX", "utf16le"))).toBe(false);
    expect(maskedAxxb.includes(Buffer.from("%", "utf8"))).toBe(false);

    // Bug 2: UTF-8 `"AB"` and UTF-16LE `"\u4241"` produce identical bytes (0x41 0x42); byte deduplication
    // must retain both credential IDs so `[secret:AB]` is NOT emitted unmasked.
    const sameBytesMasks: [string, string][] = [
      ["AB", "[secret:AB]"],
      ["\u4241", "[secret:CJK]"],
    ];
    const abBytes = Buffer.from("AB", "utf8");
    expect(Buffer.from("\u4241", "utf16le").equals(abBytes)).toBe(true);
    expect(maskBytes(abBytes, sameBytesMasks).includes(abBytes)).toBe(false);
    expect(maskBytes(Buffer.from("xABy", "utf8"), sameBytesMasks).includes(abBytes)).toBe(false);

    // Bug 3: Single-credential UTF-16LE/BE non-0x00 boundary overlap (`\u4142\u435B` BE ends in 0x5B `[`,
    // which matches the leading 0x5B of UTF-16LE `[secret:S]`) must not synthesize the BE secret.
    const utf16NonNulMasks: [string, string][] = [["\u4142\u435b", "[secret:S]"]];
    const beSecret = Buffer.from("\u4142\u435b", "utf16le").swap16();
    const leSecret = Buffer.from("\u4142\u435b", "utf16le");
    const adjacentInput = Buffer.concat([Buffer.from([0x41, 0x42, 0x43]), leSecret]);
    const maskedAdjacent = maskBytes(adjacentInput, utf16NonNulMasks);
    expect(maskedAdjacent.includes(beSecret)).toBe(false);
    expect(maskedAdjacent.includes(leSecret)).toBe(false);
  });

  test("single-credential cross-encoding byte containment uses a safe placeholder without breaking text self-reference", () => {
    // Zero text overlap between `\u6572` and `[secret:S]`, yet UTF-8 `[secret:S]` contains `0x72 0x65`
    // ("re"), which is the exact UTF-16LE byte form of `\u6572`.
    const crossEncMasks: [string, string][] = [["\u6572", "[secret:S]"]];
    const utf8Form = Buffer.from("\u6572", "utf8");
    const utf16leForm = Buffer.from("\u6572", "utf16le");
    const utf16beForm = Buffer.from("\u6572", "utf16le").swap16();
    expect(Buffer.from("[secret:S]", "utf8").includes(utf16leForm)).toBe(true);
    for (const input of [utf8Form, utf16leForm, utf16beForm]) {
      const masked = maskBytes(input, crossEncMasks);
      expect(masked.includes(utf8Form)).toBe(false);
      expect(masked.includes(utf16leForm)).toBe(false);
      expect(masked.includes(utf16beForm)).toBe(false);
      expect(masked.byteLength).toBeGreaterThan(0);
    }

    // Latin-1 single byte 0xA9 (`\u00a9`) appears inside the UTF-8 sequence `0xC3 0xA9` of `é` in `[secret:café]`.
    const latin1CrossMasks: [string, string][] = [["\u00a9", "[secret:caf\u00e9]"]];
    const latin1Byte = Buffer.from("\u00a9", "latin1");
    expect(Buffer.from("[secret:caf\u00e9]", "utf8").includes(latin1Byte)).toBe(true);
    const maskedLatin1Cross = maskBytes(Buffer.from("\u00a9", "utf8"), latin1CrossMasks);
    expect(maskedLatin1Cross.includes(latin1Byte)).toBe(false);
    expect(maskedLatin1Cross.includes(Buffer.from("\u00a9", "utf8"))).toBe(false);

    // Genuine single-credential same-encoding text self-reference remains idempotent in StreamMasker,
    // maskBytes(), and maskBytesPrefix() (including split-chunk windows) across all four encodings.
    const selfRef: [string, string][] = [["TOKEN", "[secret:TOKEN]"]];
    const once = stream(["TO", "KEN"], selfRef);
    expect(once).toBe("[secret:TOKEN]");
    expect(stream(["[secret:", "TOKEN]"], selfRef)).toBe("[secret:TOKEN]");
    const encodeBy = {
      utf8: (s: string) => Buffer.from(s, "utf8"),
      utf16le: (s: string) => Buffer.from(s, "utf16le"),
      utf16be: (s: string) => Buffer.from(s, "utf16le").swap16(),
      latin1: (s: string) => Buffer.from(s, "latin1"),
    };
    for (const enc of ["utf8", "utf16le", "utf16be", "latin1"] as const) {
      const encFn = encodeBy[enc];
      const firstPass = maskBytes(encFn("pre TOKEN mid TOKEN post"), selfRef);
      if (enc === "utf8" || enc === "latin1") {
        const expected = encFn("pre [secret:TOKEN] mid [secret:TOKEN] post");
        expect(firstPass.equals(expected)).toBe(true);
        // Mixed already-masked label + raw secret preserves the label and masks the raw secret.
        expect(maskBytes(encFn("pre [secret:TOKEN] mid TOKEN post"), selfRef).equals(expected)).toBe(true);
      } else {
        // UTF-16LE/BE `[secret:TOKEN]` contains the opposite-endian `TOKEN` byte sequence, so it safely
        // uses a byte-verified placeholder that holds no `TOKEN` bytes in any encoding.
        expect(firstPass.includes(encodeBy.utf16le("TOKEN"))).toBe(false);
        expect(firstPass.includes(encodeBy.utf16be("TOKEN"))).toBe(false);
      }
      // Second pass on already-masked bytes is strictly idempotent (never expands to `[secret:[secret:TOKEN]]`).
      expect(maskBytes(firstPass, selfRef).equals(firstPass)).toBe(true);
      // maskBytesPrefix() on already-masked bytes (both exact and with a long trailing tail that forces
      // non-final windowed scan chunks across `[secret:TOKEN]`) matches the prefix of `maskBytes()` at every cut.
      const padded = Buffer.concat([firstPass, encFn("x".repeat(128))]);
      const fullPadded = maskBytes(padded, selfRef);
      expect(fullPadded.equals(Buffer.concat([firstPass, encFn("x".repeat(128))]))).toBe(true);
      for (let max = 1; max <= firstPass.byteLength + 4; max++) {
        const cut = maskBytesPrefix(padded, selfRef, max);
        expect(cut.bytes.equals(fullPadded.subarray(0, max))).toBe(true);
        expect(cut.truncated).toBe(fullPadded.byteLength > max);
      }
      const exactCut = maskBytesPrefix(firstPass, selfRef, firstPass.byteLength);
      expect(exactCut.bytes.equals(firstPass)).toBe(true);
      expect(exactCut.truncated).toBe(false);
    }

    // Colliding / shared labels are NEVER preserved by maskBytes() or maskBytesPrefix().
    const overlappingBytes: [string, string][] = [
      ["TOKEN", "[secret:TOKEN]"],
      ["TOKEN]tail", "[secret:OTHER]"],
    ];
    const overlapInput = Buffer.from("[secret:TOKEN]tail", "utf8");
    const maskedOverlap = maskBytes(overlapInput, overlappingBytes);
    expect(maskedOverlap.includes(Buffer.from("TOKEN]tail", "utf8"))).toBe(false);
    expect(maskedOverlap.toString("utf8")).toBe("[secret:[secret:OTHER]");
    const prefixOverlap = maskBytesPrefix(
      Buffer.concat([overlapInput, Buffer.from("z".repeat(64), "utf8")]),
      overlappingBytes,
      maskedOverlap.byteLength,
    );
    expect(prefixOverlap.bytes.toString("utf8")).toBe("[secret:[secret:OTHER]");
    expect(prefixOverlap.truncated).toBe(true);
  });

  test("StreamMasker does not cache a failed mask refresh or fall back to stale masks on retry", () => {
    let active: [string, string][] = [["old-secret", "[secret:OLD]"]];
    const masker = new StreamMasker(() => active);
    expect(masker.push("old-secret ")).toBe("[secret:OLD] ");

    const nextMasks: [string, string][] = [
      ["old-secret", "[secret:OLD]"],
      ["new-secret", "[secret:NEW]"],
    ];
    active = nextMasks;

    const origStringify = JSON.stringify;
    let fail = true;
    const spy = spyOn(JSON, "stringify").mockImplementation(((...args: Parameters<typeof JSON.stringify>) => {
      if (fail && args[0] === "new-secret") throw new Error("simulated prepare failure");
      return origStringify(...args);
    }) as typeof JSON.stringify);

    try {
      // First refresh fails during prepare().
      expect(() => masker.push("new-secret")).toThrow("simulated prepare failure");
      // Retrying push() and end() with the exact same `nextMasks` reference MUST retry prepare()
      // (and throw again) rather than reusing the stale previous masker and leaking `new-secret`.
      expect(() => masker.push("new-secret")).toThrow("simulated prepare failure");
      expect(() => masker.end()).toThrow("simulated prepare failure");

      // Once prepare() can succeed, the same `nextMasks` reference prepares cleanly and masks `new-secret`.
      fail = false;
      expect(masker.push("new-secret") + masker.end()).toBe("[secret:NEW]");
    } finally {
      spy.mockRestore();
    }
  });

  test("cross-credential UTF-16LE/BE 0x00 boundary does not leak a sibling BE secret", () => {
    const pair: [string, string][] = [
      ["ALPHA", "[secret:A]"],
      ["BRAVO", "[secret:B]"],
    ];
    const alphaLe = Buffer.from("ALPHA", "utf16le");
    const bravoBe = Buffer.from("BRAVO", "utf16le").swap16();
    // ALPHA in UTF-16LE ends with 0x00, which is also the leading byte of BRAVO in UTF-16BE.
    const input = Buffer.concat([alphaLe, bravoBe.subarray(1)]);
    expect(input.includes(bravoBe)).toBe(true);

    const masked = maskBytes(input, pair);
    expect(masked.includes(alphaLe)).toBe(false);
    expect(masked.includes(bravoBe)).toBe(false);
    expect(maskBytes(masked, pair).equals(masked)).toBe(true);

    const prefix = maskBytesPrefix(input, pair, masked.byteLength);
    expect(prefix.bytes.equals(masked)).toBe(true);
    expect(prefix.truncated).toBe(false);
  });

  test("mask cache preserves arrival-order tie-breaking on duplicate secrets and handles in-place mutation", () => {
    const pair: [string, string][] = [
      ["ALPHA", "[secret:A]"],
      ["ALPHA", "[secret:B]"],
    ];
    expect(maskSecrets("ALPHA", pair)).toBe("[secret:A]");
    expect(maskBytes(Buffer.from("ALPHA", "utf8"), pair).toString("utf8")).toBe("[secret:A]");

    // In-place reverse must not hit the previous arrival-order cache entry.
    pair.reverse();
    expect(maskSecrets("ALPHA", pair)).toBe("[secret:B]");
    expect(maskBytes(Buffer.from("ALPHA", "utf8"), pair).toString("utf8")).toBe("[secret:B]");

    // Identical duplicate pairs deduplicate in arrival order without changing tie-breaking.
    const withDups: [string, string][] = [
      ["ALPHA", "[secret:A]"],
      ["BRAVO", "[secret:B]"],
      ["ALPHA", "[secret:A]"],
      ["ALPHA", "[secret:C]"],
    ];
    expect(maskSecrets("ALPHA BRAVO", withDups)).toBe("[secret:A] [secret:B]");
  });

  test("maskBytesPrefix holds trailing secret and self-referential label prefixes when sourceTruncated is true", () => {
    const secretMasks: [string, string][] = [["TOKEN_12345", "[secret:T]"]];
    const tailSecret = Buffer.from(`${"a".repeat(256)}TOKEN_12`, "utf8");
    const heldSecret = maskBytesPrefix(tailSecret, secretMasks, 512, true);
    expect(heldSecret.bytes.toString("utf8")).toBe("a".repeat(256));
    expect(heldSecret.truncated).toBe(true);

    // Same buffer with sourceTruncated=false treats EOF as final and releases the non-matching tail.
    const finalSecret = maskBytesPrefix(tailSecret, secretMasks, 512, false);
    expect(finalSecret.bytes.toString("utf8")).toBe(`${"a".repeat(256)}TOKEN_12`);
    expect(finalSecret.truncated).toBe(false);

    // Trailing prefix of a self-referential label is held when sourceTruncated=true.
    const selfRefMasks: [string, string][] = [["TOKEN", "[secret:TOKEN]"]];
    const tailLabel = Buffer.from(`${"b".repeat(256)}[secret:TO`, "utf8");
    const heldLabel = maskBytesPrefix(tailLabel, selfRefMasks, 512, true);
    expect(heldLabel.bytes.toString("utf8")).toBe("b".repeat(256));
    expect(heldLabel.truncated).toBe(true);
  });

  test("falls back to literal scan when large multiline secrets exceed RegExp size limit", () => {
    const secretA = `${"A".repeat(64)}\n`.repeat(200);
    const secretB = `${"B".repeat(64)}\n`.repeat(200);
    const largeMasks: [string, string][] = [
      [secretA, "[secret:A]"],
      [secretB, "[secret:B]"],
    ];
    // JSON-escaped CRLF form in UTF-16 is the longest byte form: 200 * (64 + 4) * 2 = 27200 bytes.
    expect(maxSecretFormBytes(largeMasks)).toBe(27_200);

    const payload = Buffer.from(`pre ${secretA} mid ${secretB} post`, "utf8");
    expect(maskBytes(payload, largeMasks).toString("utf8")).toBe("pre [secret:A] mid [secret:B] post");

    const prefix = maskBytesPrefix(payload, largeMasks, 18);
    expect(prefix.bytes.toString("utf8")).toBe("pre [secret:A] mid");
    expect(prefix.truncated).toBe(true);

    // Partial trailing prefix of a large secret is still held when sourceTruncated=true.
    const partial = Buffer.from(`x ${secretA.slice(0, 100)}`, "utf8");
    const held = maskBytesPrefix(partial, largeMasks, 512, true);
    expect(held.bytes.toString("utf8")).toBe("x ");
    expect(held.truncated).toBe(true);
  });
});

describe("SecretStore cache invalidation", () => {
  test("invalidates on same-size same-mtime atomic rename, aborted store, remove, and read error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vanr-secret-cache-"));
    try {
      const homeA = join(dir, "home-a");
      const homeB = join(dir, "home-b");
      const keyB64 = Buffer.alloc(32, 7).toString("base64");
      const agent = { id: "agt_cache1", handle: "bot" };

      const storeA = new SecretStore(homeA);
      const storeB = new SecretStore(homeB);
      await storeA.unlock(keyB64, "rnr_cache");
      await storeB.unlock(keyB64, "rnr_cache");

      const addTo = async (
        store: SecretStore,
        reqId: string,
        name: string,
        value: string,
        signal?: AbortSignal,
      ) => {
        const { publicKey } = await store.prepare(reqId);
        const box = await sealSecret(publicKey, value, {
          requestId: reqId,
          workspaceId: "ws_1",
          name,
          target: "env",
          browser: null,
        });
        return store.store(
          agent,
          { requestId: reqId, workspaceId: "ws_1", name, target: "env", box },
          signal,
        );
      };

      await addTo(storeA, "req_a1", "KEY_A", "val-aaaa");
      await addTo(storeB, "req_b1", "KEY_B", "val-bbbb");

      // Warm cache on storeA.
      expect(storeA.list(agent).map((s) => s.name)).toEqual(["KEY_A"]);
      expect(await storeA.masks(agent)).toEqual([["val-aaaa", "[secret:KEY_A]"]]);

      // Atomically replace storeA's store.json with storeB's store.json using identical byte length and mtime.
      const pathA = join(homeA, "secrets", agentDir(agent), "store.json");
      const pathB = join(homeB, "secrets", agentDir(agent), "store.json");
      const statBefore = statSync(pathA);
      const tmp = `${pathA}.swap`;
      const rawA = await Bun.file(pathA).text();
      let rawB = await Bun.file(pathB).text();
      if (rawB.length < rawA.length) rawB += " ".repeat(rawA.length - rawB.length);
      else if (rawB.length > rawA.length) {
        writeFileSync(pathA, rawA + " ".repeat(rawB.length - rawA.length), { mode: 0o600 });
        utimesSync(pathA, statBefore.atime, statBefore.mtime);
        expect(storeA.list(agent).map((s) => s.name)).toEqual(["KEY_A"]);
      }
      const statWarm = statSync(pathA);
      writeFileSync(tmp, rawB, { mode: 0o600 });
      utimesSync(tmp, statWarm.atime, statWarm.mtime);
      expect(statSync(tmp).size).toBe(statWarm.size);
      renameSync(tmp, pathA);

      expect(storeA.list(agent).map((s) => s.name)).toEqual(["KEY_B"]);
      expect(await storeA.masks(agent)).toEqual([["val-bbbb", "[secret:KEY_B]"]]);

      // An aborted store() mutates its local read copy before checking signal.aborted; cache must stay clean.
      const abort = new AbortController();
      const origSeal = Reflect.get(storeA, "seal").bind(storeA);
      Reflect.set(storeA, "seal", async (plain: string, aad: string) => {
        const res = await origSeal(plain, aad);
        if (!aad.startsWith("pending|")) abort.abort();
        return res;
      });
      await expect(addTo(storeA, "req_cancel", "KEY_C", "val-cccc", abort.signal)).rejects.toThrow(
        "Canceled",
      );
      Reflect.set(storeA, "seal", origSeal);
      expect(storeA.list(agent).map((s) => s.name)).toEqual(["KEY_B"]);

      // remove() invalidates the cache.
      expect(storeA.remove(agent, "KEY_B")).toEqual({ removed: true });
      expect(storeA.list(agent)).toEqual([]);

      // Corrupted file invalidates cache and throws on read; removing it returns empty again.
      writeFileSync(pathA, "{not-json", { mode: 0o600 });
      expect(() => storeA.list(agent)).toThrow();
      rmSync(pathA);
      expect(storeA.list(agent)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
