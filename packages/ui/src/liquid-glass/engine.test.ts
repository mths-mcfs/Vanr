import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { parseColorSchemeMode } from "./controls/tokens.ts";
import { getCachedRect } from "./dom-snapshot.ts";
import {
  COHESION,
  type CohesionCandidate,
  clamp,
  cohesionSoftness,
  createGlassEngine,
  type GlassLens,
  type GlassView,
  getGlassEngine,
  parseAbsoluteRgba,
  selectCohesionNeighbors,
  smooth,
} from "./engine.ts";

beforeAll(() => {
  GlobalRegistrator.register();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  document.body.innerHTML = "";
});

function referenceCohesion<T extends CohesionCandidate>(pool: readonly T[]) {
  const layerOf = (el: Element) =>
    el.parentElement?.closest('[role="dialog"], [role="alertdialog"], [data-glass-host]') ?? null;
  return pool.map((a) => {
    const layerA = layerOf(a.host);
    const found: { b: T; gap: number; k: number; join: number }[] = [];
    for (const b of pool) {
      if (b === a || a.host.contains(b.host) || b.host.contains(a.host)) continue;
      if (layerA !== layerOf(b.host)) continue;
      const soft = cohesionSoftness(Math.min(a.rest, b.rest));
      if (soft <= 0) continue;
      const gap = Math.max(Math.abs(b.x - a.x) - a.hx - b.hx, Math.abs(b.y - a.y) - a.hy - b.hy);
      const k = soft * (1 - smooth(0.5, 1, gap / soft));
      if (k > 0.05) {
        found.push({ b, gap, k, join: (1 - smooth(soft / 4, soft / 2, gap)) * clamp(COHESION.light) });
      }
    }
    found.sort((p, q) => p.gap - q.gap);
    return found;
  });
}

describe("selectCohesionNeighbors", () => {
  test("matches reference neighbor selection, tie-breaking, layer isolation, and nested hosts", () => {
    const container = document.createElement("div");
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const outerHost = document.createElement("div");
    outerHost.setAttribute("data-glass-host", "");
    document.body.append(container, dialog, outerHost);

    type Item = CohesionCandidate & { id: string };
    const pool: Item[] = [];

    // 10x10 grid of buttons with 2px gaps (within cohesion reach) and equal-gap ties.
    for (let row = 0; row < 10; row++) {
      for (let col = 0; col < 10; col++) {
        const btn = document.createElement("button");
        btn.setAttribute("data-glass-host", "");
        // Place some buttons inside dialog and nested host to test layer boundaries.
        const parent = row === 9 && col < 3 ? dialog : row === 8 && col === 0 ? outerHost : container;
        parent.append(btn);
        pool.push({
          id: `b-${row}-${col}`,
          host: btn,
          x: col * 52 + 25,
          y: row * 34 + 16,
          hx: 25,
          hy: 16,
          rest: row % 3 === 0 ? 28 : 36,
        });
      }
    }

    // Add a nested child button directly inside pool[0].host to verify contains() exclusion.
    const nested = document.createElement("button");
    pool[0]!.host.append(nested);
    pool.push({
      id: "nested",
      host: nested,
      x: pool[0]!.x + 1,
      y: pool[0]!.y,
      hx: 10,
      hy: 10,
      rest: 28,
    });

    const expected = referenceCohesion(pool);
    const actual = selectCohesionNeighbors(pool);

    expect(actual.length).toBe(expected.length);
    for (let i = 0; i < pool.length; i++) {
      expect(actual[i]!.map((m) => m.b.id)).toEqual(expected[i]!.map((m) => m.b.id));
      for (let j = 0; j < actual[i]!.length; j++) {
        expect(actual[i]![j]!.gap).toBeCloseTo(expected[i]![j]!.gap, 10);
        expect(actual[i]![j]!.k).toBeCloseTo(expected[i]![j]!.k, 10);
        expect(actual[i]![j]!.join).toBeCloseTo(expected[i]![j]!.join, 10);
      }
    }
  });

  test("preserves exact pool-order tie-breaking when neighbors share identical gap", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const mk = (id: string, x: number, y: number) => {
      const host = document.createElement("button");
      root.append(host);
      return { id, host, x, y, hx: 20, hy: 20, rest: 40 };
    };
    // Center button at (100, 100); four equidistant neighbors at gap = 2px in specific pool order.
    const pool = [
      mk("center", 100, 100),
      mk("right", 142, 100),
      mk("left", 58, 100),
      mk("bottom", 100, 142),
      mk("top", 100, 58),
    ];
    const [centerMatches] = selectCohesionNeighbors(pool);
    expect(centerMatches!.map((m) => m.b.id)).toEqual(["right", "left", "bottom", "top"]);
  });

  test("computes layerOf once per button and skips contains() for distant pairs", () => {
    const root = document.createElement("div");
    document.body.append(root);

    let closestCalls = 0;
    let containsCalls = 0;
    const origClosest = Element.prototype.closest;
    const origContains = Node.prototype.contains;
    Element.prototype.closest = function (selector: string) {
      if (selector.includes("data-glass-host")) closestCalls += 1;
      return origClosest.call(this, selector);
    };
    Node.prototype.contains = function (other: Node | null) {
      containsCalls += 1;
      return origContains.call(this, other);
    };

    try {
      const pool: CohesionCandidate[] = [];
      for (let i = 0; i < 60; i++) {
        const host = document.createElement("button");
        root.append(host);
        pool.push({
          host,
          x: i * 100,
          y: 0,
          hx: 20,
          hy: 16,
          rest: 32,
        });
      }
      const matches = selectCohesionNeighbors(pool);
      expect(matches.every((m) => m.length === 0)).toBe(true);
      expect(closestCalls).toBe(60);
      expect(containsCalls).toBe(0);
    } finally {
      Element.prototype.closest = origClosest;
      Node.prototype.contains = origContains;
    }
  });
});

describe("parseAbsoluteRgba", () => {
  test("parses hex, rgb/rgba, CSS4 space-slash syntax, and basic keywords", () => {
    expect(parseAbsoluteRgba("transparent")).toEqual([0, 0, 0, 0]);
    expect(parseAbsoluteRgba("black")).toEqual([0, 0, 0, 1]);
    expect(parseAbsoluteRgba("white")).toEqual([1, 1, 1, 1]);
    expect(parseAbsoluteRgba("#f08")).toEqual([1, 0, 0x88 / 255, 1]);
    expect(parseAbsoluteRgba("#1e201b")).toEqual([30 / 255, 32 / 255, 27 / 255, 1]);
    expect(parseAbsoluteRgba("#00ff0080")).toEqual([0, 1, 0, 128 / 255]);
    expect(parseAbsoluteRgba("rgb(10, 20, 30)")).toEqual([10 / 255, 20 / 255, 30 / 255, 1]);
    expect(parseAbsoluteRgba("rgba(10, 20, 30, 0.5)")).toEqual([10 / 255, 20 / 255, 30 / 255, 128 / 255]);
    expect(parseAbsoluteRgba("rgb(100% 0% 50% / 50%)")).toEqual([1, 0, 128 / 255, 128 / 255]);
  });

  test("returns null for dynamic expressions and invalid mixed syntax so browser fallback runs", () => {
    expect(parseAbsoluteRgba("var(--vr-accent)")).toBeNull();
    expect(parseAbsoluteRgba("light-dark(#fff, #000)")).toBeNull();
    expect(parseAbsoluteRgba("color-mix(in srgb, red, blue)")).toBeNull();
    expect(parseAbsoluteRgba("rgb(255, 0, 0 / 0.5)")).toBeNull();
    expect(parseAbsoluteRgba("")).toBeNull();
  });
});

describe("parseColorSchemeMode", () => {
  test("recognizes single schemes with or without 'only', dual schemes, empty, and unknown values", () => {
    expect(parseColorSchemeMode("dark")).toBe("dark");
    expect(parseColorSchemeMode("dark only")).toBe("dark");
    expect(parseColorSchemeMode("only dark")).toBe("dark");
    expect(parseColorSchemeMode("light")).toBe("light");
    expect(parseColorSchemeMode("light only")).toBe("light");
    expect(parseColorSchemeMode("only light")).toBe("light");
    expect(parseColorSchemeMode("light dark")).toBe("both");
    expect(parseColorSchemeMode("dark light")).toBe("both");
    expect(parseColorSchemeMode("")).toBe("empty");
    expect(parseColorSchemeMode("normal")).toBe("unknown");
  });
});

type RecordedEvent =
  | { kind: "clear"; scissorEnabled: boolean; glW: number; glH: number }
  | {
      kind: "draw";
      program: string;
      fbo: string | null;
      viewport: [number, number, number, number];
      scissor: [number, number, number, number] | null;
      origin: [number, number] | null;
      frostPass: [number, number, number, number] | null;
      glW: number;
      glH: number;
    }
  | { kind: "clearRect"; view: string; args: [number, number, number, number] }
  | {
      kind: "drawImage";
      view: string;
      src: [number, number, number, number];
      dst: [number, number, number, number];
      glW: number;
      glH: number;
    }
  | { kind: "drawn"; view: string }
  | { kind: "readPixels"; x: number; y: number; w: number; h: number }
  | { kind: "fenceSync"; id: number }
  | { kind: "deleteSync"; id: number }
  | { kind: "clientWaitSync"; id: number }
  | { kind: "getBufferSubData"; byteLength: number };

type MockEngineOptions = {
  maxTexSize?: number;
  maxRbSize?: number;
  maxVpDims?: [number, number];
  renderer?: string;
  pboAvailable?: boolean;
  initialGlW?: number;
  initialGlH?: number;
  dpr?: number;
  parallelCompile?: boolean;
  initialCompletion?: boolean;
  initialLinkStatus?: boolean;
  allowNullEngine?: boolean;
  useSingleton?: boolean;
};

function setupMockGlEngine(opts: MockEngineOptions = {}) {
  const events: RecordedEvent[] = [];
  const shaderSources: string[] = [];
  const texStorages: { w: number; h: number }[] = [];
  const pboReadValues = new Map<number, number[]>();
  const syncResults = new Map<number, number>();
  let nextSyncId = 1;
  let nextTexId = 1;
  let nextBufId = 1;
  let nextFboId = 1;
  let nextProgId = 1;
  let nextShaderId = 1;
  let activeProgram = "";
  let activeFbo: string | null = null;
  let activePbo: number | null = null;
  let scissorEnabled = false;
  let viewport: [number, number, number, number] = [0, 0, 0, 0];
  let scissor: [number, number, number, number] = [0, 0, 0, 0];
  let currentOrigin: [number, number] | null = null;
  let currentFrostPass: [number, number, number, number] | null = null;
  let glCanvasRef: HTMLCanvasElement | null = null;
  let glanceImageByte = 10;
  let glanceGetImageDataCalls = 0;
  let glResizeCount = 0;

  const programNames = new Map<object, string>();
  const shaderKind = new Map<object, string>();
  const fboNames = new Map<object, string>();
  const pboIds = new Map<object, number>();
  const syncIds = new Map<object, number>();
  const activeSyncs = new Set<number>();
  const pboBySync = new Map<number, number>();
  let pboBufferCount = 0;
  let lastReadPboId = 0;
  let batchReadIndex = 0;
  const queuedBatchDiffs: number[][] = [];
  const COMPLETION_STATUS_KHR = 0x91b1;
  const completionByKind = new Map<string, boolean>();
  const linkStatusByKind = new Map<string, boolean>();
  let defaultCompletion = opts.initialCompletion ?? true;
  let defaultLinkStatus = opts.initialLinkStatus ?? true;
  let glContextLost = false;
  let linkStatusChecks = 0;
  let completionChecks = 0;
  let uniformLocationCalls = 0;
  let attribLocationCalls = 0;
  let deletedShaders = 0;
  let deletedPrograms = 0;
  const bindAttribCalls: { program: string; index: number; name: string }[] = [];
  let activeTexUnit = 0;
  const boundTexByUnit: number[] = [];
  let fboColorTexId = 0;
  const texSubImageUnits: number[] = [];
  const mixShares: number[] = [];
  const mixCalls: {
    dx: number;
    dy: number;
    share: number;
    wasTex: number;
    nextTex: number;
    picTex: number;
  }[] = [];
  const canvasFill = new WeakMap<object, [number, number, number, number]>();
  let failCreateProgram = false;

  const GL_CONSTS = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    LINK_STATUS: 0x8b82,
    COMPILE_STATUS: 0x8b81,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    TEXTURE_2D: 0x0de1,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    CLAMP_TO_EDGE: 0x812f,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_MIN_FILTER: 0x2801,
    LINEAR: 0x2601,
    LINEAR_MIPMAP_LINEAR: 0x2703,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    UNSIGNED_BYTE: 0x1401,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE2: 0x84c2,
    TEXTURE3: 0x84c3,
    TEXTURE4: 0x84c4,
    TEXTURE5: 0x84c5,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    TRIANGLES: 0x0004,
    SCISSOR_TEST: 0x0c11,
    COLOR_BUFFER_BIT: 0x4000,
    RENDERER: 0x1f01,
    MAX_TEXTURE_SIZE: 0x0d33,
    MAX_RENDERBUFFER_SIZE: 0x84e8,
    MAX_VIEWPORT_DIMS: 0x0d3a,
    PIXEL_PACK_BUFFER: opts.pboAvailable === false ? undefined : 0x88eb,
    STREAM_READ: 0x88e1,
    SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
    TIMEOUT_EXPIRED: 0x911b,
    ALREADY_SIGNALED: 0x911a,
    CONDITION_SATISFIED: 0x911c,
  };

  const mockGl: Record<string, unknown> = {
    ...GL_CONSTS,
    getExtension: (name: string) => {
      if (name === "KHR_parallel_shader_compile" && opts.parallelCompile) {
        return { COMPLETION_STATUS_KHR };
      }
      return null;
    },
    isContextLost: () => glContextLost,
    getParameter: (p: number) => {
      if (p === GL_CONSTS.RENDERER) return opts.renderer ?? "Mock GPU";
      if (p === GL_CONSTS.MAX_TEXTURE_SIZE) return opts.maxTexSize ?? 2048;
      if (p === GL_CONSTS.MAX_RENDERBUFFER_SIZE) return opts.maxRbSize ?? 2048;
      if (p === GL_CONSTS.MAX_VIEWPORT_DIMS) return opts.maxVpDims ?? [2048, 2048];
      return 0;
    },
    createShader: () => ({ id: nextShaderId++ }),
    shaderSource: (s: object, src: string) => {
      shaderSources.push(src);
      if (src.includes("uniform vec4 uMix")) shaderKind.set(s, "mix");
      else if (src.includes("uniform int uLod")) shaderKind.set(s, "glanceDiff");
      else if (src.includes("uOrigin")) shaderKind.set(s, "lens");
    },
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader: () => {
      deletedShaders++;
    },
    createProgram: () => {
      if (failCreateProgram) return null;
      const p = { id: nextProgId++ };
      programNames.set(p, `prog-${p.id}`);
      return p;
    },
    attachShader: (p: object, s: object) => {
      const k = shaderKind.get(s);
      if (k) programNames.set(p, k);
    },
    bindAttribLocation: (p: object, index: number, name: string) => {
      bindAttribCalls.push({ program: programNames.get(p) ?? "", index, name });
    },
    linkProgram: () => {},
    getProgramParameter: (p: object, pname: number) => {
      const kind = programNames.get(p) ?? "";
      if (pname === COMPLETION_STATUS_KHR) {
        completionChecks++;
        return completionByKind.get(kind) ?? defaultCompletion;
      }
      if (pname === GL_CONSTS.LINK_STATUS) {
        linkStatusChecks++;
        return linkStatusByKind.get(kind) ?? defaultLinkStatus;
      }
      return true;
    },
    useProgram: (p: object | null) => {
      activeProgram = p ? (programNames.get(p) ?? "") : "";
    },
    deleteProgram: () => {
      deletedPrograms++;
    },
    createBuffer: () => {
      const b = { id: nextBufId++ };
      pboIds.set(b, b.id);
      return b;
    },
    bindBuffer: (target: number, b: object | null) => {
      if (target === GL_CONSTS.PIXEL_PACK_BUFFER) activePbo = b ? (pboIds.get(b) ?? null) : null;
    },
    bufferData: (target: number) => {
      if (target === GL_CONSTS.PIXEL_PACK_BUFFER) pboBufferCount++;
    },
    deleteBuffer: () => {},
    getAttribLocation: () => {
      attribLocationCalls++;
      return 0;
    },
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    createTexture: () => ({ id: nextTexId++ }),
    activeTexture: (unit: number) => {
      activeTexUnit = unit - GL_CONSTS.TEXTURE0;
    },
    bindTexture: (_target: number, tex: { id?: number } | null) => {
      boundTexByUnit[activeTexUnit] = tex?.id ?? 0;
    },
    texParameteri: () => {},
    texImage2D: () => {},
    texStorage2D: (_t: number, _l: number, _fmt: number, w: number, h: number) => {
      texStorages.push({ w, h });
    },
    texSubImage2D: () => {
      texSubImageUnits.push(activeTexUnit);
    },
    generateMipmap: () => {},
    deleteTexture: () => {},
    createFramebuffer: () => {
      const f = { id: nextFboId++ };
      fboNames.set(f, `fbo-${f.id}`);
      return f;
    },
    bindFramebuffer: (_t: number, f: object | null) => {
      activeFbo = f ? (fboNames.get(f) ?? "fbo") : null;
    },
    framebufferTexture2D: (_t: number, _att: number, _tt: number, tex: { id?: number } | null) => {
      fboColorTexId = tex?.id ?? 0;
    },
    checkFramebufferStatus: () => GL_CONSTS.FRAMEBUFFER_COMPLETE,
    invalidateFramebuffer: () => {},
    deleteFramebuffer: () => {},
    getUniformLocation: (_p: object, name: string) => {
      uniformLocationCalls++;
      return { name };
    },
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: (loc: { name: string } | null, x: number, y: number) => {
      if (loc?.name === "uOrigin") currentOrigin = [x, y];
    },
    uniform3f: () => {},
    uniform4f: (loc: { name: string } | null, a: number, b: number, c: number, d: number) => {
      if (loc?.name === "uFrostPass") currentFrostPass = [a, b, c, d];
      if (loc?.name === "uMix") {
        mixShares.push(c);
        mixCalls.push({
          dx: a,
          dy: b,
          share: c,
          wasTex: boundTexByUnit[4] ?? 0,
          nextTex: boundTexByUnit[5] ?? 0,
          picTex: fboColorTexId,
        });
      }
    },
    pixelStorei: () => {},
    viewport: (x: number, y: number, w: number, h: number) => {
      viewport = [x, y, w, h];
    },
    enable: (cap: number) => {
      if (cap === GL_CONSTS.SCISSOR_TEST) scissorEnabled = true;
    },
    disable: (cap: number) => {
      if (cap === GL_CONSTS.SCISSOR_TEST) scissorEnabled = false;
    },
    scissor: (x: number, y: number, w: number, h: number) => {
      scissor = [x, y, w, h];
    },
    clearColor: () => {},
    clear: () => {
      events.push({
        kind: "clear",
        scissorEnabled,
        glW: glCanvasRef?.width ?? 0,
        glH: glCanvasRef?.height ?? 0,
      });
    },
    drawArrays: () => {
      events.push({
        kind: "draw",
        program: activeProgram,
        fbo: activeFbo,
        viewport: [...viewport] as [number, number, number, number],
        scissor: scissorEnabled ? ([...scissor] as [number, number, number, number]) : null,
        origin: currentOrigin ? ([...currentOrigin] as [number, number]) : null,
        frostPass: currentFrostPass ? ([...currentFrostPass] as [number, number, number, number]) : null,
        glW: glCanvasRef?.width ?? 0,
        glH: glCanvasRef?.height ?? 0,
      });
    },
    readPixels: (x: number, y: number, w: number, h: number) => {
      events.push({ kind: "readPixels", x, y, w, h });
      if (activePbo !== null) {
        lastReadPboId = activePbo;
        const diffs = queuedBatchDiffs[batchReadIndex++] ?? [];
        pboReadValues.set(activePbo, diffs);
      }
    },
    fenceSync:
      opts.pboAvailable === false
        ? undefined
        : () => {
            const id = nextSyncId++;
            const sync = { id };
            syncIds.set(sync, id);
            activeSyncs.add(id);
            pboBySync.set(id, lastReadPboId);
            events.push({ kind: "fenceSync", id });
            return sync;
          },
    clientWaitSync:
      opts.pboAvailable === false
        ? undefined
        : (sync: object) => {
            const id = syncIds.get(sync) ?? 0;
            events.push({ kind: "clientWaitSync", id });
            return syncResults.get(id) ?? GL_CONSTS.ALREADY_SIGNALED;
          },
    getBufferSubData:
      opts.pboAvailable === false
        ? undefined
        : (_target: number, _offset: number, dst: Uint8Array) => {
            events.push({ kind: "getBufferSubData", byteLength: dst.byteLength });
            const diffs = activePbo !== null ? (pboReadValues.get(activePbo) ?? []) : [];
            dst.fill(0);
            for (let i = 0; i < diffs.length && i * 4 < dst.length; i++) {
              dst[i * 4] = diffs[i]!;
            }
          },
    deleteSync: (sync: object | null) => {
      if (!sync) return;
      const id = syncIds.get(sync) ?? 0;
      activeSyncs.delete(id);
      events.push({ kind: "deleteSync", id });
    },
  };

  const makeMock2dCtx = (viewName?: string, trackGlance = false, canvas?: HTMLCanvasElement) => {
    const ctx = {
      canvas,
      globalCompositeOperation: "source-over",
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "low",
      fillStyle: "",
      setTransform: () => {},
      fillRect: () => {
        if (!canvas || typeof ctx.fillStyle !== "string") return;
        const rgba = parseAbsoluteRgba(ctx.fillStyle);
        if (rgba) {
          canvasFill.set(canvas, [
            Math.round(rgba[0] * 255),
            Math.round(rgba[1] * 255),
            Math.round(rgba[2] * 255),
            Math.round(rgba[3] * 255),
          ]);
        }
      },
      clearRect: (x: number, y: number, w: number, h: number) => {
        if (canvas) canvasFill.delete(canvas);
        if (viewName) events.push({ kind: "clearRect", view: viewName, args: [x, y, w, h] });
      },
      drawImage: (
        src: unknown,
        sx: number,
        sy: number,
        sw: number,
        sh: number,
        dx?: number,
        dy?: number,
        dw?: number,
        dh?: number,
      ) => {
        if (canvas && src && typeof src === "object") {
          const filled = canvasFill.get(src);
          if (filled) canvasFill.set(canvas, filled);
          else canvasFill.delete(canvas);
        }
        if (viewName && dx !== undefined && dy !== undefined && dw !== undefined && dh !== undefined) {
          events.push({
            kind: "drawImage",
            view: viewName,
            src: [sx, sy, sw, sh],
            dst: [dx, dy, dw, dh],
            glW: glCanvasRef?.width ?? 0,
            glH: glCanvasRef?.height ?? 0,
          });
        }
      },
      getImageData: (_x: number, _y: number, w: number, h: number) => {
        if (trackGlance) glanceGetImageDataCalls++;
        const data = new Uint8ClampedArray(w * h * 4);
        const filled = canvas ? canvasFill.get(canvas) : undefined;
        if (filled) {
          for (let i = 0; i < data.length; i += 4) {
            data[i] = filled[0];
            data[i + 1] = filled[1];
            data[i + 2] = filled[2];
            data[i + 3] = filled[3];
          }
        } else {
          data.fill(glanceImageByte);
        }
        return { data };
      },
    };
    return ctx as unknown as CanvasRenderingContext2D;
  };

  const origGetContext = HTMLCanvasElement.prototype.getContext;
  const origRaf = window.requestAnimationFrame;
  const origCancelRaf = window.cancelAnimationFrame;
  const origNow = performance.now;
  const origDprDesc = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");

  let nowMs = 1000;
  let rafId = 0;
  const rafQueue: { id: number; cb: FrameRequestCallback }[] = [];
  let createdCanvases = 0;

  window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = ++rafId;
    rafQueue.push({ id, cb });
    return id;
  }) as typeof window.requestAnimationFrame;
  window.cancelAnimationFrame = ((id: number) => {
    const idx = rafQueue.findIndex((item) => item.id === id);
    if (idx !== -1) rafQueue.splice(idx, 1);
  }) as typeof window.cancelAnimationFrame;
  performance.now = () => nowMs;
  Object.defineProperty(window, "devicePixelRatio", {
    configurable: true,
    writable: true,
    value: opts.dpr ?? 1,
  });

  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
    if (type === "webgl2") {
      glCanvasRef = this;
      if (opts.initialGlW !== undefined) this.width = opts.initialGlW;
      if (opts.initialGlH !== undefined) this.height = opts.initialGlH;
      const wDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "width");
      const hDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "height");
      if (wDesc?.get && wDesc?.set && hDesc?.get && hDesc?.set) {
        Object.defineProperty(this, "width", {
          configurable: true,
          get: () => wDesc.get!.call(this),
          set: (v: number) => {
            if (wDesc.get!.call(this) !== v) glResizeCount++;
            wDesc.set!.call(this, v);
          },
        });
        Object.defineProperty(this, "height", {
          configurable: true,
          get: () => hDesc.get!.call(this),
          set: (v: number) => {
            if (hDesc.get!.call(this) !== v) glResizeCount++;
            hDesc.set!.call(this, v);
          },
        });
      }
      return mockGl as unknown as WebGL2RenderingContext;
    }
    createdCanvases++;
    // The 5th 2D canvas created during createGlassEngine is the CPU glance canvas (after strip, back, front, around, probeCanvas is 6th).
    const trackGlance = createdCanvases === 5;
    return makeMock2dCtx(undefined, trackGlance, this);
  } as typeof HTMLCanvasElement.prototype.getContext;

  const engine = opts.useSingleton ? getGlassEngine() : createGlassEngine();
  if (!engine && !opts.allowNullEngine) throw new Error("createGlassEngine returned null");

  const makeView = (name: string, lensFn: (refresh: boolean) => GlassLens | null): GlassView => {
    const host = document.createElement("div");
    const canvas = document.createElement("canvas");
    host.append(canvas);
    document.body.append(host);
    const ctx = makeMock2dCtx(name, false, canvas);
    return {
      canvas,
      ctx,
      dirty: true,
      visible: true,
      step: () => false,
      lens: lensFn,
      drawn: () => {
        events.push({ kind: "drawn", view: name });
      },
      lost: () => {},
    };
  };

  const stepFrame = (advanceMs = 16) => {
    nowMs += advanceMs;
    const batch = rafQueue.splice(0);
    for (const item of batch) item.cb(nowMs);
    return batch.length;
  };

  const cleanup = () => {
    glCanvasRef?.dispatchEvent(new Event("webglcontextlost"));
    if (opts.useSingleton) {
      // Force restore failure so the module singleton is released cleanly between tests.
      failCreateProgram = true;
      glCanvasRef?.dispatchEvent(new Event("webglcontextrestored"));
      failCreateProgram = false;
    }
    HTMLCanvasElement.prototype.getContext = origGetContext;
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCancelRaf;
    performance.now = origNow;
    if (origDprDesc) Object.defineProperty(window, "devicePixelRatio", origDprDesc);
  };

  return {
    engine: engine!,
    rawEngine: engine,
    events,
    shaderSources,
    texStorages,
    queuedBatchDiffs,
    syncResults,
    activeSyncs,
    GL_CONSTS,
    bindAttribCalls,
    makeView,
    stepFrame,
    cleanup,
    get glCanvas() {
      return glCanvasRef!;
    },
    get pboBufferCount() {
      return pboBufferCount;
    },
    get glResizeCount() {
      return glResizeCount;
    },
    resetGlResizeCount() {
      glResizeCount = 0;
    },
    get glanceGetImageDataCalls() {
      return glanceGetImageDataCalls;
    },
    setGlanceImageByte(v: number) {
      glanceImageByte = v;
    },
    get pendingRafCount() {
      return rafQueue.length;
    },
    get linkStatusChecks() {
      return linkStatusChecks;
    },
    get completionChecks() {
      return completionChecks;
    },
    get uniformLocationCalls() {
      return uniformLocationCalls;
    },
    get attribLocationCalls() {
      return attribLocationCalls;
    },
    get deletedShaders() {
      return deletedShaders;
    },
    get deletedPrograms() {
      return deletedPrograms;
    },
    setCompletion(done: boolean, kind?: string) {
      if (kind === undefined) defaultCompletion = done;
      else completionByKind.set(kind, done);
    },
    setLinkStatus(ok: boolean, kind?: string) {
      if (kind === undefined) defaultLinkStatus = ok;
      else linkStatusByKind.set(kind, ok);
    },
    setContextLost(lost: boolean) {
      glContextLost = lost;
    },
    setFailCreateProgram(fail: boolean) {
      failCreateProgram = fail;
    },
    texSubImageUnits,
    mixShares,
    mixCalls,
  };
}

function makeLens(overrides: Partial<GlassLens> = {}): GlassLens {
  const width = overrides.width ?? 120;
  const height = overrides.height ?? 60;
  return {
    left: 0,
    top: 0,
    width,
    height,
    unit: 0.5,
    cx: width / 2,
    cy: height / 2,
    hx: width / 2 - 4,
    hy: height / 2 - 4,
    radius: 12,
    bodyX: 0,
    bevel: 12,
    shadow: 0,
    shadowSoftness: 8,
    shadowOffset: 4,
    strength: 1,
    color: [1, 1, 1],
    surface: [1, 1, 1],
    edgeClear: 0.5,
    cursorLight: false,
    pointerLight: false,
    screenX: width / 2,
    screenY: height / 2,
    ...overrides,
  };
}

type DrawEvent = Extract<RecordedEvent, { kind: "draw" }>;
const isDraw = (e: RecordedEvent, program?: string): e is DrawEvent =>
  e.kind === "draw" && (program === undefined || e.program === program);

describe("tiled WebGL-to-2D batch blit", () => {
  test("shelf-packs tiles into one WebGL pass with exact uOrigin, viewport, scissor, Y-flipped drawImage, and clearRect", () => {
    const h = setupMockGlEngine({ initialGlW: 300, initialGlH: 150, dpr: 1 });
    try {
      const fragSrc = h.shaderSources.find((s) => s.includes("uOrigin")) ?? "";
      expect(fragSrc).toContain("uniform vec2 uSize, uOrigin");
      expect(fragSrc).toContain("gl_FragCoord.xy - uOrigin");
      // Every gl_FragCoord usage in FRAGMENT must subtract uOrigin.
      const rawFragCoords = fragSrc.match(/gl_FragCoord\b[^\n]*/g) ?? [];
      expect(rawFragCoords.length).toBeGreaterThan(0);
      for (const line of rawFragCoords) {
        expect(line).toContain("gl_FragCoord.xy - uOrigin");
      }

      const v0 = h.makeView("v0", () => makeLens({ width: 120, height: 60 }));
      const v1 = h.makeView("v1", () => makeLens({ width: 140, height: 60 }));
      const v2 = h.makeView("v2", () => makeLens({ width: 120, height: 80 }));
      h.engine.add(v0);
      h.engine.add(v1);
      h.engine.add(v2);

      h.stepFrame();

      const clears = h.events.filter((e) => e.kind === "clear");
      const draws = h.events.filter((e): e is DrawEvent => isDraw(e, "lens"));
      const blits = h.events.filter((e) => e.kind === "drawImage");
      const clearRects = h.events.filter((e) => e.kind === "clearRect");
      const drawns = h.events.filter((e) => e.kind === "drawn");

      expect(clears).toEqual([{ kind: "clear", scissorEnabled: false, glW: 300, glH: 150 }]);
      expect(draws.length).toBe(3);
      expect(blits.length).toBe(3);
      expect(clearRects.length).toBe(3);
      expect(drawns.map((d) => d.view)).toEqual(["v0", "v1", "v2"]);

      // All 3 WebGL draws happen before any 2D drawImage copy (single-pass batching).
      const lastDrawIdx = h.events.findLastIndex((e) => e.kind === "draw" && e.program === "lens");
      const firstBlitIdx = h.events.findIndex((e) => e.kind === "drawImage");
      expect(lastDrawIdx).toBeLessThan(firstBlitIdx);

      // Exact shelf-packed origins, viewports, and scissors (bottom-left WebGL coordinates).
      expect(draws[0]!.origin).toEqual([0, 0]);
      expect(draws[0]!.viewport).toEqual([0, 0, 120, 60]);
      expect(draws[0]!.scissor).toEqual([0, 0, 120, 60]);

      expect(draws[1]!.origin).toEqual([120, 0]);
      expect(draws[1]!.viewport).toEqual([120, 0, 140, 60]);
      expect(draws[1]!.scissor).toEqual([120, 0, 140, 60]);

      expect(draws[2]!.origin).toEqual([0, 60]);
      expect(draws[2]!.viewport).toEqual([0, 60, 120, 80]);
      expect(draws[2]!.scissor).toEqual([0, 60, 120, 80]);

      // Exact Y-flipped 2D drawImage source rects: srcY = glCanvas.height (150) - tileY - tileH.
      expect(blits[0]).toMatchObject({ view: "v0", src: [0, 90, 120, 60], dst: [0, 0, 120, 60] });
      expect(blits[1]).toMatchObject({ view: "v1", src: [120, 90, 140, 60], dst: [0, 0, 140, 60] });
      expect(blits[2]).toMatchObject({ view: "v2", src: [0, 10, 120, 80], dst: [0, 0, 120, 80] });

      // Every destination canvas is cleared immediately before drawImage.
      for (const name of ["v0", "v1", "v2"]) {
        const crIdx = h.events.findIndex((e) => e.kind === "clearRect" && e.view === name);
        const diIdx = h.events.findIndex((e) => e.kind === "drawImage" && e.view === name);
        const dnIdx = h.events.findIndex((e) => e.kind === "drawn" && e.view === name);
        expect(crIdx).toBeGreaterThan(-1);
        expect(crIdx).toBeLessThan(diIdx);
        expect(diIdx).toBeLessThan(dnIdx);
      }
    } finally {
      h.cleanup();
    }
  });

  test("translates shownOf sub-rects, resets uOrigin during frost pre-pass, and patches FRAGMENT_LITE", () => {
    const h = setupMockGlEngine({ initialGlW: 1024, initialGlH: 512, dpr: 1 });
    try {
      const lead = h.makeView("lead", () => makeLens({ width: 100, height: 60 }));
      // Large canvas with a tiny centered body so shownOf() returns a strict sub-rect.
      const sub = h.makeView("sub", () =>
        makeLens({ width: 400, height: 100, cx: 200, cy: 50, hx: 20, hy: 20, shadow: 0 }),
      );
      // Large softly frosted card so FROST_PASS triggers at a non-zero tile origin.
      const frosted = h.makeView("frosted", () =>
        makeLens({
          width: 440,
          height: 400,
          cx: 220,
          cy: 200,
          hx: 210,
          hy: 190,
          refraction: {
            paint: () => {},
            refract: 8,
            magnify: 0,
            dispersion: 0,
            blurCenter: 0,
            blurEdge: 0,
            frost: 0.2,
            blur: 10,
          },
        }),
      );
      h.engine.add(lead);
      h.engine.add(sub);
      h.engine.add(frosted);
      h.stepFrame();

      const lensDraws = h.events.filter((e): e is DrawEvent => isDraw(e, "lens"));
      // Draws: lead (main), sub (main), frosted (pre-pass), frosted (main).
      expect(lensDraws.length).toBe(4);

      // Sub-rect view: body spans [180..220] x [30..70] padded by SHOWN.pad=3 and even-aligned for 2x2 quad parity
      // -> { x: 176, y: 27, w: 47, h: 47 }.
      const subDraw = lensDraws[1]!;
      expect(subDraw.viewport).toEqual([100, 0, 47, 47]);
      expect(subDraw.scissor).toEqual([100, 0, 47, 47]);
      // uOrigin = (tileX - only.x, tileY - (devH - only.y - only.h)) = (100 - 176, 0 - (100 - 27 - 47)) = (-76, -26).
      expect(subDraw.origin).toEqual([-76, -26]);
      const subClear = h.events.find((e) => e.kind === "clearRect" && e.view === "sub");
      const subBlit = h.events.find((e) => e.kind === "drawImage" && e.view === "sub");
      expect(subClear).toMatchObject({ args: [0, 0, 400, 100] });
      expect(subBlit).toMatchObject({
        src: [100, 512 - 0 - 47, 47, 47],
        dst: [176, 27, 47, 47],
      });

      // Frosted card: pre-pass runs with uOrigin = (0, 0) into frostPic FBO, main pass uses even-aligned tile origin (148, 0).
      const frostPre = lensDraws[2]!;
      const frostMain = lensDraws[3]!;
      expect(frostPre.fbo).not.toBeNull();
      expect(frostPre.frostPass?.[0]).toBe(1);
      expect(frostPre.origin).toEqual([0, 0]);
      expect(frostMain.fbo).toBeNull();
      expect(frostMain.frostPass?.[0]).toBe(2);
      expect(frostMain.origin).toEqual([148, 0]);
      expect(frostMain.viewport).toEqual([148, 0, 440, 400]);
    } finally {
      h.cleanup();
    }

    // Software WebGL (FRAGMENT_LITE) must also subtract uOrigin from every gl_FragCoord read.
    const sw = setupMockGlEngine({
      renderer: "Google SwiftShader",
      initialGlW: 300,
      initialGlH: 150,
      dpr: 2,
    });
    try {
      const liteSrc = sw.shaderSources.find((s) => s.includes("uOrigin")) ?? "";
      expect(liteSrc).toContain("uniform vec2 uSize, uOrigin");
      const rawFragCoords = liteSrc.match(/gl_FragCoord\b[^\n]*/g) ?? [];
      expect(rawFragCoords.length).toBeGreaterThan(0);
      for (const line of rawFragCoords) {
        expect(line).toContain("gl_FragCoord.xy - uOrigin");
      }
    } finally {
      sw.cleanup();
    }
  });

  test("flushes cleanly across multiple batches on overflow and falls back safely for oversized lenses", () => {
    const h = setupMockGlEngine({
      maxTexSize: 512,
      maxRbSize: 512,
      maxVpDims: [512, 512],
      initialGlW: 512,
      initialGlH: 512,
      dpr: 1,
    });
    try {
      const views: GlassView[] = [];
      for (let i = 0; i < 10; i++) {
        const v = h.makeView(`v${i}`, () => makeLens({ width: 200, height: 200 }));
        views.push(v);
        h.engine.add(v);
      }

      h.stepFrame();

      // Bounded at 512x512 -> 0 resizes, 4 tiles per batch -> 3 batches (4 + 4 + 2).
      expect(h.glCanvas.width).toBe(512);
      expect(h.glCanvas.height).toBe(512);
      expect(h.glResizeCount).toBe(0);

      const clears = h.events.filter((e) => e.kind === "clear");
      expect(clears.length).toBe(3);

      // Verify exact batch boundaries: 4 draws -> 4 blits -> clear -> 4 draws -> 4 blits -> clear -> 2 draws -> 2 blits.
      const seq = h.events
        .filter(
          (e) => e.kind === "clear" || (e.kind === "draw" && e.program === "lens") || e.kind === "drawImage",
        )
        .map((e) => e.kind);
      expect(seq).toEqual([
        "clear",
        "draw",
        "draw",
        "draw",
        "draw",
        "drawImage",
        "drawImage",
        "drawImage",
        "drawImage",
        "clear",
        "draw",
        "draw",
        "draw",
        "draw",
        "drawImage",
        "drawImage",
        "drawImage",
        "drawImage",
        "clear",
        "draw",
        "draw",
        "drawImage",
        "drawImage",
      ]);

      // Oversized lens fallback: remove old views, queue 1 normal + 1 oversized (600x200 > 512) + 1 normal.
      for (const v of views) h.engine.remove(v);
      h.events.length = 0;

      const before = h.makeView("before", () => makeLens({ width: 100, height: 100 }));
      const huge = h.makeView("huge", () => makeLens({ width: 600, height: 200 }));
      const after = h.makeView("after", () => makeLens({ width: 100, height: 100 }));
      h.engine.add(before);
      h.engine.add(huge);
      h.engine.add(after);
      h.stepFrame();

      // `before` must be flushed BEFORE `huge` resizes glCanvas to 600x512.
      const beforeBlit = h.events.find((e) => e.kind === "drawImage" && e.view === "before");
      const hugeDraw = h.events.find(
        (e) => e.kind === "draw" && e.program === "lens" && e.viewport[2] === 600,
      );
      const hugeBlit = h.events.find((e) => e.kind === "drawImage" && e.view === "huge");
      const afterBlit = h.events.find((e) => e.kind === "drawImage" && e.view === "after");

      expect(beforeBlit).toMatchObject({ glW: 512, glH: 512, src: [0, 412, 100, 100] });
      expect(hugeDraw).toMatchObject({ origin: [0, 0], viewport: [0, 0, 600, 200], glW: 600, glH: 512 });
      expect(hugeBlit).toMatchObject({ glW: 600, glH: 512, src: [0, 312, 600, 200], dst: [0, 0, 600, 200] });
      expect(afterBlit).toMatchObject({ glW: 600, glH: 512, src: [0, 412, 100, 100], dst: [0, 0, 100, 100] });

      const beforeBlitIdx = h.events.indexOf(beforeBlit!);
      const hugeDrawIdx = h.events.indexOf(hugeDraw!);
      const hugeBlitIdx = h.events.indexOf(hugeBlit!);
      const afterBlitIdx = h.events.indexOf(afterBlit!);
      expect(beforeBlitIdx).toBeLessThan(hugeDrawIdx);
      expect(hugeDrawIdx).toBeLessThan(hugeBlitIdx);
      expect(hugeBlitIdx).toBeLessThan(afterBlitIdx);
    } finally {
      h.cleanup();
    }
  });

  test("handles DPR resize and WebGL context loss safely without corrupting batch state", () => {
    const h = setupMockGlEngine({ initialGlW: 512, initialGlH: 512, dpr: 1 });
    try {
      let lostCalled = 0;
      const v = h.makeView("dpr-view", () => makeLens({ width: 100, height: 50 }));
      v.lost = () => {
        lostCalled++;
      };
      h.engine.add(v);
      h.stepFrame();
      expect(v.canvas.width).toBe(100);
      expect(v.canvas.height).toBe(50);

      // Switch DPR to 2 and redraw.
      h.events.length = 0;
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, writable: true, value: 2 });
      v.dirty = true;
      h.engine.wake();
      h.stepFrame();

      expect(v.canvas.width).toBe(200);
      expect(v.canvas.height).toBe(100);
      const blit = h.events.find((e) => e.kind === "drawImage" && e.view === "dpr-view");
      expect(blit).toMatchObject({ src: [0, 512 - 100, 200, 100], dst: [0, 0, 200, 100] });

      // Context loss notifies view, clears canvas, and stops subsequent frames.
      h.events.length = 0;
      h.glCanvas.dispatchEvent(new Event("webglcontextlost"));
      expect(lostCalled).toBe(1);
      expect(h.events.some((e) => e.kind === "clearRect" && e.view === "dpr-view")).toBe(true);

      h.events.length = 0;
      v.dirty = true;
      h.engine.wake();
      h.stepFrame();
      expect(h.events.length).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("skips pending blit and drawn callback when a lens is removed or resized before flushBlits", () => {
    // Case 1: lens A is queued in the batch, then removed during lens B's step() in the same frame.
    const h1 = setupMockGlEngine({ initialGlW: 512, initialGlH: 256, dpr: 1 });
    try {
      const a = h1.makeView("A", () => makeLens({ width: 120, height: 60 }));
      const b = h1.makeView("B", () => makeLens({ width: 120, height: 60 }));
      b.step = () => {
        h1.engine.remove(a);
        return false;
      };
      h1.engine.add(a);
      h1.engine.add(b);
      h1.stepFrame();

      expect(h1.events.filter((e) => e.kind === "clearRect" && e.view === "A")).toEqual([]);
      expect(h1.events.filter((e) => e.kind === "drawImage" && e.view === "A")).toEqual([]);
      expect(h1.events.filter((e) => e.kind === "drawn" && e.view === "A")).toEqual([]);
      expect(h1.events.filter((e) => e.kind === "drawImage" && e.view === "B").length).toBe(1);
      expect(h1.events.filter((e) => e.kind === "drawn" && e.view === "B").length).toBe(1);
    } finally {
      h1.cleanup();
    }

    // Case 2: lens A is queued at 120x60, then its destination canvas is resized to 240x120 during lens B's step().
    const h2 = setupMockGlEngine({ initialGlW: 512, initialGlH: 256, dpr: 1 });
    try {
      const a = h2.makeView("A", () => makeLens({ width: 120, height: 60 }));
      const b = h2.makeView("B", () => makeLens({ width: 120, height: 60 }));
      b.step = () => {
        a.canvas.width = 240;
        a.canvas.height = 120;
        return false;
      };
      h2.engine.add(a);
      h2.engine.add(b);
      h2.stepFrame();

      expect(h2.events.filter((e) => e.kind === "clearRect" && e.view === "A")).toEqual([]);
      expect(h2.events.filter((e) => e.kind === "drawImage" && e.view === "A")).toEqual([]);
      expect(h2.events.filter((e) => e.kind === "drawn" && e.view === "A")).toEqual([]);
      expect(h2.events.filter((e) => e.kind === "drawImage" && e.view === "B").length).toBe(1);
      expect(h2.events.filter((e) => e.kind === "drawn" && e.view === "B").length).toBe(1);
    } finally {
      h2.cleanup();
    }
  });

  test("skips remaining pending blits and drawn callbacks when an earlier lens drawn() removes, resizes, or loses context", () => {
    // Case 1: A.drawn() removes B in the same batch -> B gets zero clearRect/drawImage/drawn.
    const h1 = setupMockGlEngine({ initialGlW: 512, initialGlH: 256, dpr: 1 });
    try {
      const a = h1.makeView("A", () => makeLens({ width: 120, height: 60 }));
      const b = h1.makeView("B", () => makeLens({ width: 120, height: 60 }));
      const origDrawnA = a.drawn;
      a.drawn = () => {
        origDrawnA?.();
        h1.engine.remove(b);
      };
      h1.engine.add(a);
      h1.engine.add(b);
      h1.stepFrame();

      expect(h1.events.filter((e) => e.kind === "drawImage" && e.view === "A").length).toBe(1);
      expect(h1.events.filter((e) => e.kind === "drawn" && e.view === "A").length).toBe(1);
      expect(h1.events.filter((e) => e.kind === "clearRect" && e.view === "B")).toEqual([]);
      expect(h1.events.filter((e) => e.kind === "drawImage" && e.view === "B")).toEqual([]);
      expect(h1.events.filter((e) => e.kind === "drawn" && e.view === "B")).toEqual([]);
    } finally {
      h1.cleanup();
    }

    // Case 2: A.drawn() resizes B's destination canvas to 240x120 -> B gets zero clearRect/drawImage/drawn.
    const h2 = setupMockGlEngine({ initialGlW: 512, initialGlH: 256, dpr: 1 });
    try {
      const a = h2.makeView("A", () => makeLens({ width: 120, height: 60 }));
      const b = h2.makeView("B", () => makeLens({ width: 120, height: 60 }));
      const origDrawnA = a.drawn;
      a.drawn = () => {
        origDrawnA?.();
        b.canvas.width = 240;
        b.canvas.height = 120;
      };
      h2.engine.add(a);
      h2.engine.add(b);
      h2.stepFrame();

      expect(h2.events.filter((e) => e.kind === "drawImage" && e.view === "A").length).toBe(1);
      expect(h2.events.filter((e) => e.kind === "drawn" && e.view === "A").length).toBe(1);
      expect(h2.events.filter((e) => e.kind === "clearRect" && e.view === "B")).toEqual([]);
      expect(h2.events.filter((e) => e.kind === "drawImage" && e.view === "B")).toEqual([]);
      expect(h2.events.filter((e) => e.kind === "drawn" && e.view === "B")).toEqual([]);
    } finally {
      h2.cleanup();
    }

    // Case 3: A.drawn() triggers webglcontextlost -> B gets zero drawImage/drawn.
    const h3 = setupMockGlEngine({ initialGlW: 512, initialGlH: 256, dpr: 1 });
    try {
      const a = h3.makeView("A", () => makeLens({ width: 120, height: 60 }));
      const b = h3.makeView("B", () => makeLens({ width: 120, height: 60 }));
      const origDrawnA = a.drawn;
      a.drawn = () => {
        origDrawnA?.();
        h3.glCanvas.dispatchEvent(new Event("webglcontextlost"));
      };
      h3.engine.add(a);
      h3.engine.add(b);
      h3.stepFrame();

      expect(h3.events.filter((e) => e.kind === "drawImage" && e.view === "A").length).toBe(1);
      expect(h3.events.filter((e) => e.kind === "drawImage" && e.view === "B")).toEqual([]);
      expect(h3.events.filter((e) => e.kind === "drawn" && e.view === "B")).toEqual([]);
    } finally {
      h3.cleanup();
    }

    // Case 4: A.drawn() removes and re-adds B with identical parameters -> B skips cancelled frame, then renders on the next frame.
    const h4 = setupMockGlEngine({ initialGlW: 512, initialGlH: 256, dpr: 1 });
    try {
      const a = h4.makeView("A", () => makeLens({ width: 120, height: 60 }));
      const b = h4.makeView("B", () => makeLens({ width: 120, height: 60 }));
      let removedOnce = false;
      const origDrawnA = a.drawn;
      a.drawn = () => {
        origDrawnA?.();
        if (!removedOnce) {
          removedOnce = true;
          h4.engine.remove(b);
          b.dirty = true;
          h4.engine.add(b);
        }
      };
      h4.engine.add(a);
      h4.engine.add(b);
      h4.stepFrame();

      expect(h4.events.filter((e) => e.kind === "drawImage" && e.view === "B")).toEqual([]);
      expect(h4.events.filter((e) => e.kind === "drawn" && e.view === "B")).toEqual([]);

      // Next scheduled frame must render B even though its uniforms and layer match the cancelled draw.
      h4.events.length = 0;
      h4.stepFrame();
      expect(h4.events.filter((e) => e.kind === "drawImage" && e.view === "B").length).toBe(1);
      expect(h4.events.filter((e) => e.kind === "drawn" && e.view === "B").length).toBe(1);
    } finally {
      h4.cleanup();
    }
  });
});

describe("coalesced 64x1 glanceProbe batch readback", () => {
  const reflectedLens = () =>
    makeLens({
      width: 100,
      height: 50,
      refraction: {
        paint: () => {},
        refract: 8,
        magnify: 0,
        dispersion: 0,
        blurCenter: 0,
        blurEdge: 0,
        frost: 0,
      },
      reflection: {
        paint: () => {},
        height: 50,
      },
    });

  test("coalesces multiple lenses into a single 64x1 FBO/PBO readback and preserves settle/fade/redirect parity", () => {
    const h = setupMockGlEngine({ initialGlW: 1024, initialGlH: 512, dpr: 1 });
    try {
      const views = ["r0", "r1", "r2", "r3"].map((name) => h.makeView(name, reflectedLens));
      for (const v of views) h.engine.add(v);

      // Frame 1: initial reflection pictures (creates 64x1 glanceDiff strip texture, no probes yet).
      h.stepFrame(16);
      expect(h.texStorages.some((s) => s.w === 64 && s.h === 1)).toBe(true);
      expect(h.events.filter((e) => e.kind === "readPixels").length).toBe(0);

      // Frame 2 (> AROUND_EVERY = 400ms later): all 4 views take new reflection pictures -> 1 batched readback.
      h.events.length = 0;
      h.queuedBatchDiffs.push([0, 2, 3, 40]); // r0 & r1 <= GLANCE_APART (settle), r2 & r3 > GLANCE_APART (fade)
      for (const v of views) v.dirty = true;
      h.engine.wake();
      h.stepFrame(500);

      const diffDraws = h.events.filter((e): e is DrawEvent => isDraw(e, "glanceDiff"));
      expect(diffDraws.map((d) => d.viewport)).toEqual([
        [0, 0, 1, 1],
        [1, 0, 1, 1],
        [2, 0, 1, 1],
        [3, 0, 1, 1],
      ]);
      expect(diffDraws.map((d) => d.scissor)).toEqual([
        [0, 0, 1, 1],
        [1, 0, 1, 1],
        [2, 0, 1, 1],
        [3, 0, 1, 1],
      ]);
      expect(h.events.filter((e) => e.kind === "readPixels")).toEqual([
        { kind: "readPixels", x: 0, y: 0, w: 4, h: 1 },
      ]);
      expect(h.events.filter((e) => e.kind === "fenceSync").length).toBe(1);

      // Frame 3: single coalesced poll at start of runFrame settles r0 & r1 and keeps r2 & r3 fading.
      h.events.length = 0;
      h.stepFrame(16);
      expect(h.events.filter((e) => e.kind === "clientWaitSync").length).toBe(1);
      expect(h.events.filter((e) => e.kind === "getBufferSubData")).toEqual([
        { kind: "getBufferSubData", byteLength: 16 },
      ]);
      // Only r2 and r3 should mix (2 mix draws), while r0 and r1 settled and still redrew their settled picture (4 blits).
      expect(h.events.filter((e) => e.kind === "draw" && e.program === "mix").length).toBe(2);
      expect(h.events.filter((e) => e.kind === "drawImage").length).toBe(4);

      // Frame 4: r0 and r1 are completely idle; only r2 and r3 remain turning and mixing.
      h.events.length = 0;
      h.stepFrame(16);
      expect(h.events.filter((e) => e.kind === "drawImage").map((e) => e.view)).toEqual(["r2", "r3"]);
      expect(h.events.filter((e) => e.kind === "draw" && e.program === "mix").length).toBe(2);

      // Redirect probe test: mid-fade (> AROUND_EVERY = 400ms but < MIRROR.fade = 600ms), refresh r2 & r3.
      // r2 gets diff=1 (no redirect), r3 gets diff=30 (redirect resets fade start time).
      h.events.length = 0;
      h.queuedBatchDiffs.push([1, 30]);
      views[2]!.dirty = true;
      views[3]!.dirty = true;
      h.engine.wake();
      h.stepFrame(420);
      expect(h.events.filter((e) => e.kind === "readPixels")).toEqual([
        { kind: "readPixels", x: 0, y: 0, w: 2, h: 1 },
      ]);

      // Frame 6: poll resolves redirect batch; then advance 200ms so original fade (started at frame 2) finishes for r2
      // while redirected fade for r3 is still mid-fade!
      h.events.length = 0;
      h.stepFrame(16);
      expect(h.events.filter((e) => e.kind === "getBufferSubData")).toEqual([
        { kind: "getBufferSubData", byteLength: 8 },
      ]);

      h.events.length = 0;
      h.stepFrame(250);
      // r2 reached share >= 1 and settled (0 mix); r3 was redirected at frame 5 so it is still mixing (1 mix)!
      expect(h.events.filter((e) => e.kind === "draw" && e.program === "mix").length).toBe(1);

      // Next frame: only r3 keeps turning.
      h.events.length = 0;
      h.stepFrame(16);
      expect(h.events.filter((e) => e.kind === "drawImage").map((e) => e.view)).toEqual(["r3"]);
    } finally {
      h.cleanup();
    }
  });

  test("chunks more than 64 simultaneous glanceProbes into multiple 64x1 strip readbacks", () => {
    const h = setupMockGlEngine({ initialGlW: 2048, initialGlH: 2048, dpr: 1 });
    try {
      const views: GlassView[] = [];
      for (let i = 0; i < 70; i++) {
        const v = h.makeView(`g${i}`, reflectedLens);
        views.push(v);
        h.engine.add(v);
      }

      // Frame 1: initial reflection pictures.
      h.stepFrame(16);

      // Frame 2: all 70 lenses take new reflection pictures -> 64-slot strip + 6-slot strip.
      h.events.length = 0;
      const chunk1 = new Array<number>(64).fill(0);
      chunk1[0] = 25; // g0 keeps fading
      const chunk2 = new Array<number>(6).fill(0);
      chunk2[5] = 25; // g69 keeps fading
      h.queuedBatchDiffs.push(chunk1, chunk2);
      for (const v of views) v.dirty = true;
      h.engine.wake();
      h.stepFrame(500);

      expect(h.events.filter((e) => e.kind === "readPixels")).toEqual([
        { kind: "readPixels", x: 0, y: 0, w: 64, h: 1 },
        { kind: "readPixels", x: 0, y: 0, w: 6, h: 1 },
      ]);
      expect(h.events.filter((e) => e.kind === "fenceSync").length).toBe(2);

      // Frame 3: polls both batches once at start of runFrame -> only g0 and g69 keep mixing.
      h.events.length = 0;
      h.stepFrame(16);
      expect(h.events.filter((e) => e.kind === "clientWaitSync").length).toBe(2);
      expect(h.events.filter((e) => e.kind === "getBufferSubData")).toEqual([
        { kind: "getBufferSubData", byteLength: 256 },
        { kind: "getBufferSubData", byteLength: 24 },
      ]);
      expect(h.events.filter((e) => e.kind === "draw" && e.program === "mix").length).toBe(2);

      // Frame 4: only g0 and g69 remain turning.
      h.events.length = 0;
      h.stepFrame(16);
      expect(h.events.filter((e) => e.kind === "drawImage").map((e) => e.view)).toEqual(["g0", "g69"]);
    } finally {
      h.cleanup();
    }
  });

  test("falls back cleanly to CPU glanceOf when WebGL2 PBO/sync is unavailable", () => {
    const h = setupMockGlEngine({ initialGlW: 512, initialGlH: 256, dpr: 1, pboAvailable: false });
    try {
      const v = h.makeView("cpu-fallback", reflectedLens);
      h.engine.add(v);

      // Frame 1: initial picture captured on CPU glance canvas.
      h.setGlanceImageByte(10);
      h.stepFrame(16);
      expect(h.glanceGetImageDataCalls).toBe(1);
      expect(h.events.filter((e) => e.kind === "readPixels").length).toBe(0);

      // Frame 2: identical pixels -> CPU fallback skips fade (0 mix draws).
      h.events.length = 0;
      v.dirty = true;
      h.engine.wake();
      h.stepFrame(500);
      expect(h.glanceGetImageDataCalls).toBe(2);
      expect(h.events.filter((e) => e.kind === "draw" && e.program === "glanceDiff").length).toBe(0);
      expect(h.events.filter((e) => e.kind === "draw" && e.program === "mix").length).toBe(0);

      // Frame 3: changed pixels (> GLANCE_APART) -> CPU fallback starts fade (mix draws).
      h.events.length = 0;
      h.setGlanceImageByte(80);
      v.dirty = true;
      h.engine.wake();
      h.stepFrame(500);
      expect(h.glanceGetImageDataCalls).toBe(3);
      expect(h.events.filter((e) => e.kind === "draw" && e.program === "mix").length).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  test("immediately deletes sync fence and releases PBO when last probe in timed-out batch is removed while idle, and keeps polling live probes", () => {
    // Case 1: single non-button lens times out while invisible, then is removed while engine is idle -> immediate release.
    const h1 = setupMockGlEngine({ initialGlW: 512, initialGlH: 256, dpr: 1 });
    try {
      const v = h1.makeView("solo", reflectedLens);
      h1.engine.add(v);
      h1.stepFrame(16);

      // Second capture after 500ms creates sync #1 and PBO #1.
      h1.queuedBatchDiffs.push([0]);
      h1.syncResults.set(1, h1.GL_CONSTS.TIMEOUT_EXPIRED);
      v.dirty = true;
      h1.engine.wake();
      h1.stepFrame(500);
      expect(h1.activeSyncs.has(1)).toBe(true);
      expect(h1.pboBufferCount).toBe(1);

      // Hide lens and step: clientWaitSync returns TIMEOUT_EXPIRED; live batch stays pending and schedules a follow-up frame.
      h1.events.length = 0;
      v.visible = false;
      h1.stepFrame(16);
      expect(h1.activeSyncs.has(1)).toBe(true);
      expect(h1.pendingRafCount).toBe(1);

      // Remove the sole lens without stepping another frame -> sync #1 must be deleted and PBO returned to pool immediately.
      h1.events.length = 0;
      h1.engine.remove(v);
      expect(h1.activeSyncs.size).toBe(0);
      expect(h1.events.filter((e) => e.kind === "deleteSync")).toEqual([{ kind: "deleteSync", id: 1 }]);

      // Stepping the queued rAF sees no in-flight batches (no clientWaitSync) and does not schedule another frame.
      h1.events.length = 0;
      h1.stepFrame(16);
      expect(h1.events.filter((e) => e.kind === "clientWaitSync")).toEqual([]);
      expect(h1.pendingRafCount).toBe(0);

      // A new lens probing later reuses the pooled PBO (still only 1 PBO allocated total).
      const v2 = h1.makeView("reuser", reflectedLens);
      h1.engine.add(v2);
      h1.stepFrame(16);
      h1.queuedBatchDiffs.push([0]);
      v2.dirty = true;
      h1.engine.wake();
      h1.stepFrame(500);
      expect(h1.pboBufferCount).toBe(1);
    } finally {
      h1.cleanup();
    }

    // Case 2: live invisible lens whose timed-out batch later signals resolves on the scheduled follow-up frame and then idles.
    const h2 = setupMockGlEngine({ initialGlW: 512, initialGlH: 256, dpr: 1 });
    try {
      const v = h2.makeView("hidden-live", reflectedLens);
      h2.engine.add(v);
      h2.stepFrame(16);

      h2.queuedBatchDiffs.push([0]);
      h2.syncResults.set(1, h2.GL_CONSTS.TIMEOUT_EXPIRED);
      v.dirty = true;
      h2.engine.wake();
      h2.stepFrame(500);
      expect(h2.activeSyncs.has(1)).toBe(true);

      // Frame 3: lens is invisible and fence times out -> schedules follow-up frame so live probe does not stall permanently.
      v.visible = false;
      h2.stepFrame(16);
      expect(h2.activeSyncs.has(1)).toBe(true);
      expect(h2.pendingRafCount).toBe(1);

      // Frame 4: fence signals -> batch resolves, sync #1 deleted, engine returns to idle (0 pending rAFs).
      h2.events.length = 0;
      h2.syncResults.set(1, h2.GL_CONSTS.ALREADY_SIGNALED);
      h2.stepFrame(16);
      expect(h2.activeSyncs.size).toBe(0);
      expect(h2.events.filter((e) => e.kind === "deleteSync")).toEqual([{ kind: "deleteSync", id: 1 }]);
      expect(h2.pendingRafCount).toBe(0);
    } finally {
      h2.cleanup();
    }
  });
});

describe("frame-scoped dom-snapshot cache lifecycle in engine", () => {
  test("shares cached rects across views within one frame and clears cache on frame end", () => {
    const h = setupMockGlEngine({ initialGlW: 512, initialGlH: 256, dpr: 1 });
    try {
      const target = document.createElement("div");
      document.body.append(target);
      let rectReads = 0;
      let top = 10;
      target.getBoundingClientRect = () => {
        rectReads++;
        return {
          left: 0,
          top,
          width: 100,
          height: 40,
          right: 100,
          bottom: top + 40,
          x: 0,
          y: top,
          toJSON: () => ({}),
        } as DOMRect;
      };

      const seenTops: number[] = [];
      const makeLens = () => ({
        left: 0,
        top: 0,
        width: 80,
        height: 40,
        unit: 40 / 120,
        cx: 40,
        cy: 20,
        hx: 30,
        hy: 15,
        radius: 15,
        bodyX: 0,
        bevel: 40,
        shadow: 0,
        shadowSoftness: 10,
        shadowOffset: 0,
        strength: 1,
        color: [1, 1, 1] as [number, number, number],
        surface: [1, 1, 1] as [number, number, number],
        edgeClear: 0.2,
        cursorLight: false,
        screenX: 40,
        screenY: 20,
        refraction: {
          paint: () => {
            seenTops.push(getCachedRect(target).top);
            return true;
          },
          refract: 20,
          magnify: 0,
          dispersion: 0.1,
          blurCenter: 0.35,
          blurEdge: 2.2,
          frost: 0.5,
        },
      });

      const v1 = h.makeView("v1", makeLens);
      const v2 = h.makeView("v2", makeLens);
      h.engine.add(v1);
      h.engine.add(v2);

      // Frame 1: both views read getCachedRect(target) -> only 1 DOM read inside the frame.
      h.stepFrame(16);
      expect(rectReads).toBe(1);
      expect(seenTops).toEqual([10, 10]);

      // Between frames, target moves; frame 2 must read the fresh rect, not stale frame-1 cache.
      top = 95;
      seenTops.length = 0;
      v1.repaint = true;
      v2.repaint = true;
      h.engine.wake();
      h.stepFrame(16);
      expect(rectReads).toBe(2);
      expect(seenTops).toEqual([95, 95]);
    } finally {
      h.cleanup();
    }
  });

  test("S7: invalidates frame dom-snapshot cache immediately after v.drawn() in oversized and batched paths", () => {
    const h = setupMockGlEngine({
      maxTexSize: 4096,
      maxRbSize: 4096,
      maxVpDims: [4096, 4096],
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
    });
    try {
      const child = document.createElement("div");
      document.body.append(child);
      let childLeft = 0;
      child.getBoundingClientRect = () =>
        ({
          left: childLeft,
          top: 0,
          width: 60,
          height: 60,
          right: childLeft + 60,
          bottom: 60,
          x: childLeft,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;

      const seenLefts: number[] = [];
      const makeLens = (width: number) => () => ({
        left: 0,
        top: 0,
        width,
        height: 60,
        unit: 60 / 120,
        cx: width / 2,
        cy: 30,
        hx: width / 2 - 4,
        hy: 26,
        radius: 12,
        bodyX: 0,
        bevel: 40,
        shadow: 0,
        shadowSoftness: 10,
        shadowOffset: 0,
        strength: 1,
        color: [1, 1, 1] as [number, number, number],
        surface: [1, 1, 1] as [number, number, number],
        edgeClear: 0.2,
        cursorLight: false,
        screenX: width / 2,
        screenY: 30,
        refraction: {
          paint: () => {
            seenLefts.push(getCachedRect(child).left);
            return true;
          },
          refract: 20,
          magnify: 0,
          dispersion: 0.1,
          blurCenter: 0.35,
          blurEdge: 2.2,
          frost: 0.5,
        },
      });

      // Oversized (> 2048px maxBatchW) view 1 runs v.drawn() mid-frame and shifts child from 0 -> 140.
      const v1 = h.makeView("oversized", makeLens(2100));
      v1.drawn = () => {
        childLeft = 140;
      };
      const v2 = h.makeView("second", makeLens(120));
      h.engine.add(v1);
      h.engine.add(v2);

      h.stepFrame(16);
      expect(seenLefts).toEqual([0, 140]);
    } finally {
      h.cleanup();
    }
  });
});

describe("non-blocking KHR_parallel_shader_compile boot", () => {
  test("returns live engine immediately without sync link/uniform stalls, waits while compiling, and draws on completion", () => {
    const h = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: true,
      initialCompletion: false,
    });
    try {
      // Phase 3 Guard: never returns null while COMPLETION_STATUS_KHR is false.
      expect(h.rawEngine).not.toBeNull();
      // Zero synchronous compile/link/attrib/uniform queries at boot.
      expect(h.linkStatusChecks).toBe(0);
      expect(h.uniformLocationCalls).toBe(0);
      expect(h.attribLocationCalls).toBe(0);
      expect(h.bindAttribCalls).toContainEqual({ program: "lens", index: 0, name: "a" });
      expect(h.pendingRafCount).toBe(0);

      const v = h.makeView("async-v", () => makeLens({ width: 120, height: 60 }));
      h.engine.add(v);
      // Light/drive/lit calls while compiling must not throw or resolve uniforms prematurely.
      h.engine.light(v);
      let driverCalls = 0;
      const stopDrive = h.engine.drive(() => {
        driverCalls++;
        return driverCalls < 2;
      });
      expect(h.uniformLocationCalls).toBe(0);

      // Frame 1 & 2 while COMPLETION_STATUS_KHR === false: poll only, no draws or drawn() callbacks.
      h.stepFrame(16);
      expect(h.completionChecks).toBe(1);
      expect(h.linkStatusChecks).toBe(0);
      expect(h.uniformLocationCalls).toBe(0);
      expect(h.events.filter((e) => e.kind === "draw")).toEqual([]);
      expect(h.events.filter((e) => e.kind === "drawn")).toEqual([]);
      expect(h.pendingRafCount).toBe(1);
      expect(driverCalls).toBe(1);

      h.stepFrame(16);
      expect(h.completionChecks).toBe(2);
      expect(h.linkStatusChecks).toBe(0);
      expect(h.events.filter((e) => e.kind === "drawn")).toEqual([]);
      expect(h.pendingRafCount).toBe(1);
      stopDrive();

      // Once COMPLETION_STATUS_KHR flips true: check LINK_STATUS, delete shaders, resolve uniforms, draw + drawn() on the same frame.
      h.setCompletion(true);
      h.stepFrame(16);
      expect(h.linkStatusChecks).toBe(1);
      expect(h.deletedShaders).toBe(2);
      expect(h.uniformLocationCalls).toBeGreaterThan(0);
      expect(h.events.filter((e) => e.kind === "draw" && e.program === "lens").length).toBe(1);
      expect(h.events.filter((e) => e.kind === "drawImage" && e.view === "async-v").length).toBe(1);
      expect(h.events.filter((e) => e.kind === "drawn" && e.view === "async-v").length).toBe(1);
      expect(h.attribLocationCalls).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("compiles MIX and GLANCE_DIFF asynchronously when KHR_parallel_shader_compile is available", () => {
    const h = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: true,
      initialCompletion: false,
    });
    try {
      const v = h.makeView("reflected-async", () =>
        makeLens({
          width: 100,
          height: 50,
          refraction: {
            paint: () => {},
            refract: 8,
            magnify: 0,
            dispersion: 0,
            blurCenter: 0,
            blurEdge: 0,
            frost: 0,
          },
          reflection: { paint: () => {}, height: 50 },
        }),
      );
      h.engine.add(v);

      // Main lens completes; MIX and GLANCE_DIFF remain compiling on Frame 1.
      h.setCompletion(true, "lens");
      h.setCompletion(false, "mix");
      h.setCompletion(false, "glanceDiff");
      h.stepFrame(16);

      // Main lens linked (1 LINK_STATUS check); MIX and GLANCE_DIFF kicked off without sync LINK_STATUS checks.
      // Frame 1 takes one CPU glance fingerprint while GLANCE_DIFF compiles; once ready on Frame 2, GPU glanceProbe takes over.
      expect(h.linkStatusChecks).toBe(1);
      expect(h.glanceGetImageDataCalls).toBe(1);
      expect(h.events.filter((e) => e.kind === "drawn" && e.view === "reflected-async").length).toBe(1);

      // Once MIX and GLANCE_DIFF finish compiling, Frame 2 uses coalesced GPU glanceProbe cleanly with no further CPU glance calls.
      h.setCompletion(true, "mix");
      h.setCompletion(true, "glanceDiff");
      h.queuedBatchDiffs.push([25]);
      v.dirty = true;
      h.engine.wake();
      h.stepFrame(500);

      expect(h.linkStatusChecks).toBe(3);
      expect(h.glanceGetImageDataCalls).toBe(1);
      expect(h.events.filter((e) => e.kind === "draw" && e.program === "glanceDiff").length).toBe(1);
      expect(h.events.filter((e) => e.kind === "readPixels").length).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  test("notifies views via lost(), cleans up resources, and stops drawing on async link failure", () => {
    const h = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: true,
      initialCompletion: false,
      initialLinkStatus: false,
    });
    try {
      let lostCount = 0;
      const v = h.makeView("fail-v", () => makeLens({ width: 120, height: 60 }));
      v.lost = () => {
        lostCount++;
      };
      h.engine.add(v);

      // Still compiling: lost() must not fire.
      h.stepFrame(16);
      expect(lostCount).toBe(0);
      expect(h.events.filter((e) => e.kind === "drawn")).toEqual([]);

      // Compilation finishes with LINK_STATUS === false.
      h.setCompletion(true);
      h.stepFrame(16);
      expect(lostCount).toBe(1);
      expect(h.deletedPrograms).toBe(1);
      expect(h.deletedShaders).toBe(2);
      expect(h.events.filter((e) => e.kind === "clearRect" && e.view === "fail-v").length).toBe(1);
      expect(h.events.filter((e) => e.kind === "draw")).toEqual([]);
      expect(h.events.filter((e) => e.kind === "drawn")).toEqual([]);

      // Subsequent wakes and frames do nothing.
      h.events.length = 0;
      v.dirty = true;
      h.engine.wake();
      expect(h.pendingRafCount).toBe(0);
      h.stepFrame(16);
      expect(h.events).toEqual([]);
      expect(lostCount).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  test("stops polling rAF with zero views while compiling and resumes when a view is re-added", () => {
    const h = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: true,
      initialCompletion: false,
    });
    try {
      const v1 = h.makeView("v1", () => makeLens({ width: 100, height: 50 }));
      h.engine.add(v1);
      h.stepFrame(16);
      expect(h.completionChecks).toBe(1);
      expect(h.pendingRafCount).toBe(1);

      // Removing all views stops the polling loop on the next frame and prevents wake() from re-arming it.
      h.engine.remove(v1);
      h.stepFrame(16);
      expect(h.completionChecks).toBe(1);
      expect(h.pendingRafCount).toBe(0);

      h.engine.wake();
      expect(h.pendingRafCount).toBe(0);
      expect(h.completionChecks).toBe(1);

      // Re-adding a view resumes polling and draws once compilation completes.
      const v2 = h.makeView("v2", () => makeLens({ width: 100, height: 50 }));
      h.engine.add(v2);
      expect(h.pendingRafCount).toBe(1);
      h.stepFrame(16);
      expect(h.completionChecks).toBe(2);
      expect(h.events.filter((e) => e.kind === "drawn")).toEqual([]);

      h.setCompletion(true);
      h.stepFrame(16);
      expect(h.events.filter((e) => e.kind === "drawn" && e.view === "v2").length).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  test("handles webglcontextlost mid-compile and webglcontextrestored recovery without throwing or prematurely calling drawn()", () => {
    // Case 1: view remains registered across context loss and restore.
    const h1 = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: true,
      initialCompletion: false,
    });
    try {
      let lostCount = 0;
      const v = h1.makeView("mid-compile", () => makeLens({ width: 120, height: 60 }));
      v.lost = () => {
        lostCount++;
      };
      h1.engine.add(v);
      h1.stepFrame(16);
      expect(h1.events.filter((e) => e.kind === "drawn")).toEqual([]);

      // Context lost while compiling.
      h1.setContextLost(true);
      h1.glCanvas.dispatchEvent(new Event("webglcontextlost"));
      expect(lostCount).toBe(1);
      expect(h1.events.filter((e) => e.kind === "drawn")).toEqual([]);

      // Stepping while lost does not throw or draw.
      h1.events.length = 0;
      h1.engine.wake();
      h1.stepFrame(16);
      expect(h1.events).toEqual([]);

      // Context restored: restarts async compile cleanly without throwing or calling drawn() while still compiling.
      h1.setContextLost(false);
      h1.setCompletion(false);
      h1.glCanvas.dispatchEvent(new Event("webglcontextrestored"));
      h1.stepFrame(16);
      expect(h1.events.filter((e) => e.kind === "drawn")).toEqual([]);
      expect(h1.pendingRafCount).toBe(1);

      // Once restored compile finishes, view draws cleanly.
      h1.setCompletion(true);
      h1.stepFrame(16);
      expect(h1.events.filter((e) => e.kind === "drawImage" && e.view === "mid-compile").length).toBe(1);
      expect(h1.events.filter((e) => e.kind === "drawn" && e.view === "mid-compile").length).toBe(1);
    } finally {
      h1.cleanup();
    }

    // Case 2: view unmounts in response to lost() mid-compile -> restore neither throws, calls drawn(), nor busy-loops.
    const h2 = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: true,
      initialCompletion: false,
    });
    try {
      const v = h2.makeView("unmount-on-lost", () => makeLens({ width: 120, height: 60 }));
      v.lost = () => {
        h2.engine.remove(v);
      };
      h2.engine.add(v);
      h2.stepFrame(16);

      h2.setContextLost(true);
      h2.glCanvas.dispatchEvent(new Event("webglcontextlost"));
      h2.setContextLost(false);
      h2.glCanvas.dispatchEvent(new Event("webglcontextrestored"));
      h2.stepFrame(16);
      expect(h2.events.filter((e) => e.kind === "drawn")).toEqual([]);
      expect(h2.pendingRafCount).toBe(0);
    } finally {
      h2.cleanup();
    }
  });

  test("preserves synchronous LINK_STATUS === false null return when KHR_parallel_shader_compile is unavailable", () => {
    const h = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: false,
      initialLinkStatus: false,
      allowNullEngine: true,
    });
    try {
      expect(h.rawEngine).toBeNull();
      expect(h.linkStatusChecks).toBe(1);
      expect(h.deletedPrograms).toBe(1);
      expect(h.deletedShaders).toBe(2);
    } finally {
      h.cleanup();
    }
  });

  test("S1: stops coasting drivers on mid-compile webglcontextrestored so drivers never double-step", () => {
    const h = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: true,
      initialCompletion: false,
    });
    try {
      const stepsPerFrame: number[] = [];
      let countThisFrame = 0;
      const stopDriver = h.engine.drive(() => {
        countThisFrame++;
        return true;
      });

      const v = h.makeView("s1-view", () => makeLens({ width: 100, height: 50 }));
      h.engine.add(v);

      // Step 1 while compiling: driver runs once.
      countThisFrame = 0;
      h.stepFrame(16.7);
      expect(countThisFrame).toBe(1);

      // Lose context mid-compile -> starts coast loop.
      h.setContextLost(true);
      h.glCanvas.dispatchEvent(new Event("webglcontextlost"));
      countThisFrame = 0;
      h.stepFrame(16.7);
      expect(countThisFrame).toBe(1);

      // Restore context while coast rAF is queued, without calling cancelAnimationFrame (also tests guard inside coast).
      const origCancel = window.cancelAnimationFrame;
      window.cancelAnimationFrame = (() => {}) as typeof window.cancelAnimationFrame;
      try {
        h.setContextLost(false);
        h.setCompletion(false);
        h.glCanvas.dispatchEvent(new Event("webglcontextrestored"));

        // Step 3 frames while still re-compiling, then 3 frames after compile finishes: ALWAYS 1 step per frame.
        for (let i = 0; i < 6; i++) {
          if (i === 3) h.setCompletion(true);
          countThisFrame = 0;
          h.stepFrame(16.7);
          stepsPerFrame.push(countThisFrame);
        }
        expect(stepsPerFrame).toEqual([1, 1, 1, 1, 1, 1]);
      } finally {
        window.cancelAnimationFrame = origCancel;
        stopDriver();
      }
    } finally {
      h.cleanup();
    }
  });

  test("S2: keeps singleton intact across recoverable context loss for cohesion and never promotes standalone createGlassEngine()", () => {
    const h = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: true,
      initialCompletion: false,
      useSingleton: true,
    });
    try {
      const b1 = h.makeView("b1", () =>
        makeLens({ width: 100, height: 40, cx: 50, cy: 20, hx: 46, hy: 18, screenX: 50, screenY: 20 }),
      );
      b1.button = true;
      h.engine.add(b1);
      h.stepFrame(16);

      // Context lost while compiling: getGlassEngine() must return the SAME singleton, not create a second context.
      h.setContextLost(true);
      h.glCanvas.dispatchEvent(new Event("webglcontextlost"));
      const duringLoss = getGlassEngine();
      expect(duringLoss).toBe(h.engine);

      // Mount second button 1 px from b1 between webglcontextlost and webglcontextrestored.
      const b2 = h.makeView("b2", () =>
        makeLens({ width: 100, height: 40, cx: 50, cy: 20, hx: 46, hy: 18, screenX: 143, screenY: 20 }),
      );
      b2.button = true;
      duringLoss!.add(b2);

      // Restore context and complete compilation -> both buttons share the engine and detect each other as cohesion neighbors.
      h.setContextLost(false);
      h.setCompletion(true);
      h.glCanvas.dispatchEvent(new Event("webglcontextrestored"));
      h.stepFrame(16);

      expect(b1.near).toEqual([b2.canvas.parentElement!]);
      expect(b2.near).toEqual([b1.canvas.parentElement!]);

      // Failed restore releases the singleton so a later standalone createGlassEngine() is NOT promoted on its own restore.
      h.setContextLost(true);
      h.glCanvas.dispatchEvent(new Event("webglcontextlost"));
      h.setContextLost(false);
      h.setFailCreateProgram(true);
      h.glCanvas.dispatchEvent(new Event("webglcontextrestored"));
      h.setFailCreateProgram(false);

      // Create a standalone engine (not via getGlassEngine), lose + restore it -> getGlassEngine() must create its own distinct singleton.
      const standalone = createGlassEngine();
      expect(standalone).not.toBeNull();
      const standaloneCanvas = h.glCanvas;
      standaloneCanvas.dispatchEvent(new Event("webglcontextlost"));
      standaloneCanvas.dispatchEvent(new Event("webglcontextrestored"));

      const freshSingleton = getGlassEngine();
      expect(freshSingleton).not.toBeNull();
      expect(freshSingleton).not.toBe(standalone);
      // Clean up freshSingleton via failed restore so module state stays clean.
      const freshCanvas = h.glCanvas;
      freshCanvas.dispatchEvent(new Event("webglcontextlost"));
      h.setFailCreateProgram(true);
      freshCanvas.dispatchEvent(new Event("webglcontextrestored"));
      h.setFailCreateProgram(false);
    } finally {
      h.cleanup();
    }
  });

  test("S4: avoids abrupt mirror jump when only GLANCE_DIFF or only MIX is still compiling asynchronously", () => {
    const reflectedLens = () =>
      makeLens({
        width: 100,
        height: 50,
        refraction: {
          paint: () => {},
          refract: 8,
          magnify: 0,
          dispersion: 0,
          blurCenter: 0,
          blurEdge: 0,
          frost: 0,
        },
        reflection: { paint: () => {}, height: 50 },
      });

    // Sub-case A: GLANCE_DIFF stays compiling while MIX is ready -> S4 (red -> cyan fade) + S5 (identical cyan recapture with lens shift preserves deadline).
    const hA = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: true,
      initialCompletion: false,
    });
    try {
      let aroundColor = "#ff0000";
      let lensLeft = 0;
      let lensTop = 0;
      const v = hA.makeView("s4-glance-pending", () =>
        makeLens({
          left: lensLeft,
          top: lensTop,
          width: 100,
          height: 50,
          refraction: {
            paint: () => {},
            refract: 8,
            magnify: 0,
            dispersion: 0,
            blurCenter: 0,
            blurEdge: 0,
            frost: 0,
          },
          reflection: {
            paint: (ctx, reach) => {
              ctx.fillStyle = aroundColor;
              ctx.fillRect(-reach, -reach, 100 + 2 * reach, 50 + 2 * reach);
            },
            height: 50,
          },
        }),
      );
      hA.engine.add(v);
      hA.setCompletion(true, "lens");
      hA.setCompletion(true, "mix");
      hA.setCompletion(false, "glanceDiff");

      // Frame 1: initial red capture uploads to TEXTURE2 (pic) and saves CPU glance fingerprint.
      hA.stepFrame(16);
      expect(hA.texSubImageUnits).toContain(2);

      // Frame 2 (+450 ms): switch to cyan while MIX is ready and GLANCE_DIFF is still compiling -> uploads to TEXTURE5 (next) and starts MIX at share = 0.
      aroundColor = "#00ffff";
      hA.events.length = 0;
      hA.texSubImageUnits.length = 0;
      hA.mixShares.length = 0;
      hA.mixCalls.length = 0;
      v.dirty = true;
      hA.engine.wake();
      hA.stepFrame(450);

      expect(hA.texSubImageUnits).not.toContain(2);
      expect(hA.texSubImageUnits).toContain(5);
      expect(hA.mixShares).toEqual([0]);
      expect(hA.events.filter((e) => e.kind === "draw" && e.program === "glanceDiff")).toEqual([]);
      expect(hA.pendingRafCount).toBe(1);
      const initialWasTex = hA.mixCalls[0]!.wasTex;

      // Frame 3 (+20 ms): continues smooth transition (0 < share < 0.05).
      hA.mixShares.length = 0;
      hA.stepFrame(20);
      expect(hA.mixShares.length).toBe(1);
      expect(hA.mixShares[0]!).toBeGreaterThan(0);
      expect(hA.mixShares[0]!).toBeLessThan(0.05);

      // S5: identical cyan recapture at +380 ms (400 ms into the 600 ms fade) with 4 px lens shift preserves deadline and accumulates dx/dy.
      lensLeft = 4;
      lensTop = 4;
      hA.texSubImageUnits.length = 0;
      hA.mixShares.length = 0;
      hA.mixCalls.length = 0;
      v.dirty = true;
      hA.engine.wake();
      hA.stepFrame(380);
      expect(hA.texSubImageUnits).not.toContain(2);
      expect(hA.texSubImageUnits).toContain(5);
      expect(hA.mixShares.length).toBe(1);
      expect(hA.mixShares[0]!).toBeCloseTo(0.75, 5);
      expect(hA.mixCalls[0]!.wasTex).toBe(initialWasTex);
      expect(hA.mixCalls[0]!.dx).toBeGreaterThan(0);
      expect(hA.mixCalls[0]!.dy).toBeLessThan(0);

      // +200 ms later (600 ms total since fade start): fade settles on its original 600 ms deadline (0 further mix draws, idles).
      hA.setCompletion(true, "glanceDiff");
      hA.mixShares.length = 0;
      hA.stepFrame(200);
      expect(hA.mixShares).toEqual([]);
      expect(hA.pendingRafCount).toBe(0);
    } finally {
      hA.cleanup();
    }

    // Sub-case A2 (S6): red -> cyan (+450 ms) -> BACK to red (+400 ms) while only GLANCE_DIFF is compiling ->
    // smoothly redirects from the blended `pic` ([pic, was] swapped, uMix.z = 0) over a fresh 600 ms fade.
    const hS6 = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: true,
      initialCompletion: false,
    });
    try {
      let aroundColor = "#ff0000";
      const v = hS6.makeView("s6-redirect-glance-pending", () =>
        makeLens({
          width: 100,
          height: 50,
          refraction: {
            paint: () => {},
            refract: 8,
            magnify: 0,
            dispersion: 0,
            blurCenter: 0,
            blurEdge: 0,
            frost: 0,
          },
          reflection: {
            paint: (ctx, reach) => {
              ctx.fillStyle = aroundColor;
              ctx.fillRect(-reach, -reach, 100 + 2 * reach, 50 + 2 * reach);
            },
            height: 50,
          },
        }),
      );
      hS6.engine.add(v);
      hS6.setCompletion(true, "lens");
      hS6.setCompletion(true, "mix");
      hS6.setCompletion(false, "glanceDiff");

      // Capture 0: red.
      hS6.stepFrame(16);

      // Capture 1 (+450 ms): switch to cyan -> starts smooth 600 ms fade.
      aroundColor = "#00ffff";
      hS6.mixCalls.length = 0;
      v.dirty = true;
      hS6.engine.wake();
      hS6.stepFrame(450);
      expect(hS6.mixCalls.length).toBe(1);
      expect(hS6.mixCalls[0]!.share).toBe(0);

      // Advance 380 ms into fade (19 x 20 ms steps) so `pic` holds the ~70% cyan blend.
      for (let i = 0; i < 19; i++) hS6.stepFrame(20);
      const preRedirectMix = hS6.mixCalls[hS6.mixCalls.length - 1]!;
      expect(preRedirectMix.share).toBeGreaterThan(0.7);
      expect(preRedirectMix.share).toBeLessThan(0.75);

      // Capture 2 (+20 ms = 400 ms into fade): switch BACK to red while GLANCE_DIFF is still compiling ->
      // swaps blended `pic` into `was`, uploads red into `next`, and starts redirect at share = 0 (zero jump).
      aroundColor = "#ff0000";
      hS6.texSubImageUnits.length = 0;
      hS6.mixCalls.length = 0;
      v.dirty = true;
      hS6.engine.wake();
      hS6.stepFrame(20);
      expect(hS6.texSubImageUnits).not.toContain(2);
      expect(hS6.texSubImageUnits).toContain(5);
      expect(hS6.mixCalls.length).toBe(1);
      expect(hS6.mixCalls[0]!.share).toBe(0);
      expect(hS6.mixCalls[0]!.wasTex).toBe(preRedirectMix.picTex);
      expect(hS6.mixCalls[0]!.wasTex).not.toBe(preRedirectMix.wasTex);
      expect(hS6.pendingRafCount).toBe(1);

      // Release GLANCE_DIFF right after recapture -> redirect completes smoothly over the full 600 ms.
      hS6.setCompletion(true, "glanceDiff");
      hS6.mixCalls.length = 0;
      hS6.stepFrame(200);
      expect(hS6.mixCalls.length).toBe(1);
      expect(hS6.mixCalls[0]!.share).toBeCloseTo(0.25, 5);
      expect(hS6.pendingRafCount).toBe(1);

      hS6.mixCalls.length = 0;
      hS6.stepFrame(400);
      expect(hS6.mixCalls).toEqual([]);
      expect(hS6.pendingRafCount).toBe(0);
    } finally {
      hS6.cleanup();
    }

    // Sub-case A3: BOTH MIX and GLANCE_DIFF compiling initially -> MIX finishes first while GLANCE_DIFF stays compiling ->
    // subsequent identical recapture preserves deadline and back-to-red recapture redirects cleanly with zero jump.
    for (const recaptureBackToRed of [false, true]) {
      const hBoth = setupMockGlEngine({
        initialGlW: 512,
        initialGlH: 256,
        dpr: 1,
        parallelCompile: true,
        initialCompletion: false,
      });
      try {
        let aroundColor = "#ff0000";
        const v = hBoth.makeView(`s6-both-pending-${recaptureBackToRed ? "redirect" : "same"}`, () =>
          makeLens({
            width: 100,
            height: 50,
            refraction: {
              paint: () => {},
              refract: 8,
              magnify: 0,
              dispersion: 0,
              blurCenter: 0,
              blurEdge: 0,
              frost: 0,
            },
            reflection: {
              paint: (ctx, reach) => {
                ctx.fillStyle = aroundColor;
                ctx.fillRect(-reach, -reach, 100 + 2 * reach, 50 + 2 * reach);
              },
              height: 50,
            },
          }),
        );
        hBoth.engine.add(v);
        hBoth.setCompletion(true, "lens");
        hBoth.setCompletion(false, "mix");
        hBoth.setCompletion(false, "glanceDiff");

        // Capture 0: red.
        hBoth.stepFrame(16);

        // Capture 1 (+450 ms): switch to cyan while BOTH MIX and GLANCE_DIFF are compiling -> stages into TEXTURE5.
        aroundColor = "#00ffff";
        hBoth.texSubImageUnits.length = 0;
        hBoth.mixCalls.length = 0;
        v.dirty = true;
        hBoth.engine.wake();
        hBoth.stepFrame(450);
        expect(hBoth.texSubImageUnits).not.toContain(2);
        expect(hBoth.texSubImageUnits).toContain(5);
        expect(hBoth.mixCalls).toEqual([]);

        // +20 ms: MIX completes while GLANCE_DIFF stays compiling -> promotes smooth fade at share = 0.
        hBoth.setCompletion(true, "mix");
        hBoth.stepFrame(20);
        expect(hBoth.mixCalls.length).toBe(1);
        expect(hBoth.mixCalls[0]!.share).toBe(0);

        // Advance 380 ms into fade (19 x 20 ms steps).
        for (let i = 0; i < 19; i++) hBoth.stepFrame(20);
        const preRecapture = hBoth.mixCalls[hBoth.mixCalls.length - 1]!;

        // +20 ms (400 ms into fade, GLANCE_DIFF still compiling): dirty recapture.
        if (recaptureBackToRed) aroundColor = "#ff0000";
        hBoth.mixCalls.length = 0;
        v.dirty = true;
        hBoth.engine.wake();
        hBoth.stepFrame(20);
        expect(hBoth.mixCalls.length).toBe(1);
        if (recaptureBackToRed) {
          expect(hBoth.mixCalls[0]!.share).toBe(0);
          expect(hBoth.mixCalls[0]!.wasTex).toBe(preRecapture.picTex);
          expect(hBoth.pendingRafCount).toBe(1);
        } else {
          expect(hBoth.mixCalls[0]!.share).toBeCloseTo(0.75, 5);
          expect(hBoth.mixCalls[0]!.wasTex).toBe(preRecapture.wasTex);
          hBoth.mixCalls.length = 0;
          hBoth.stepFrame(200);
          expect(hBoth.mixCalls).toEqual([]);
          expect(hBoth.pendingRafCount).toBe(0);
        }
      } finally {
        hBoth.cleanup();
      }
    }

    // Sub-case B: MIX stays compiling while GLANCE_DIFF is ready -> stages capture into TEXTURE5, keeps pic intact, and starts smooth MIX once ready.
    const hB = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: true,
      initialCompletion: false,
    });
    try {
      const v = hB.makeView("s4-mix-pending", reflectedLens);
      hB.engine.add(v);
      hB.setCompletion(true, "lens");
      hB.setCompletion(false, "mix");
      hB.setCompletion(true, "glanceDiff");

      // Frame 1: initial capture uploads to TEXTURE2 (pic).
      hB.stepFrame(16);
      expect(hB.texSubImageUnits).toContain(2);

      // Frame 2 (+500 ms): MIX is still compiling -> must stage into TEXTURE5 without overwriting TEXTURE2, keep waking frames.
      hB.events.length = 0;
      hB.texSubImageUnits.length = 0;
      hB.mixShares.length = 0;
      v.dirty = true;
      hB.engine.wake();
      hB.stepFrame(500);

      expect(hB.texSubImageUnits).not.toContain(2);
      expect(hB.texSubImageUnits).toContain(5);
      expect(hB.mixShares).toEqual([]);
      expect(hB.pendingRafCount).toBe(1);

      // Frame 3 (+16 ms): MIX still compiling -> keeps polling cleanly without overwriting pic or drawing mix.
      hB.texSubImageUnits.length = 0;
      hB.stepFrame(16);
      expect(hB.texSubImageUnits).toEqual([]);
      expect(hB.mixShares).toEqual([]);
      expect(hB.pendingRafCount).toBe(1);

      // Frame 4 (+16 ms): MIX finishes compiling -> promotes staged next into smooth fade starting at share = 0 and queues glanceDiff probe.
      hB.setCompletion(true, "mix");
      hB.queuedBatchDiffs.push([40]);
      hB.stepFrame(16);
      expect(hB.mixShares).toEqual([0]);
      expect(hB.events.filter((e) => e.kind === "draw" && e.program === "glanceDiff").length).toBe(1);
      expect(hB.pendingRafCount).toBe(1);

      // Frame 5 (+16 ms): smooth cosine step > 0 and < 0.05.
      hB.mixShares.length = 0;
      hB.stepFrame(16);
      expect(hB.mixShares.length).toBe(1);
      expect(hB.mixShares[0]!).toBeGreaterThan(0);
      expect(hB.mixShares[0]!).toBeLessThan(0.05);
    } finally {
      hB.cleanup();
    }

    // Sub-case C: MIX fails permanently while a capture is staged -> promotes staged picture cleanly and stops polling.
    const hC = setupMockGlEngine({
      initialGlW: 512,
      initialGlH: 256,
      dpr: 1,
      parallelCompile: true,
      initialCompletion: false,
    });
    try {
      const v = hC.makeView("s4-mix-fail", reflectedLens);
      hC.engine.add(v);
      hC.setCompletion(true, "lens");
      hC.setCompletion(false, "mix");
      hC.setLinkStatus(false, "mix");
      hC.setCompletion(true, "glanceDiff");

      hC.stepFrame(16);
      v.dirty = true;
      hC.engine.wake();
      hC.stepFrame(500);
      expect(hC.pendingRafCount).toBe(1);

      // MIX completes with LINK_STATUS === false -> fallback promotes staged next and idles.
      hC.setCompletion(true, "mix");
      hC.events.length = 0;
      hC.stepFrame(16);
      expect(hC.mixShares).toEqual([]);
      expect(hC.events.filter((e) => e.kind === "drawImage" && e.view === "s4-mix-fail").length).toBe(1);
      expect(hC.pendingRafCount).toBe(0);
    } finally {
      hC.cleanup();
    }
  });
});
