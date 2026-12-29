import type { PluginCatalogEntry } from "@vanr/contract";

const WORKSPACE_PULSE_HTML = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Workspace Pulse</title>
  <style>
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --fg: #0f172a;
      --muted: #64748b;
      --border: #e2e8f0;
      --accent: #2563eb;
      --accent-fg: #ffffff;
      --radius: 10px;
      --font: system-ui, -apple-system, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      font-family: var(--font);
      background: var(--bg);
      color: var(--fg);
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 16px;
    }
    h1 { margin: 0; font-size: 18px; }
    .muted { color: var(--muted); font-size: 13px; }
    .metrics {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px;
    }
    .metric-label { font-size: 12px; color: var(--muted); }
    .metric-value { font-size: 24px; font-weight: 700; margin-top: 4px; }
    form {
      display: flex;
      gap: 8px;
      margin-bottom: 16px;
    }
    input {
      flex: 1;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      color: var(--fg);
      padding: 8px 12px;
      font-size: 14px;
    }
    button {
      border: 0;
      border-radius: var(--radius);
      background: var(--accent);
      color: var(--accent-fg);
      padding: 8px 14px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td {
      text-align: left;
      padding: 8px 6px;
      border-bottom: 1px solid var(--border);
    }
    th { color: var(--muted); font-weight: 600; }
    .status { min-height: 18px; margin-bottom: 10px; font-size: 12px; color: var(--muted); }
    .notes { margin: 8px 0 0; padding-left: 18px; font-size: 13px; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1>Workspace Pulse</h1>
      <div class="muted">Metricas ao vivo, eventos recentes e notas do plugin.</div>
    </div>
    <button id="refresh" type="button">Atualizar</button>
  </div>
  <div id="status" class="status"></div>
  <div id="metrics" class="metrics"></div>
  <form id="note-form">
    <input id="note-input" type="text" placeholder="Registrar marco ou nota operacional..." required />
    <button type="submit">Salvar nota</button>
  </form>
  <div class="card" style="margin-bottom:16px">
    <div class="metric-label" style="margin-bottom:8px">Eventos recentes</div>
    <table>
      <thead><tr><th>Evento</th><th>Data</th></tr></thead>
      <tbody id="events-body"><tr><td colspan="2" class="muted">Sem eventos ainda.</td></tr></tbody>
    </table>
  </div>
  <div class="card">
    <div class="metric-label">Notas salvas</div>
    <ul id="notes-list" class="notes"><li class="muted">Nenhuma nota registrada.</li></ul>
  </div>
  <script>
    (function () {
      const PROTOCOL = "vanr.plugin.bridge.v1";
      const pending = new Map();
      const queued = [];
      let bridgePort = null;
      let seq = 0;

      function applyTheme(vars) {
        if (!vars || typeof vars !== "object") return;
        const root = document.documentElement.style;
        for (const key of Object.keys(vars)) {
          if (key.startsWith("--") && typeof vars[key] === "string") {
            root.setProperty(key, vars[key]);
          }
        }
        if (vars["--background"]) root.setProperty("--bg", vars["--background"]);
        if (vars["--card"]) root.setProperty("--surface", vars["--card"]);
        if (vars["--foreground"]) root.setProperty("--fg", vars["--foreground"]);
        if (vars["--muted-foreground"]) root.setProperty("--muted", vars["--muted-foreground"]);
        if (vars["--primary"]) root.setProperty("--accent", vars["--primary"]);
        if (vars["--primary-foreground"]) root.setProperty("--accent-fg", vars["--primary-foreground"]);
      }

      function handleBridgeMessage(msg) {
        if (!msg || msg.protocol !== PROTOCOL) return;
        if (msg.type === "theme.sync") {
          applyTheme(msg.payload && msg.payload.vars ? msg.payload.vars : msg.payload);
          return;
        }
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(String(msg.error)));
        else entry.resolve(msg.result);
      }

      function flushQueue() {
        if (!bridgePort) return;
        while (queued.length > 0) {
          bridgePort.postMessage(queued.shift());
        }
      }

      function request(type, payload) {
        return new Promise((resolve, reject) => {
          const id = "req_" + (++seq);
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error("Tempo esgotado na ponte do plugin."));
          }, 10000);
          pending.set(id, { resolve, reject, timer });
          const message = { protocol: PROTOCOL, id, type, payload };
          if (bridgePort) bridgePort.postMessage(message);
          else queued.push(message);
        });
      }

      window.addEventListener("message", (event) => {
        if (event.source !== window.parent) return;
        const msg = event.data;
        if (!msg || msg.protocol !== PROTOCOL) return;
        if (msg.type === "bridge.init" && !bridgePort && event.ports && event.ports[0]) {
          bridgePort = event.ports[0];
          bridgePort.onmessage = (portEvent) => handleBridgeMessage(portEvent.data);
          bridgePort.start();
          if (msg.payload && msg.payload.vars) applyTheme(msg.payload.vars);
          flushQueue();
        }
      });

      function setStatus(text) {
        document.getElementById("status").textContent = text;
      }

      function renderMetrics(items) {
        const box = document.getElementById("metrics");
        box.textContent = "";
        for (const item of items) {
          const card = document.createElement("div");
          card.className = "card";
          const label = document.createElement("div");
          label.className = "metric-label";
          label.textContent = item.label;
          const value = document.createElement("div");
          value.className = "metric-value";
          value.textContent = String(item.value);
          card.appendChild(label);
          card.appendChild(value);
          box.appendChild(card);
        }
      }

      function renderEvents(rows) {
        const tbody = document.getElementById("events-body");
        tbody.textContent = "";
        if (!rows.length) {
          const tr = document.createElement("tr");
          const td = document.createElement("td");
          td.colSpan = 2;
          td.className = "muted";
          td.textContent = "Sem eventos ainda.";
          tr.appendChild(td);
          tbody.appendChild(tr);
          return;
        }
        for (const row of rows) {
          const tr = document.createElement("tr");
          const c1 = document.createElement("td");
          c1.textContent = String(row.type || row[0] || "");
          const c2 = document.createElement("td");
          c2.textContent = String(row.at || row[1] || "");
          tr.appendChild(c1);
          tr.appendChild(c2);
          tbody.appendChild(tr);
        }
      }

      function renderNotes(notes) {
        const list = document.getElementById("notes-list");
        list.textContent = "";
        if (!notes.length) {
          const li = document.createElement("li");
          li.className = "muted";
          li.textContent = "Nenhuma nota registrada.";
          list.appendChild(li);
          return;
        }
        for (const note of notes) {
          const li = document.createElement("li");
          li.textContent = typeof note === "string" ? note : String(note.text || "") + (note.at ? " (" + note.at + ")" : "");
          list.appendChild(li);
        }
      }

      async function load() {
        setStatus("Carregando...");
        try {
          const [summary, kvResult] = await Promise.all([
            request("tool.invoke", { tool: "pulse_summary", args: { limit: 10 } }),
            request("kv.list", {}),
          ]);
          const card = summary && summary.card ? summary.card : null;
          const entries = Array.isArray(kvResult) ? kvResult : (kvResult && Array.isArray(kvResult.entries) ? kvResult.entries : []);
          const byKey = new Map(entries.map((entry) => [entry.key, entry.value]));
          const counters = byKey.get("counters") || {};
          const recent = Array.isArray(byKey.get("recent_events")) ? byKey.get("recent_events") : [];
          const notes = Array.isArray(byKey.get("notes")) ? byKey.get("notes") : [];

          if (card && Array.isArray(card.metrics)) {
            renderMetrics(card.metrics);
          } else {
            renderMetrics([
              { label: "Total", value: counters.total || 0 },
              { label: "Issues", value: counters.issue || 0 },
              { label: "Bases", value: counters.base || 0 },
            ]);
          }
          renderEvents(card && card.table && Array.isArray(card.table.rows) ? card.table.rows : recent);
          renderNotes(notes);
          setStatus("Atualizado.");
        } catch (err) {
          setStatus(err instanceof Error ? err.message : String(err));
        }
      }

      document.getElementById("refresh").addEventListener("click", load);
      document.getElementById("note-form").addEventListener("submit", async (event) => {
        event.preventDefault();
        const input = document.getElementById("note-input");
        const text = input.value.trim();
        if (!text) return;
        setStatus("Salvando nota...");
        try {
          await request("tool.invoke", { tool: "pulse_record_note", args: { text } });
          input.value = "";
          await load();
        } catch (err) {
          setStatus(err instanceof Error ? err.message : String(err));
        }
      });

      load();
    })();
  </script>
</body>
</html>`;

const PULSE_SUMMARY_CODE = `
const counters = (await kv.get("counters")) || { total: 0, issue: 0, base: 0 };
const recent = (await kv.get("recent_events")) || [];
const notes = (await kv.get("notes")) || [];
const entries = (await kv.list()) || [];
const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(20, Math.floor(args.limit)) : 10;
const rows = recent.slice(-limit).reverse().map((item) => [String(item.type || "event"), String(item.at || "")]);
const lastNote = notes.length > 0 ? String(notes[notes.length - 1].text || "") : "Nenhuma nota registrada.";
return {
  $schema: "vanr.card.v1",
  title: "Workspace Pulse",
  subtitle: entries.length + " chaves salvas no KV do plugin",
  tone: counters.total > 0 ? "success" : "info",
  metrics: [
    { label: "Eventos", value: String(counters.total || 0), tone: "info" },
    { label: "Issues", value: String(counters.issue || 0) },
    { label: "Bases", value: String(counters.base || 0) },
    { label: "Notas", value: String(notes.length) },
  ],
  table: {
    columns: ["Evento", "Quando"],
    rows,
  },
  callout: "Ultima nota: " + lastNote,
};
`.trim();

const PULSE_RECORD_NOTE_CODE = `
const text = typeof args.text === "string" ? args.text.trim() : "";
if (!text) {
  return { ok: false, error: "text is required" };
}
const note = { text: text.slice(0, 280), at: new Date().toISOString() };
await kv.append("notes", note, 20);
return { ok: true, note };
`.trim();

const PULSE_HOOK_CODE = `
const eventType = String(event && event.type ? event.type : "unknown");
const family = eventType.split(".")[0] || "other";
const deltas = { total: 1 };
if (family === "issue" || family === "base") {
  deltas[family] = 1;
}
await kv.increment("counters", deltas);
await kv.append("recent_events", { type: eventType, at: new Date().toISOString() }, 10);
return { ok: true };
`.trim();

const TELEGRAM_INBOUND_CODE = `
const msg = payload && payload.message ? payload.message : null;
if (!msg || !msg.chat || typeof msg.text !== "string") {
  return null;
}
const chatId = String(msg.chat.id);
const from = msg.from || {};
const contactName = [from.first_name, from.last_name].filter(Boolean).join(" ").trim() || from.username || null;
return {
  externalKey: "tg:" + chatId,
  externalMessageId: msg.message_id !== undefined ? chatId + ":" + String(msg.message_id) : null,
  contactHandle: from.username ? "@" + String(from.username) : chatId,
  contactName,
  text: msg.text,
  isGroup: msg.chat.type === "group" || msg.chat.type === "supergroup",
};
`.trim();

const TELEGRAM_OUTBOUND_CODE = `
const baseUrl = String(config && config.baseUrl ? config.baseUrl : "https://api.telegram.org").replace(/\\/+$/, "");
const token = String(secrets && secrets.apiToken ? secrets.apiToken : "");
const target = String(payload && payload.target ? payload.target : "").replace(/^tg:/, "");
return {
  url: baseUrl + "/bot" + token + "/sendMessage",
  method: "POST",
  headers: { "content-type": "application/json" },
  body: {
    chat_id: target,
    text: String(payload && payload.text ? payload.text : ""),
  },
};
`.trim();

const RAW_PLUGIN_CATALOG: PluginCatalogEntry[] = [
  {
    slug: "workspace-pulse",
    name: "Workspace Pulse",
    version: "1.0.0",
    description: "Painel local com metricas em tempo real, registro de notas e hooks de atividade.",
    category: "Observabilidade",
    tiers: [1, 2, 3],
    accentColor: "#2563eb",
    manifest: {
      manifestVersion: 1,
      slug: "workspace-pulse",
      name: "Workspace Pulse",
      version: "1.0.0",
      description: "Painel local com metricas em tempo real, registro de notas e hooks de atividade.",
      author: "Vanr",
      icon: "activity",
      accentColor: "#2563eb",
      permissions: ["kv:read", "kv:write", "events:subscribe", "issues:read", "bases:read"],
      skills: [
        {
          name: "workspace-pulse-guide",
          description: "Explica quando consultar o resumo de atividade e registrar notas no Workspace Pulse.",
          body: [
            "Use a ferramenta `pulse_summary` sempre que alguem pedir um panorama recente de atividade em issues e bases.",
            "Use a ferramenta `pulse_record_note` para registrar marcos operacionais, decisoes rapidas ou observacoes de turno.",
          ].join("\n\n"),
        },
      ],
      tools: [
        {
          name: "pulse_summary",
          description: "Retorna um card declarativo com contadores e eventos recentes armazenados no KV.",
          access: "read",
          inputSchema: {
            type: "object",
            properties: {
              limit: { type: "number", minimum: 1, maximum: 20 },
            },
            additionalProperties: false,
          },
          code: PULSE_SUMMARY_CODE,
          timeoutMs: 3000,
        },
        {
          name: "pulse_record_note",
          description: "Grava uma nota operacional no KV do plugin e retorna o total salvo.",
          access: "write",
          inputSchema: {
            type: "object",
            properties: {
              text: { type: "string", minLength: 1, maxLength: 280 },
            },
            required: ["text"],
            additionalProperties: false,
          },
          code: PULSE_RECORD_NOTE_CODE,
          timeoutMs: 3000,
        },
      ],
      hooks: [
        {
          name: "track_activity",
          events: ["issue.*", "base.*"],
          code: PULSE_HOOK_CODE,
          timeoutMs: 3000,
        },
      ],
      ui: {
        title: "Workspace Pulse",
        description: "Painel ao vivo de metricas e notas do plugin rodando em iframe isolado.",
        slot: "app",
        allowTools: ["pulse_summary", "pulse_record_note"],
        allowKv: true,
        html: WORKSPACE_PULSE_HTML,
      },
    },
  },
  {
    slug: "crm-sync-pack",
    name: "CRM Sync Pack",
    version: "1.0.0",
    description: "Pacote declarativo com conector MCP, playbook de qualificacao, processo e webhook.",
    category: "Integracoes",
    tiers: [1],
    accentColor: "#0f766e",
    manifest: {
      manifestVersion: 1,
      slug: "crm-sync-pack",
      name: "CRM Sync Pack",
      version: "1.0.0",
      description: "Pacote declarativo com conector MCP, playbook de qualificacao, processo e webhook.",
      author: "Vanr",
      icon: "users",
      accentColor: "#0f766e",
      permissions: ["events:subscribe", "issues:read"],
      connectors: [
        {
          id: "crm_mcp",
          label: "CRM MCP",
          description: "Conector MCP remoto para consulta e atualizacao controlada de leads.",
          serverUrl: "https://mcp.crm.example.com/mcp",
          auth: "api_key",
          defaultToolAccess: "approval",
        },
      ],
      skills: [
        {
          name: "crm-sync-playbook",
          description: "Guia operacional para qualificar leads antes de sincronizar com o CRM.",
          body: [
            "Valide empresa, contato e origem antes de propor sincronizacao externa.",
            "Sempre peca aprovacao humana antes de atualizar oportunidades existentes no CRM.",
          ].join("\n\n"),
        },
      ],
      processTemplates: [
        {
          name: "Qualificacao de Lead",
          description: "Calcula pontuacao deterministica e aguarda aprovacao antes do envio ao CRM.",
          spec: {
            version: 1,
            name: "Qualificacao de Lead",
            description: "Pontua leads recebidos em issues e solicita aprovacao para sincronizar.",
            triggers: [{ kind: "event", event: "issue.created" }],
            entry: "score_lead",
            steps: [
              {
                id: "score_lead",
                title: "Calcular pontuacao do lead",
                kind: "deterministic_code",
                config: {
                  source:
                    "const score = input && input.priority === 'urgent' ? 90 : 60; return { score, tier: score >= 80 ? 'hot' : 'warm' };",
                },
              },
              {
                id: "review_lead",
                title: "Aprovar sincronizacao com o CRM",
                kind: "wait_decision",
                context: { steps: ["score_lead"] },
                config: {
                  question: "Sincronizar este lead qualificado com o CRM?",
                  timeoutMs: 86_400_000,
                },
              },
            ],
            edges: [{ from: "score_lead", to: "review_lead" }],
          },
        },
      ],
      webhooks: [
        {
          name: "crm_events",
          url: "https://hooks.crm.example.com/vanr",
          events: ["issue.created"],
        },
      ],
    },
  },
  {
    slug: "telegram-desk-bridge",
    name: "Telegram Desk Bridge",
    version: "1.0.0",
    description: "Adaptador de atendimento para receber e enviar mensagens via Telegram Bot API.",
    category: "Atendimento",
    tiers: [2],
    accentColor: "#0284c7",
    manifest: {
      manifestVersion: 1,
      slug: "telegram-desk-bridge",
      name: "Telegram Desk Bridge",
      version: "1.0.0",
      description: "Adaptador de atendimento para receber e enviar mensagens via Telegram Bot API.",
      author: "Vanr",
      icon: "send",
      accentColor: "#0284c7",
      permissions: ["desk:bridge", "kv:read", "kv:write"],
      deskAdapter: {
        platformLabel: "Telegram",
        inboundCode: TELEGRAM_INBOUND_CODE,
        outboundCode: TELEGRAM_OUTBOUND_CODE,
        timeoutMs: 3000,
      },
    },
  },
];

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value as Record<string, unknown>)) {
      deepFreeze(entry);
    }
  }
  return value;
}

export const PLUGIN_CATALOG: readonly PluginCatalogEntry[] = deepFreeze(RAW_PLUGIN_CATALOG);

export function pluginCatalogEntry(slug: string): PluginCatalogEntry | null {
  const entry = PLUGIN_CATALOG.find((item) => item.slug === slug);
  return entry ? structuredClone(entry) : null;
}
