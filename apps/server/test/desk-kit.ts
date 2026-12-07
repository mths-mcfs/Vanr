// A scripted model for the desk runtime and a sector to bind bridges to. The model reads directives from the
// batch's `<customer_messages>` block only, so text in the system prefix, the history or a tool result never
// steers it:
//   [[reply:TEXT]]                  answers TEXT (the last one wins)
//   [[handoff:REASON:SUMMARY]]      calls handoff_human (REASON one of HANDOFF_REASONS)
//   [[gap:QUESTION]]                calls handoff_human with knowledge_gap
//   [[process:SUMMARY]]             calls trigger_sector_process on the intake process, with `fields` {"plan":"pro"}
//   [[lead:FIELD=VALUE]]            calls save_lead_field
//   [[catalog:QUERY]]               calls catalog_search; the next call answers `Lookup: <result>`
//   [[calendar:FROM:TO]]            calls calendar_check the same way
//   [[call:NAME]]                   calls a tool by name with an empty input (an unknown tool must be refused)
//   [[hold:TAG]]                    waits until `release(TAG)` before answering, even past an abort
// Without a directive it answers "Thanks!".
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import type { ModelContent, ModelEvent, ModelProvider, ModelRequest, Usage } from "@vanr/engine/models/types";
import type { DeskModelPort } from "../src/integrations/desk-compiler";
import type { RunningServer } from "../src/server";

const DIRECTIVE = /\[\[(reply|handoff|gap|process|lead|catalog|calendar|call|hold):([^\]]{1,300})\]\]/g;

export interface ScriptedDesk {
  port: DeskModelPort;
  provider: ModelProvider;
  /** Every request the model got, in order. */
  requests: ModelRequest[];
  /** Resolves when a call reached `[[hold:TAG]]`. */
  held(tag: string): Promise<void>;
  release(tag: string): void;
}

const customerBlock = (req: ModelRequest) => {
  const first = req.messages[0]?.content.find((c) => c.type === "text");
  const text = first?.type === "text" ? first.text : "";
  return /<customer_messages>\n([\s\S]*?)\n<\/customer_messages>/.exec(text)?.[1] ?? "";
};

export function scriptedDesk(
  opts: { kind?: ModelProvider["kind"]; test?: boolean; model?: string } = {},
): ScriptedDesk {
  const requests: ModelRequest[] = [];
  const gates = new Map<
    string,
    { reached: () => void; reachedP: Promise<void>; open: () => void; openP: Promise<void> }
  >();
  const gate = (tag: string) => {
    let g = gates.get(tag);
    if (!g) {
      let reached!: () => void;
      let open!: () => void;
      const reachedP = new Promise<void>((r) => {
        reached = r;
      });
      const openP = new Promise<void>((r) => {
        open = r;
      });
      g = { reached, reachedP, open, openP };
      gates.set(tag, g);
    }
    return g;
  };
  let seq = 0;
  const usage: Usage = {
    inputTokens: 120,
    cachedTokens: 0,
    cacheWriteTokens: 40,
    cacheWrite1hTokens: 40,
    outputTokens: 30,
  };
  const provider: ModelProvider = {
    kind: opts.kind ?? "anthropic",
    keySource: "workspace",
    async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
      requests.push(req);
      const directives = [...customerBlock(req).matchAll(DIRECTIVE)].map((m) => ({
        kind: m[1] as string,
        arg: m[2] as string,
      }));
      for (const d of directives)
        if (d.kind === "hold") {
          const g = gate(d.arg);
          g.reached();
          // Deaf to the abort on purpose: the turn finishes, so only the fences can stop what it produced.
          await g.openP;
        }
      const reply = directives.filter((d) => d.kind === "reply").at(-1)?.arg ?? null;
      const last = req.messages.at(-1);
      const results = last?.content.filter((c) => c.type === "tool_result") ?? [];
      const content: ModelContent[] = [];
      if (results.length) {
        const lookup = results.find((r) => r.type === "tool_result" && r.content !== "Saved.");
        const text = lookup?.type === "tool_result" ? `Lookup: ${lookup.content}` : (reply ?? "Thanks!");
        content.push({ type: "text", text });
        yield { type: "turn", content, raw: null, stop: "end_turn", usage };
        return;
      }
      const use = (name: string, input: unknown) =>
        content.push({ type: "tool_use", id: `tu_${++seq}`, name, input });
      for (const d of directives) {
        if (d.kind === "lead") {
          const [field, value] = d.arg.split("=");
          use("save_lead_field", { field, value });
        } else if (d.kind === "handoff") {
          const [reason, summary] = d.arg.split(":");
          use("handoff_human", { reason, summary: summary || "Needs a person" });
        } else if (d.kind === "gap")
          use("handoff_human", { reason: "knowledge_gap", summary: "No answer", question: d.arg });
        else if (d.kind === "process")
          use("trigger_sector_process", { process: "intake", summary: d.arg, fields: { plan: "pro" } });
        else if (d.kind === "catalog") use("catalog_search", { query: d.arg });
        else if (d.kind === "calendar") {
          const [from, to] = d.arg.split(":");
          use("calendar_check", { from, to });
        } else if (d.kind === "call") use(d.arg, {});
      }
      if (reply || !content.length) content.unshift({ type: "text", text: reply ?? "Thanks!" });
      yield {
        type: "turn",
        content,
        raw: null,
        stop: content.some((c) => c.type === "tool_use") ? "tool_use" : "end_turn",
        usage,
      };
    },
  };
  return {
    provider,
    requests,
    port: {
      resolve: async () => ({ provider, model: opts.model ?? "claude-haiku-5-5", test: opts.test ?? false }),
    },
    held: (tag) => gate(tag).reachedP,
    release: (tag) => gate(tag).open(),
  };
}

/** A sector of the workspace, active and uncapped unless told otherwise. */
export async function seedDeskSector(
  server: RunningServer,
  workspaceId: string,
  opts: { name?: string; budgetPerMonthUsd?: number | null } = {},
): Promise<string> {
  const id = newId("sec");
  const name = opts.name ?? "Sales";
  await server.deps.db.insert(schema.sectors).values({
    id,
    workspaceId,
    name,
    slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${id.slice(-6).toLowerCase()}`,
    budgetPerMonthUsd: opts.budgetPerMonthUsd ?? null,
  });
  return id;
}
