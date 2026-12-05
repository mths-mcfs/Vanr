// Runner bundle: a single .mjs file that runs on Node 22+ or on Bun. The server ships it through
// install.sh with its sha256; `bun run build` writes it to dist/ so the server does not build it in production.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCT } from "@vanr/product";

export const BUNDLE_NAME = `${PRODUCT.runnerName}.mjs`;

function legalBanner(): string {
  const notice = readFileSync(fileURLToPath(new URL("./code-mode/NOTICE", import.meta.url)), "utf8").trim();
  const license = readFileSync(
    fileURLToPath(new URL("./code-mode/LICENSE-APACHE-2.0", import.meta.url)),
    "utf8",
  ).trim();
  const format = (block: string) =>
    block.split("\n").map((line) => (line ? ` * ${line.replaceAll("*/", "* /")}` : " *"));
  return [
    "/*!",
    " * THIRD-PARTY NOTICES AND LICENSES",
    " *",
    ...format(notice),
    " *",
    " * ================================================================================",
    " * Apache License, Version 2.0",
    " * ================================================================================",
    " *",
    ...format(license),
    " */",
  ].join("\n");
}

export async function bundleRunner(): Promise<Uint8Array> {
  const entry = fileURLToPath(new URL("./main.ts", import.meta.url));
  const out = await Bun.build({ entrypoints: [entry], target: "node", format: "esm", minify: false });
  if (!out.success || !out.outputs[0]) throw new Error(`runner build failed: ${out.logs.join("\n")}`);
  const raw = await out.outputs[0].text();
  const shebang = "#!/usr/bin/env node\n";
  const body = raw.startsWith("#!") ? raw.slice(raw.indexOf("\n") + 1) : raw;
  const text = `${shebang}${legalBanner()}\n${body}`;
  return new TextEncoder().encode(text);
}

if (import.meta.main) {
  const dir = fileURLToPath(new URL("../dist/", import.meta.url));
  mkdirSync(dir, { recursive: true });
  const bytes = await bundleRunner();
  writeFileSync(join(dir, BUNDLE_NAME), bytes);
  console.log(`dist/${BUNDLE_NAME} (${bytes.byteLength} bytes)`);
}
