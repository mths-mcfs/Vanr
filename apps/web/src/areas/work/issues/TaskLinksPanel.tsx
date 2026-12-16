// ACL-safe task links panel: lists and manages Wiki pages, Bases, Base records and external
// http(s) URLs linked to a task. Reads render only what the server resolves for the current
// viewer, navigating Wiki pages by authorized slug and Base records by (databaseId, rowId).
import { useQuery } from "@tanstack/react-query";
import { queryKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { Issue, IssueLink, IssueLinkInput, IssueLinkKind } from "@vanr/contract";
import { Button, Callout, Group, GroupActions, Input, Row, Select, SelectItem } from "@vanr/ui";
import { BookOpen, Database, ExternalLink, Plus, Rows3, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useInvalidateOn } from "../../../realtime/react.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { safeHref } from "../RichText.tsx";
import { Part, useOutcome } from "./shared.tsx";

const LINK_KINDS: readonly IssueLinkKind[] = ["wiki_page", "base", "base_row", "url"];
const URL_MAX = 2000;
const LABEL_MAX = 200;

function LinkKindIcon({ kind }: { kind: IssueLinkKind }) {
  switch (kind) {
    case "wiki_page":
      return <BookOpen size={15} className="work-links__icon" aria-hidden="true" />;
    case "base":
      return <Database size={15} className="work-links__icon" aria-hidden="true" />;
    case "base_row":
      return <Rows3 size={15} className="work-links__icon" aria-hidden="true" />;
    case "url":
      return <ExternalLink size={15} className="work-links__icon" aria-hidden="true" />;
  }
}

function linkDisplayLabel(link: IssueLink, untitled: string): string {
  const label = link.label?.trim();
  if (label) return label;
  if (link.targetKind === "url" && link.url) return link.url;
  return untitled;
}

function LinkTitle({ workspaceId, link, label }: { workspaceId: string; link: IssueLink; label: string }) {
  switch (link.targetKind) {
    case "wiki_page": {
      const slug = link.targetMeta?.slug?.trim();
      if (!slug) return <span>{label}</span>;
      return (
        <AppLink className="work-issue__link" route="wikiPage" params={{ workspaceId, pageId: slug }}>
          {label}
        </AppLink>
      );
    }
    case "base": {
      if (!link.targetId) return <span>{label}</span>;
      return (
        <AppLink className="work-issue__link" route="base" params={{ workspaceId, baseId: link.targetId }}>
          {label}
        </AppLink>
      );
    }
    case "base_row": {
      const databaseId = link.targetMeta?.databaseId?.trim();
      if (!link.targetId || !databaseId) return <span>{label}</span>;
      return (
        <AppLink
          className="work-issue__link"
          route="baseRow"
          params={{ workspaceId, baseId: databaseId, rowId: link.targetId }}
        >
          {label}
        </AppLink>
      );
    }
    case "url": {
      const href = link.url ? safeHref(link.url) : undefined;
      if (href === undefined) return <span>{label}</span>;
      return (
        <a className="work-issue__link" href={href} target="_blank" rel="noopener noreferrer">
          {label}
        </a>
      );
    }
  }
}

export function TaskLinksPanel({
  workspaceId,
  issue,
  canEdit,
}: {
  workspaceId: string;
  issue: Issue;
  canEdit: boolean;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const client = useVanrClient();

  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<IssueLinkKind>("wiki_page");
  const [wikiSearch, setWikiSearch] = useState("");
  const [baseSearch, setBaseSearch] = useState("");
  const [selectedBaseId, setSelectedBaseId] = useState("");
  const [selectedTableId, setSelectedTableId] = useState("");
  const [rowSearch, setRowSearch] = useState("");
  const [urlValue, setUrlValue] = useState("");
  const [urlLabel, setUrlLabel] = useState("");
  const [urlError, setUrlError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);

  useEffect(() => {
    if (!canEdit) setAdding(false);
  }, [canEdit]);

  const linksQuery = useApiQuery("listIssueLinks", { workspaceId, issueId: issue.id });
  useInvalidateOn("issue.updated", {
    method: "listIssueLinks",
    args: { workspaceId, issueId: issue.id },
  });

  const invalidates = () => [{ method: "listIssueLinks" as const, args: { workspaceId, issueId: issue.id } }];

  const createLink = useApiMutation("createIssueLink", {
    invalidates,
    onSuccess: () => {
      setActionError(null);
      setUrlError(null);
      setUrlValue("");
      setUrlLabel("");
      setAdding(false);
      outcome.done(t("links.added"));
    },
    onError: (error) => {
      setActionError(error);
      outcome.failed(error);
    },
  });

  const deleteLink = useApiMutation("deleteIssueLink", {
    invalidates,
    onSuccess: () => {
      setActionError(null);
      outcome.done(t("links.removed"));
    },
    onError: (error) => {
      setActionError(error);
      outcome.failed(error);
    },
  });

  // Wiki search / list for wiki_page picker
  const trimmedWiki = wikiSearch.trim();
  const wikiListQuery = useApiQuery(
    "listWikiPages",
    { workspaceId },
    { enabled: canEdit && adding && kind === "wiki_page" && trimmedWiki === "" },
  );
  const wikiSearchQuery = useApiQuery(
    "getWikiSearch",
    { workspaceId, query: { q: trimmedWiki } },
    { enabled: canEdit && adding && kind === "wiki_page" && trimmedWiki !== "" },
  );
  const activeWikiQuery = trimmedWiki === "" ? wikiListQuery : wikiSearchQuery;
  const wikiPages = (activeWikiQuery.data ?? []).filter(
    (page): page is typeof page & { id: string } => typeof page.id === "string" && page.id !== "",
  );

  // Bases list for base and base_row pickers
  const basesQuery = useApiQuery(
    "listBases",
    { workspaceId },
    { enabled: canEdit && adding && (kind === "base" || kind === "base_row") },
  );
  const filteredBases = useMemo(() => {
    const needle = baseSearch.trim().toLowerCase();
    const list = basesQuery.data ?? [];
    if (needle === "") return list;
    return list.filter((base) => base.title.toLowerCase().includes(needle));
  }, [baseSearch, basesQuery.data]);

  // Selected base schema + row query for base_row picker
  const selectedBaseQuery = useApiQuery(
    "getBase",
    { workspaceId, baseId: selectedBaseId },
    { enabled: canEdit && adding && kind === "base_row" && selectedBaseId !== "" },
  );
  const availableTables = selectedBaseQuery.isError ? [] : (selectedBaseQuery.data?.tables ?? []);
  const selectedTable = useMemo(() => {
    if (selectedBaseQuery.isError) return undefined;
    const base = selectedBaseQuery.data;
    if (base === undefined || base.tables.length === 0) return undefined;
    if (selectedTableId !== "") {
      const picked = base.tables.find((table) => table.id === selectedTableId);
      if (picked !== undefined) return picked;
    }
    return base.tables.find((table) => table.id === base.tableId) ?? base.tables[0];
  }, [selectedBaseQuery.data, selectedBaseQuery.isError, selectedTableId]);

  const trimmedRowSearch = rowSearch.trim();
  const rowsQueryEnabled =
    canEdit &&
    adding &&
    kind === "base_row" &&
    selectedBaseId !== "" &&
    !selectedBaseQuery.isError &&
    selectedTable !== undefined;
  const rowsQuery = useQuery({
    queryKey: queryKey(client, "createBaseTableQuery", {
      workspaceId,
      baseId: selectedBaseId,
      tableId: selectedTable?.id ?? "",
      body: { ...(trimmedRowSearch !== "" && { search: trimmedRowSearch }), limit: 30 },
    }),
    enabled: rowsQueryEnabled,
    queryFn: ({ signal }) =>
      client.api.createBaseTableQuery(
        {
          workspaceId,
          baseId: selectedBaseId,
          tableId: selectedTable?.id ?? "",
          body: { ...(trimmedRowSearch !== "" && { search: trimmedRowSearch }), limit: 30 },
        },
        { signal },
      ),
  });

  const submitLink = (body: IssueLinkInput) => {
    if (!canEdit || createLink.isPending) return;
    setActionError(null);
    createLink.mutate({ workspaceId, issueId: issue.id, body });
  };

  const submitUrl = () => {
    if (!canEdit || createLink.isPending) return;
    const valid = safeHref(urlValue);
    if (valid === undefined) {
      setUrlError(t("links.urlInvalid"));
      return;
    }
    setUrlError(null);
    const label = urlLabel.trim();
    submitLink({
      targetKind: "url",
      url: urlValue.trim(),
      ...(label !== "" && { label }),
    });
  };

  const links = linksQuery.data ?? [];

  return (
    <Part label={t("links.title")}>
      {linksQuery.isPending ? (
        <PartLoading />
      ) : linksQuery.isError ? (
        <PartError
          title={t("links.failed")}
          error={linksQuery.error}
          onRetry={() => void linksQuery.refetch()}
        />
      ) : (
        <div className="work-links">
          {actionError !== null && (
            <Callout tone="danger" role="alert">
              {describe(actionError)}
            </Callout>
          )}
          <Group>
            {links.length === 0 ? (
              <Row kind="property" className="work-issue__quiet" title={t("links.empty")} />
            ) : (
              links.map((link) => {
                const label = linkDisplayLabel(link, t("links.untitledRow"));
                return (
                  <Row
                    key={link.id}
                    leading={<LinkKindIcon kind={link.targetKind} />}
                    title={<LinkTitle workspaceId={workspaceId} link={link} label={label} />}
                    detail={t(`links.kind.${link.targetKind}`)}
                    trailing={
                      canEdit ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<X size={14} />}
                          aria-label={t("links.remove", { label })}
                          loading={deleteLink.isPending && deleteLink.variables?.linkId === link.id}
                          onClick={() => {
                            setActionError(null);
                            deleteLink.mutate({ workspaceId, issueId: issue.id, linkId: link.id });
                          }}
                        />
                      ) : undefined
                    }
                  />
                );
              })
            )}

            {canEdit &&
              (adding ? (
                <div className="work-links__form">
                  <fieldset className="work-links__kinds" aria-label={t("links.kind")}>
                    {LINK_KINDS.map((option) => (
                      <Button
                        key={option}
                        size="sm"
                        variant={kind === option ? "secondary" : "quiet"}
                        aria-pressed={kind === option}
                        disabled={createLink.isPending}
                        onClick={() => {
                          setKind(option);
                          setUrlError(null);
                          setActionError(null);
                        }}
                      >
                        {t(`links.kind.${option}`)}
                      </Button>
                    ))}
                  </fieldset>

                  {kind === "wiki_page" && (
                    <>
                      <Input
                        size="sm"
                        aria-label={t("links.searchWiki")}
                        placeholder={t("links.searchWikiPlaceholder")}
                        value={wikiSearch}
                        disabled={createLink.isPending}
                        onChange={(event) => setWikiSearch(event.target.value)}
                      />
                      {activeWikiQuery.isPending ? (
                        <PartLoading />
                      ) : activeWikiQuery.isError ? (
                        <PartError
                          title={t("links.wikiFailed")}
                          error={activeWikiQuery.error}
                          onRetry={() => void activeWikiQuery.refetch()}
                        />
                      ) : wikiPages.length === 0 ? (
                        <p className="work-tags__quiet">{t("links.wikiEmpty")}</p>
                      ) : (
                        <ul className="work-links__results" aria-label={t("links.kind.wiki_page")}>
                          {wikiPages.map((page) => (
                            <li key={page.id}>
                              <button
                                type="button"
                                className="work-links__pick"
                                disabled={createLink.isPending}
                                onClick={() => submitLink({ targetKind: "wiki_page", targetId: page.id })}
                              >
                                <span>{page.title}</span>
                                {page.folder !== "" && (
                                  <span className="work-links__pick-meta">{page.folder}</span>
                                )}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )}

                  {kind === "base" && (
                    <>
                      <Input
                        size="sm"
                        aria-label={t("links.searchBase")}
                        placeholder={t("links.searchBasePlaceholder")}
                        value={baseSearch}
                        disabled={createLink.isPending}
                        onChange={(event) => setBaseSearch(event.target.value)}
                      />
                      {basesQuery.isPending ? (
                        <PartLoading />
                      ) : basesQuery.isError ? (
                        <PartError
                          title={t("links.baseFailed")}
                          error={basesQuery.error}
                          onRetry={() => void basesQuery.refetch()}
                        />
                      ) : filteredBases.length === 0 ? (
                        <p className="work-tags__quiet">{t("links.baseEmpty")}</p>
                      ) : (
                        <ul className="work-links__results" aria-label={t("links.kind.base")}>
                          {filteredBases.map((base) => (
                            <li key={base.id}>
                              <button
                                type="button"
                                className="work-links__pick"
                                disabled={createLink.isPending}
                                onClick={() => submitLink({ targetKind: "base", targetId: base.id })}
                              >
                                <span>{base.title}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )}

                  {kind === "base_row" && (
                    <>
                      {basesQuery.isPending ? (
                        <PartLoading />
                      ) : basesQuery.isError ? (
                        <PartError
                          title={t("links.baseFailed")}
                          error={basesQuery.error}
                          onRetry={() => void basesQuery.refetch()}
                        />
                      ) : (
                        <Select
                          size="sm"
                          aria-label={t("links.pickBase")}
                          placeholder={t("links.pickBasePlaceholder")}
                          value={selectedBaseId}
                          disabled={createLink.isPending}
                          onValueChange={(next) => {
                            setSelectedBaseId(next);
                            setSelectedTableId("");
                            setRowSearch("");
                          }}
                        >
                          {(basesQuery.data ?? []).map((base) => (
                            <SelectItem key={base.id} value={base.id}>
                              {base.title}
                            </SelectItem>
                          ))}
                        </Select>
                      )}
                      {selectedBaseId !== "" &&
                        (selectedBaseQuery.isPending ? (
                          <PartLoading />
                        ) : selectedBaseQuery.isError ? (
                          <PartError
                            title={t("links.rowFailed")}
                            error={selectedBaseQuery.error}
                            onRetry={() => void selectedBaseQuery.refetch()}
                          />
                        ) : availableTables.length === 0 || selectedTable === undefined ? (
                          <p className="work-tags__quiet">{t("links.noTables")}</p>
                        ) : (
                          <>
                            {availableTables.length > 1 && (
                              <Select
                                size="sm"
                                aria-label={t("links.pickTable")}
                                value={selectedTable.id}
                                disabled={createLink.isPending}
                                onValueChange={(next) => {
                                  setSelectedTableId(next);
                                  setRowSearch("");
                                }}
                              >
                                {availableTables.map((table) => (
                                  <SelectItem key={table.id} value={table.id}>
                                    {table.name}
                                  </SelectItem>
                                ))}
                              </Select>
                            )}
                            <Input
                              size="sm"
                              aria-label={t("links.searchRow")}
                              placeholder={t("links.searchRowPlaceholder")}
                              value={rowSearch}
                              disabled={createLink.isPending}
                              onChange={(event) => setRowSearch(event.target.value)}
                            />
                            {rowsQueryEnabled && rowsQuery.isLoading ? (
                              <PartLoading />
                            ) : rowsQuery.isError ? (
                              <PartError
                                title={t("links.rowFailed")}
                                error={rowsQuery.error}
                                onRetry={() => void rowsQuery.refetch()}
                              />
                            ) : (rowsQuery.data?.rows.length ?? 0) === 0 ? (
                              <p className="work-tags__quiet">{t("links.rowEmpty")}</p>
                            ) : (
                              <ul className="work-links__results" aria-label={t("links.kind.base_row")}>
                                {(rowsQuery.data?.rows ?? []).map((row) => {
                                  const rawTitle = row.props[selectedTable.titlePropId];
                                  const title =
                                    typeof rawTitle === "string" && rawTitle.trim() !== ""
                                      ? rawTitle.trim()
                                      : t("links.untitledRow");
                                  return (
                                    <li key={row.id}>
                                      <button
                                        type="button"
                                        className="work-links__pick"
                                        disabled={createLink.isPending}
                                        onClick={() => {
                                          submitLink({
                                            targetKind: "base_row",
                                            targetId: row.id,
                                            targetMeta: {
                                              databaseId: selectedBaseId,
                                              tableId: selectedTable.id,
                                            },
                                          });
                                        }}
                                      >
                                        <span>{title}</span>
                                      </button>
                                    </li>
                                  );
                                })}
                              </ul>
                            )}
                          </>
                        ))}
                    </>
                  )}

                  {kind === "url" && (
                    <form
                      className="work-links__url-fields"
                      noValidate
                      onSubmit={(event) => {
                        event.preventDefault();
                        submitUrl();
                      }}
                    >
                      <Input
                        size="sm"
                        type="url"
                        aria-label={t("links.urlLabel")}
                        placeholder={t("links.urlPlaceholder")}
                        value={urlValue}
                        maxLength={URL_MAX}
                        aria-invalid={urlError !== null || undefined}
                        disabled={createLink.isPending}
                        onChange={(event) => {
                          setUrlValue(event.target.value);
                          if (urlError !== null) setUrlError(null);
                        }}
                      />
                      <Input
                        size="sm"
                        aria-label={t("links.titleLabel")}
                        placeholder={t("links.titlePlaceholder")}
                        value={urlLabel}
                        maxLength={LABEL_MAX}
                        disabled={createLink.isPending}
                        onChange={(event) => setUrlLabel(event.target.value)}
                      />
                      {urlError !== null && (
                        <p className="work-error" role="alert">
                          {urlError}
                        </p>
                      )}
                      <div className="work-links__form-actions">
                        <Button
                          type="button"
                          size="sm"
                          variant="quiet"
                          disabled={createLink.isPending}
                          onClick={() => {
                            setAdding(false);
                            setUrlError(null);
                          }}
                        >
                          {common("action.cancel")}
                        </Button>
                        <Button
                          type="submit"
                          size="sm"
                          variant="primary"
                          disabled={urlValue.trim() === ""}
                          loading={createLink.isPending}
                        >
                          {t("form.add")}
                        </Button>
                      </div>
                    </form>
                  )}

                  {kind !== "url" && (
                    <div className="work-links__form-actions">
                      <Button
                        type="button"
                        size="sm"
                        variant="quiet"
                        disabled={createLink.isPending}
                        onClick={() => setAdding(false)}
                      >
                        {common("action.cancel")}
                      </Button>
                    </div>
                  )}
                </div>
              ) : (
                <GroupActions>
                  <Button
                    size="sm"
                    variant="quiet"
                    icon={<Plus size={14} />}
                    onClick={() => {
                      setActionError(null);
                      setUrlError(null);
                      setAdding(true);
                    }}
                  >
                    {t("links.add")}
                  </Button>
                </GroupActions>
              ))}
          </Group>
        </div>
      )}
    </Part>
  );
}
