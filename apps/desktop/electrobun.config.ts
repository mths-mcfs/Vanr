// Electrobun 2.x desktop packaging config for Vanr.
// Uses native OS webviews (no bundled CEF), bundles the setup/pairing view and embedded
// vanr-runner.mjs resource, disables unawaited exitOnLastWindowClosed, and disables paid/built-in
// desktop auto-updaters (D5-5).

export interface ElectrobunDesktopConfig {
  readonly app: {
    readonly name: string;
    readonly identifier: string;
    readonly version: string;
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
    };
    readonly win: {
      readonly bundleCEF: boolean;
    };
  };
  readonly runtime: {
    readonly exitOnLastWindowClosed: boolean;
  };
  readonly release: {
    readonly updateAuthority: "none";
  };
}

const config: ElectrobunDesktopConfig = {
  app: {
    name: "Vanr",
    identifier: "dev.vanr.desktop",
    version: "0.1.0",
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
    },
    mac: {
      bundleCEF: false,
      codesign: false,
      notarize: false,
    },
    linux: {
      bundleCEF: false,
    },
    win: {
      bundleCEF: false,
    },
  },
  runtime: {
    exitOnLastWindowClosed: false,
  },
  release: {
    updateAuthority: "none",
  },
};

export default config;
