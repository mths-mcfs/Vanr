import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { seedDeskSector } from "../../test/desk-kit";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { seedWorkspace } from "../../test/seed";
import type { RunningServer } from "../server";
import { DeskRiskSession } from "./effects";
import {
  classifyFaqSearchDoc,
  type FaqSearchDoc,
  faqSearchSourceOf,
  searchDeskFaq,
  searchFaqDocuments,
} from "./faq-search";

const { knowledgePages, pageRevisions } = schema;

let server: RunningServer;

beforeAll(async () => {
  server = await startTestServer({
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  await server.stop();
}, SERVER_TEST_MS);

const baseDoc = (over: Partial<FaqSearchDoc>): FaqSearchDoc => ({
  id: newId("kpg"),
  slug: "doc",
  title: "Documento",
  body: "Conteúdo padrão.",
  docKind: "faq_external",
  sectorId: null,
  official: true,
  restrictedAccess: false,
  policySpec: null,
  ...over,
});

describe("faq_search lexical ranking and E5 safety boundary", () => {
  test("returns exact match on normalized title, lexical BM25 matches, truncated, and not_found", () => {
    const docs: FaqSearchDoc[] = [
      baseDoc({
        id: "p_hours",
        slug: "horario",
        title: "Horário de Atendimento",
        body: "Atendemos de segunda a sexta, das 08h às 18h.",
      }),
      baseDoc({
        id: "p_visit",
        slug: "visita",
        title: "Agendamento de Visita",
        body: "Para agendar visita ao imóvel informe seu melhor dia e horário.",
        docKind: "policy",
        policySpec: { publishable: true },
      }),
      baseDoc({
        id: "p_cancel",
        slug: "cancelamento",
        title: "Política de Cancelamento",
        body: "Cancelamento gratuito de visita com até 24 horas de antecedência.",
        docKind: "policy",
        policySpec: { publishable: true },
      }),
      baseDoc({
        id: "p_docs",
        slug: "documentos",
        title: "Documentos para Locação",
        body: "RG, CPF e comprovante de renda para visita e análise.",
      }),
    ];

    const exact = searchFaqDocuments(docs, { query: "horario // de atendimento", limit: 5 });
    expect(exact.status).toBe("exact");
    expect(exact.totalMatches).toBe(1);
    expect(exact.items[0]?.id).toBe("p_hours");

    const matches = searchFaqDocuments(docs, { query: "visita cancelamento", limit: 5 });
    expect(matches.status).toBe("matches");
    expect(matches.items[0]?.id).toBe("p_cancel");
    expect(matches.items.every((i) => i.docKind === "faq_external" || i.docKind === "policy")).toBe(true);

    const truncated = searchFaqDocuments(docs, { query: "visita", limit: 1 });
    expect(truncated.status).toBe("truncated");
    expect(truncated.totalMatches).toBe(3);
    expect(truncated.items).toHaveLength(1);

    const missing = searchFaqDocuments(docs, { query: "submarino nuclear", limit: 5 });
    expect(missing).toEqual({ status: "not_found", items: [], totalMatches: 0 });

    const longBody = `${"Item --- /// *** aprovado; ".repeat(22)}A regra final de reembolso integral vale por 7 dias úteis.`;
    expect(longBody.length).toBeGreaterThan(320);
    const longRes = searchFaqDocuments(
      [baseDoc({ id: "p_long", slug: "long", title: "Termos Gerais", body: longBody })],
      { query: "reembolso integral", limit: 5 },
    );
    expect(longRes.status).toBe("matches");
    expect(longRes.items[0]?.snippet).toContain("reembolso integral");
  });

  test("never returns non-publishable policy, draft, internal, or restricted docs and never raises flag B", () => {
    const allowedFaq = baseDoc({
      id: "faq_ok",
      slug: "ok-faq",
      title: "Garantia Locatícia",
      body: "Aceitamos fiador, caução e seguro fiança.",
      docKind: "faq_external",
      official: true,
      restrictedAccess: false,
    });
    const allowedPolicy = baseDoc({
      id: "pol_ok",
      slug: "ok-pol",
      title: "Regras de Visita",
      body: "Seguro fiança pode ser enviado após visita.",
      docKind: "policy",
      official: true,
      restrictedAccess: false,
      policySpec: { publishable: true },
    });
    const forbidden: FaqSearchDoc[] = [
      baseDoc({
        id: "pol_priv",
        slug: "priv-pol",
        title: "Comissão Interna Seguro Fiança",
        body: "SEGREDO_COMISSAO_123 seguro fiança",
        docKind: "policy",
        official: true,
        restrictedAccess: false,
        policySpec: { publishable: false },
      }),
      baseDoc({
        id: "pol_missing_flag",
        slug: "no-flag-pol",
        title: "Política sem flag",
        body: "SEGREDO_NO_FLAG seguro fiança",
        docKind: "policy",
        official: true,
        restrictedAccess: false,
        policySpec: {},
      }),
      baseDoc({
        id: "faq_draft",
        slug: "draft-faq",
        title: "Rascunho Seguro Fiança",
        body: "SEGREDO_DRAFT seguro fiança",
        docKind: "faq_external",
        official: false,
        restrictedAccess: false,
      }),
      baseDoc({
        id: "faq_restricted",
        slug: "restricted-faq",
        title: "Restrito Seguro Fiança",
        body: "SEGREDO_RESTRICTED seguro fiança",
        docKind: "faq_external",
        official: true,
        restrictedAccess: true,
      }),
      baseDoc({
        id: "internal_doc",
        slug: "internal-guide",
        title: "Guia Interno Seguro Fiança",
        body: "SEGREDO_INTERNAL seguro fiança",
        docKind: "guide",
        official: true,
        restrictedAccess: false,
      }),
    ];

    const res = searchFaqDocuments([allowedFaq, allowedPolicy, ...forbidden], {
      query: "seguro fiança",
      limit: 10,
    });
    expect(res.items.map((i) => i.id).sort()).toEqual(["faq_ok", "pol_ok"]);
    expect(JSON.stringify(res)).not.toContain("SEGREDO_");

    const risk = new DeskRiskSession({ origin: "customer", conversationId: "ecv_1" });
    for (const doc of [allowedFaq, allowedPolicy]) {
      const cls = classifyFaqSearchDoc(doc);
      expect(cls.classification).toBe("published");
      expect(cls.raisesFlagB).toBe(false);
      risk.recordSource(faqSearchSourceOf(doc));
    }
    expect(risk.hasFlag("B")).toBe(false);
  });

  test("queries DB strictly over active official revisions, excludes private/unapproved docs, and returns unavailable for unknown sector", async () => {
    const admin = await signedIn(server, "Ana", `faq-search-${Date.now()}@desk.test`);
    const { workspaceId } = await seedWorkspace(server, admin, "FaqSearchWS");
    const sectorA = await seedDeskSector(server, workspaceId, { name: "Vendas" });
    const sectorB = await seedDeskSector(server, workspaceId, { name: "Jurídico" });
    const author = { type: "person" as const, id: admin.user.id };
    const now = new Date();

    const insertPage = async (opts: {
      id: string;
      slug: string;
      title: string;
      body: string;
      docKind: "faq_external" | "policy" | "doc";
      docStatus: "draft" | "official";
      officialVersion?: number | null;
      version?: number;
      sectorId: string | null;
      access?: { users: string[]; visibility?: "private" } | null;
      policySpec?: Record<string, unknown> | null;
    }) => {
      const version = opts.version ?? 1;
      const officialVersion =
        opts.officialVersion !== undefined
          ? opts.officialVersion
          : opts.docStatus === "official"
            ? version
            : null;
      await server.deps.db.insert(knowledgePages).values({
        id: opts.id,
        workspaceId,
        slug: opts.slug,
        title: opts.title,
        body: opts.body,
        docKind: opts.docKind,
        docStatus: opts.docStatus,
        officialVersion,
        version,
        sectorId: opts.sectorId,
        access: opts.access as typeof knowledgePages.$inferInsert.access,
        policySpec: opts.policySpec as typeof knowledgePages.$inferInsert.policySpec,
        updatedBy: author,
        createdAt: now,
        updatedAt: now,
      });
    };

    const pinnedId = newId("kpg");
    await insertPage({
      id: pinnedId,
      slug: "pinned-faq",
      title: "Caução Atualizada Rascunho",
      body: "RASCUNHO_NAO_APROVADO caução especial 99 meses",
      docKind: "faq_external",
      docStatus: "draft",
      version: 2,
      officialVersion: 1,
      sectorId: sectorA,
    });
    await server.deps.db.insert(pageRevisions).values({
      pageId: pinnedId,
      version: 1,
      title: "Caução Oficial",
      body: "Exigimos caução de 3 meses para locação.",
      docKind: "faq_external",
      sectorId: sectorA,
      policySpec: null,
      author,
      createdAt: now,
    });

    await insertPage({
      id: "pol_pub_global",
      slug: "pol-pub",
      title: "Política de Reserva",
      body: "Reserva de caução válida por 48 horas.",
      docKind: "policy",
      docStatus: "official",
      sectorId: null,
      policySpec: { publishable: true },
    });
    await insertPage({
      id: "pol_priv_sec",
      slug: "pol-priv",
      title: "Política Privada Caução",
      body: "SEGREDO_POL_PRIV caução",
      docKind: "policy",
      docStatus: "official",
      sectorId: sectorA,
      policySpec: { publishable: false },
    });
    await insertPage({
      id: "faq_restricted_db",
      slug: "faq-rest",
      title: "FAQ Restrito Caução",
      body: "SEGREDO_ACCESS caução",
      docKind: "faq_external",
      docStatus: "official",
      sectorId: sectorA,
      access: { visibility: "private", users: [admin.user.id] },
    });
    await insertPage({
      id: "faq_other_sector",
      slug: "faq-sec-b",
      title: "FAQ Jurídico Caução",
      body: "SEGREDO_SECTOR_B caução",
      docKind: "faq_external",
      docStatus: "official",
      sectorId: sectorB,
    });
    await insertPage({
      id: "faq_draft_only",
      slug: "faq-draft-only",
      title: "FAQ Rascunho Caução",
      body: "SEGREDO_DRAFT_ONLY caução",
      docKind: "faq_external",
      docStatus: "draft",
      sectorId: sectorA,
    });

    const result = await searchDeskFaq(
      server.deps,
      { workspaceId, sectorId: sectorA },
      { query: "caução", limit: 10 },
      new AbortController().signal,
    );
    expect(result.status).toBe("matches");
    expect(result.items.map((i) => i.id).sort()).toEqual([pinnedId, "pol_pub_global"].sort());
    const pinned = result.items.find((i) => i.id === pinnedId);
    expect(pinned?.title).toBe("Caução Oficial");
    expect(pinned?.snippet).toContain("3 meses");
    expect(JSON.stringify(result)).not.toContain("RASCUNHO_NAO_APROVADO");
    expect(JSON.stringify(result)).not.toContain("SEGREDO_");

    const missingSector = await searchDeskFaq(
      server.deps,
      { workspaceId, sectorId: "sec_does_not_exist" },
      { query: "caução", limit: 5 },
      new AbortController().signal,
    );
    expect(missingSector).toEqual({ status: "unavailable", items: [], reason: "sector_not_found" });
  });
});
