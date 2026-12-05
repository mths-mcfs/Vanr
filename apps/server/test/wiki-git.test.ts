// Manual, ACL-bound, SSRF-guarded Wiki Git Sync tests (D5-3):
// - Real local HTTP Git Smart Protocol round-trip (push markdown+frontmatter -> external commit -> pull ->
//   3-way clean merge -> 3-way conflict preservation)
// - ACL enforcement (private & channel-restricted pages excluded from push & protected from pull overwrite)
// - Admin-only authorization (`configure`)
// - SSRF rejection (private, loopback, link-local/metadata, CGNAT, ULA, DNS rebinding, redirects, plaintext, user:pass@)
// - Path traversal, dotfile, backslash, and symlink rejection
// - Encrypted token storage + redaction in responses, errors, and connector listings
// - Size/file caps & concurrent sync lock
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import type { RunningServer } from "../src/server";
import {
  createGuardedGitHttpClient,
  createMemoryGitFs,
  redactGitText,
  saveWikiGitConfig,
  syncWikiGit,
  validateCanonicalGitPath,
  WIKI_GIT_CONNECTOR,
} from "../src/wiki-git";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";
import { wikiApi } from "./wiki-api";

const GIT_EXEC_PATH = Bun.spawnSync(["git", "--exec-path"]).stdout.toString("utf8").trim();
const GIT_HTTP_BACKEND = join(GIT_EXEC_PATH, "git-http-backend");

function runGit(cwd: string, args: string[], env: Record<string, string> = {}): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "External User",
      GIT_AUTHOR_EMAIL: "ext@example.test",
      GIT_COMMITTER_NAME: "External User",
      GIT_COMMITTER_EMAIL: "ext@example.test",
      ...env,
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
  }
  return proc.stdout.toString("utf8").trim();
}

interface LocalGitRemote {
  url: string;
  bareDir: string;
  workDir: string;
  setRequiredToken(token: string | null): void;
  commitFile(relPath: string, content: string, message?: string): Promise<string>;
  commitSymlink(relPath: string, target: string): Promise<string>;
  readHeadFile(relPath: string): string | null;
  listHeadFiles(): string[];
  close(): Promise<void>;
}

/** Real local HTTP Git Smart Protocol server backed by `git http-backend` for round-trip tests. */
async function startLocalGitRemote(branch = "main"): Promise<LocalGitRemote> {
  const root = await mkdtemp(join(tmpdir(), "vanr-wiki-git-"));
  const bareDir = join(root, "wiki.git");
  const workDir = join(root, "work");
  await mkdir(bareDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  runGit(bareDir, ["init", "--bare", `--initial-branch=${branch}`]);
  runGit(bareDir, ["config", "http.receivepack", "true"]);
  runGit(bareDir, ["config", "http.uploadpack", "true"]);

  let requiredToken: string | null = null;

  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (requiredToken !== null) {
        const auth = req.headers.get("authorization") ?? "";
        const expected = `Basic ${Buffer.from(`wiki-bot:${requiredToken}`).toString("base64")}`;
        if (auth !== expected) {
          return new Response("Unauthorized", {
            status: 401,
            headers: { "WWW-Authenticate": 'Basic realm="git"' },
          });
        }
      }
      const url = new URL(req.url);
      const bodyBytes = req.body ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0);
      const proc = Bun.spawn([GIT_HTTP_BACKEND], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers.get("content-type") ?? "",
          CONTENT_LENGTH: String(bodyBytes.byteLength),
          REMOTE_USER: "wiki-bot",
        },
      });
      if (bodyBytes.byteLength > 0) proc.stdin.write(bodyBytes);
      proc.stdin.end();
      const rawOut = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
      await proc.exited;

      // Split CGI headers from response body (`\r\n\r\n` or `\n\n`).
      let sep = -1;
      let sepLen = 4;
      for (let i = 0; i < rawOut.length - 3; i++) {
        if (rawOut[i] === 13 && rawOut[i + 1] === 10 && rawOut[i + 2] === 13 && rawOut[i + 3] === 10) {
          sep = i;
          sepLen = 4;
          break;
        }
      }
      if (sep < 0) {
        for (let i = 0; i < rawOut.length - 1; i++) {
          if (rawOut[i] === 10 && rawOut[i + 1] === 10) {
            sep = i;
            sepLen = 2;
            break;
          }
        }
      }
      const headerText = new TextDecoder().decode(sep >= 0 ? rawOut.subarray(0, sep) : rawOut);
      const respBody = sep >= 0 ? rawOut.subarray(sep + sepLen) : new Uint8Array(0);
      let status = 200;
      const headers = new Headers();
      for (const line of headerText.split(/\r?\n/)) {
        const idx = line.indexOf(":");
        if (idx <= 0) continue;
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k.toLowerCase() === "status") status = Number.parseInt(v, 10) || 200;
        else headers.append(k, v);
      }
      return new Response(respBody, { status, headers });
    },
  });

  const refreshWork = () => {
    const cloned = join(workDir, ".git");
    try {
      runGit(workDir, ["fetch", "origin", branch]);
      runGit(workDir, ["checkout", "-B", branch, `origin/${branch}`]);
    } catch {
      runGit(root, ["clone", bareDir, workDir]);
      try {
        runGit(workDir, ["checkout", branch]);
      } catch {
        runGit(workDir, ["checkout", "-b", branch]);
      }
    }
    return cloned;
  };

  return {
    url: `http://127.0.0.1:${srv.port}/wiki.git`,
    bareDir,
    workDir,
    setRequiredToken(token) {
      requiredToken = token;
    },
    async commitFile(relPath, content, message = `External edit ${relPath}`) {
      refreshWork();
      const target = join(workDir, relPath);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, content, "utf8");
      runGit(workDir, ["add", relPath]);
      runGit(workDir, ["commit", "-m", message]);
      runGit(workDir, ["push", "origin", branch]);
      return runGit(workDir, ["rev-parse", "HEAD"]);
    },
    async commitSymlink(relPath, target) {
      refreshWork();
      const blobOid = runGit(workDir, ["hash-object", "-w", "--stdin"], {}).trim();
      // Create a real git symlink entry directly in the index (mode 120000).
      const proc = Bun.spawnSync(["git", "hash-object", "-w", "--stdin"], {
        cwd: workDir,
        stdin: new TextEncoder().encode(target),
      });
      const linkOid = proc.stdout.toString("utf8").trim() || blobOid;
      runGit(workDir, ["update-index", "--add", "--cacheinfo", `120000,${linkOid},${relPath}`]);
      runGit(workDir, ["commit", "-m", `Add symlink ${relPath}`]);
      runGit(workDir, ["push", "origin", branch]);
      return runGit(workDir, ["rev-parse", "HEAD"]);
    },
    readHeadFile(relPath) {
      try {
        return runGit(bareDir, ["show", `${branch}:${relPath}`]);
      } catch {
        return null;
      }
    },
    listHeadFiles() {
      try {
        const out = runGit(bareDir, ["ls-tree", "-r", "--name-only", branch]);
        return out ? out.split("\n").filter(Boolean).sort() : [];
      } catch {
        return [];
      }
    },
    async close() {
      srv.stop(true);
      await rm(root, { recursive: true, force: true });
    },
  };
}

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let seq = 0;
const email = (who: string) => `${who}${++seq}@wiki-git.test`;
const withApi = (p: Person) => ({ ...p, api: { wiki: wikiApi(p.browser) } });

async function team() {
  const ana = withApi(await signedIn(server, "Ana", email("ana")));
  const { workspaceId } = await seedWorkspace(server, ana, "GitWiki");
  const beto = withApi(await memberOf(server, workspaceId, "Beto", email("beto")));
  return { workspaceId, ana, beto };
}

const LOOPBACK_TEST_POLICY = { allowPrivate: true, allowPlaintext: true };
const loopbackOverrides = (extra?: { limits?: { maxBlobBytes?: number }; secrets?: string[] }) => ({
  netPolicy: LOOPBACK_TEST_POLICY,
  httpClient: createGuardedGitHttpClient({
    fetchFn: fetch,
    policy: LOOPBACK_TEST_POLICY,
    secrets: extra?.secrets,
  }),
  ...(extra?.limits ? { limits: extra.limits } : {}),
});

describe("Wiki Git Sync round-trip, ACLs, frontmatter, and 3-way conflict handling", () => {
  test(
    "pushes workspace pages with frontmatter, excludes private/channel pages, pulls external edits, merges cleanly, and preserves 3-way conflicts",
    async () => {
      const remote = await startLocalGitRemote("main");
      const token = "test-git-token-placeholder";
      remote.setRequiredToken(token);
      try {
        const { workspaceId, ana } = await team();
        const adminMember = {
          workspaceId,
          userId: ana.user.id,
          role: "owner" as const,
          handle: "ana",
        };

        // Define typed wiki properties so frontmatter round-trip is verified.
        await ana.api.wiki.setWikiProps(
          workspaceId,
          [
            { id: "prop_owner", name: "Owner", type: "text" },
            { id: "prop_reviewed", name: "Reviewed", type: "checkbox" },
            {
              id: "prop_stage",
              name: "Stage",
              type: "select",
              options: [
                { id: "opt_draft", name: "Draft" },
                { id: "opt_live", name: "Live" },
              ],
            },
          ],
          0,
        );

        // 1. Workspace-wide page (MUST sync).
        const guide = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "Runbook",
          folder: "Ops",
          tags: ["ops", "prod"],
          altTitles: ["Ops Guide"],
          props: { prop_owner: "Ana", prop_reviewed: true, prop_stage: "opt_live" },
          body: "# Intro\n\nStep one.\n\n## Deploy\n\nRun deploy.\n",
        });

        // 2. Private page (MUST NEVER export to Git).
        const priv = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "Executive Salaries",
          body: "Top secret salary table.\n",
        });
        await ana.api.wiki.setWikiPageAccess(workspaceId, priv.slug, {
          kind: "private",
          userIds: [ana.user.id],
          agentIds: [],
        });

        // 3. Channel-restricted page (MUST NEVER export to Git).
        const privChan = await seedChannel(server, workspaceId, {
          name: "board",
          visibility: "private",
          members: [ana],
        });
        const chanPage = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "Board Strategy",
          body: "Board-only discussion.\n",
        });
        await ana.api.wiki.setWikiPageAccess(workspaceId, chanPage.slug, {
          kind: "channel",
          channelId: privChan,
        });

        // Configure Git remote via DI test policy (loopback HTTP allowed ONLY via explicit test DI).
        const savedCfg = await saveWikiGitConfig(
          server.deps,
          adminMember,
          {
            remoteUrl: remote.url,
            branch: "main",
            baseDir: "",
            username: "wiki-bot",
            token,
          },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );
        expect(savedCfg.configured).toBe(true);
        expect(savedCfg.hasToken).toBe(true);
        expect(savedCfg.tokenPreview).toBe("…lder");
        expect(JSON.stringify(savedCfg)).not.toContain(token);

        // Verify token is stored encrypted in DB and hidden from GET /connectors.
        const [connRow] = await server.deps.db
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, `wiki_git:${workspaceId}`));
        expect(connRow?.connector).toBe(WIKI_GIT_CONNECTOR);
        expect(connRow?.secret).toBeTruthy();
        expect(connRow?.secret).not.toContain(token);
        const connectorsRes = await call(ana, "GET", `${ws(workspaceId)}/connectors`);
        expect(connectorsRes.status).toBe(200);
        expect(connectorsRes.body.connections).toEqual([]);

        // Step A: Push workspace wiki -> bare Git repo.
        const pushRes = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both", message: "Initial wiki export" },
          loopbackOverrides({ secrets: [token] }),
        );
        expect(pushRes.summary.status).toBe("ok");
        expect(pushRes.summary.pushed).toBe(1);
        expect(pushRes.summary.skippedRestricted).toBe(2);
        expect(pushRes.summary.commitSha).toBeTruthy();

        const pushedFiles = remote.listHeadFiles();
        expect(pushedFiles).toEqual(["Ops/Runbook.md"]);
        const exportedMd = remote.readHeadFile("Ops/Runbook.md") ?? "";
        expect(exportedMd).toContain("title: Runbook");
        expect(exportedMd).toContain("Owner: Ana");
        expect(exportedMd).toContain("Reviewed: true");
        expect(exportedMd).toContain("Stage: Live");
        expect(exportedMd).toContain("Step one.");
        expect(exportedMd).not.toContain("Executive Salaries");

        // Step B: External Git commit edits Ops/Runbook.md, adds a new page, adds a symlink,
        // AND adds a file colliding with the private page title!
        await remote.commitFile(
          "Ops/Runbook.md",
          exportedMd.replace("Run deploy.", "Run deploy with canary check."),
          "External update to Runbook",
        );
        await remote.commitFile(
          "Guides/Onboarding.md",
          "---\ntitle: Onboarding\ntags:\n  - team\nDepartment: Engineering\n---\nWelcome aboard!\n",
          "Add onboarding guide",
        );
        await remote.commitFile(
          "Executive Salaries.md",
          "---\ntitle: Executive Salaries\n---\nAttempt to overwrite private page.\n",
          "Colliding restricted page",
        );
        await remote.commitSymlink("Ops/evil-link.md", "/etc/passwd");
        await remote.commitFile(".hidden-secret.md", "Should be skipped.\n");

        // Pull into Vanr.
        const pullRes = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides({ secrets: [token] }),
        );
        expect(pullRes.summary.created).toBe(1);
        expect(pullRes.summary.updated).toBe(1);
        // Restricted collision reported without leaking private content!
        expect(pullRes.summary.conflicts).toHaveLength(1);
        expect(pullRes.summary.conflicts[0]).toMatchObject({
          path: "Executive Salaries.md",
          kind: "restricted_collision",
          slug: null,
          localContent: null,
          remoteContent: null,
        });

        // Verify pulled pages & frontmatter properties.
        const updatedGuide = await ana.api.wiki.getWikiPage(workspaceId, guide.slug);
        expect(updatedGuide.body).toContain("Run deploy with canary check.");
        expect(updatedGuide.props.prop_owner).toBe("Ana");
        expect(updatedGuide.props.prop_reviewed).toBe(true);
        expect(updatedGuide.props.prop_stage).toBe("opt_live");

        const allPagesNow = await ana.api.wiki.listWikiPages(workspaceId);
        const onboarding = allPagesNow.find((p) => p.title === "Onboarding");
        expect(onboarding).toBeDefined();
        expect(onboarding?.folder).toBe("Guides");
        expect(onboarding?.tags).toContain("team");
        // Symlink and dotfile were NEVER imported!
        expect(allPagesNow.some((p) => p.title.includes("evil-link") || p.title.includes("hidden"))).toBe(
          false,
        );
        // Private page remained 100% intact and restricted!
        const privEntry = (await ana.api.wiki.listWikiPages(workspaceId)).find(
          (p) => p.title === "Executive Salaries",
        );
        expect(privEntry).toBeDefined();
        const stillPrivate = await ana.api.wiki.getWikiPage(workspaceId, privEntry?.slug ?? "");
        expect(stillPrivate.body).toBe("Top secret salary table.\n");
        expect(stillPrivate.restricted).toBe(true);

        // Step C: Clean 3-way merge (local edits Intro, remote edits Deploy).
        await ana.api.wiki.replaceWikiPage(workspaceId, guide.slug, {
          parentVersion: updatedGuide.version,
          body: updatedGuide.body.replace("Step one.", "Step one (verified locally)."),
        });
        const remoteNow = remote.readHeadFile("Ops/Runbook.md") ?? "";
        await remote.commitFile(
          "Ops/Runbook.md",
          remoteNow.replace("Run deploy with canary check.", "Run deploy with canary + smoke test."),
        );
        const mergeRes = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides({ secrets: [token] }),
        );
        expect(mergeRes.summary.updated).toBe(1);
        expect(mergeRes.summary.pushed).toBe(1);
        const mergedLocal = await ana.api.wiki.getWikiPage(workspaceId, guide.slug);
        expect(mergedLocal.body).toContain("Step one (verified locally).");
        expect(mergedLocal.body).toContain("Run deploy with canary + smoke test.");
        const mergedRemote = remote.readHeadFile("Ops/Runbook.md") ?? "";
        expect(mergedRemote).toContain("Step one (verified locally).");
        expect(mergedRemote).toContain("Run deploy with canary + smoke test.");

        // Step D: Real 3-way CONFLICT (both local and remote edit the SAME line).
        await ana.api.wiki.replaceWikiPage(workspaceId, guide.slug, {
          parentVersion: mergedLocal.version,
          body: mergedLocal.body.replace("Step one (verified locally).", "Step one: LOCAL VERSION."),
        });
        await remote.commitFile(
          "Ops/Runbook.md",
          mergedRemote.replace("Step one (verified locally).", "Step one: REMOTE VERSION."),
        );
        const conflictRes = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides({ secrets: [token] }),
        );
        expect(conflictRes.summary.status).toBe("conflict");
        const contentConflict = conflictRes.summary.conflicts.find((c) => c.path === "Ops/Runbook.md");
        expect(contentConflict).toBeDefined();
        expect(contentConflict?.kind).toBe("content");
        expect(contentConflict?.localContent).toContain("Step one: LOCAL VERSION.");
        expect(contentConflict?.remoteContent).toContain("Step one: REMOTE VERSION.");
        // Neither local nor remote was silently clobbered!
        expect((await ana.api.wiki.getWikiPage(workspaceId, guide.slug)).body).toContain(
          "Step one: LOCAL VERSION.",
        );
        expect(remote.readHeadFile("Ops/Runbook.md")).toContain("Step one: REMOTE VERSION.");
      } finally {
        await remote.close();
      }
    },
    SERVER_TEST_MS,
  );
});

describe("Wiki Git Sync security guards (production defaults)", () => {
  test("non-admin workspace members are rejected with 403 on all wiki git routes", async () => {
    const { workspaceId, beto } = await team();
    expect((await call(beto, "GET", `${ws(workspaceId)}/wiki/git`)).status).toBe(403);
    expect(
      (
        await call(beto, "PUT", `${ws(workspaceId)}/wiki/git`, {
          remoteUrl: "https://github.com/org/repo.git",
        })
      ).status,
    ).toBe(403);
    expect((await call(beto, "DELETE", `${ws(workspaceId)}/wiki/git`)).status).toBe(403);
    expect((await call(beto, "POST", `${ws(workspaceId)}/wiki/git/sync`, {})).status).toBe(403);
  });

  test("rejects plaintext HTTP, embedded user:pass@ credentials, private/loopback/metadata/CGNAT/ULA IPs", async () => {
    const { workspaceId, ana } = await team();
    const blockedUrls: [string, string][] = [
      ["http://github.com/org/repo.git", "invalid_url"],
      ["https://user:secret-pass@github.com/org/repo.git", "invalid_url"],
      ["file:///etc/passwd", "invalid_url"],
      ["https://127.0.0.1/repo.git", "blocked_host"],
      ["https://[::1]/repo.git", "blocked_host"],
      ["https://169.254.169.254/latest/meta-data", "blocked_host"],
      ["https://10.0.0.1/repo.git", "blocked_host"],
      ["https://172.16.0.5/repo.git", "blocked_host"],
      ["https://192.168.1.10/repo.git", "blocked_host"],
      ["https://100.64.0.1/repo.git", "blocked_host"],
      ["https://[fc00::1]/repo.git", "blocked_host"],
      ["https://[fe80::1]/repo.git", "blocked_host"],
      ["https://0.0.0.0/repo.git", "blocked_host"],
    ];
    for (const [remoteUrl, expectedCode] of blockedUrls) {
      const res = await call(ana, "PUT", `${ws(workspaceId)}/wiki/git`, { remoteUrl });
      expect([remoteUrl, res.status, res.body?.error?.code]).toEqual([remoteUrl, 400, expectedCode]);
    }
  });

  test("SSRF-guarded HttpClient blocks DNS rebinding, redirects to private IPs, strips Authorization cross-origin, and enforces byte caps", async () => {
    // 1. DNS resolving to internal IP is blocked before fetch is ever called.
    let called = 0;
    const rebindClient = createGuardedGitHttpClient({
      fetchFn: (async () => {
        called++;
        return new Response("ok");
      }) as unknown as typeof fetch,
      policy: {
        allowPrivate: false,
        allowPlaintext: false,
        resolve: async () => ["169.254.169.254"],
      },
    });
    await expect(
      rebindClient.request({ url: "https://evil-rebind.example/repo.git/info/refs", method: "GET" }),
    ).rejects.toMatchObject({ status: 400, code: "blocked_host" });
    expect(called).toBe(0);

    // 2. Redirect to private IP is blocked.
    const redirectBlocked = createGuardedGitHttpClient({
      fetchFn: (async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://10.0.0.1/secret.git" },
        })) as unknown as typeof fetch,
      policy: {
        allowPrivate: false,
        allowPlaintext: false,
        resolve: async (host) => (host === "public.example" ? ["93.184.216.34"] : ["10.0.0.1"]),
      },
    });
    await expect(
      redirectBlocked.request({ url: "https://public.example/repo.git", method: "GET" }),
    ).rejects.toMatchObject({ status: 400, code: "blocked_host" });

    // 3. Cross-origin redirect strips Authorization header.
    const seenAuth: (string | null)[] = [];
    const crossOriginClient = createGuardedGitHttpClient({
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        const h = new Headers(init?.headers);
        seenAuth.push(h.get("authorization"));
        if (String(url).includes("93.184.216.34")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://other.example/repo.git" },
          });
        }
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch,
      policy: {
        allowPrivate: false,
        allowPlaintext: false,
        resolve: async (host) => (host === "origin.example" ? ["93.184.216.34"] : ["93.184.216.35"]),
      },
    });
    await crossOriginClient.request({
      url: "https://origin.example/repo.git",
      method: "GET",
      headers: { authorization: "Basic dGVzdDpzZWNyZXQ=" },
    });
    expect(seenAuth).toEqual(["Basic dGVzdDpzZWNyZXQ=", null]);

    // 4. Response exceeding maxBytes is rejected with 413 wiki.git.too_large.
    const cappedClient = createGuardedGitHttpClient({
      fetchFn: (async () => new Response(new Uint8Array(4096))) as unknown as typeof fetch,
      policy: {
        allowPrivate: false,
        allowPlaintext: false,
        resolve: async () => ["93.184.216.34"],
      },
      maxBytes: 1024,
    });
    await expect(
      cappedClient.request({ url: "https://public.example/repo.git", method: "GET" }),
    ).rejects.toMatchObject({ status: 413, code: "wiki.git.too_large" });
  });

  test("validates canonical paths, forbids symlinks in virtual FS, and redacts tokens/credentials", async () => {
    expect(validateCanonicalGitPath("Guides/Setup.md")).toBe("Guides/Setup.md");
    for (const bad of [
      "",
      "../escape.md",
      "docs/../../etc/passwd",
      ".git/config",
      "docs/.git/HEAD",
      ".env",
      "docs\\windows.md",
      "/abs/path.md",
      "C:/drive.md",
      "nul\0byte.md",
      `${"a".repeat(250)}.md`,
    ]) {
      expect(validateCanonicalGitPath(bad)).toBeNull();
    }

    const memFs = createMemoryGitFs(4096);
    await expect(memFs.promises.symlink("/etc/passwd", "/link")).rejects.toMatchObject({ code: "EPERM" });
    await expect(memFs.promises.writeFile("/huge", new Uint8Array(5000))).rejects.toMatchObject({
      status: 413,
      code: "wiki.git.too_large",
    });

    const token = "test-secret-git-credential-999";
    const b64 = Buffer.from(`user:${token}`).toString("base64");
    const rawErr = `remote rejected https://bot:${token}@git.example/org/wiki.git Authorization: Basic ${b64} token=${encodeURIComponent(token)}`;
    const safe = redactGitText(rawErr, [token, `user:${token}`]);
    expect(safe).not.toContain(token);
    expect(safe).not.toContain(b64);
    expect(safe).toContain("[redacted]");
  });

  test(
    "enforces blob/file caps, redacts remote errors, and serializes concurrent syncs with 409",
    async () => {
      const remote = await startLocalGitRemote("main");
      const token = "test-git-token-redaction-check";
      try {
        const { workspaceId, ana } = await team();
        const adminMember = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };
        await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: remote.url, branch: "main", username: "wiki-bot", token },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );

        // Oversized blob rejected with 413.
        await remote.commitFile("Big.md", "A".repeat(2048));
        await expect(
          syncWikiGit(
            server.deps,
            adminMember,
            { direction: "pull" },
            loopbackOverrides({ limits: { maxBlobBytes: 512 }, secrets: [token] }),
          ),
        ).rejects.toMatchObject({ status: 413, code: "wiki.git.blob_too_large" });

        // Remote error echoing token is redacted before returning AND before persisting lastError.
        const leakyClient = {
          async request() {
            throw new Error(
              `fatal: failed for https://wiki-bot:${token}@git.example/repo.git token=${token}`,
            );
          },
        };
        let caughtMsg = "";
        try {
          await syncWikiGit(
            server.deps,
            adminMember,
            { direction: "both" },
            { netPolicy: LOOPBACK_TEST_POLICY, httpClient: leakyClient },
          );
        } catch (err) {
          caughtMsg = err instanceof Error ? err.message : String(err);
        }
        expect(caughtMsg).not.toContain(token);
        const cfgAfterErr = await call(ana, "GET", `${ws(workspaceId)}/wiki/git`);
        expect(cfgAfterErr.status).toBe(200);
        expect(cfgAfterErr.body.lastError).toBeTruthy();
        expect(cfgAfterErr.body.lastError).not.toContain(token);
        expect(JSON.stringify(cfgAfterErr.body)).not.toContain(token);

        // Concurrent sync is serialized and rejects overlapping run with 409 wiki.git.sync_in_progress.
        let releaseFirst!: () => void;
        const holdFirst = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        let firstEntered!: () => void;
        const entered = new Promise<void>((resolve) => {
          firstEntered = resolve;
        });
        const slowClient = {
          async request() {
            firstEntered();
            await holdFirst;
            throw new Error("cancelled");
          },
        };
        const firstRun = syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          { netPolicy: LOOPBACK_TEST_POLICY, httpClient: slowClient },
        ).catch(() => "done");
        await entered;
        await expect(
          syncWikiGit(
            server.deps,
            adminMember,
            { direction: "both" },
            { netPolicy: LOOPBACK_TEST_POLICY, httpClient: slowClient },
          ),
        ).rejects.toMatchObject({ status: 409, code: "wiki.git.sync_in_progress" });
        releaseFirst();
        await firstRun;
      } finally {
        await remote.close();
      }
    },
    SERVER_TEST_MS,
  );
});
