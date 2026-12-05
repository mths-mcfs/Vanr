// Dev server and build of the web app. In development `/api` goes to the fake server
// (`bun run dev:api`) or to a real one named by VANR_API_URL.
import { cpSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import {
  EXCALIDRAW_ASSET_URL_PREFIX,
  stripExcalidrawExternalFallback,
} from "./src/areas/wiki/whiteboard/first-party-assets.ts";

const api = process.env.VANR_API_URL ?? "http://127.0.0.1:4319";
const require = createRequire(import.meta.url);

const MIME_BY_EXT: Record<string, string> = {
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function excalidrawProdDir(): string | null {
  try {
    const entryPath = require.resolve("@excalidraw/excalidraw");
    const prod = dirname(entryPath);
    if (existsSync(join(prod, "fonts"))) return prod;
  } catch {
    // Fall back to direct workspace path if package resolution fails in unusual runners.
  }
  const fallback = join(import.meta.dirname, "node_modules", "@excalidraw", "excalidraw", "dist", "prod");
  return existsSync(join(fallback, "fonts")) ? fallback : null;
}

/**
 * Self-hosts Excalidraw runtime fonts/assets under `/assets/excalidraw/` so the whiteboard never
 * hits third-party CDNs (esm.sh / unpkg.com) in development or production builds.
 */
function excalidrawSelfHostedAssets(): Plugin {
  let outDir = resolve(import.meta.dirname, "dist");
  return {
    name: "vanr-excalidraw-self-hosted-assets",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    transform(code, id) {
      if (!id.includes("@excalidraw") || !code.includes("ASSETS_FALLBACK_URL")) return null;
      const rewritten = stripExcalidrawExternalFallback(code);
      if (rewritten === code) return null;
      return { code: rewritten, map: null };
    },
    configureServer(server) {
      const prod = excalidrawProdDir();
      if (!prod) return;
      const root = normalize(prod);
      server.middlewares.use(EXCALIDRAW_ASSET_URL_PREFIX, (req, res, next) => {
        const rawPath = (req.url ?? "").split("?")[0] ?? "";
        let decoded: string;
        try {
          decoded = decodeURIComponent(rawPath);
        } catch {
          return next();
        }
        const target = normalize(join(root, decoded));
        const rel = relative(root, target);
        if (!rel || rel.startsWith("..") || isAbsolute(rel)) return next();
        if (!existsSync(target) || !statSync(target).isFile()) return next();
        const ext = /\.([a-z0-9]+)$/i.exec(target)?.[0]?.toLowerCase() ?? "";
        res.setHeader("Content-Type", MIME_BY_EXT[ext] ?? "application/octet-stream");
        res.setHeader("Cache-Control", "public, max-age=14400");
        res.end(readFileSync(target));
      });
    },
    writeBundle() {
      const prod = excalidrawProdDir();
      if (!prod) {
        throw new Error(
          "Could not locate @excalidraw/excalidraw/dist/prod/fonts to copy self-hosted whiteboard assets",
        );
      }
      const fontsSrc = join(prod, "fonts");
      cpSync(fontsSrc, join(outDir, "assets", "excalidraw", "fonts"), { recursive: true });
      // Verify the built whiteboard chunk carries ZERO third-party CDN fallbacks.
      const assetsDir = join(outDir, "assets");
      if (existsSync(assetsDir)) {
        for (const name of readdirSync(assetsDir)) {
          if (!name.startsWith("WhiteboardView") || !name.endsWith(".js")) continue;
          const built = readFileSync(join(assetsDir, name), "utf8");
          if (built.includes("esm.sh") || built.includes("unpkg.com")) {
            throw new Error(`Whiteboard bundle "${name}" still contains a third-party CDN fallback URL`);
          }
        }
      }
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), excalidrawSelfHostedAssets()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      onwarn(warning, warn) {
        // lucide-react and radix-ui ship "use client"; that is meaningless in a static SPA bundle.
        if (warning.code === "MODULE_LEVEL_DIRECTIVE") return;
        warn(warning);
      },
    },
  },
  server: {
    strictPort: true,
    proxy: { "/api": { target: api, ws: true } },
  },
});
