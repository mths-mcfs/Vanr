// The MCP access section of the settings: a person makes a personal token for an outside agent (a coding
// assistant) to search and read the areas they grant, nothing more. The token shows once, inside the command
// to paste; after that only its last four characters. Each token is the person's own: nobody else lists or revokes it.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { prefixKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import {
  DEFAULT_MCP_SCOPES,
  MCP_SCOPES,
  type McpScope,
  type McpToken,
  type McpTokenCreated,
} from "@vanr/contract";
import { Button, Callout, Checkbox, Chip, EmptyState, Field, Input } from "@vanr/ui";
import { useEffect, useRef, useState } from "react";
import { useRouteParams } from "../../../app/navigation.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../shared.tsx";
import { Block, PartError, PartLoading, SECRET, useLatch } from "./shared.tsx";

const NAME_MAX = 80;
/** The name the server gives itself in `serverInfo`. */
const SERVER_NAME = "vanr";

const SCOPE_KEY: Record<McpScope, `mcpToken.scope.${McpScope}`> = {
  chat: "mcpToken.scope.chat",
  wiki: "mcpToken.scope.wiki",
  issues: "mcpToken.scope.issues",
  bases: "mcpToken.scope.bases",
  drive: "mcpToken.scope.drive",
  memories: "mcpToken.scope.memories",
  calendar: "mcpToken.scope.calendar",
};

type Banner = { kind: "created"; token: McpTokenCreated } | { kind: "mismatch"; token: McpToken };

type CreateResult = { matched: boolean; token: McpToken };

function sameScopes(a: readonly McpScope[], b: readonly McpScope[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((scope) => right.has(scope));
}

export function McpAccessSection() {
  const t = useMessages("control");
  const { locale } = useLocale();
  const outcome = useOutcome();
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const createLatch = useLatch();
  const revokeLatch = useLatch();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const { workspaceId } = useRouteParams("settings");
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<McpScope[]>(() => [...DEFAULT_MCP_SCOPES]);
  const [banner, setBanner] = useState<Banner | null>(null);
  const tokens = useApiQuery("listMcpTokens", { workspaceId });
  const reread = () => [{ method: "listMcpTokens" as const, args: { workspaceId } }];
  const create = useMutation({
    ...SECRET,
    mutationFn: async (args: {
      workspaceId: string;
      body: { name: string; scopes: McpScope[] };
    }): Promise<CreateResult> => {
      const created = await client.call("createMcpToken", args);
      const { token: _discarded, ...metadata } = created;
      const matched = sameScopes(created.scopes, args.body.scopes);
      if (mountedRef.current) {
        setBanner(matched ? { kind: "created", token: created } : { kind: "mismatch", token: metadata });
      }
      return { matched, token: metadata };
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "listMcpTokens", args: { workspaceId } }),
      });
    },
  });
  const revoke = useApiMutation("revokeMcpToken", { invalidates: reread });
  const date = (iso: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(iso));
  const command =
    banner?.kind === "created"
      ? `claude mcp add --transport http ${SERVER_NAME} ${window.location.origin}/api/mcp \\\n  --header "Authorization: Bearer ${banner.token.token}"`
      : "";

  const toggleScope = (scope: McpScope, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(scope);
      else next.delete(scope);
      return MCP_SCOPES.filter((each) => next.has(each));
    });
  };

  const onCreate = () => {
    const trimmed = name.trim();
    if (!trimmed || selected.length === 0) return;
    createLatch(() =>
      create.mutateAsync({ workspaceId, body: { name: trimmed, scopes: [...selected] } }).then(
        () => {
          if (mountedRef.current) {
            setName("");
            setSelected([...DEFAULT_MCP_SCOPES]);
          }
        },
        (error: unknown) => {
          if (mountedRef.current) outcome.failed(error);
        },
      ),
    );
  };

  const revokeToken = (tokenId: string) =>
    revokeLatch(() =>
      revoke.mutateAsync({ workspaceId, tokenId }).then(
        () => {
          if (mountedRef.current) {
            setBanner((cur) => (cur?.token.id === tokenId ? null : cur));
          }
        },
        (error: unknown) => {
          if (mountedRef.current) outcome.failed(error);
        },
      ),
    );

  return (
    <Block title={t("mcpToken.title")} lead={t("mcpToken.lead")}>
      <form
        className="mcp-access__form"
        onSubmit={(e) => {
          e.preventDefault();
          onCreate();
        }}
      >
        <div className="mcp-access__new">
          <Field label={t("mcpToken.name")}>
            <Input
              value={name}
              maxLength={NAME_MAX}
              placeholder={t("mcpToken.namePlaceholder")}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Button
            type="submit"
            variant="primary"
            loading={create.isPending}
            disabled={!name.trim() || selected.length === 0}
          >
            {t("mcpToken.create")}
          </Button>
        </div>
        <fieldset className="mcp-access__scopes-field">
          <legend className="mcp-access__scopes-legend">{t("mcpToken.scopes")}</legend>
          <p className="control-note">{t("mcpToken.scopesHint")}</p>
          <div className="mcp-access__scopes-grid">
            {MCP_SCOPES.map((scope) => (
              <Checkbox
                key={scope}
                label={t(SCOPE_KEY[scope])}
                checked={selected.includes(scope)}
                disabled={create.isPending}
                onCheckedChange={(checked) => toggleScope(scope, checked === true)}
              />
            ))}
          </div>
        </fieldset>
      </form>
      {banner?.kind === "created" && (
        <Callout tone="warning" title={t("mcpToken.copyNow")}>
          <pre className="mcp-access__command">{command}</pre>
          <div className="approval__actions">
            <Button variant="secondary" size="sm" onClick={() => setBanner(null)}>
              {t("mcpToken.done")}
            </Button>
          </div>
        </Callout>
      )}
      {banner?.kind === "mismatch" && (
        <Callout tone="danger" title={t("mcpToken.scopeMismatchTitle")}>
          <p>
            {t("mcpToken.scopeMismatchBody", {
              scopes: banner.token.scopes.map((scope) => t(SCOPE_KEY[scope])).join(", "),
            })}
          </p>
          <div className="approval__actions">
            <Button
              variant="danger"
              size="sm"
              loading={revoke.isPending && revoke.variables?.tokenId === banner.token.id}
              disabled={revoke.isPending}
              onClick={() => revokeToken(banner.token.id)}
            >
              {t("mcpToken.revoke")}
            </Button>
            <Button variant="secondary" size="sm" onClick={() => setBanner(null)}>
              {t("mcpToken.dismiss")}
            </Button>
          </div>
        </Callout>
      )}
      {tokens.isPending ? (
        <PartLoading />
      ) : tokens.isError ? (
        <PartError title={t("mcpToken.failed")} error={tokens.error} onRetry={() => void tokens.refetch()} />
      ) : tokens.data.length === 0 ? (
        <EmptyState title={t("mcpToken.empty")} />
      ) : (
        <ul className="mcp-access__list" aria-label={t("mcpToken.list")}>
          {tokens.data.map((token) => (
            <li key={token.id} className="mcp-access__row">
              <span className="mcp-access__who">
                <span>
                  <strong>{token.name}</strong> <code>…{token.hint}</code>
                </span>
                <span className="mcp-access__scopes">
                  {token.scopes.map((scope) => (
                    <Chip key={scope}>{t(SCOPE_KEY[scope])}</Chip>
                  ))}
                </span>
                <span className="control-note">
                  {t("mcpToken.expires", { date: date(token.expiresAt) })} ·{" "}
                  {token.lastUsedAt
                    ? t("mcpToken.used", { date: date(token.lastUsedAt) })
                    : t("mcpToken.never")}
                </span>
              </span>
              <Button
                variant="ghost"
                size="sm"
                loading={revoke.isPending && revoke.variables?.tokenId === token.id}
                disabled={revoke.isPending}
                aria-label={t("mcpToken.revokeOne", { name: token.name })}
                onClick={() => revokeToken(token.id)}
              >
                {t("mcpToken.revoke")}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Block>
  );
}
