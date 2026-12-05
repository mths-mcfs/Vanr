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
import { deflateSync } from "node:zlib";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { RunningServer } from "../src/server";
import {
  createGuardedGitHttpClient,
  createMemoryGitFs,
  deleteWikiGitConfig,
  getWikiGitConfig,
  redactGitPreview,
  redactGitText,
  saveWikiGitConfig,
  syncWikiGit,
  validateCanonicalGitPath,
  WIKI_GIT_CONNECTOR,
} from "../src/wiki-git";
import { extractPackBytes, inspectAndBoundPackPayload } from "../src/wiki-git-pack";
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
  deleteFile(relPath: string, message?: string): Promise<string>;
  commitSymlink(relPath: string, target: string): Promise<string>;
  deleteBranch(targetBranch?: string): void;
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
    async deleteFile(relPath, message = `Delete ${relPath}`) {
      refreshWork();
      runGit(workDir, ["rm", "-f", relPath]);
      runGit(workDir, ["commit", "-m", message]);
      runGit(workDir, ["push", "origin", branch]);
      return runGit(workDir, ["rev-parse", "HEAD"]);
    },
    async commitSymlink(relPath, target) {
      refreshWork();
      // Remove any existing file or directory at relPath so a symlink can replace it cleanly.
      try {
        runGit(workDir, ["rm", "-rf", "--cached", relPath]);
      } catch {
        // ignore if not tracked
      }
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
    deleteBranch(targetBranch = branch) {
      runGit(bareDir, ["update-ref", "-d", `refs/heads/${targetBranch}`]);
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
const loopbackOverrides = (extra?: Partial<Parameters<typeof syncWikiGit>[3]> & { secrets?: string[] }) => ({
  ...extra,
  netPolicy: LOOPBACK_TEST_POLICY,
  httpClient:
    extra?.httpClient ??
    createGuardedGitHttpClient({
      fetchFn: fetch,
      policy: LOOPBACK_TEST_POLICY,
      secrets: extra?.secrets,
      packLimits: extra?.limits
        ? {
            maxObjects: extra.limits.maxObjects ?? 5_000,
            maxBlobBytes: extra.limits.maxBlobBytes ?? 1 * 1024 * 1024,
            maxObjectBytes: extra.limits.maxObjectBytes ?? 2 * 1024 * 1024,
            maxDecodedBytes: extra.limits.maxDecodedBytes ?? 16 * 1024 * 1024,
          }
        : undefined,
    }),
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
        // Restricted collision reported without leaking private content, and symlink reported as unsupported!
        expect(pullRes.summary.conflicts).toHaveLength(2);
        const restrictedHit = pullRes.summary.conflicts.find((c) => c.path === "Executive Salaries.md");
        expect(restrictedHit).toMatchObject({
          path: "Executive Salaries.md",
          kind: "restricted_collision",
          slug: null,
          localContent: null,
          remoteContent: null,
        });
        const symlinkHit = pullRes.summary.conflicts.find((c) => c.path === "Ops/evil-link.md");
        expect(symlinkHit).toMatchObject({
          path: "Ops/evil-link.md",
          kind: "path_unsupported",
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

describe("Wiki Git Sync Round 1 review hardening (Findings 1-6 and 9b)", () => {
  test(
    "Finding 1: first pull does not overwrite existing page with same title & different filename, and second no-op sync preserves original remote path",
    async () => {
      const remote = await startLocalGitRemote("main");
      try {
        const { workspaceId, ana } = await team();
        const adminMember = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };

        const existing = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "Runbook",
          body: "Local workspace runbook body.\n",
        });

        await remote.commitFile(
          "ops-custom-name.md",
          "---\ntitle: Runbook\n---\nRemote conflicting runbook body.\n",
          "Remote note with same title and different filename",
        );
        await remote.commitFile(
          "custom-guide-slug.md",
          "---\ntitle: Service Guide\n---\nBrand new guide from Git.\n",
          "Remote note with custom filename",
        );

        await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: remote.url, branch: "main", baseDir: "" },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );

        // First pull: conflicting title with different filename MUST conflict (0 updates), new guide created.
        const first = await syncWikiGit(server.deps, adminMember, { direction: "both" }, loopbackOverrides());
        expect(first.summary.status).toBe("conflict");
        expect(first.summary.updated).toBe(0);
        expect(first.summary.created).toBe(1);
        expect(first.summary.pushed).toBe(0);
        const collision = first.summary.conflicts.find((c) => c.path === "ops-custom-name.md");
        expect(collision).toMatchObject({
          kind: "content",
          slug: existing.slug,
          title: "Runbook",
        });
        expect((await ana.api.wiki.getWikiPage(workspaceId, existing.slug)).body).toBe(
          "Local workspace runbook body.\n",
        );
        expect(remote.listHeadFiles()).toEqual(["custom-guide-slug.md", "ops-custom-name.md"]);

        // Second no-op sync MUST keep `custom-guide-slug.md` intact on remote (no delete + rename!).
        const second = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides(),
        );
        expect(second.summary.created).toBe(0);
        expect(second.summary.updated).toBe(0);
        expect(second.summary.deleted).toBe(0);
        expect(second.summary.pushed).toBe(0);
        expect(remote.listHeadFiles()).toEqual(["custom-guide-slug.md", "ops-custom-name.md"]);
      } finally {
        await remote.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "Finding 2: missing tracked branch, symlink replacement, and case-colliding remote paths preserve both sides without trashing",
    async () => {
      const remote = await startLocalGitRemote("main");
      try {
        const { workspaceId, ana } = await team();
        const adminMember = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };

        const page = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "Alpha",
          body: "Alpha body.\n",
        });
        await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: remote.url, branch: "main" },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );

        // Initial push establishes tracked manifest & lastCommitSha.
        const pushed = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides(),
        );
        expect(pushed.summary.status).toBe("ok");
        expect(pushed.summary.pushed).toBe(1);

        // Case A: Replace tracked Alpha.md with a symlink AND add case-colliding Docs/Note.md + docs/note.md.
        await remote.commitSymlink("Alpha.md", "/etc/passwd");
        await remote.commitFile("Docs/Note.md", "# Upper\n");
        await remote.commitFile("docs/note.md", "# Lower\n");
        const unsupportedRes = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides(),
        );
        expect(unsupportedRes.summary.status).toBe("conflict");
        expect(unsupportedRes.summary.deleted).toBe(0);
        expect(
          unsupportedRes.summary.conflicts.some(
            (c) => c.path === "Alpha.md" && c.kind === "path_unsupported",
          ),
        ).toBe(true);
        expect(
          unsupportedRes.summary.conflicts.some(
            (c) => c.path.toLowerCase() === "docs/note.md" && c.kind === "path_unsupported",
          ),
        ).toBe(true);
        // Alpha page MUST still exist and NOT be trashed!
        expect((await ana.api.wiki.getWikiPage(workspaceId, page.slug)).body).toBe("Alpha body.\n");

        // Case B: Delete the tracked remote branch entirely -> next pull MUST return branch_missing conflict, NOT trash!
        remote.deleteBranch("main");
        const missingBranchRes = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "pull" },
          loopbackOverrides(),
        );
        expect(missingBranchRes.summary.status).toBe("conflict");
        expect(missingBranchRes.summary.deleted).toBe(0);
        expect(missingBranchRes.summary.conflicts).toHaveLength(1);
        expect(missingBranchRes.summary.conflicts[0]?.kind).toBe("branch_missing");
        // Synced page MUST still be intact!
        expect((await ana.api.wiki.getWikiPage(workspaceId, page.slug)).body).toBe("Alpha body.\n");
      } finally {
        await remote.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "Finding 3: rechecks workspace-wide ACL and version at point of push/trash and strips GET conflict previews once restricted",
    async () => {
      const remote = await startLocalGitRemote("main");
      try {
        const { workspaceId, ana } = await team();
        const adminMember = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };

        const restrictedMidPush = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "MidPushSecret",
          body: "Becomes private before push.\n",
        });
        const editedMidPush = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "MidPushEdited",
          body: "Original v1.\n",
        });
        const normalPage = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "PublicNote",
          body: "Stays public.\n",
        });

        await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: remote.url, branch: "main" },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );

        // Restrict MidPushSecret AND edit MidPushEdited right before push commits!
        const pushRes = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides({
            onBeforePush: async () => {
              await ana.api.wiki.setWikiPageAccess(workspaceId, restrictedMidPush.slug, {
                kind: "private",
                userIds: [ana.user.id],
                agentIds: [],
              });
              await ana.api.wiki.replaceWikiPage(workspaceId, editedMidPush.slug, {
                parentVersion: 1,
                body: "Edited concurrently v2.\n",
              });
            },
          }),
        );
        expect(pushRes.summary.status).toBe("conflict");
        expect(pushRes.summary.pushed).toBe(1);
        expect(remote.listHeadFiles()).toEqual(["PublicNote.md"]);
        expect(remote.readHeadFile("MidPushSecret.md")).toBeNull();
        expect(remote.readHeadFile("MidPushEdited.md")).toBeNull();

        // Point-of-trash ACL & version recheck: delete PublicNote on remote, but restrict it right before trash!
        await remote.deleteFile("PublicNote.md");
        const trashGuardRes = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "pull" },
          loopbackOverrides({
            onBeforeTrash: async () => {
              await ana.api.wiki.setWikiPageAccess(workspaceId, normalPage.slug, {
                kind: "private",
                userIds: [ana.user.id],
                agentIds: [],
              });
            },
          }),
        );
        expect(trashGuardRes.summary.deleted).toBe(0);
        const liveRestricted = (await ana.api.wiki.listWikiPages(workspaceId)).find(
          (p) => p.title === "PublicNote",
        );
        expect(liveRestricted?.restricted).toBe(true);

        // GET conflict preview redaction: create a content conflict on a public page, verify preview exists,
        // then restrict the page -> GET /wiki/git MUST omit localContent & slug!
        const previewPage = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "LeakCheck",
          body: "Sensitive draft preview text.\n",
        });
        await remote.commitFile("LeakCheck.md", "---\ntitle: LeakCheck\n---\nRemote conflicting body.\n");
        const conflictSync = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides(),
        );
        expect(conflictSync.summary.conflicts.find((c) => c.path === "LeakCheck.md")?.localContent).toContain(
          "Sensitive draft preview text.",
        );

        await ana.api.wiki.setWikiPageAccess(workspaceId, previewPage.slug, {
          kind: "private",
          userIds: [ana.user.id],
          agentIds: [],
        });

        const cfgAfterRestrict = await getWikiGitConfig(server.deps, workspaceId, {
          workspaceId,
          userId: ana.user.id,
        });
        const redConflict = cfgAfterRestrict.lastSync?.conflicts.find((c) => c.path === "LeakCheck.md");
        expect(redConflict).toBeDefined();
        expect(redConflict?.localContent).toBeNull();
        expect(redConflict?.slug).toBeNull();
      } finally {
        await remote.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "Finding 4: enforces whole-operation deadline, ownership-fenced lease, and config-version/delete fencing",
    async () => {
      const remote = await startLocalGitRemote("main");
      try {
        const { workspaceId, ana } = await team();
        const adminMember = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };

        // 4a. Whole-operation deadline does NOT reset per HTTP request.
        let fakeNow = 1_000_000;
        const clientWithDeadline = createGuardedGitHttpClient({
          fetchFn: (async () => {
            fakeNow += 600;
            return new Response("ok", { status: 200 });
          }) as unknown as typeof fetch,
          policy: LOOPBACK_TEST_POLICY,
          now: () => new Date(fakeNow),
          deadlineMs: fakeNow + 1_000,
        });
        await clientWithDeadline.request({ url: "http://127.0.0.1/a", method: "GET" });
        fakeNow += 500; // Past whole-operation deadline (1100ms > 1000ms)
        await expect(
          clientWithDeadline.request({ url: "http://127.0.0.1/b", method: "GET" }),
        ).rejects.toMatchObject({ status: 504, code: "wiki.git.timeout" });

        // 4b. Config edit mid-sync fences stale sync finalization (never clobbers admin's new config).
        await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: remote.url, branch: "main", baseDir: "" },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );
        await expect(
          syncWikiGit(
            server.deps,
            adminMember,
            { direction: "both" },
            loopbackOverrides({
              onBeforeFinalize: async () => {
                await saveWikiGitConfig(
                  server.deps,
                  adminMember,
                  { remoteUrl: remote.url, branch: "main", baseDir: "docs" },
                  { netPolicy: LOOPBACK_TEST_POLICY },
                );
              },
            }),
          ),
        ).rejects.toMatchObject({ status: 409, code: "wiki.git.lease_lost" });
        const afterEdit = await getWikiGitConfig(server.deps, workspaceId);
        expect(afterEdit.baseDir).toBe("docs");

        // 4d. Lease expiry + second worker takeover: worker 1 MUST fail with lease_lost
        // AND MUST NOT overwrite or release worker 2's active lease!
        await expect(
          syncWikiGit(
            server.deps,
            adminMember,
            { direction: "both" },
            loopbackOverrides({
              onBeforeFinalize: async () => {
                await server.deps.db
                  .update(schema.connections)
                  .set({
                    accountDisplayName: "lease:worker-2-owner",
                    vettedAt: new Date(Date.now() + 60_000),
                  })
                  .where(
                    and(
                      eq(schema.connections.workspaceId, workspaceId),
                      eq(schema.connections.connector, WIKI_GIT_CONNECTOR),
                    ),
                  );
              },
            }),
          ),
        ).rejects.toMatchObject({ status: 409, code: "wiki.git.lease_lost" });
        const [leaseAfterTakeover] = await server.deps.db
          .select({ owner: schema.connections.accountDisplayName })
          .from(schema.connections)
          .where(
            and(
              eq(schema.connections.workspaceId, workspaceId),
              eq(schema.connections.connector, WIKI_GIT_CONNECTOR),
            ),
          )
          .limit(1);
        expect(leaseAfterTakeover?.owner).toBe("lease:worker-2-owner");
        // Release worker 2's simulated lease before testing 4c deletion.
        await server.deps.db
          .update(schema.connections)
          .set({ accountDisplayName: null, vettedAt: null })
          .where(
            and(
              eq(schema.connections.workspaceId, workspaceId),
              eq(schema.connections.connector, WIKI_GIT_CONNECTOR),
            ),
          );

        // 4c. Config deletion mid-sync is NEVER resurrected by completion or error persistence!
        await expect(
          syncWikiGit(
            server.deps,
            adminMember,
            { direction: "both" },
            loopbackOverrides({
              onBeforeFinalize: async () => {
                await deleteWikiGitConfig(server.deps, adminMember);
              },
            }),
          ),
        ).rejects.toMatchObject({ status: 409, code: "wiki.git.lease_lost" });
        const afterDelete = await getWikiGitConfig(server.deps, workspaceId);
        expect(afterDelete.configured).toBe(false);
      } finally {
        await remote.close();
      }
    },
    SERVER_TEST_MS,
  );

  test("Finding 5: bounds Git pack objects and compressed bombs BEFORE isomorphic-git decoding", async () => {
    const encodeHeader = (type: number, size: number): Uint8Array => {
      const bytes: number[] = [];
      let c = (type << 4) | (size & 0x0f);
      let rem = size >> 4;
      while (rem > 0) {
        bytes.push(c | 0x80);
        c = rem & 0x7f;
        rem >>= 7;
      }
      bytes.push(c);
      return new Uint8Array(bytes);
    };
    const buildPack = (objs: { type: number; data: Uint8Array; declaredSize?: number }[]) => {
      const head = new Uint8Array(12);
      head.set(Buffer.from("PACK"), 0);
      const dv = new DataView(head.buffer);
      dv.setUint32(4, 2, false);
      dv.setUint32(8, objs.length, false);
      const parts: Uint8Array[] = [head];
      for (const o of objs) {
        parts.push(encodeHeader(o.type, o.declaredSize ?? o.data.byteLength));
        parts.push(new Uint8Array(deflateSync(o.data)));
      }
      parts.push(new Uint8Array(20));
      return Buffer.concat(parts);
    };

    // 1. Compressed bomb claiming declaredSize = 10 bytes while inflating to 100 KB -> rejected at zlib boundary!
    const bombPack = buildPack([{ type: 3, data: Buffer.alloc(100_000, 65), declaredSize: 10 }]);
    await expect(
      inspectAndBoundPackPayload(
        bombPack,
        {
          maxObjects: 50,
          maxBlobBytes: 512,
          maxObjectBytes: 512,
          maxDecodedBytes: 1024,
          maxRepoBytes: 100_000,
        },
        Date.now() + 5000,
        () => new Date(),
      ),
    ).rejects.toMatchObject({ status: 413, code: "wiki.git.blob_too_large" });

    // 2. Pack claiming 100 objects with maxObjects = 10 -> rejected BEFORE inflating any object!
    const manyHead = new Uint8Array(32);
    manyHead.set(Buffer.from("PACK"), 0);
    const manyDv = new DataView(manyHead.buffer);
    manyDv.setUint32(4, 2, false);
    manyDv.setUint32(8, 100, false);
    await expect(
      inspectAndBoundPackPayload(
        manyHead,
        {
          maxObjects: 10,
          maxBlobBytes: 1024,
          maxObjectBytes: 1024,
          maxDecodedBytes: 4096,
          maxRepoBytes: 4096,
        },
        Date.now() + 5000,
        () => new Date(),
      ),
    ).rejects.toMatchObject({ status: 413, code: "wiki.git.too_many_objects" });

    // 3. Aggregate decoded budget rejects multiple small blobs exceeding maxDecodedBytes.
    const multiPack = buildPack([
      { type: 3, data: Buffer.alloc(400, 66) },
      { type: 3, data: Buffer.alloc(400, 67) },
      { type: 3, data: Buffer.alloc(400, 68) },
    ]);
    await expect(
      inspectAndBoundPackPayload(
        multiPack,
        {
          maxObjects: 10,
          maxBlobBytes: 500,
          maxObjectBytes: 500,
          maxDecodedBytes: 1000,
          maxRepoBytes: 10_000,
        },
        Date.now() + 5000,
        () => new Date(),
      ),
    ).rejects.toMatchObject({ status: 413, code: "wiki.git.too_large" });
  });

  test(
    "Finding 6 & 9b: binds PAT to remote URL, rejects URL queries, redacts conflict previews, and conflicts on frontmatter/prop errors without overwriting local props",
    async () => {
      const remote = await startLocalGitRemote("main");
      const secretToken = "test-git-token-bound-check-999";
      remote.setRequiredToken(secretToken);
      try {
        const { workspaceId, ana } = await team();
        const adminMember = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };

        // Reject query strings in remote URL.
        await expect(
          saveWikiGitConfig(
            server.deps,
            adminMember,
            { remoteUrl: `${remote.url}?access_token=leak` },
            { netPolicy: LOOPBACK_TEST_POLICY },
          ),
        ).rejects.toMatchObject({ status: 400, code: "invalid_url" });

        // Save remote with PAT.
        await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: remote.url, branch: "main", username: "wiki-bot", token: secretToken },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );

        // Changing remote URL WITHOUT supplying a new token MUST reject (never transfer PAT to new remote!).
        await expect(
          saveWikiGitConfig(
            server.deps,
            adminMember,
            { remoteUrl: `${remote.url}/other.git`, branch: "main" },
            { netPolicy: LOOPBACK_TEST_POLICY },
          ),
        ).rejects.toMatchObject({ status: 400, code: "wiki.git.credential_required" });

        // Define typed checkbox property and create a page with local props.
        await ana.api.wiki.setWikiProps(
          workspaceId,
          [{ id: "prop_checked", name: "Checked", type: "checkbox" }],
          0,
        );
        const page = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "PropsCheck",
          props: { prop_checked: true },
          body: "Local body.\n",
        });

        // Initial push so PropsCheck.md is tracked.
        const initPush = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides({ secrets: [secretToken] }),
        );
        expect(initPush.summary.pushed).toBe(1);

        // Finding 9b: Remote commits an invalid typed property value AND echoes the token in body ->
        // MUST report frontmatter_error conflict, retain local prop_checked=true, AND redact secretToken!
        await remote.commitFile(
          "PropsCheck.md",
          `---\ntitle: PropsCheck\nChecked: "not-a-boolean"\n---\nLeaked ${secretToken} in remote note.\n`,
        );
        const badFmSync = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "pull" },
          loopbackOverrides({ secrets: [secretToken] }),
        );
        expect(badFmSync.summary.status).toBe("conflict");
        expect(badFmSync.summary.updated).toBe(0);
        const fmConflict = badFmSync.summary.conflicts.find((c) => c.path === "PropsCheck.md");
        expect(fmConflict?.kind).toBe("frontmatter_error");
        expect(JSON.stringify(badFmSync)).not.toContain(secretToken);

        // Local page and its typed property MUST be preserved untouched!
        const preserved = await ana.api.wiki.getWikiPage(workspaceId, page.slug);
        expect(preserved.props.prop_checked).toBe(true);
        expect(preserved.body).toBe("Local body.\n");

        // GET /wiki/git also never leaks the token in conflict previews.
        const cfgResp = await getWikiGitConfig(server.deps, workspaceId, {
          workspaceId,
          userId: ana.user.id,
        });
        expect(JSON.stringify(cfgResp)).not.toContain(secretToken);
      } finally {
        await remote.close();
      }
    },
    SERVER_TEST_MS,
  );
});

describe("Wiki Git Sync Round 2 review hardening (P1 #2, #5, #6 and P2 #7, #8, #9)", () => {
  test(
    "P1 #2: replacing a synced directory with a symlink protects ALL tracked descendants from trashing",
    async () => {
      const remote = await startLocalGitRemote("main");
      try {
        const { workspaceId, ana } = await team();
        const adminMember = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };
        await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: remote.url, branch: "main" },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );

        const guide = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "Runbook",
          folder: "Ops",
          body: "Critical production steps.\n",
        });

        // Initial push tracks `Ops/Runbook.md`.
        const push = await syncWikiGit(server.deps, adminMember, { direction: "both" }, loopbackOverrides());
        expect(push.summary.pushed).toBe(1);
        expect(remote.readHeadFile("Ops/Runbook.md")).toContain("Critical production steps.");

        // Remote replaces the entire `Ops` directory with a symlink `120000` -> tracked descendant MUST NOT be trashed!
        await remote.commitSymlink("Ops", "/etc");
        const afterSymlink = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides(),
        );
        expect(afterSymlink.summary.status).toBe("conflict");
        expect(afterSymlink.summary.deleted).toBe(0);
        expect(
          afterSymlink.summary.conflicts.some(
            (c) => c.kind === "path_unsupported" && c.path === "Ops/Runbook.md",
          ),
        ).toBe(true);

        // Descendant page is STILL live and untouched in Vanr!
        const stillLive = await ana.api.wiki.getWikiPage(workspaceId, guide.slug);
        expect(stillLive.body).toContain("Critical production steps.");
      } finally {
        await remote.close();
      }
    },
    SERVER_TEST_MS,
  );

  test("P1 #5: bounds OFS_DELTA expansion bombs, deep delta chains, malformed side-band framing, and returns single buffer", async () => {
    const encodeObjHeader = (type: number, size: number): Uint8Array => {
      const bytes: number[] = [];
      let c = (type << 4) | (size & 0x0f);
      let rem = size >> 4;
      while (rem > 0) {
        bytes.push(c | 0x80);
        c = rem & 0x7f;
        rem >>= 7;
      }
      bytes.push(c);
      return new Uint8Array(bytes);
    };
    const encodeVarint = (n: number): number[] => {
      const out: number[] = [];
      let v = n;
      do {
        let b = v & 0x7f;
        v = Math.floor(v / 128);
        if (v > 0) b |= 0x80;
        out.push(b);
      } while (v > 0);
      return out;
    };
    const encodeOfsOffset = (dist: number): Uint8Array => {
      const bytes: number[] = [dist & 0x7f];
      let d = dist >> 7;
      while (d > 0) {
        d -= 1;
        bytes.unshift(0x80 | (d & 0x7f));
        d >>= 7;
      }
      return new Uint8Array(bytes);
    };
    const buildDeltaCopyPayload = (srcSize: number, copies: number): Uint8Array => {
      const targetSize = srcSize * copies;
      const bytes: number[] = [...encodeVarint(srcSize), ...encodeVarint(targetSize)];
      // Copy full base (`srcSize` bytes from offset 0) `copies` times using copy opcode 0x80 | 0x10 | 0x20.
      for (let c = 0; c < copies; c++) {
        bytes.push(0x80 | 0x10 | 0x20, srcSize & 0xff, (srcSize >> 8) & 0xff);
      }
      return new Uint8Array(bytes);
    };
    const buildOfsPack = (
      entries: Array<
        { kind: "blob"; data: Uint8Array } | { kind: "ofs_delta"; baseIdx: number; delta: Uint8Array }
      >,
    ) => {
      const head = new Uint8Array(12);
      head.set(Buffer.from("PACK"), 0);
      const dv = new DataView(head.buffer);
      dv.setUint32(4, 2, false);
      dv.setUint32(8, entries.length, false);
      const parts: Uint8Array[] = [head];
      const offsets: number[] = [];
      let cur = 12;
      for (const e of entries) {
        offsets.push(cur);
        if (e.kind === "blob") {
          const h = encodeObjHeader(3, e.data.byteLength);
          const z = new Uint8Array(deflateSync(e.data));
          parts.push(h, z);
          cur += h.byteLength + z.byteLength;
        } else {
          const baseOff = offsets[e.baseIdx] ?? 12;
          const h = encodeObjHeader(6, e.delta.byteLength);
          const ofs = encodeOfsOffset(cur - baseOff);
          const z = new Uint8Array(deflateSync(e.delta));
          parts.push(h, ofs, z);
          cur += h.byteLength + ofs.byteLength + z.byteLength;
        }
      }
      parts.push(new Uint8Array(20));
      return Buffer.concat(parts);
    };

    // 1. OFS_DELTA expansion bomb: tiny 256-byte base + tiny 200-byte delta reconstructing 25,600 bytes (> 1024 cap)!
    const baseData = Buffer.alloc(256, 65);
    const bombDelta = buildDeltaCopyPayload(256, 100); // targetSize = 25,600 bytes
    const deltaBombPack = buildOfsPack([
      { kind: "blob", data: baseData },
      { kind: "ofs_delta", baseIdx: 0, delta: bombDelta },
    ]);
    await expect(
      inspectAndBoundPackPayload(
        deltaBombPack,
        {
          maxObjects: 50,
          maxBlobBytes: 1024,
          maxObjectBytes: 1024,
          maxDecodedBytes: 4096,
          maxRepoBytes: 100_000,
        },
        Date.now() + 5000,
        () => new Date(),
      ),
    ).rejects.toMatchObject({ status: 413 });

    // 2. Deep OFS_DELTA chain (depth 12 > maxDeltaDepth 8) -> rejected BEFORE isomorphic-git!
    const chainEntries: Array<
      { kind: "blob"; data: Uint8Array } | { kind: "ofs_delta"; baseIdx: number; delta: Uint8Array }
    > = [{ kind: "blob", data: Buffer.from("hello world!") }];
    for (let d = 0; d < 12; d++) {
      chainEntries.push({ kind: "ofs_delta", baseIdx: d, delta: buildDeltaCopyPayload(12, 1) });
    }
    const deepChainPack = buildOfsPack(chainEntries);
    await expect(
      inspectAndBoundPackPayload(
        deepChainPack,
        {
          maxObjects: 50,
          maxBlobBytes: 1024,
          maxObjectBytes: 1024,
          maxDecodedBytes: 8192,
          maxDeltaDepth: 8,
          maxRepoBytes: 100_000,
        },
        Date.now() + 5000,
        () => new Date(),
      ),
    ).rejects.toMatchObject({ status: 413, code: "wiki.git.too_large" });

    // 3. Malformed / truncated pkt-line side-band framing -> fails closed with 502 wiki.git.invalid_pack!
    const malformed = new TextEncoder().encode("ZZZZgarbage");
    expect(() => extractPackBytes(malformed, 100_000, { strict: true })).toThrow(/pkt-line/);
    const truncated = new TextEncoder().encode("0020\x01PACK");
    expect(() => extractPackBytes(truncated, 100_000, { strict: true })).toThrow(/pkt-line/);

    // 4. Valid small OFS_DELTA pack passes and returns the exact same single buffer (`verifiedBody === input`).
    const validPack = buildOfsPack([
      { kind: "blob", data: Buffer.from("hello world!") },
      { kind: "ofs_delta", baseIdx: 0, delta: buildDeltaCopyPayload(12, 2) },
    ]);
    const ok = await inspectAndBoundPackPayload(
      validPack,
      {
        maxObjects: 50,
        maxBlobBytes: 1024,
        maxObjectBytes: 1024,
        maxDecodedBytes: 4096,
        maxRepoBytes: 100_000,
      },
      Date.now() + 5000,
      () => new Date(),
    );
    expect(ok?.objectCount).toBe(2);
    expect(ok?.reconstructedBytes).toBe(36); // 12 + 24
    expect(ok?.verifiedBody).toBe(validPack);
  });

  test(
    "P1 #6: aborts push on ACL restriction right before git.push and filters conflict previews on PUT config and POST sync",
    async () => {
      const remote = await startLocalGitRemote("main");
      try {
        const { workspaceId, ana } = await team();
        const adminMember = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };
        const privChan = await seedChannel(server, workspaceId, {
          name: "secret-upload",
          visibility: "private",
          members: [ana],
        });
        await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: remote.url, branch: "main" },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );

        const page = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "LateRestrict",
          body: "Should never reach remote if restricted right before upload.\n",
        });

        // Restrict the page AFTER commit creation (`writeRef`) and IMMEDIATELY BEFORE `git.push`!
        const res = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides({
            onBeforeGitUpload: async () => {
              await server.deps.db
                .update(schema.knowledgePages)
                .set({ access: { kind: "channel", channelId: privChan } })
                .where(eq(schema.knowledgePages.slug, page.slug));
            },
          }),
        );
        expect(res.summary.pushed).toBe(0);
        expect(res.summary.status).toBe("conflict");
        expect(res.summary.conflicts.some((c) => c.kind === "restricted_collision")).toBe(true);
        expect(remote.readHeadFile("LateRestrict.md")).toBeNull();

        // Create a workspace-wide content conflict, then restrict the page and verify BOTH PUT config & GET filter it!
        const conflicted = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "FilterMe",
          body: "Local sensitive content before restriction.\n",
        });
        await remote.commitFile("FilterMe.md", "Remote differing content.\n");
        const conflictSync = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides(),
        );
        expect(
          conflictSync.summary.conflicts.some((c) => c.path === "FilterMe.md" && c.localContent !== null),
        ).toBe(true);

        // Restrict `FilterMe` now -> PUT config update MUST return filtered lastSync (slug & localContent stripped)!
        await server.deps.db
          .update(schema.knowledgePages)
          .set({ access: { kind: "channel", channelId: privChan } })
          .where(eq(schema.knowledgePages.slug, conflicted.slug));

        const afterPut = await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: remote.url, branch: "main", username: "updated-bot" },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );
        const putConflict = afterPut.lastSync?.conflicts.find((c) => c.path === "FilterMe.md");
        expect(putConflict?.slug).toBeNull();
        expect(putConflict?.localContent).toBeNull();
      } finally {
        await remote.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "P2 #7: folder move removes old remote path atomically (no duplicate) and local/remote case collision conflicts instead of writing both",
    async () => {
      const remote = await startLocalGitRemote("main");
      try {
        const { workspaceId, ana } = await team();
        const adminMember = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };
        await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: remote.url, branch: "main" },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );

        // Part A: Folder move removes Old/Movable.md and writes New/Movable.md with zero duplicate!
        const movable = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "Movable",
          folder: "Old",
          body: "Moving across folders cleanly.\n",
        });
        const firstPush = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides(),
        );
        expect(firstPush.summary.pushed).toBe(1);
        expect(remote.listHeadFiles()).toEqual(["Old/Movable.md"]);

        await ana.api.wiki.moveWikiPage(workspaceId, movable.slug, "New");
        const afterMove = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides(),
        );
        expect(afterMove.summary.status).toBe("ok");
        expect(remote.listHeadFiles()).toEqual(["New/Movable.md"]);
        expect(remote.readHeadFile("Old/Movable.md")).toBeNull();
        expect(remote.readHeadFile("New/Movable.md")).toContain("Moving across folders cleanly.");

        // Part B: Local `Alpha.md` vs remote `alpha.md` (different title) MUST conflict instead of writing both!
        await remote.commitFile("alpha.md", "---\ntitle: Remote Different Title\n---\nRemote body.\n");
        await ana.api.wiki.createWikiPage(workspaceId, {
          title: "Alpha",
          body: "Local body.\n",
        });
        const caseRes = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides(),
        );
        expect(caseRes.summary.status).toBe("conflict");
        expect(
          caseRes.summary.conflicts.some((c) => c.kind === "path_unsupported" && c.path === "Alpha.md"),
        ).toBe(true);
        const headFiles = remote.listHeadFiles();
        expect(headFiles).toContain("alpha.md");
        expect(headFiles).not.toContain("Alpha.md");
      } finally {
        await remote.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "P2 #8 & P2 #9: enforces deadline BEFORE DNS, fences DB page writes in-tx, redacts slug, and keeps >300-char conflict previews",
    async () => {
      const remote = await startLocalGitRemote("main");
      try {
        const { workspaceId, ana } = await team();
        const adminMember = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };

        // P2 #8a: Slow DNS resolver on a hostname exceeding timeoutMs aborts with 504 BEFORE acquiring sync lock!
        await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: "https://slow-dns.example.test/wiki.git", branch: "main" },
          {
            netPolicy: { allowPrivate: false, allowPlaintext: false, resolve: async () => ["93.184.216.34"] },
          },
        );
        await expect(
          syncWikiGit(
            server.deps,
            adminMember,
            { direction: "both" },
            {
              limits: { timeoutMs: 40 },
              netPolicy: {
                allowPrivate: false,
                allowPlaintext: false,
                resolve: async () => {
                  await Bun.sleep(200);
                  return ["93.184.216.34"];
                },
              },
            },
          ),
        ).rejects.toMatchObject({ status: 504, code: "wiki.git.timeout" });

        // Reconfigure to local loopback remote for parts 8b & 9.
        await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: remote.url, branch: "main" },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );

        // P2 #8b: In-tx write lease fence rolls back Wiki page creation when lease is lost inside writeTx!
        await remote.commitFile("ShouldRollback.md", "Never committed if lease is lost in-tx.\n");
        await expect(
          syncWikiGit(
            server.deps,
            adminMember,
            { direction: "pull" },
            loopbackOverrides({
              onBeforeCommitWrite: async (tx) => {
                await tx
                  .update(schema.connections)
                  .set({ accountDisplayName: "lease:hijacked-worker" })
                  .where(
                    and(
                      eq(schema.connections.workspaceId, workspaceId),
                      eq(schema.connections.connector, WIKI_GIT_CONNECTOR),
                    ),
                  );
              },
            }),
          ),
        ).rejects.toMatchObject({ status: 409, code: "wiki.git.lease_lost" });
        // Rolled back cleanly: `ShouldRollback` does NOT exist in workspace!
        const allPages = await ana.api.wiki.listWikiPages(workspaceId);
        expect(allPages.some((p) => p.title === "ShouldRollback")).toBe(false);

        // P2 #9: Preview redaction keeps >300-char multi-line previews while scrubbing secrets, AND redacts conflict slug!
        const secret = "super-secret-pat-xyz-98765";
        const longText = `${"line of markdown content\n".repeat(25)}leaked=${secret}\n${"trailing line\n".repeat(15)}`;
        const scrubbedPreview = redactGitPreview(longText, [secret], 4096);
        expect(scrubbedPreview.length).toBeGreaterThan(600);
        expect(scrubbedPreview).toContain("\n");
        expect(scrubbedPreview).not.toContain(secret);
        expect(scrubbedPreview).toContain("[redacted]");

        // Slug containing secret is also redacted in sync conflict summary!
        await server.deps.db
          .update(schema.connections)
          .set({ accountDisplayName: null, vettedAt: null })
          .where(
            and(
              eq(schema.connections.workspaceId, workspaceId),
              eq(schema.connections.connector, WIKI_GIT_CONNECTOR),
            ),
          );
        remote.setRequiredToken(secret);
        await saveWikiGitConfig(
          server.deps,
          adminMember,
          { remoteUrl: remote.url, branch: "main", username: "wiki-bot", token: secret },
          { netPolicy: LOOPBACK_TEST_POLICY },
        );
        const secretSlugPage = await ana.api.wiki.createWikiPage(workspaceId, {
          title: `Note ${secret}`,
          body: `${"Long local conflict preview line.\n".repeat(20)}token=${secret}\n`,
        });
        await remote.commitFile(
          `Note ${secret}.md`,
          `${"Long remote conflict preview line.\n".repeat(20)}remote=${secret}\n`,
        );
        const conflictRes = await syncWikiGit(
          server.deps,
          adminMember,
          { direction: "both" },
          loopbackOverrides(),
        );
        expect(conflictRes.summary.status).toBe("conflict");
        expect(JSON.stringify(conflictRes)).not.toContain(secret);
        expect(secretSlugPage.slug).toContain(secret.toLowerCase());
        const c = conflictRes.summary.conflicts[0];
        expect(c?.slug).toContain("[redacted]");
        expect(c?.localContent?.length ?? 0).toBeGreaterThan(400);
        expect(c?.remoteContent?.length ?? 0).toBeGreaterThan(400);
      } finally {
        await remote.close();
      }
    },
    SERVER_TEST_MS,
  );

  test("Round 3 P2 #2: accepts valid REF_DELTA-of-delta chains and fails closed on missing side-band 0000 flush or channel-3 error", async () => {
    const encodeObjHeader = (type: number, size: number): Uint8Array => {
      const bytes: number[] = [];
      let c = (type << 4) | (size & 0x0f);
      let rem = size >> 4;
      while (rem > 0) {
        bytes.push(c | 0x80);
        c = rem & 0x7f;
        rem >>= 7;
      }
      bytes.push(c);
      return new Uint8Array(bytes);
    };
    const encodeVarint = (n: number): number[] => {
      const out: number[] = [];
      let v = n;
      do {
        let b = v & 0x7f;
        v = Math.floor(v / 128);
        if (v > 0) b |= 0x80;
        out.push(b);
      } while (v > 0);
      return out;
    };
    const encodeOfsOffset = (dist: number): Uint8Array => {
      const bytes: number[] = [dist & 0x7f];
      let d = dist >> 7;
      while (d > 0) {
        d -= 1;
        bytes.unshift(0x80 | (d & 0x7f));
        d >>= 7;
      }
      return new Uint8Array(bytes);
    };
    const hashBlobOid = (data: Uint8Array): Uint8Array => {
      const h = new Bun.CryptoHasher("sha1");
      h.update(`blob ${data.byteLength}\0`);
      h.update(data);
      return new Uint8Array(h.digest());
    };
    const deltaDouble = (srcSize: number): Uint8Array =>
      new Uint8Array([
        ...encodeVarint(srcSize),
        ...encodeVarint(srcSize * 2),
        0x80 | 0x10,
        srcSize & 0xff,
        0x80 | 0x10,
        srcSize & 0xff,
      ]);
    const deltaAppendBang = (srcSize: number): Uint8Array =>
      new Uint8Array([
        ...encodeVarint(srcSize),
        ...encodeVarint(srcSize + 1),
        0x80 | 0x10,
        srcSize & 0xff,
        0x01,
        0x21, // "!"
      ]);
    type EntrySpec =
      | { kind: "blob"; data: Uint8Array }
      | { kind: "ofs_delta"; baseIdx: number; delta: Uint8Array }
      | { kind: "ref_delta"; baseOid: Uint8Array; delta: Uint8Array };
    const buildPack = (entries: EntrySpec[]): Uint8Array => {
      const head = new Uint8Array(12);
      head.set(Buffer.from("PACK"), 0);
      const dv = new DataView(head.buffer);
      dv.setUint32(4, 2, false);
      dv.setUint32(8, entries.length, false);
      const parts: Uint8Array[] = [head];
      const offsets: number[] = [];
      let cur = 12;
      for (const e of entries) {
        offsets.push(cur);
        if (e.kind === "blob") {
          const h = encodeObjHeader(3, e.data.byteLength);
          const z = new Uint8Array(deflateSync(e.data));
          parts.push(h, z);
          cur += h.byteLength + z.byteLength;
        } else if (e.kind === "ofs_delta") {
          const baseOff = offsets[e.baseIdx] ?? 12;
          const h = encodeObjHeader(6, e.delta.byteLength);
          const ofs = encodeOfsOffset(cur - baseOff);
          const z = new Uint8Array(deflateSync(e.delta));
          parts.push(h, ofs, z);
          cur += h.byteLength + ofs.byteLength + z.byteLength;
        } else {
          const h = encodeObjHeader(7, e.delta.byteLength);
          const z = new Uint8Array(deflateSync(e.delta));
          parts.push(h, e.baseOid, z);
          cur += h.byteLength + 20 + z.byteLength;
        }
      }
      parts.push(new Uint8Array(20));
      return Buffer.concat(parts);
    };
    const pktLine = (payload: Uint8Array): Uint8Array => {
      const lenHex = (payload.byteLength + 4).toString(16).padStart(4, "0");
      return Buffer.concat([Buffer.from(lenHex, "ascii"), payload]);
    };

    // 1. Valid REF_DELTA-of-OFS_DELTA and REF_DELTA-of-REF_DELTA chain (depth 3):
    //    blob(12) -> OFS_DELTA(24) -> REF_DELTA(48) -> REF_DELTA(49).
    const base = Buffer.from("hello world!");
    const ofsTarget = Buffer.concat([base, base]); // 24 bytes
    const ref1Target = Buffer.concat([ofsTarget, ofsTarget]); // 48 bytes
    const chainedPack = buildPack([
      { kind: "blob", data: base },
      { kind: "ofs_delta", baseIdx: 0, delta: deltaDouble(12) },
      { kind: "ref_delta", baseOid: hashBlobOid(ofsTarget), delta: deltaDouble(24) },
      { kind: "ref_delta", baseOid: hashBlobOid(ref1Target), delta: deltaAppendBang(48) },
    ]);
    const chainedOk = await inspectAndBoundPackPayload(
      chainedPack,
      {
        maxObjects: 20,
        maxBlobBytes: 1024,
        maxObjectBytes: 1024,
        maxDecodedBytes: 4096,
        maxRepoBytes: 100_000,
      },
      Date.now() + 5000,
      () => new Date(),
    );
    expect(chainedOk?.objectCount).toBe(4);
    expect(chainedOk?.reconstructedBytes).toBe(12 + 24 + 48 + 49);

    // 2. Forward-referenced REF_DELTA (delta appears BEFORE its base blob) resolves via fixpoint pass!
    const forwardPack = buildPack([
      { kind: "ref_delta", baseOid: hashBlobOid(base), delta: deltaDouble(12) },
      { kind: "blob", data: base },
    ]);
    const forwardOk = await inspectAndBoundPackPayload(
      forwardPack,
      {
        maxObjects: 20,
        maxBlobBytes: 1024,
        maxObjectBytes: 1024,
        maxDecodedBytes: 4096,
        maxRepoBytes: 100_000,
      },
      Date.now() + 5000,
      () => new Date(),
    );
    expect(forwardOk?.objectCount).toBe(2);
    expect(forwardOk?.reconstructedBytes).toBe(12 + 24);

    // 3. REF_DELTA referencing an unknown OID outside the pack still fails closed (502 wiki.git.invalid_pack).
    const unknownRefPack = buildPack([
      { kind: "blob", data: base },
      { kind: "ref_delta", baseOid: new Uint8Array(20).fill(0xab), delta: deltaDouble(12) },
    ]);
    await expect(
      inspectAndBoundPackPayload(
        unknownRefPack,
        {
          maxObjects: 20,
          maxBlobBytes: 1024,
          maxObjectBytes: 1024,
          maxDecodedBytes: 4096,
          maxRepoBytes: 100_000,
        },
        Date.now() + 5000,
        () => new Date(),
      ),
    ).rejects.toMatchObject({ status: 502, code: "wiki.git.invalid_pack" });

    // 4. Valid side-band response WITH terminal `0000` flush succeeds; missing `0000` flush fails closed;
    //    channel-3 fatal error fails closed with `wiki.git.remote_error`; trailing packet after `0000` fails closed.
    const nakPkt = pktLine(Buffer.from("NAK\n"));
    const progPkt = pktLine(Buffer.concat([Buffer.from([0x02]), Buffer.from("Counting objects\n")]));
    const dataPkt = pktLine(Buffer.concat([Buffer.from([0x01]), chainedPack]));
    const flushPkt = Buffer.from("0000", "ascii");
    const errPkt = pktLine(Buffer.concat([Buffer.from([0x03]), Buffer.from("fatal: pack failed\n")]));

    const validSideBand = Buffer.concat([nakPkt, progPkt, dataPkt, flushPkt]);
    expect(extractPackBytes(validSideBand, 100_000, { strict: true })).toEqual(chainedPack);

    const missingFlush = Buffer.concat([nakPkt, progPkt, dataPkt]);
    expect(() => extractPackBytes(missingFlush, 100_000, { strict: true })).toThrow(/terminal flush packet/);

    const channel3Error = Buffer.concat([nakPkt, dataPkt, errPkt, flushPkt]);
    expect(() => extractPackBytes(channel3Error, 100_000, { strict: true })).toThrow(/side-band error/);

    const trailingAfterFlush = Buffer.concat([nakPkt, dataPkt, flushPkt, progPkt]);
    expect(() => extractPackBytes(trailingAfterFlush, 100_000, { strict: true })).toThrow(/trailing packets/);

    // Round 4 P2 #2: trailing control packets (0001 delim, 0000 flush, 0002 response-end) AFTER
    // terminal flush (`0000`) or response-end (`0002`) MUST fail closed with 502!
    const delimPkt = Buffer.from("0001", "ascii");
    const responseEndPkt = Buffer.from("0002", "ascii");
    const validPrePackDelim = Buffer.concat([nakPkt, delimPkt, dataPkt, responseEndPkt]);
    expect(extractPackBytes(validPrePackDelim, 100_000, { strict: true })).toEqual(chainedPack);

    for (const trailing of [
      Buffer.concat([nakPkt, dataPkt, responseEndPkt, delimPkt]),
      Buffer.concat([nakPkt, dataPkt, flushPkt, delimPkt]),
      Buffer.concat([nakPkt, dataPkt, flushPkt, flushPkt]),
      Buffer.concat([nakPkt, dataPkt, flushPkt, responseEndPkt]),
      Buffer.concat([nakPkt, responseEndPkt, delimPkt]),
    ]) {
      expect(() => extractPackBytes(trailing, 100_000, { strict: true })).toThrow(/trailing packets/);
    }
  });
});
