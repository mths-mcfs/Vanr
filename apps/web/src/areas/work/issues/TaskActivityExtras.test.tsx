import { describe, expect, test } from "bun:test";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { createClient } from "@vanr/client";
import { chooseOption, newServer, renderApp } from "../../../../test/app.tsx";
import { fileKey } from "../../files/drive/upload-queue.ts";
import { RichText } from "../RichText.tsx";

const WS = "workspace_birchwood";
const issuePage = (number: string) => `/workspace/${WS}/issues/${number}`;
const AT = "2026-11-14T10:00:00.000Z";

const picked = (name: string, body = "content", type = "text/plain") =>
  new File([new TextEncoder().encode(body)], name, { type, lastModified: 42 });

describe("upload-queue projectId session key", () => {
  test("preserves exact Drive key when projectId is omitted and scopes distinct keys per project", () => {
    const file = picked("roadmap.pdf", "pdf-bytes", "application/pdf");
    const legacy = fileKey(WS, file);
    expect(legacy).toBe(`${WS}:new::roadmap.pdf:${file.size}:42`);
    expect(fileKey(WS, file, { projectId: null })).toBe(legacy);
    expect(fileKey(WS, file, { projectId: undefined })).toBe(legacy);

    const privKey = fileKey(WS, file, { projectId: "prj_roadmap" });
    const otherKey = fileKey(WS, file, { projectId: "prj_catalogue" });
    expect(privKey).not.toBe(legacy);
    expect(privKey).not.toBe(otherKey);
    expect(privKey).toBe(fileKey(WS, file, { projectId: "prj_roadmap" }));
  });
});

describe("task attachments and comment attachments (PR-14)", () => {
  test("uploads attachment on a private project task with projectId, picks from Drive, omits hidden files, and unlinks without deleting from Drive", async () => {
    const server = newServer();
    const task = server.work.issues.find((each) => each.number === 1);
    if (task === undefined) throw new Error("Expected seeded issue #1");
    task.projectId = "prj_roadmap";
    task.columnId = "col_prj_roadmap_todo";
    // Include one hidden/missing file ID to verify ACL-safe silent omission.
    task.files = ["fil_hidden_missing"];

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const section = screen.getByRole("region", { name: "Attachments" });
    // Unreadable/missing ID is omitted silently, never rendered as raw ID.
    expect(within(section).queryByText("fil_hidden_missing") === null).toBe(true);
    expect(within(section).getByText("No attachments yet.")).toBeDefined();

    // Upload a file on the private project task -> must send projectId: "prj_roadmap" to createFileUpload.
    const uploadInput = within(section).getByTestId("task-attachments-upload");
    await app.user.upload(uploadInput, picked("q4-budget.pdf", "secret numbers", "application/pdf"));

    const uploadedLink = await within(section).findByRole("link", {
      name: "Open q4-budget.pdf in Drive",
    });
    expect(uploadedLink.getAttribute("href")).toMatch(/^\/workspace\/workspace_birchwood\/files\?file=fil_/);

    const createdFile = server.files.files.find((file) => file.title === "q4-budget.pdf");
    expect(createdFile).toBeDefined();
    expect(createdFile?.projectId).toBe("prj_roadmap");
    expect(createdFile?.deletedAt).toBeNull();
    const createUploadCall = server.calls.find((call) => call.method === "createFileUpload");
    expect(createUploadCall?.params.projectId).toBe("prj_roadmap");
    expect(task.files).toContain(createdFile?.id ?? "");

    // Attach an existing visible Drive file from the picker.
    await app.user.click(within(section).getByRole("button", { name: "Choose from Drive" }));
    const popover = await screen.findByRole("dialog", { name: "Drive files" });
    await app.user.type(within(popover).getByRole("textbox", { name: "Filter Drive files" }), "Release");
    await app.user.click(await within(popover).findByRole("button", { name: "Release plan" }));
    expect(await within(section).findByRole("link", { name: "Open Release plan in Drive" })).toBeDefined();
    expect(task.files).toContain("fil_plan");

    // Unlink q4-budget.pdf from the task: removed from issue.files, but NOT deleted from Drive!
    await app.user.click(within(section).getByRole("button", { name: "Unlink q4-budget.pdf from task" }));
    await waitFor(() =>
      expect(within(section).queryByRole("link", { name: "Open q4-budget.pdf in Drive" }) === null).toBe(
        true,
      ),
    );
    expect(task.files).not.toContain(createdFile?.id ?? "");
    const stillInDrive = server.files.files.find((file) => file.id === createdFile?.id);
    expect(stillInDrive).toBeDefined();
    expect(stillInDrive?.deletedAt).toBeNull();
    expect(server.calls.some((call) => call.method === "deleteFile")).toBe(false);
  });

  test("attaches a project-scoped file to a comment and unlinks it via removeCommentAttachment without deleting from Drive", async () => {
    const server = newServer();
    const task = server.work.issues.find((each) => each.number === 1);
    if (task === undefined) throw new Error("Expected seeded issue #1");
    task.projectId = "prj_roadmap";
    task.columnId = "col_prj_roadmap_todo";

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const activity = screen.getByRole("region", { name: "Activity" });
    const fileInput = within(activity).getByTestId("comment-attachments-upload");
    await app.user.upload(fileInput, picked("press-proof.png", "png-data", "image/png"));

    await waitFor(() => {
      const created = server.files.files.find((file) => file.title === "press-proof.png");
      expect(created?.projectId).toBe("prj_roadmap");
    });
    const uploaded = server.files.files.find((file) => file.title === "press-proof.png");
    if (uploaded === undefined) throw new Error("Expected uploaded comment file");

    await app.user.type(within(activity).getByRole("textbox", { name: "Comment" }), "Proof attached");
    await app.user.click(within(activity).getByRole("button", { name: "Post comment" }));

    expect(await within(activity).findByText("Proof attached")).toBeDefined();
    const commentFileLink = await within(activity).findByRole("link", { name: "press-proof.png" });
    expect(commentFileLink.getAttribute("href")).toBe(`/workspace/${WS}/files?file=${uploaded.id}`);

    // Unlink from comment via DELETE /issues/:issueId/activity/:activityId/attachments/:fileId.
    await app.user.click(
      within(activity).getByRole("button", { name: "Unlink press-proof.png from comment" }),
    );
    await waitFor(() =>
      expect(within(activity).queryByRole("link", { name: "press-proof.png" }) === null).toBe(true),
    );
    expect(server.calls.some((call) => call.method === "removeCommentAttachment")).toBe(true);
    expect(server.calls.some((call) => call.method === "deleteFile")).toBe(false);
    expect(server.files.files.find((file) => file.id === uploaded.id)?.deletedAt).toBeNull();
  });
});

describe("TaskLinksPanel (PR-14)", () => {
  test("links Wiki page by slug, Base, Base record, and external http(s) URL (blocking javascript:), deletes links, and handles errors", async () => {
    const server = newServer();
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const linksRegion = screen.getByRole("region", { name: "Links" });
    expect(within(linksRegion).getByText("No links yet.")).toBeDefined();

    // 1) Link a Wiki page -> navigates using authorized slug.
    await app.user.click(within(linksRegion).getByRole("button", { name: "Add link" }));
    await app.user.type(within(linksRegion).getByRole("textbox", { name: "Search Wiki pages" }), "Press");
    await app.user.click(await within(linksRegion).findByRole("button", { name: /Press checklist/ }));

    const wikiLink = await within(linksRegion).findByRole("link", { name: "Press checklist" });
    expect(wikiLink.getAttribute("href")).toBe(`/workspace/${WS}/wiki/press-checklist`);

    // 2) Link a Base -> navigates to /workspace/$workspaceId/bases/$baseId.
    const tasksBase = server.bases.bases.find((base) => base.title === "Tasks");
    if (tasksBase === undefined) throw new Error("Expected seeded Tasks base");
    const washRow = tasksBase.rows.find((row) => row.props[tasksBase.table.titlePropId] === "Wash");
    if (washRow === undefined) throw new Error("Expected seeded Wash row");

    await app.user.click(within(linksRegion).getByRole("button", { name: "Add link" }));
    await app.user.click(within(linksRegion).getByRole("button", { name: "Base" }));
    await app.user.click(await within(linksRegion).findByRole("button", { name: "Tasks" }));

    const baseLink = await within(linksRegion).findByRole("link", { name: "Tasks" });
    expect(baseLink.getAttribute("href")).toBe(`/workspace/${WS}/bases/${tasksBase.id}`);

    // 3) Link a Base record -> navigates to /workspace/$workspaceId/bases/$baseId/rows/$rowId.
    await app.user.click(within(linksRegion).getByRole("button", { name: "Add link" }));
    await app.user.click(within(linksRegion).getByRole("button", { name: "Base record" }));
    await chooseOption(app, within(linksRegion).getByRole("combobox", { name: "Select a Base" }), "Tasks");
    await app.user.click(await within(linksRegion).findByRole("button", { name: "Wash" }));

    const rowLink = await within(linksRegion).findByRole("link", { name: "Wash" });
    expect(rowLink.getAttribute("href")).toBe(`/workspace/${WS}/bases/${tasksBase.id}/rows/${washRow.id}`);

    // 4) External URL: blocks javascript: on client before API call, allows https:// with rel="noopener noreferrer".
    await app.user.click(within(linksRegion).getByRole("button", { name: "Add link" }));
    await app.user.click(within(linksRegion).getByRole("button", { name: "External URL" }));
    const urlInput = within(linksRegion).getByRole("textbox", { name: "Web address" });
    await app.user.type(urlInput, "javascript:alert(1)");
    await app.user.click(within(linksRegion).getByRole("button", { name: "Add" }));
    expect(within(linksRegion).getByRole("alert").textContent).toBe(
      "Enter a valid http:// or https:// address.",
    );
    expect(
      server.calls.some(
        (call) => call.method === "createIssueLink" && call.params.url === "javascript:alert(1)",
      ),
    ).toBe(false);

    await app.user.clear(urlInput);
    await app.user.type(urlInput, "https://specs.example/spring-catalogue");
    await app.user.type(within(linksRegion).getByRole("textbox", { name: "Label (optional)" }), "Print spec");
    await app.user.click(within(linksRegion).getByRole("button", { name: "Add" }));

    const extLink = await within(linksRegion).findByRole("link", { name: "Print spec" });
    expect(extLink.getAttribute("href")).toBe("https://specs.example/spring-catalogue");
    expect(extLink.getAttribute("rel")).toBe("noopener noreferrer");

    // 5) Delete a link.
    await app.user.click(within(linksRegion).getByRole("button", { name: "Remove link Print spec" }));
    await waitFor(() =>
      expect(within(linksRegion).queryByRole("link", { name: "Print spec" }) === null).toBe(true),
    );

    // 6) Server error (409 issue.too_many_links) displays clear feedback.
    server.force("createIssueLink", { kind: "error", status: 409, code: "issue.too_many_links" });
    await app.user.click(within(linksRegion).getByRole("button", { name: "Add link" }));
    await app.user.click(within(linksRegion).getByRole("button", { name: "External URL" }));
    await app.user.type(
      within(linksRegion).getByRole("textbox", { name: "Web address" }),
      "https://specs.example/over-limit",
    );
    await app.user.click(within(linksRegion).getByRole("button", { name: "Add" }));
    expect(
      await within(linksRegion).findByText(
        "This task reached the limit of 100 links. Remove one to add another.",
      ),
    ).toBeDefined();
  });

  test("silently omits inaccessible private Wiki page links for unauthorized viewers", async () => {
    const server = newServer();
    const salaries = server.wiki.pages.find((page) => page.slug === "salaries");
    const task = server.work.issues.find((each) => each.number === 1);
    if (salaries === undefined || task === undefined) throw new Error("Expected seeded data");
    server.work.links.push({
      id: "ilnk_private_wiki",
      workspaceId: WS,
      issueId: task.id,
      targetKind: "wiki_page",
      targetId: salaries.id ?? `pg_${salaries.slug}`,
      targetMeta: { slug: salaries.slug },
      label: null,
      url: null,
      createdBy: "usr_ana",
      createdAt: AT,
    });

    // Iris cannot read "Salaries" (restricted to Ana & Jonas): link is completely omitted.
    await renderApp({ path: issuePage("1"), signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const linksRegion = screen.getByRole("region", { name: "Links" });
    expect(await within(linksRegion).findByText("No links yet.")).toBeDefined();
    expect(within(linksRegion).queryByText("Salaries") === null).toBe(true);
  });
});

describe("TaskCommentComposer mentions and typed pageRefs (PR-14)", () => {
  test("autocompletes @person and selects homonymous agent-named Wiki page via [[...]] and @page into pageRefs without starting an agent session", async () => {
    const server = newServer();
    // Add an agent with handle `scout-roadmap` AND a Wiki page titled `scout-roadmap` to verify zero false trigger!
    const baseAgent = server.agents[0];
    if (baseAgent === undefined) throw new Error("Expected seeded agent");
    server.agents.push({
      ...structuredClone(baseAgent),
      id: "agt_scout_roadmap",
      workspaceId: WS,
      name: "Scout Roadmap",
      handle: "scout-roadmap",
      isPrimary: false,
      reachable: true,
      archivedAt: null,
    });
    server.wiki.pages.push({
      workspaceId: WS,
      id: "pg_scout_roadmap",
      slug: "scout-roadmap",
      title: "scout-roadmap",
      folder: "Planning",
      tags: [],
      altTitles: [],
      props: {},
      pinned: false,
      locked: false,
      deletedAt: null,
      deletedBy: null,
      versions: [
        {
          version: 1,
          title: "scout-roadmap",
          body: "Roadmap notes.",
          author: { type: "person", id: "usr_ana" },
          at: AT,
          note: null,
        },
      ],
    });

    const sessionsBefore = server.work.extras.sessions.length;
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const activity = screen.getByRole("region", { name: "Activity" });
    const box = within(activity).getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement;

    // 1) @person autocomplete inserts @jonas handle recognized by server.
    await app.user.type(box, "Please review @jon");
    const listbox = await within(activity).findByRole("listbox", {
      name: "Mention or reference suggestions",
    });
    await app.user.click(within(listbox).getByRole("option", { name: /Jonas Lind/ }));
    expect(box.value).toBe("Please review @jonas ");

    // 2) [[page]] autocomplete picks `scout-roadmap` into typed pageRefs without inserting @scout-roadmap.
    // In user-event keyboard syntax, `[[` escapes a single literal `[`, so `[[[[` types `[[`.
    await app.user.type(box, "see [[[[scout-road");
    const wikiMenu = await within(activity).findByRole("listbox", {
      name: "Mention or reference suggestions",
    });
    await app.user.click(within(wikiMenu).getByRole("option", { name: /scout-roadmap/ }));

    expect(box.value).not.toContain("@scout-roadmap");
    expect(box.value).not.toContain("[[");
    const chipsList = within(activity).getByRole("list", { name: "Referenced Wiki pages" });
    expect(within(chipsList).getByText("scout-roadmap")).toBeDefined();

    // 3) @page autocomplete picks `Press checklist` into typed pageRefs too.
    await app.user.type(box, "and @press");
    const atMenu = await within(activity).findByRole("listbox", {
      name: "Mention or reference suggestions",
    });
    await app.user.click(within(atMenu).getByRole("option", { name: /Press checklist/ }));
    expect(within(chipsList).getByText("Press checklist")).toBeDefined();
    expect(box.value).not.toContain("@press");

    // Submit comment -> verify pageRefs sent, NO @scout-roadmap in text, ZERO agent sessions started!
    await app.user.click(within(activity).getByRole("button", { name: "Post comment" }));
    expect(await screen.findByText("Comment posted")).toBeDefined();

    const createCall = server.calls.find((call) => call.method === "createIssueComment");
    expect(createCall?.params.text).toContain("@jonas");
    expect(String(createCall?.params.text)).not.toContain("@scout-roadmap");
    expect(createCall?.params.pageRefs).toEqual([
      { pageId: "pg_scout_roadmap", title: "scout-roadmap" },
      { pageId: "pg_press-checklist", title: "Press checklist" },
    ]);
    // Critical invariant: referencing a page named after an agent never spawns an agent session.
    expect(server.work.extras.sessions).toHaveLength(sessionsBefore);

    // Feed renders highlighted @jonas mention and clickable Wiki pageRef chips navigating by slug.
    const refLink = await within(activity).findByRole("link", { name: "scout-roadmap" });
    expect(refLink.getAttribute("href")).toBe(`/workspace/${WS}/wiki/scout-roadmap`);
    const pressRefLink = within(activity).getByRole("link", { name: "Press checklist" });
    expect(pressRefLink.getAttribute("href")).toBe(`/workspace/${WS}/wiki/press-checklist`);
    expect(within(activity).getByText("@jonas").className).toContain("work-mention");
  });

  test("private project @person autocomplete omits non-members and viewer role stays strictly read-only across attachments, links, and comments", async () => {
    const server = newServer();
    const task = server.work.issues.find((each) => each.number === 1);
    if (task === undefined) throw new Error("Expected seeded issue #1");
    task.projectId = "prj_roadmap";
    task.columnId = "col_prj_roadmap_todo";
    task.files = ["fil_plan"];

    // Seed an existing link and an existing comment with an attachment and a pageRef.
    server.work.links.push({
      id: "ilnk_readonly",
      workspaceId: WS,
      issueId: task.id,
      targetKind: "url",
      targetId: null,
      targetMeta: null,
      label: "Reference doc",
      url: "https://example.com/ref",
      createdBy: "usr_ana",
      createdAt: AT,
    });
    server.work.activity.push({
      id: "iact_seeded",
      issueId: task.id,
      kind: "comment",
      event: null,
      textKey: null,
      textVars: null,
      text: "Check @ana notes",
      author: { type: "person", id: "usr_ana" },
      createdAt: AT,
      auto: false,
      attachments: ["fil_plan"],
      pageRefs: [{ pageId: "pg_press-checklist", slug: "press-checklist", title: "Press checklist" }],
    });

    // Add Iris (plain workspace member) as viewer on private prj_roadmap; Tomás is NOT a member at all.
    server.work.projectMembers.push({
      workspaceId: WS,
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "viewer",
      createdAt: AT,
    });

    // 1) First as manager Ana: @person autocomplete shows members & admins (Íris, Jonas), never non-member Tomás.
    const managerApp = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    const managerActivity = screen.getByRole("region", { name: "Activity" });
    await managerApp.user.type(within(managerActivity).getByRole("textbox", { name: "Comment" }), "@");
    const menu = await within(managerActivity).findByRole("listbox", {
      name: "Mention or reference suggestions",
    });
    expect(await within(menu).findByRole("option", { name: /Íris Valença/ })).toBeDefined();
    expect(within(menu).queryByRole("option", { name: /Tomás/ }) === null).toBe(true);
    managerApp.unmount();

    // 2) Now as private project viewer Íris: attachments, links, and comments are readable, zero write controls enabled.
    await renderApp({ path: issuePage("1"), signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const attachmentsRegion = screen.getByRole("region", { name: "Attachments" });
    expect(
      await within(attachmentsRegion).findByRole("link", { name: "Open Release plan in Drive" }),
    ).toBeDefined();
    expect(within(attachmentsRegion).queryByRole("button", { name: "Upload file" }) === null).toBe(true);
    expect(within(attachmentsRegion).queryByRole("button", { name: "Choose from Drive" }) === null).toBe(
      true,
    );
    expect(
      within(attachmentsRegion).queryByRole("button", { name: "Unlink Release plan from task" }) === null,
    ).toBe(true);

    const linksRegion = screen.getByRole("region", { name: "Links" });
    expect(await within(linksRegion).findByRole("link", { name: "Reference doc" })).toBeDefined();
    expect(within(linksRegion).queryByRole("button", { name: "Add link" }) === null).toBe(true);
    expect(within(linksRegion).queryByRole("button", { name: "Remove link Reference doc" }) === null).toBe(
      true,
    );

    const viewerActivity = screen.getByRole("region", { name: "Activity" });
    expect(await within(viewerActivity).findByRole("link", { name: "Release plan" })).toBeDefined();
    expect(within(viewerActivity).getByRole("link", { name: "Press checklist" })).toBeDefined();
    expect(
      within(viewerActivity).queryByRole("button", { name: "Unlink Release plan from comment" }) === null,
    ).toBe(true);
    expect(within(viewerActivity).queryByRole("button", { name: "Attach file to comment" }) === null).toBe(
      true,
    );
    expect(within(viewerActivity).getByRole("textbox", { name: "Comment" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(
      within(viewerActivity).getByRole("button", { name: "Post comment" }).hasAttribute("disabled"),
    ).toBe(true);
  });
});

describe("PR-14 Round 1 review fixes (S1–S13)", () => {
  test("S1: additive addFileIds/removeFileIds preserves invisible private attachments when another editor attaches or unlinks", async () => {
    const server = newServer();
    // Private file X in prj_roadmap (invisible to Iris, who is not in prj_roadmap)
    server.files.files.push({
      workspaceId: WS,
      id: "fil_hidden_x",
      title: "Secret X.pdf",
      kind: "file",
      channelId: null,
      threadId: null,
      projectId: "prj_roadmap",
      createdBy: { type: "person", id: "usr_ana" },
      createdAt: AT,
      deletedAt: null,
      versions: [
        {
          version: 1,
          author: { type: "person", id: "usr_ana" },
          createdAt: AT,
          note: null,
          content: {
            kind: "file",
            name: "Secret X.pdf",
            size: 100,
            contentType: "application/pdf",
            detectedType: "application/pdf",
            extract: "none",
            extractError: null,
            hasPreview: false,
            hasThumb: false,
            text: null,
            totalPages: 0,
          },
        },
      ],
    });
    const task = server.work.issues.find((each) => each.number === 1);
    if (task === undefined) throw new Error("Expected seeded issue #1");
    task.projectId = "prj_catalogue";
    task.columnId = "col_prj_catalogue_todo";
    task.channelId = null;
    task.files = ["fil_hidden_x", "fil_plan"];

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const section = screen.getByRole("region", { name: "Attachments" });
    expect(await within(section).findByRole("link", { name: "Open Release plan in Drive" })).toBeDefined();
    expect(within(section).queryByText("Secret X.pdf") === null).toBe(true);

    // Iris attaches Budget via Drive picker -> uses addFileIds and keeps fil_hidden_x intact.
    await app.user.click(within(section).getByRole("button", { name: "Choose from Drive" }));
    const popover = await screen.findByRole("dialog", { name: "Drive files" });
    await app.user.click(await within(popover).findByRole("button", { name: "Budget" }));
    expect(await within(section).findByRole("link", { name: "Open Budget in Drive" })).toBeDefined();
    expect(task.files).toEqual(["fil_hidden_x", "fil_plan", "fil_budget"]);

    // Iris unlinks Release plan -> uses removeFileIds and keeps fil_hidden_x intact.
    await app.user.click(within(section).getByRole("button", { name: "Unlink Release plan from task" }));
    await waitFor(() =>
      expect(within(section).queryByRole("link", { name: "Open Release plan in Drive" }) === null).toBe(true),
    );
    expect(task.files).toEqual(["fil_hidden_x", "fil_budget"]);

    const patchCalls = server.calls.filter((call) => call.method === "updateIssue");
    expect(patchCalls.some((c) => Array.isArray(c.params.addFileIds))).toBe(true);
    expect(patchCalls.some((c) => Array.isArray(c.params.removeFileIds))).toBe(true);
    expect(patchCalls.every((c) => c.params.fileIds === undefined)).toBe(true);
  });

  test("S2: binds uploads to issueId, blocks while scope changes, and rejects stale-scope completions", async () => {
    const server = newServer();
    const task = server.work.issues.find((each) => each.number === 1);
    if (task === undefined) throw new Error("Expected seeded issue #1");
    task.projectId = "prj_catalogue";
    task.columnId = "col_prj_catalogue_todo";
    task.channelId = null;

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const section = screen.getByRole("region", { name: "Attachments" });

    // Hold completeFileUpload while an upload starts in prj_catalogue, then move the task to prj_roadmap.
    const completeHold = server.hold("completeFileUpload");
    await app.user.upload(
      within(section).getByTestId("task-attachments-upload"),
      picked("stale-scope.txt", "data"),
    );

    await waitFor(() => {
      const call = server.calls.find((c) => c.method === "createFileUpload");
      expect(call?.params.issueId).toBe(task.id);
      expect(call?.params.projectId).toBe("prj_catalogue");
    });

    // Move task to prj_roadmap via the Project selector (hold updateIssue briefly to verify upload button locks).
    const moveHold = server.hold("updateIssue");
    await chooseOption(app, screen.getByRole("combobox", { name: "Project" }), "Q4 roadmap");
    await waitFor(() =>
      expect(within(section).getByRole("button", { name: "Upload file" }).hasAttribute("disabled")).toBe(
        true,
      ),
    );
    moveHold.release();
    await waitFor(() => expect(task.projectId).toBe("prj_roadmap"));

    // Release the old upload's completion: it MUST NOT attach to the moved task.
    completeHold.release();
    await waitFor(() =>
      expect(within(section).getByText("Task project or channel changed. Re-upload the file.")).toBeDefined(),
    );
    const staleFile = server.files.files.find((f) => f.title === "stale-scope.txt");
    if (staleFile) {
      expect(task.files).not.toContain(staleFile.id);
    }
  });

  test("S3: locks writes, pauses uploads, disables Retry, and preserves comment draft on 503 permission failure", async () => {
    const server = newServer();
    // Give Iris editor access to private project prj_roadmap so listProjectMembers gates her writes.
    const existingIris = server.work.projectMembers.find(
      (m) => m.workspaceId === WS && m.projectId === "prj_roadmap" && m.userId === "usr_iris",
    );
    if (existingIris) {
      existingIris.role = "editor";
    } else {
      server.work.projectMembers.push({
        workspaceId: WS,
        projectId: "prj_roadmap",
        userId: "usr_iris",
        role: "editor",
        createdAt: AT,
      });
    }
    const task = server.work.issues.find((each) => each.number === 1);
    if (task === undefined) throw new Error("Expected seeded issue #1");
    task.projectId = "prj_roadmap";
    task.columnId = "col_prj_roadmap_todo";
    task.channelId = null;

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const activity = screen.getByRole("region", { name: "Activity" });
    const commentBox = await within(activity).findByRole("textbox", { name: "Comment" });
    await waitFor(() => expect(commentBox.hasAttribute("disabled")).toBe(false));
    await app.user.type(commentBox, "Keep this draft safe");

    // Start a comment upload and fail it with 503 so a Retry chip appears.
    server.force("createFileUpload", {
      kind: "error",
      status: 503,
      code: "server",
      message: "Temporarily unavailable",
    });
    await app.user.upload(
      within(activity).getByTestId("comment-attachments-upload"),
      picked("retry-me.txt", "bytes"),
    );
    const retryBtn = await within(activity).findByRole("button", { name: "Retry retry-me.txt" });
    expect(retryBtn.hasAttribute("disabled")).toBe(false);

    // Fail listProjectMembers with 503 (keep failing across retries) and trigger revalidation.
    server.force(
      "listProjectMembers",
      { kind: "error", status: 503, code: "server", message: "Permission check unavailable" },
      10,
    );
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries();
    });

    await waitFor(() => {
      expect(within(activity).getByRole("textbox", { name: "Comment" }).hasAttribute("disabled")).toBe(true);
      expect(
        within(activity).getByRole("button", { name: "Retry retry-me.txt" }).hasAttribute("disabled"),
      ).toBe(true);
      expect(screen.queryByRole("button", { name: "Upload file" }) === null).toBe(true);
    });
    // Draft stays intact during the 503 outage!
    expect((within(activity).getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement).value).toBe(
      "Keep this draft safe",
    );

    // Recover permissions: composer & Retry re-enable with draft preserved.
    server.unforce("listProjectMembers");
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries();
    });
    await waitFor(() => {
      expect(within(activity).getByRole("textbox", { name: "Comment" }).hasAttribute("disabled")).toBe(false);
      expect(
        within(activity).getByRole("button", { name: "Retry retry-me.txt" }).hasAttribute("disabled"),
      ).toBe(false);
    });
    expect((within(activity).getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement).value).toBe(
      "Keep this draft safe",
    );
  });

  test("S4 & S13: Drive picker hides incompatible project/channel files and forwards q search to listFiles", async () => {
    const server = newServer();
    server.files.files.push(
      {
        workspaceId: WS,
        id: "fil_other_proj",
        title: "Roadmap Confidential",
        kind: "document",
        channelId: null,
        threadId: null,
        projectId: "prj_roadmap",
        createdBy: { type: "person", id: "usr_ana" },
        createdAt: AT,
        deletedAt: null,
        versions: [
          {
            version: 1,
            author: { type: "person", id: "usr_ana" },
            createdAt: AT,
            note: null,
            content: { kind: "document", markdown: "Private" },
          },
        ],
      },
      {
        workspaceId: WS,
        id: "fil_catalogue_ok",
        title: "Catalogue Ancient Archive",
        kind: "document",
        channelId: null,
        threadId: null,
        projectId: "prj_catalogue",
        createdBy: { type: "person", id: "usr_ana" },
        createdAt: AT,
        deletedAt: null,
        versions: [
          {
            version: 1,
            author: { type: "person", id: "usr_ana" },
            createdAt: AT,
            note: null,
            content: { kind: "document", markdown: "Archive" },
          },
        ],
      },
    );
    const task = server.work.issues.find((each) => each.number === 1);
    if (task === undefined) throw new Error("Expected seeded issue #1");
    task.projectId = "prj_catalogue";
    task.columnId = "col_prj_catalogue_todo";
    task.channelId = null;

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const section = screen.getByRole("region", { name: "Attachments" });
    await app.user.click(within(section).getByRole("button", { name: "Choose from Drive" }));
    const popover = await screen.findByRole("dialog", { name: "Drive files" });

    // Global (Release plan) & same-project (Catalogue Ancient Archive) are shown;
    // other-project (Roadmap Confidential) and other-channel (field-notes.txt in ch_design) are hidden!
    expect(await within(popover).findByRole("button", { name: "Release plan" })).toBeDefined();
    expect(within(popover).getByRole("button", { name: "Catalogue Ancient Archive" })).toBeDefined();
    expect(within(popover).queryByRole("button", { name: "Roadmap Confidential" }) === null).toBe(true);
    expect(within(popover).queryByRole("button", { name: "field-notes.txt" }) === null).toBe(true);

    // S13: typing sends `q` to listFiles
    await app.user.type(within(popover).getByRole("textbox", { name: "Filter Drive files" }), "Ancient");
    await waitFor(() =>
      expect(server.calls.some((c) => c.method === "listFiles" && c.params.q === "Ancient")).toBe(true),
    );
    expect(await within(popover).findByRole("button", { name: "Catalogue Ancient Archive" })).toBeDefined();
  });

  test("S5: hydrates older files outside listFiles cleanly across staggered 404 and 200 getFile responses", async () => {
    const server = newServer();
    server.files.files.push({
      workspaceId: WS,
      id: "fil_ancient_ok",
      title: "Legacy Blueprint.pdf",
      kind: "document",
      channelId: null,
      threadId: null,
      projectId: null,
      createdBy: { type: "person", id: "usr_ana" },
      createdAt: AT,
      deletedAt: null,
      versions: [
        {
          version: 1,
          author: { type: "person", id: "usr_ana" },
          createdAt: AT,
          note: null,
          content: { kind: "document", markdown: "Blueprint" },
        },
      ],
    });
    const task = server.work.issues.find((each) => each.number === 1);
    if (task === undefined) throw new Error("Expected seeded issue #1");
    task.files = ["fil_missing_404", "fil_ancient_ok"];

    // Make listFiles omit fil_ancient_ok (simulating >500 files), and delay getFile for fil_ancient_ok
    // so fil_missing_404 settles with 404 FIRST while fil_ancient_ok resolves 200 AFTER.
    let releaseSecond: () => void = () => {};
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let secondStarted: () => void = () => {};
    const secondStartedPromise = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    let releasePreviewRefetch: () => void = () => {};
    const previewRefetchGate = new Promise<void>((resolve) => {
      releasePreviewRefetch = resolve;
    });
    let previewRefetchStarted: () => void = () => {};
    const previewRefetchStartedPromise = new Promise<void>((resolve) => {
      previewRefetchStarted = resolve;
    });
    let ancientFetches = 0;

    const originalFetchFactory = server.fetch;
    server.fetch = ((jar) => {
      const inner = originalFetchFactory.call(server, jar);
      return async (input, init) => {
        const url = String(input);
        if (url.endsWith(`/workspaces/${WS}/files`)) {
          return new Response(JSON.stringify({ files: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/files/fil_ancient_ok")) {
          ancientFetches += 1;
          if (ancientFetches === 1) {
            secondStarted();
            await secondGate;
          } else if (ancientFetches === 2) {
            previewRefetchStarted();
            await previewRefetchGate;
          }
        }
        return inner(input, init);
      };
    }) as typeof server.fetch;

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    await secondStartedPromise;

    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseSecond();

    const section = screen.getByRole("region", { name: "Attachments" });
    const legacyLink = await within(section).findByRole("link", {
      name: "Open Legacy Blueprint.pdf in Drive",
    });
    expect(within(section).queryByText("fil_missing_404") === null).toBe(true);

    // S5 (Round 2): 404 probe never wrote null to SDK getFile cache, and opening Drive Preview for
    // fil_ancient_ok while Drive's refetch is held renders full FileDetail without throwing TypeError.
    const cached404 = app.runtime.queryClient
      .getQueryCache()
      .getAll()
      .find((q) => q.queryKey[0] !== "vanr-attachment-summary" && q.queryKey.includes("fil_missing_404"));
    expect(cached404).toBeUndefined();

    await app.user.click(legacyLink);
    await previewRefetchStartedPromise;
    expect(await screen.findByText("Blueprint")).toBeDefined();
    releasePreviewRefetch();
    await waitFor(() => expect(screen.getByText("Blueprint")).toBeDefined());
  });

  test("S6: isError hides stale cached links and activity with Retry on 403/404 revalidation", async () => {
    const server = newServer();
    const task = server.work.issues.find((each) => each.number === 1);
    if (task === undefined) throw new Error("Expected seeded issue #1");
    server.work.links.push({
      id: "ilnk_cached",
      workspaceId: WS,
      issueId: task.id,
      targetKind: "url",
      targetId: null,
      targetMeta: null,
      label: "Cached External Link",
      url: "https://cached.example",
      createdBy: "usr_ana",
      createdAt: AT,
    });
    server.work.activity.push({
      id: "iact_cached",
      issueId: task.id,
      attachments: [],
      author: { type: "person", id: "usr_ana" },
      auto: false,
      createdAt: AT,
      event: null,
      kind: "comment",
      text: "Cached secret comment",
      textKey: null,
      textVars: null,
    });

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    expect(await screen.findByRole("link", { name: "Cached External Link" })).toBeDefined();
    expect(await screen.findByText("Cached secret comment")).toBeDefined();

    // Fail both queries with 403 on revalidation -> stale cached items MUST be hidden behind PartError + Retry.
    server.force("listIssueLinks", { kind: "error", status: 403, code: "forbidden", message: "Forbidden" });
    server.force("getIssueActivity", { kind: "error", status: 403, code: "forbidden", message: "Forbidden" });
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey.includes("listIssueLinks") || query.queryKey.includes("getIssueActivity"),
      });
    });

    const linksSection = screen.getByRole("region", { name: "Links" });
    const activitySection = screen.getByRole("region", { name: "Activity" });
    await waitFor(() => {
      expect(within(linksSection).queryByText("Cached External Link") === null).toBe(true);
      expect(within(linksSection).getByText("The links could not be loaded")).toBeDefined();
      expect(within(activitySection).queryByText("Cached secret comment") === null).toBe(true);
      expect(within(activitySection).getByText("The activity could not be loaded")).toBeDefined();
    });

    // Clicking Retry reloads both cleanly.
    await app.user.click(within(linksSection).getByRole("button", { name: "Retry" }));
    await app.user.click(within(activitySection).getByRole("button", { name: "Retry" }));
    expect(await within(linksSection).findByRole("link", { name: "Cached External Link" })).toBeDefined();
    expect(await within(activitySection).findByText("Cached secret comment")).toBeDefined();
  });

  test("S7 & S8: base_row picker handles getBase error, empty-table Base, and multi-table selector", async () => {
    const server = newServer();
    const base = server.bases.bases[0];
    const firstView = base?.views[0];
    if (base === undefined || firstView === undefined) throw new Error("Expected seeded base");

    const secondTableId = "tbl_secondary";
    const secondTitleProp = "prop_sec_title";

    const firstDef = base.table.defs[0];
    const firstRow = base.rows[0];
    if (firstDef === undefined || firstRow === undefined) throw new Error("Expected seeded base table");
    server.bases.bases.push(
      { ...base, id: "base_broken", title: "Broken Base", views: [...base.views] },
      { ...base, id: "base_empty_tables", title: "Empty Tables Base", views: [...base.views] },
      {
        ...base,
        id: "base_second_src",
        title: "Second Source",
        linked: false,
        table: {
          ...base.table,
          id: secondTableId,
          databaseId: "base_second_src",
          name: "Vendors",
          titlePropId: secondTitleProp,
          defs: [{ ...firstDef, id: secondTitleProp, name: "Vendor", type: "text" }],
        },
        rows: [
          {
            ...firstRow,
            id: "row_vendor_1",
            tableId: secondTableId,
            props: { [secondTitleProp]: "Acme Press Co" },
          },
        ],
        views: [{ ...firstView, id: "view_vendor_1", databaseId: "base_second_src", tableId: secondTableId }],
      },
    );
    base.views.push({
      ...firstView,
      id: "view_linked_vendors",
      databaseId: base.id,
      name: "Vendors tab",
      tableId: secondTableId,
    });

    const originalFetchFactory = server.fetch;
    server.fetch = ((jar) => {
      const inner = originalFetchFactory.call(server, jar);
      return async (input, init) => {
        const url = String(input);
        if (url.endsWith(`/workspaces/${WS}/bases/base_broken`)) {
          return new Response(JSON.stringify({ error: { code: "not_found", message: "Base not found" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith(`/workspaces/${WS}/bases/base_empty_tables`)) {
          const res = await inner(input, init);
          const body = (await res.json()) as Record<string, unknown>;
          return new Response(JSON.stringify({ ...body, tables: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return inner(input, init);
      };
    }) as typeof server.fetch;

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const section = screen.getByRole("region", { name: "Links" });
    await app.user.click(within(section).getByRole("button", { name: "Add link" }));
    await app.user.click(within(section).getByRole("button", { name: "Base record" }));

    // S7a: getBase 404 renders PartError (never stuck on loading)
    await chooseOption(app, within(section).getByRole("combobox", { name: "Select a Base" }), "Broken Base");
    expect(await within(section).findByText("Records could not be loaded")).toBeDefined();

    // S7b: empty tables renders noTables message (never stuck on loading)
    await chooseOption(
      app,
      within(section).getByRole("combobox", { name: "Select a Base" }),
      "Empty Tables Base",
    );
    expect(await within(section).findByText("This Base has no readable tables.")).toBeDefined();

    // S8: multi-table Base shows table selector; switching to "Vendors" loads and links row_vendor_1 with tableId
    await chooseOption(app, within(section).getByRole("combobox", { name: "Select a Base" }), base.title);
    const tableSelect = await within(section).findByRole("combobox", { name: "Select a table" });
    await chooseOption(app, tableSelect, "Vendors");
    const vendorRowBtn = await within(section).findByRole("button", { name: "Acme Press Co" });
    await app.user.click(vendorRowBtn);

    const rowLink = await within(section).findByRole("link", { name: "Acme Press Co" });
    expect(rowLink.getAttribute("href")).toBe(`/workspace/${WS}/bases/${base.id}/rows/row_vendor_1`);
    const createdLinkCall = server.calls.find((c) => c.method === "createIssueLink");
    expect(createdLinkCall?.params.targetMeta).toEqual({ databaseId: base.id, tableId: secondTableId });
  });

  test("S9: RichText highlights @ana_da_silva as a single mention while keeping emails, URLs, and code intact", () => {
    const { container } = render(
      <RichText
        highlightMentions
        text={[
          "Ping @ana_da_silva about ana_da_silva@example.com and https://example.com/@ana_da_silva and `@ana_da_silva` plus _real italic_.",
          "",
          "```",
          "@ana_da_silva",
          "```",
        ].join("\n")}
      />,
    );
    const mentions = [...container.querySelectorAll(".work-mention")].map((el) => el.textContent);
    expect(mentions).toEqual(["@ana_da_silva"]);

    const italics = [...container.querySelectorAll("em")].map((el) => el.textContent);
    expect(italics).toEqual(["real italic"]);

    const links = [...container.querySelectorAll("a")].map((el) => ({
      href: el.getAttribute("href"),
      text: el.textContent,
    }));
    expect(links).toEqual([
      { href: "https://example.com/@ana_da_silva", text: "https://example.com/@ana_da_silva" },
    ]);

    const codes = [...container.querySelectorAll("code")].map((el) => el.textContent);
    expect(codes).toEqual(["@ana_da_silva", "@ana_da_silva"]);
    expect(container.textContent).toContain("ana_da_silva@example.com");
  });

  test("S10 & S11: fake server mirrors mention session eligibility/multi-agent preservation and requires strict pageId", async () => {
    const server = newServer();
    const api = createClient({
      baseUrl: "http://vanr.test",
      fetch: server.fetch({ session: server.sessionFor("usr_ana") }),
    }).api;

    const scout = server.agents.find((a) => a.handle === "scout");
    if (!scout) throw new Error("Expected seeded scout agent");
    server.agents.push({
      ...scout,
      id: "agt_scribe",
      name: "Scribe",
      handle: "scribe",
    });

    // Public workspace task delegated to scout, then comment mentions @scribe -> keeps scout's session alive!
    const wsTask = await api.createIssue({
      workspaceId: WS,
      body: { title: "Multi-agent mention", delegate: { type: "agent", id: scout.id } },
    });
    const beforeSessions = await api.listIssueSessions({ workspaceId: WS, issueId: wsTask.id });
    expect(beforeSessions.some((s) => s.agentId === scout.id && s.state === "active")).toBe(true);

    await api.createIssueComment({
      workspaceId: WS,
      issueId: wsTask.id,
      body: { text: "Looping in @scribe for copy" },
    });
    const afterSessions = await api.listIssueSessions({ workspaceId: WS, issueId: wsTask.id });
    expect(afterSessions.some((s) => s.agentId === scout.id && s.state === "active")).toBe(true);
    expect(afterSessions.some((s) => s.agentId === "agt_scribe" && s.state === "active")).toBe(true);

    // Channel-scoped task: agent outside ch_design must NOT start a session on @mention.
    const chanTask = await api.createIssue({
      workspaceId: WS,
      body: { title: "Channel task", channelId: "ch_design" },
    });
    await api.createIssueComment({
      workspaceId: WS,
      issueId: chanTask.id,
      body: { text: "Checking @scribe outside channel" },
    });
    expect(await api.listIssueSessions({ workspaceId: WS, issueId: chanTask.id })).toHaveLength(0);

    // Sector project task: non-delegated agent must NOT start a session on @mention.
    const existingSectorProj = server.work.projects.find((p) => p.visibility === "sector");
    const sectorId = server.work.sectors[0]?.id;
    const secProjId =
      existingSectorProj?.id ??
      (
        await api.createProject({
          workspaceId: WS,
          body: { name: "Press Ops", visibility: "sector", sectorId: sectorId ?? "sec_editorial" },
        })
      ).id;
    const secTask = await api.createIssue({
      workspaceId: WS,
      body: { title: "Sector task", projectId: secProjId },
    });
    await api.createIssueComment({
      workspaceId: WS,
      issueId: secTask.id,
      body: { text: "Mentioning @scribe without delegation" },
    });
    expect(await api.listIssueSessions({ workspaceId: WS, issueId: secTask.id })).toHaveLength(0);

    // S11: raw slug (without pg_ ID prefix) MUST be rejected with 404 on both pageRefs and wiki_page links!
    const page = server.wiki.pages.find((p) => p.workspaceId === WS && p.deletedAt === null);
    if (!page) throw new Error("Expected seeded wiki page");
    await expect(
      api.createIssueComment({
        workspaceId: WS,
        issueId: wsTask.id,
        body: { text: "Raw slug ref", pageRefs: [{ pageId: page.slug, title: page.title }] },
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(
      api.createIssueLink({
        workspaceId: WS,
        issueId: wsTask.id,
        body: { targetKind: "wiki_page", targetId: page.slug },
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  test("S12: clears comment draft on hook-level onSuccess across A -> B -> A unmount and preserves newer drafts", async () => {
    const server = newServer();
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    // Case 1: submit on Issue #1 (held), navigate A -> B (unmount), release, return to #1 -> draft cleared!
    const firstHold = server.hold("createIssueComment");
    const box1 = screen.getByRole("textbox", { name: "Comment" });
    await app.user.type(box1, "First comment across nav");
    await app.user.click(screen.getByRole("button", { name: "Post comment" }));

    await app.runtime.router.navigate({ to: issuePage("2") });
    await screen.findByRole("heading", { level: 1, name: "Draft the release notes" });

    firstHold.release();
    await waitFor(() =>
      expect(server.work.activity.some((entry) => entry.text === "First comment across nav")).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    await app.runtime.router.navigate({ to: issuePage("1") });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
    expect((screen.getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement).value).toBe("");

    // Case 2: submit on Issue #1 (held), navigate A -> B -> A, type a newer draft BEFORE mutation settles -> preserved!
    const secondHold = server.hold("createIssueComment");
    await app.user.type(screen.getByRole("textbox", { name: "Comment" }), "Submitted earlier");
    await app.user.click(screen.getByRole("button", { name: "Post comment" }));

    await app.runtime.router.navigate({ to: issuePage("2") });
    await screen.findByRole("heading", { level: 1, name: "Draft the release notes" });
    await app.runtime.router.navigate({ to: issuePage("1") });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const returnedBox = screen.getByRole("textbox", { name: "Comment" });
    await app.user.clear(returnedBox);
    await app.user.type(returnedBox, "Brand new follow-up draft");

    secondHold.release();
    await waitFor(() =>
      expect(server.work.activity.some((entry) => entry.text === "Submitted earlier")).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((screen.getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement).value).toBe(
      "Brand new follow-up draft",
    );
  });

  test("S2/S3 (Round 2): upload finishing during scopeBusy (getIssueBySeq refetch) attaches once refetch settles without dropping", async () => {
    const server = newServer();
    const task = server.work.issues.find((each) => each.number === 1);
    if (task === undefined) throw new Error("Expected seeded issue #1");
    task.projectId = null;
    task.channelId = null;
    task.files = [];

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    // Hold completeFileUpload so we can start a background getIssueBySeq refetch (scopeBusy = true)
    // BEFORE completeFileUpload finishes.
    const completeHold = server.hold("completeFileUpload");
    const section = screen.getByRole("region", { name: "Attachments" });
    await app.user.upload(
      within(section).getByTestId("task-attachments-upload"),
      picked("during-refetch.txt", "safe-bytes"),
    );

    await waitFor(() => expect(server.calls.some((call) => call.method === "completeFileUpload")).toBe(true));

    // Trigger getIssueBySeq refetch and hold it -> scopeBusy becomes true.
    const issueHold = server.hold("getIssueBySeq");
    await act(async () => {
      void app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("getIssueBySeq"),
      });
    });
    await waitFor(() =>
      expect(within(section).getByRole("button", { name: "Upload file" }).hasAttribute("disabled")).toBe(
        true,
      ),
    );

    // Now release completeFileUpload while scopeBusy is true -> file must NOT be silently dropped!
    completeHold.release();
    await waitFor(() =>
      expect(server.files.files.some((file) => file.title === "during-refetch.txt")).toBe(true),
    );
    // While scopeBusy is still true, updateIssue has not been called yet, and pending entry stays visible.
    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(0);
    expect(within(section).getByText("during-refetch.txt")).toBeDefined();

    // Release getIssueBySeq with unchanged scope -> pending link flushes addFileIds ONCE!
    issueHold.release();
    expect(
      await within(section).findByRole("link", { name: "Open during-refetch.txt in Drive" }),
    ).toBeDefined();
    expect(server.calls.filter((call) => call.method === "updateIssue")).toHaveLength(1);
    const created = server.files.files.find((file) => file.title === "during-refetch.txt");
    expect(created).toBeDefined();
    expect(task.files).toEqual([created?.id ?? ""]);
  });

  test("S2 (Round 2): web fake rejects completeFileUpload with 409 issue.scope_changed when task moves mid-upload", async () => {
    const server = newServer();
    const api = createClient({
      baseUrl: "http://vanr.test",
      fetch: server.fetch({ session: server.sessionFor("usr_ana") }),
    }).api;
    const task = await api.createIssue({ workspaceId: WS, body: { title: "Web fake drift" } });
    const sess = await api.createFileUpload({
      workspaceId: WS,
      body: { fileName: "web-drift.txt", size: 4, issueId: task.id },
    });
    await api.replaceFileUpload({
      workspaceId: WS,
      uploadId: sess.id,
      query: { offset: 0 },
      body: new Blob(["data"]),
    });
    await api.updateIssue({ workspaceId: WS, issueId: task.id, body: { projectId: "prj_roadmap" } });
    const before = server.files.files.length;
    await expect(api.completeFileUpload({ workspaceId: WS, uploadId: sess.id })).rejects.toMatchObject({
      status: 409,
      code: "issue.scope_changed",
    });
    expect(server.files.files.length).toBe(before);
  });

  test("S3 (Round 2): typing @ in a private project as a non-admin editor does not refetch listProjectMembers or loop", async () => {
    const server = newServer();
    const task = server.work.issues.find((each) => each.number === 1);
    if (task === undefined) throw new Error("Expected seeded issue #1");
    task.projectId = "prj_roadmap";
    task.columnId = "col_prj_roadmap_todo";
    server.work.projectMembers.push({
      workspaceId: WS,
      projectId: "prj_roadmap",
      userId: "usr_iris",
      role: "editor",
      createdAt: AT,
    });
    server.slow("listProjectMembers", 65);

    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const composer = screen.getByRole("textbox", { name: "Comment" });
    await waitFor(() => expect(composer.hasAttribute("disabled")).toBe(false));
    const memberCallsBefore = server.calls.filter((call) => call.method === "listProjectMembers").length;
    expect(memberCallsBefore).toBe(1);

    await app.user.type(composer, "@");
    const menu = await screen.findByRole("listbox", { name: "Mention or reference suggestions" });
    expect(within(menu).getByRole("option", { name: /Ana/i })).toBeDefined();

    // Wait longer than the 65ms listProjectMembers latency to verify zero refetch & zero disable flicker.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(server.calls.filter((call) => call.method === "listProjectMembers")).toHaveLength(
      memberCallsBefore,
    );
    expect(composer.hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("listbox", { name: "Mention or reference suggestions" })).toBeDefined();
  });

  test("S6 (Round 2): @page / [[ autocomplete hides cached Wiki pages and blocks keyboard selection when listWikiPages fails", async () => {
    const server = newServer();
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    // Prime the listWikiPages cache first (`[[[[` types literal `[[` in user-event).
    const composer = screen.getByRole("textbox", { name: "Comment" });
    await app.user.type(composer, "[[[[");
    const primedMenu = await screen.findByRole("listbox", { name: "Mention or reference suggestions" });
    expect(await within(primedMenu).findByRole("option", { name: /Press checklist/i })).toBeDefined();

    // Now force listWikiPages to fail (403) and revalidate.
    server.force("listWikiPages", { kind: "error", status: 403, code: "forbidden", message: "Forbidden" });
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("listWikiPages"),
      });
    });

    await waitFor(() => {
      const menu = screen.getByRole("listbox", { name: "Mention or reference suggestions" });
      expect(within(menu).queryByRole("option", { name: /Press checklist/i }) === null).toBe(true);
      expect(within(menu).getByText("Wiki pages could not be loaded")).toBeDefined();
    });

    // Pressing Enter MUST NOT pick any stale cached Wiki page into pageRefs!
    await app.user.keyboard("{Enter}");
    expect(screen.queryByRole("list", { name: "Referenced Wiki pages" }) === null).toBe(true);
  });

  test("S2/S3 (Round 3): canceling a queued pending link prevents attaching it while disabling Cancel on the in-flight PATCH", async () => {
    const server = newServer();
    const task = server.work.issues.find((each) => each.number === 1);
    if (task === undefined) throw new Error("Expected seeded issue #1");
    task.files = [];

    const heldUpdate = server.hold("updateIssue");
    const app = await renderApp({ path: issuePage("1"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });

    const input = document.querySelector('input[type="file"][aria-label="Upload file"]');
    if (!(input instanceof HTMLInputElement)) throw new Error("Expected attachment file input");

    const one = new File(["first"], "one.txt", { type: "text/plain" });
    const two = new File(["second"], "two.txt", { type: "text/plain" });
    await app.user.upload(input, [one, two]);

    // Wait for both uploads to finish and for the first PATCH (`one.txt`) to start in flight.
    await waitFor(() =>
      expect(server.calls.filter((c) => c.method === "completeFileUpload")).toHaveLength(2),
    );
    await waitFor(() => expect(server.calls.filter((c) => c.method === "updateIssue")).toHaveLength(1));

    const cancelOne = (await screen.findByRole("button", { name: "Cancel one.txt" })) as HTMLButtonElement;
    const cancelTwo = (await screen.findByRole("button", { name: "Cancel two.txt" })) as HTMLButtonElement;
    await waitFor(() => expect(cancelOne.disabled).toBe(true));
    expect(cancelTwo.disabled).toBe(false);

    // Cancel `two.txt` while `one.txt` PATCH is still in flight -> row disappears immediately.
    await app.user.click(cancelTwo);
    expect(screen.queryByRole("button", { name: "Cancel two.txt" }) === null).toBe(true);

    // Release `one.txt` PATCH -> ONLY 1 updateIssue call total and ONLY `one.txt` attached.
    heldUpdate.release();
    await waitFor(() => expect(task.files).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel one.txt" }) === null).toBe(true));
    expect(server.calls.filter((c) => c.method === "updateIssue")).toHaveLength(1);
    const attachedFile = server.files.files.find((f) => f.id === task.files[0]);
    expect(attachedFile?.title).toBe("one.txt");
  });
});
