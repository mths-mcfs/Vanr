import { describe, expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import type { ProcessArtifactRef } from "@vanr/contract";
import { newServer, renderApp } from "../../../test/app.tsx";
import {
  type ParsedDeliverablesSummary,
  parseRunArtifacts,
  parseRunCustomerReturn,
  parseRunDeliverables,
} from "./RunProduction.tsx";
import { run, WORKSPACE, withProcesses } from "./testing.test.ts";

const RUN = `/workspace/${WORKSPACE}/processes/prc_invoices/runs/run_1`;
const UNTRUSTED_NOTE =
  "Artifacts marked unverified came from external input and await human promotion before agents treat them as trusted.";

const artifact = (
  id: string,
  artifactId: string,
  stepId: string,
  artifactKind: ProcessArtifactRef["artifactKind"],
  untrusted: boolean,
  extra: Partial<ProcessArtifactRef> = {},
): ProcessArtifactRef => ({
  id,
  artifactId,
  artifactKind,
  stepId,
  untrusted,
  createdAt: "2026-11-10T09:00:05.000Z",
  processRunId: "run_1",
  sectorId: "sec_finance",
  ...extra,
});

async function openRunWithOutput(output: Record<string, unknown> | null) {
  const server = newServer();
  const fake = withProcesses(server);
  fake.runs = [
    run("run_1", {
      status: "succeeded",
      finishedAt: "2026-11-10T09:00:40.000Z",
      output,
    }),
  ];
  const app = await renderApp({ path: RUN, signedInAs: "usr_ana", server });
  await screen.findByRole("heading", { level: 1, name: "Pay supplier invoices" });
  return app;
}

describe("RunProduction pure parsers", () => {
  const artifactCases: {
    label: string;
    output: Record<string, unknown> | null;
    expected: ProcessArtifactRef[];
  }[] = [
    { label: "null output", output: null, expected: [] },
    { label: "missing artifacts", output: {}, expected: [] },
    { label: "non-array artifacts", output: { artifacts: "bad" }, expected: [] },
    {
      label: "drops malformed entries and defaults optional strings",
      output: {
        artifacts: [
          null,
          "bad",
          [],
          { id: "", artifactId: "a", stepId: "s", artifactKind: "file", untrusted: false },
          { id: "1", artifactId: " ", stepId: "s", artifactKind: "file", untrusted: false },
          { id: "2", artifactId: "a", stepId: "", artifactKind: "file", untrusted: false },
          { id: "3", artifactId: "a", stepId: "s", artifactKind: "unknown", untrusted: false },
          { id: "4", artifactId: "a", stepId: "s", artifactKind: "file", untrusted: "yes" },
          { id: "5", artifactId: "pg_5", stepId: "check", artifactKind: "wiki_page", untrusted: true },
        ],
      },
      expected: [
        {
          id: "5",
          artifactId: "pg_5",
          artifactKind: "wiki_page",
          stepId: "check",
          untrusted: true,
          createdAt: "",
          processRunId: "",
          sectorId: "",
        },
      ],
    },
  ];

  test.each(artifactCases)("parseRunArtifacts: $label", ({ output, expected }) => {
    expect(parseRunArtifacts(output)).toEqual(expected);
  });

  const deliverableCases: {
    label: string;
    output: Record<string, unknown> | null;
    expected: ParsedDeliverablesSummary | null;
  }[] = [
    { label: "null output", output: null, expected: null },
    { label: "missing deliverables", output: {}, expected: null },
    { label: "non-object deliverables", output: { deliverables: "invalid" }, expected: null },
    {
      label: "wrong summary shape",
      output: {
        deliverables: { complete: "yes", producedCount: 1, requiredCount: 1, missingRequired: [], items: [] },
      },
      expected: null,
    },
    {
      label: "filters bad items, non-string missing keys, and nested bad artifacts",
      output: {
        deliverables: {
          complete: false,
          producedCount: 1,
          requiredCount: 2,
          missingRequired: ["pdf", 42, null],
          items: [
            null,
            { key: "bad", title: "Bad", kind: "unknown", required: true, produced: false },
            { key: "bad2", title: "Bad2", kind: "file", required: "true", produced: false },
            {
              key: "summary",
              title: "Summary",
              kind: "wiki_page",
              required: true,
              produced: true,
              artifacts: [null, artifact("a1", "pg_1", "check", "wiki_page", false)],
            },
          ],
        },
      },
      expected: {
        complete: false,
        producedCount: 1,
        requiredCount: 2,
        missingRequired: ["pdf"],
        items: [
          {
            key: "summary",
            title: "Summary",
            kind: "wiki_page",
            required: true,
            produced: true,
            artifacts: [artifact("a1", "pg_1", "check", "wiki_page", false)],
          },
        ],
      },
    },
  ];

  test.each(deliverableCases)("parseRunDeliverables: $label", ({ output, expected }) => {
    expect(parseRunDeliverables(output)).toEqual(expected);
  });

  test.each([
    { label: "null output", output: null, expected: null },
    { label: "non-object customerReturn", output: { customerReturn: "reply" }, expected: null },
    { label: "unknown kind", output: { customerReturn: { kind: "escalate" } }, expected: null },
    {
      label: "none without reason",
      output: { customerReturn: { kind: "none" } },
      expected: { kind: "none" },
    },
    {
      label: "none with blank reason",
      output: { customerReturn: { kind: "none", reason: "  " } },
      expected: { kind: "none" },
    },
    {
      label: "none with reason",
      output: { customerReturn: { kind: "none", reason: "No reply needed" } },
      expected: { kind: "none", reason: "No reply needed" },
    },
    { label: "reply missing text", output: { customerReturn: { kind: "reply" } }, expected: null },
    { label: "reply blank text", output: { customerReturn: { kind: "reply", text: " " } }, expected: null },
    {
      label: "reply valid",
      output: { customerReturn: { kind: "reply", text: "Invoice paid." } },
      expected: { kind: "reply", text: "Invoice paid." },
    },
    { label: "handoff missing reason", output: { customerReturn: { kind: "handoff" } }, expected: null },
    {
      label: "handoff without summary",
      output: { customerReturn: { kind: "handoff", reason: "Manual check" } },
      expected: { kind: "handoff", reason: "Manual check" },
    },
    {
      label: "handoff blank summary",
      output: { customerReturn: { kind: "handoff", reason: "Manual check", summary: "" } },
      expected: { kind: "handoff", reason: "Manual check" },
    },
    {
      label: "handoff full",
      output: { customerReturn: { kind: "handoff", reason: "Manual check", summary: "Over threshold" } },
      expected: { kind: "handoff", reason: "Manual check", summary: "Over threshold" },
    },
  ])("parseRunCustomerReturn: $label", ({ output, expected }) => {
    expect(parseRunCustomerReturn(output)).toEqual(expected);
  });
});

describe("RunProduction in ProcessRunScreen", () => {
  test("shows untrusted warning and marks unverified vs trusted artifacts with translated kind, id, and step title", async () => {
    await openRunWithOutput({
      artifacts: [
        artifact("art_1", "pg_42", "check", "wiki_page", true),
        artifact("art_2", "row_9", "pay", "base_row", false),
      ],
    });

    const group = within(await screen.findByRole("group", { name: "Produced artifacts" }));
    expect(within(group.getByRole("status")).getByText(UNTRUSTED_NOTE)).toBeDefined();

    const items = within(group.getByRole("list", { name: "Produced artifacts list" })).getAllByRole(
      "listitem",
    );
    expect(items).toHaveLength(2);
    const first = within(items[0] as HTMLElement);
    expect(first.getByText("Wiki page: pg_42")).toBeDefined();
    expect(first.getByText("Step Check the invoice")).toBeDefined();
    expect(first.getByText("Unverified")).toBeDefined();

    const second = within(items[1] as HTMLElement);
    expect(second.getByText("Base row: row_9")).toBeDefined();
    expect(second.getByText("Step Mark it paid")).toBeDefined();
    expect(second.getByText("Trusted")).toBeDefined();
  });

  test("does not show untrusted warning when every artifact is trusted", async () => {
    await openRunWithOutput({
      artifacts: [artifact("art_2", "row_9", "pay", "base_row", false)],
    });

    const group = within(await screen.findByRole("group", { name: "Produced artifacts" }));
    expect(group.getByText("Trusted")).toBeDefined();
    expect(group.queryByText(UNTRUSTED_NOTE) === null).toBe(true);
  });

  test("renders complete deliverables summary with counts and listed artifacts", async () => {
    await openRunWithOutput({
      deliverables: {
        complete: true,
        producedCount: 2,
        requiredCount: 2,
        missingRequired: [],
        items: [
          {
            key: "summary",
            kind: "wiki_page",
            title: "Invoice summary",
            required: true,
            produced: true,
            artifacts: [artifact("a1", "pg_1", "check", "wiki_page", true)],
          },
          {
            key: "ledger",
            kind: "base_row",
            title: "Paid ledger row",
            required: true,
            produced: true,
            artifacts: [artifact("a2", "row_9", "pay", "base_row", false)],
          },
        ],
      },
    });

    const group = within(await screen.findByRole("group", { name: "Deliverables" }));
    expect(group.getByText("2 / 2")).toBeDefined();
    expect(group.getByText("All required deliverables produced")).toBeDefined();
    expect(group.getByText("Wiki page · pg_1")).toBeDefined();
    expect(group.getByText("Produced (unverified)")).toBeDefined();
    expect(group.getByText("Base row · row_9")).toBeDefined();
    expect(group.getByText("Produced")).toBeDefined();
  });

  test("renders incomplete deliverables with missing required keys and optional status", async () => {
    await openRunWithOutput({
      deliverables: {
        complete: false,
        producedCount: 1,
        requiredCount: 2,
        missingRequired: ["receipt"],
        items: [
          {
            key: "summary",
            kind: "wiki_page",
            title: "Invoice summary",
            required: true,
            produced: true,
            artifacts: [artifact("a1", "pg_1", "check", "wiki_page", false)],
          },
          {
            key: "receipt",
            kind: "file",
            title: "Payment receipt",
            required: true,
            produced: false,
            artifacts: [],
          },
          {
            key: "notes",
            kind: "issue",
            title: "Follow-up ticket",
            required: false,
            produced: false,
            artifacts: [],
          },
        ],
      },
    });

    const group = within(await screen.findByRole("group", { name: "Deliverables" }));
    expect(group.getByText("1 / 3")).toBeDefined();
    expect(group.getByText("Missing required: Payment receipt")).toBeDefined();
    const items = within(group.getByRole("list", { name: "Run deliverables" })).getAllByRole("listitem");
    expect(within(items[1] as HTMLElement).getByText("Missing required")).toBeDefined();
    expect(within(items[2] as HTMLElement).getByText("Not produced")).toBeDefined();
  });

  test.each([
    {
      label: "reply",
      customerReturn: { kind: "reply", text: "Your invoice INV-7 is paid." },
      outcome: "Send reply",
      rows: [{ title: "Reply", value: "Your invoice INV-7 is paid." }],
    },
    {
      label: "handoff",
      customerReturn: {
        kind: "handoff",
        reason: "Amount exceeds threshold",
        summary: "Escalated to finance.",
      },
      outcome: "Hand off to a person",
      rows: [
        { title: "Reason", value: "Amount exceeds threshold" },
        { title: "Summary", value: "Escalated to finance." },
      ],
    },
    {
      label: "none",
      customerReturn: { kind: "none", reason: "Internal batch run" },
      outcome: "No reply",
      rows: [{ title: "Reason", value: "Internal batch run" }],
    },
  ])("renders customerReturn outcome for $label", async ({ customerReturn, outcome, rows }) => {
    await openRunWithOutput({ customerReturn });
    const group = within(await screen.findByRole("group", { name: "Customer return" }));
    expect(group.getByText(outcome)).toBeDefined();
    for (const row of rows) {
      expect(group.getByText(row.title)).toBeDefined();
      expect(group.getByText(row.value)).toBeDefined();
    }
  });

  test.each([
    { label: "v1 null output", output: null },
    { label: "v1 plain output", output: { paid: true } },
    {
      label: "malformed v2 fields",
      output: {
        artifacts: [null, { bad: 1 }],
        deliverables: "invalid",
        customerReturn: { kind: "reply" },
      },
    },
  ])("renders cleanly without production sections for $label", async ({ output }) => {
    await openRunWithOutput(output);
    expect(screen.getByText("Done in 40 seconds")).toBeDefined();
    expect(screen.queryByRole("group", { name: "Customer return" }) === null).toBe(true);
    expect(screen.queryByRole("group", { name: "Deliverables" }) === null).toBe(true);
    expect(screen.queryByRole("group", { name: "Produced artifacts" }) === null).toBe(true);
  });
});
