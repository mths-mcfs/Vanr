import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../../test/app.tsx";
import { fileKey } from "../../files/drive/upload-queue.ts";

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
