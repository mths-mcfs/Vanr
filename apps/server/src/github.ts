// GitHub repo reader: restricted to github.com via injected fetchExternal (SSRF guard).
import { parseSkillMd, validateSkillFrontmatter } from "@vanr/engine/skill-md";
import { z } from "zod";
import { badRequest, HttpError } from "./http";

export const MAX_FILE = 100_000;
export const MAX_FILES = 30;
const MAX_LISTING = 1_000_000;

export interface RepoRef {
  owner: string;
  repo: string;
  ref: string | null;
  path: string;
  kind: "tree" | "blob";
}

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

export function parseGithubUrl(raw: string): RepoRef {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw badRequest("Use a github.com URL", { field: "url" });
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.port) {
    throw badRequest("Use a github.com URL", { field: "url" });
  }
  const parts = url.pathname.split("/").filter(Boolean);
  const [owner, repoRaw, kind, ref, ...rest] = parts;
  const repo = repoRaw?.replace(/\.git$/, "");
  if (!owner || !repo || !NAME.test(owner) || !NAME.test(repo)) {
    throw badRequest("Use a github.com/owner/repo URL", { field: "url" });
  }
  if (kind === undefined) return { owner, repo, ref: null, path: "", kind: "tree" };
  if ((kind !== "tree" && kind !== "blob") || !ref)
    throw badRequest("Unsupported GitHub URL", { field: "url" });
  const path = rest.join("/");
  if (path.split("/").some((seg) => seg === ".." || seg === "."))
    throw badRequest("Invalid path", { field: "url" });
  return { owner, repo, ref, path, kind };
}

const enc = (s: string) => s.split("/").map(encodeURIComponent).join("/");

function rawUrl(r: RepoRef, path: string): string {
  return `https://raw.githubusercontent.com/${enc(r.owner)}/${enc(r.repo)}/${enc(r.ref ?? "HEAD")}/${enc(path)}`;
}

type Read = { kind: "ok"; text: string } | { kind: "missing" } | { kind: "too_large" };

/** Cancels stream once `max` bytes are read to bound memory. */
async function capped(res: Response, max: number): Promise<Read> {
  if (!res.body) return { kind: "ok", text: "" };
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return { kind: "too_large" };
    }
    parts.push(value);
  }
  return { kind: "ok", text: new TextDecoder().decode(Buffer.concat(parts)) };
}

async function fetchText(
  fetcher: typeof fetch,
  url: string,
  token: string | null,
  max = MAX_FILE,
): Promise<Read> {
  let res: Response;
  try {
    res = await fetcher(url, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new HttpError(502, "github.unreachable", "Could not reach GitHub");
  }
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return { kind: "missing" };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new HttpError(502, "github.failed", `GitHub answered ${res.status}`);
  }
  return capped(res, max);
}

const INSTRUCTION_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".github/copilot-instructions.md",
  ".cursorrules",
  "README.md",
];

export async function importInstructions(fetcher: typeof fetch, ref: RepoRef, token: string | null) {
  const candidates =
    ref.kind === "blob" ? [ref.path] : INSTRUCTION_FILES.map((f) => (ref.path ? `${ref.path}/${f}` : f));
  const files: { path: string; text: string }[] = [];
  for (const path of candidates) {
    const read = await fetchText(fetcher, rawUrl(ref, path), token);
    if (read.kind === "ok") files.push({ path, text: read.text });
  }
  return files;
}

const Listing = z.array(
  z.object({
    name: z.string(),
    path: z.string(),
    type: z.string(),
    size: z.number(),
  }),
);

const TEXT_EXT = /\.(md|txt|json|ya?ml|toml|py|js|ts|sh|sql|csv|html|css)$/i;
const mimeOf = (path: string) =>
  path.endsWith(".md")
    ? "text/markdown"
    : path.endsWith(".json")
      ? "application/json"
      : TEXT_EXT.test(path)
        ? "text/plain"
        : "application/octet-stream";

export interface ImportedSkill {
  name: string;
  description: string;
  body: string;
  files: { path: string; status: "ok" | "skipped"; mime: string; text?: string }[];
}

const tooLarge = (path: string) =>
  new HttpError(400, "skill.too_large", `${path} is larger than ${MAX_FILE} bytes`, { path, max: MAX_FILE });
const tooManyFiles = () =>
  new HttpError(400, "skill.too_many_files", `A skill folder has at most ${MAX_FILES} files`, {
    max: MAX_FILES,
  });

/** Reads whole folder before returning; rejects if any file exceeds MAX_FILE or folder exceeds MAX_FILES. */
export async function importSkill(
  fetcher: typeof fetch,
  ref: RepoRef,
  token: string | null,
): Promise<ImportedSkill> {
  const dir = ref.kind === "blob" ? ref.path.split("/").slice(0, -1).join("/") : ref.path;
  const skillPath = dir ? `${dir}/SKILL.md` : "SKILL.md";
  const read = await fetchText(fetcher, rawUrl(ref, skillPath), token);
  if (read.kind === "missing") throw new HttpError(404, "skill.not_found", "No SKILL.md at that address");
  if (read.kind === "too_large") throw tooLarge(skillPath);
  const md = read.text;
  const dirName = dir.split("/").at(-1) || undefined;
  const strict = parseSkillMd(md);
  const problems = strict.ok ? validateSkillFrontmatter(strict.frontmatter, dirName) : strict.problems;
  if (!strict.ok || problems.length)
    throw new HttpError(400, "skill.invalid", `Invalid SKILL.md: ${problems.join("; ")}`, { problems });
  const { name, description } = z
    .object({ name: z.string(), description: z.string() })
    .parse(strict.frontmatter);

  const api = `https://api.github.com/repos/${enc(ref.owner)}/${enc(ref.repo)}/contents/${enc(dir)}${
    ref.ref ? `?ref=${encodeURIComponent(ref.ref)}` : ""
  }`;
  const listing = await fetchText(fetcher, api, token, MAX_LISTING);
  if (listing.kind === "too_large") throw tooManyFiles();
  let entries: z.infer<typeof Listing> = [];
  if (listing.kind === "ok") {
    try {
      const data = Listing.safeParse(JSON.parse(listing.text));
      if (data.success) entries = data.data;
    } catch {
      entries = [];
    }
  }
  const others = entries.filter((x) => x.type === "file" && x.name !== "SKILL.md");
  if (others.length > MAX_FILES) throw tooManyFiles();
  const files: ImportedSkill["files"] = [];
  for (const e of others) {
    const rel = dir ? e.path.slice(dir.length + 1) : e.path;
    const mime = mimeOf(e.path);
    if (e.size > MAX_FILE) throw tooLarge(rel);
    if (!TEXT_EXT.test(e.path)) {
      files.push({ path: rel, status: "skipped", mime });
      continue;
    }
    const text = await fetchText(fetcher, rawUrl(ref, e.path), token);
    if (text.kind === "too_large") throw tooLarge(rel);
    files.push(
      text.kind === "missing"
        ? { path: rel, status: "skipped", mime }
        : { path: rel, status: "ok", mime, text: text.text },
    );
  }
  return { name, description, body: strict.body, files };
}
