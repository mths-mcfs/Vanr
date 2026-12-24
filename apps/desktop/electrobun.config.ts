// Electrobun 2.x desktop packaging config for Vanr.
// Uses native OS webviews (no bundled CEF), bundles the setup/pairing view, brand assets, and
// embedded vanr-runner.mjs resource, disables unawaited exitOnLastWindowClosed, and reads release
// signing/update settings strictly from environment variables (safe local-dev defaults: off/none).

export type ElectrobunUpdateAuthority = "direct" | "external" | "none";

export interface ElectrobunDesktopConfig {
  readonly app: {
    readonly name: string;
    readonly identifier: string;
    readonly version: string;
    readonly urlSchemes: readonly string[];
  };
  readonly build: {
    readonly bun: {
      readonly entrypoint: string;
    };
    readonly views: Record<string, { readonly entrypoint: string }>;
    readonly copy: Record<string, string>;
    readonly mac: {
      readonly bundleCEF: boolean;
      readonly codesign: boolean;
      readonly notarize: boolean;
    };
    readonly linux: {
      readonly bundleCEF: boolean;
      readonly icon: string;
    };
    readonly win: {
      readonly bundleCEF: boolean;
      readonly icon: string;
    };
  };
  readonly runtime: {
    readonly exitOnLastWindowClosed: boolean;
  };
  readonly release: {
    readonly updateAuthority: ElectrobunUpdateAuthority;
    readonly baseUrl?: string;
  };
}

function resolveUpdateBaseUrl(rawUrl: string | undefined): string | undefined {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return undefined;

  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error("VANR_DESKTOP_UPDATE_URL must not contain control characters");
    }
  }
  if (/\s/.test(trimmed)) {
    throw new Error("VANR_DESKTOP_UPDATE_URL must not contain whitespace");
  }

  const schemeEnd = trimmed.indexOf("://");
  if (schemeEnd > 0) {
    const afterScheme = trimmed.slice(schemeEnd + 3);
    const authorityEnd = afterScheme.search(/[/?#]/);
    const authority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;
    if (authority.includes("@")) {
      throw new Error("VANR_DESKTOP_UPDATE_URL must not contain embedded credentials");
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("VANR_DESKTOP_UPDATE_URL is not a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("VANR_DESKTOP_UPDATE_URL must use https:");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("VANR_DESKTOP_UPDATE_URL must not contain embedded credentials");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error("VANR_DESKTOP_UPDATE_URL must not contain query parameters or fragments");
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function resolveUpdateAuthority(
  rawAuthority: string | undefined,
  baseUrl: string | undefined,
): ElectrobunUpdateAuthority {
  const trimmed = rawAuthority?.trim();
  if (!trimmed) return baseUrl ? "direct" : "none";
  if (trimmed === "direct" || trimmed === "external" || trimmed === "none") {
    return trimmed;
  }
  throw new Error('VANR_DESKTOP_UPDATE_AUTHORITY must be "direct", "external", or "none"');
}

export function resolveElectrobunConfig(
  env: Record<string, string | undefined> = process.env,
): ElectrobunDesktopConfig {
  const codesign = env.VANR_DESKTOP_CODESIGN === "1";
  const notarize = env.VANR_DESKTOP_NOTARIZE === "1";
  if (notarize && !codesign) {
    throw new Error("VANR_DESKTOP_NOTARIZE=1 requires VANR_DESKTOP_CODESIGN=1");
  }
  const baseUrl = resolveUpdateBaseUrl(env.VANR_DESKTOP_UPDATE_URL);
  const updateAuthority = resolveUpdateAuthority(env.VANR_DESKTOP_UPDATE_AUTHORITY, baseUrl);

  return {
    app: {
      name: "Vanr",
      identifier: "dev.vanr.desktop",
      version: "0.1.0",
      urlSchemes: ["vanr"],
    },
    build: {
      bun: {
        entrypoint: "src/electrobun-entry.ts",
      },
      views: {
        setup: {
          entrypoint: "src/views/setup/index.ts",
        },
      },
      copy: {
        "src/views/setup/index.html": "views/setup/index.html",
        "../runner/dist/vanr-runner.mjs": "runner/vanr-runner.mjs",
        "assets/icon.svg": "assets/icon.svg",
        "assets/icon.png": "assets/icon.png",
        "assets/icon.ico": "assets/icon.ico",
        "assets/tray.svg": "assets/tray.svg",
        "assets/tray.png": "assets/tray.png",
      },
      mac: {
        bundleCEF: false,
        codesign,
        notarize,
      },
      linux: {
        bundleCEF: false,
        icon: "assets/icon.png",
      },
      win: {
        bundleCEF: false,
        icon: "assets/icon.ico",
      },
    },
    runtime: {
      exitOnLastWindowClosed: false,
    },
    release: {
      updateAuthority,
      ...(baseUrl ? { baseUrl } : {}),
    },
  };
}

const config: ElectrobunDesktopConfig = resolveElectrobunConfig(process.env);

export default config;
