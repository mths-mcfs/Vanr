// The writes to an agent's own state (its row, its memory and instructions, its environment, its grants, its standing
// rules, its accounts) in the server and the packages, found by what they write, not by the route they sit under:
// Drizzle's update/insert/delete on those tables (on one line or several) and raw SQL on them. Each one says how an
// archived agent is kept from it, so a new one (a helper, a route in any family) fails until it is placed here. It
// doesn't see a table renamed into another variable or passed to a helper as a parameter; none exists today.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "../src");
const REPO = join(import.meta.dir, "../../..");
const TABLES = [
  "agents",
  "memories",
  "memoryVersions",
  "instructionVersions",
  "agentEnvironments",
  "agentCommandPolicies",
  "agentGrants",
  "approvalRules",
  "connections",
];
/** The same tables by their SQL names, for a write in raw SQL. */
const SQL_TABLES = TABLES.map((t) => t.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`));
/** A Drizzle write, its arguments on one line or several. */
const WRITE = new RegExp(
  `\\.(update|insert|delete)\\(\\s*(?:schema\\.)?(${TABLES.join("|")})\\s*,?\\s*\\)`,
  "g",
);
/**
 * A write in raw SQL: `insert into | update | delete from` on one of the tables, named in the text (bare, quoted or
 * with a schema, as `public.agents`) or interpolated as Drizzle's table (`${agents}`, `${schema.agents}`), followed by
 * a space, `(`, `;` or the end of the template.
 */
const RAW = new RegExp(
  `\\b(insert\\s+into|update|delete\\s+from)\\s+(?:\\$\\{\\s*(?:schema\\.)?(${TABLES.join("|")})\\s*\\}|(?:"?\\w+"?\\.)?"?(${SQL_TABLES.join("|")})"?)(?=[\\s(;\`]|$)`,
  "gi",
);
/**
 * What a write sits in: a top-level function or const, a class method, and inside a `register*` function a route
 * (method and path) or a helper arrow next to the routes (`const setStatus = async (`).
 */
const TOP: { re: RegExp; name: (m: RegExpExecArray) => string }[] = [
  { re: /^(?:export )?(?:async )?function (\w+)/, name: (m) => m[1] ?? "" },
  { re: /^const (\w+) = /, name: (m) => m[1] ?? "" },
  { re: /^ {2}(?:private |public )?(?:async )?(\w+)\(.*\{$/, name: (m) => m[1] ?? "" },
];
const IN_REGISTER: { re: RegExp; name: (m: RegExpExecArray) => string }[] = [
  {
    re: /^\s*app\.(get|post|put|patch|delete)\(\s*`\$\{WORKSPACE\}([^`]*)`/,
    name: (m) => `${(m[1] ?? "").toUpperCase()} ${m[2]}`,
  },
  { re: /^ {2}const (\w+) = (?:async )?\(\s*$/, name: (m) => m[1] ?? "" },
];

/**
 * The writes in one file's text, as `where owner: op(table)`: Drizzle's `.update|insert|delete(table)` on those tables,
 * whatever the line breaks, and raw SQL on them (`RAW`). Comments are read like code: a write that only a comment
 * mentions gets flagged too, which fails safe, and nothing a lexer could misread (a regex, a string) hides a real one.
 * What it doesn't see: a table renamed into another variable, or passed to a helper as a parameter.
 */
function writesIn(text: string, where: string): string[] {
  const lines = text.split("\n");
  // The owner of each line, by the last function, const, method or route above it.
  const owners: string[] = [];
  let top = "(module)";
  let owner = top;
  for (const line of lines) {
    const ownerIn = (list: typeof TOP) => {
      for (const { re, name } of list) {
        const m = re.exec(line);
        if (m) return name(m);
      }
      return null;
    };
    const t = ownerIn(TOP);
    if (t) top = owner = t;
    else if (top.startsWith("register")) owner = ownerIn(IN_REGISTER) ?? owner;
    owners.push(owner);
  }
  const lineOf = (at: number) => text.slice(0, at).split("\n").length - 1;
  const found: string[] = [];
  for (const m of text.matchAll(WRITE))
    found.push(`${where} ${owners[lineOf(m.index ?? 0)]}: ${m[1]}(${m[2]})`);
  for (const m of text.matchAll(RAW)) {
    const table = m[2] ?? TABLES[SQL_TABLES.indexOf((m[3] ?? "").toLowerCase())] ?? m[3];
    const op = (m[1] ?? "").split(/\s/)[0]?.toLowerCase();
    found.push(`${where} ${owners[lineOf(m.index ?? 0)]}: sql ${op}(${table})`);
  }
  return found;
}

/** Every `.ts` under apps/server/src and packages/(name)/src but tests, and the writes in each. */
function writesInSource(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.endsWith(".d.ts"))
        files.push(path);
    }
  };
  walk(SRC);
  for (const pkg of readdirSync(join(REPO, "packages"))) {
    const src = join(REPO, "packages", pkg, "src");
    if (statSync(src, { throwIfNoEntry: false })?.isDirectory()) walk(src);
  }
  const found = new Set<string>();
  for (const file of files) {
    const where = file.startsWith(SRC) ? relative(SRC, file) : relative(REPO, file);
    for (const w of writesIn(readFileSync(file, "utf8"), where)) found.add(w);
  }
  return [...found].sort();
}

/**
 * `locked`: under the agent's row lock, refusing an archived agent (`lockActiveAgent`, or the archive itself).
 * `guarded`: under `/agents/:agentId`, which refuses an archived agent before the route runs (agent-guards).
 * `ends`: only takes away or stops, open on purpose. `creates`: a new agent. `books`: counters and bookkeeping.
 */
type How =
  | { locked: string }
  | { guarded: string }
  | { ends: string }
  | { creates: string }
  | { books: string };

const WRITES: Record<string, How> = {
  "agent-memory.ts changeMemory: update(memories)": { locked: "lockActiveAgent for an agent's store" },
  "agent-memory.ts createMemory: insert(memories)": { locked: "lockActiveAgent for an agent's store" },
  "agent-memory.ts insertVersion: insert(memoryVersions)": {
    locked: "only from createMemory and changeMemory",
  },
  "agent-memory.ts initialInstructions: insert(instructionVersions)": {
    creates: "the first version of a new agent",
  },
  "agent-memory.ts writeInstructions: insert(instructionVersions)": {
    locked: "agent row FOR UPDATE, archived refused",
  },
  "agent-memory.ts writeInstructions: update(agents)": { locked: "agent row FOR UPDATE, archived refused" },
  "agent-memory.ts memoryPrompt: update(memories)": { books: "use counters of the memories a run read" },
  "control.ts archiveAgent: update(agents)": { locked: "the archive itself, agent row FOR UPDATE" },
  "members.ts ensurePrincipal: insert(agents)": {
    creates: "a workspace's Principal Agent, under lockPrincipal",
  },
  "members.ts ensurePrincipal: insert(agentGrants)": { creates: "the new Principal Agent's built-in scopes" },
  "members.ts ensurePrincipal: update(agents)": {
    locked: "under lockPrincipal; only clears the flag of archived agents",
  },
  "memory-consolidation.ts applyConsolidation: update(memories)": { locked: "lockActiveAgent first" },
  "integrations/access.ts replaceGrants: delete(agentGrants)": {
    guarded: "PUT /agents/:agentId/scopes and creation",
  },
  "integrations/access.ts replaceGrants: insert(agentGrants)": {
    guarded: "PUT /agents/:agentId/scopes and creation",
  },
  "integrations/connectors.ts connectCustom: delete(connections)": {
    books: "a workspace connector's failed setup",
  },
  "integrations/connectors.ts connectCustom: insert(connections)": { books: "a workspace connector" },
  "integrations/connectors.ts connectWithKey: insert(connections)": {
    guarded: "an agent's account only from POST /agents/:agentId/identity/connections",
  },
  "integrations/connectors.ts disconnectAll: delete(agentGrants)": { ends: "disconnects" },
  "integrations/connectors.ts disconnectAll: update(connections)": { ends: "disconnects" },
  "integrations/connectors.ts finishOAuth: delete(connections)": { ends: "drops an unfinished account" },
  "integrations/connectors.ts finishOAuth: update(connections)": {
    locked: "an agent's account is refused when its owner is archived (connectors.ts)",
  },
  "integrations/connectors.ts liveSecret: update(connections)": { books: "a refreshed token" },
  "integrations/connectors.ts markNeedsReconnect: update(connections)": { ends: "marks a broken account" },
  "integrations/connectors.ts pendingConnection: insert(connections)": {
    guarded: "an agent's account only from POST /agents/:agentId/identity/connections",
  },
  "integrations/connectors.ts requestScope: update(connections)": { books: "a workspace connection's scope" },
  "integrations/connectors.ts saveCustomTools: update(connections)": {
    books: "a workspace connector's tools",
  },
  "integrations/connectors.ts saveDiscoveredTools: update(connections)": {
    books: "a workspace connector's tools",
  },
  "integrations/connectors.ts startCatalogOAuth: delete(connections)": {
    ends: "drops an unfinished account",
  },
  "routes/agents.ts DELETE /credentials/:credentialId: update(agents)": {
    ends: "takes a revoked credential away",
  },
  "routes/agents.ts PATCH /agents/:agentId: update(agents)": { guarded: "the archived-agent guard" },
  "routes/agents.ts POST /agents: insert(agentGrants)": { creates: "a new agent's grants" },
  "routes/agents.ts POST /agents: insert(agents)": { creates: "a new agent" },
  "routes/agents.ts PUT /agents/:agentId/runtime: update(agents)": { guarded: "the archived-agent guard" },
  "routes/assignments.ts PUT /agents/:agentId/assignment-command-approval: update(agents)": {
    guarded: "the archived-agent guard",
  },
  "routes/connectors.ts PUT /agents/:agentId/repositories: update(agents)": {
    guarded: "the archived-agent guard",
  },
  "routes/memories.ts POST /messages/:messageId/feedback: delete(memories)": {
    locked: "drops the lesson it just wrote through createMemory",
  },
  "routes/memories.ts POST /messages/:messageId/feedback: update(memories)": {
    locked: "the lesson it just wrote through createMemory",
  },
  "routes/runners.ts PUT /agents/:agentId/environment/approval: insert(agentCommandPolicies)": {
    guarded: "the archived-agent guard",
  },
  "routes/runners.ts PUT /agents/:agentId/environment/cloud: insert(agentEnvironments)": {
    guarded: "the archived-agent guard",
  },
  "routes/runners.ts DELETE /runners/:runnerId: update(agents)": { ends: "takes a removed runner away" },
  "routes/runners.ts POST /runners/:runnerId/move-agents: update(agents)": {
    guarded: "moves only active agents",
  },
  "routes/runners.ts setAgentRunner: insert(agentEnvironments)": {
    locked: "agent row lock, lending a runner or choosing the cloud refused",
  },
  "routes/runners.ts setAgentRunner: update(agentEnvironments)": { ends: "only turns the cloud flag off" },
  "routes/runners.ts setAgentRunner: update(agents)": { locked: "agent row lock, lending refused" },
  "routes/runners.ts setStatus: insert(agentEnvironments)": { locked: "starting reads the agent FOR SHARE" },
  "runners/agent-tools.ts setEnvironment: insert(agentEnvironments)": { locked: "lockActiveAgent to start" },
  "runners/agent-tools.ts touch: update(agentEnvironments)": {
    books: "last use, from a tool runTool let through",
  },
  "runners/cloud-tools.ts setEnvironment: insert(agentEnvironments)": { locked: "lockActiveAgent to start" },
  "runners/cloud.ts closeNow: update(agentEnvironments)": { ends: "pauses or deletes the cloud machine" },
  "runners/cloud.ts closeSession: update(agentEnvironments)": {
    books: "closes and charges a session's minutes",
  },
  "runners/cloud.ts endOp: update(agentEnvironments)": {
    books: "the machine's last use, at the end of an op runTool let through",
  },
  "runners/cloud.ts reconcileCloudNetwork: update(agentEnvironments)": {
    ends: "updates or invalidates cloudNetwork on an existing cloud sandbox without changing agent or environment status",
  },
  "runners/cloud.ts withCloud: update(agentEnvironments)": {
    books: "the machine and its session, from a tool runTool let through",
  },
  "runtime/runtime.ts notifyBudget: update(agents)": { books: "the month's budget notice" },
  "standing-rules.ts matchRule: update(approvalRules)": { books: "a rule's use counter" },
  "standing-rules.ts rememberRule: insert(approvalRules)": { locked: "inside the approval's agent lock" },
  "standing-rules.ts revokeRule: update(approvalRules)": { ends: "revokes" },
  "wiki-git.ts acquireSyncLock: update(connections)": {
    books: "workspace wiki Git sync lease (workspace-scoped, no agent)",
  },
  "wiki-git.ts deleteWikiGitConfig: delete(connections)": {
    ends: "removes workspace wiki Git sync config (workspace-scoped, no agent)",
  },
  "wiki-git.ts finalizeSyncRow: update(connections)": {
    books: "lease-fenced workspace wiki Git sync summary and manifest (workspace-scoped, no agent)",
  },
  "wiki-git.ts releaseSyncLock: update(connections)": {
    books: "clears workspace wiki Git sync lease (workspace-scoped, no agent)",
  },
  "wiki-git.ts writeStoredRow: insert(connections)": {
    books: "workspace wiki Git sync config and manifest (workspace-scoped, no agent)",
  },
};

describe("writes to an agent's own state", () => {
  test("each one, found by what it writes, says how an archived agent is kept from it", () => {
    const found = writesInSource();
    expect(found.filter((k) => !(k in WRITES))).toEqual([]);
    expect(Object.keys(WRITES).filter((k) => !found.includes(k))).toEqual([]);
  });

  // Each form the scan claims to catch, in a file of its own: dropping a form from `WRITE` or `RAW` fails its line.
  const forms: [string, string][] = [
    ["a call on one line", "await db.update(agents).set({ name });"],
    ["a call over several lines", "await db\n  .update(\n    agents,\n  )\n  .set({ name });"],
    ["the schema's table", "await tx.insert(schema.agents).values(row);"],
    ["raw SQL, the table interpolated", "await db.execute(sql`update $" + "{agents} set name = 'x'`);"],
    [
      "raw SQL, the schema's table interpolated",
      "await db.execute(sql`delete from $" + "{schema.agents} where id = 'x'`);",
    ],
    ["raw SQL, the table named", "await db.execute(sql`update agents set name = 'x'`);"],
    ["raw SQL, a schema prefix", "await db.execute(sql`update public.agents set name = 'x'`);"],
    ["raw SQL, a quoted table", "await db.execute(sql`update \"agents\" set name = 'x'`);"],
    ["raw SQL, a column list right after", "await db.execute(sql`insert into agents(id) values ('x')`);"],
    ["raw SQL, a semicolon right after", "await db.execute(sql`delete from agents;`);"],
    ["raw SQL, the end of the template right after", "await db.execute(sql`delete from agents`);"],
    [
      "after a regex literal holding a comment opener",
      "const pattern = /[/*]/;\nawait db.update(agents).set({ name });",
    ],
    [
      "after a regex literal holding a backtick",
      "const tick = /[`]/;\nawait db.update(agents).set({ name });",
    ],
    [
      "after a string holding a comment opener",
      'const marker = "/*";\nawait db.update(agents).set({ name });\n/* a comment */',
    ],
  ];
  for (const [form, code] of forms)
    test(`finds a write to the agents table: ${form}`, () => {
      const found = writesIn(`async function sample() {\n  ${code}\n}\n`, "sample.ts");
      expect(found.length).toBe(1);
      expect(found[0]).toMatch(/^sample\.ts sample: (sql )?(update|insert|delete)\(agents\)$/);
    });
});
