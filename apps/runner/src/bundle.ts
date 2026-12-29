import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RUNNER_BUNDLE_NAME } from "@vanr/product";

export { RUNNER_BUNDLE_NAME as BUNDLE_NAME };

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
  const bytes = await bundleRunner();
  if (process.argv.includes("--stdout")) {
    await Bun.write(Bun.stdout, bytes);
  } else {
    const dir = fileURLToPath(new URL("../dist/", import.meta.url));
    mkdirSync(dir, { recursive: true });
    const target = join(dir, RUNNER_BUNDLE_NAME);
    const tmp = `${target}.tmp.${process.pid}.${crypto.randomUUID()}`;
    try {
      writeFileSync(tmp, bytes);
      renameSync(tmp, target);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    console.log(`dist/${RUNNER_BUNDLE_NAME} (${bytes.byteLength} bytes)`);
  }
}
