// Electrobun 2.x desktop packaging config for Vanr.
// Uses native OS webviews (no bundled CEF) and local open-source builds with no paid auto-updater service.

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
    readonly views: Record<string, never>;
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
}

const config: ElectrobunDesktopConfig = {
  app: {
    name: "Vanr",
    identifier: "dev.vanr.desktop",
    version: "0.1.0",
  },
  build: {
    bun: {
      entrypoint: "src/index.ts",
    },
    views: {},
    copy: {},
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
};

export default config;
