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
import { Button, Field, Group, GroupActions, IdentityRow, Input, Row, SwitchRow } from "@vanr/ui";
import { KeyRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useRouteParams } from "../../../app/navigation.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../shared.tsx";
import { MarkTile, PartError, PartLoading, SECRET, useLatch } from "./shared.tsx";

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
    <>
      <form
        aria-label={t("mcpToken.title")}
        onSubmit={(e) => {
          e.preventDefault();
          onCreate();
        }}
      >
        <Group>
          <IdentityRow
            tile={<MarkTile icon={KeyRound} />}
            name={t("mcpToken.title")}
            nameAs="h3"
            description={t("mcpToken.lead")}
          />
          <div className="conn-field">
            <Field label={t("mcpToken.name")}>
              <Input
                value={name}
                maxLength={NAME_MAX}
                placeholder={t("mcpToken.namePlaceholder")}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
          </div>
        </Group>
        <Group label={t("mcpToken.scopes")}>
          {MCP_SCOPES.map((scope) => (
            <SwitchRow
              key={scope}
              title={t(SCOPE_KEY[scope])}
              checked={selected.includes(scope)}
              disabled={create.isPending}
              onCheckedChange={(checked) => toggleScope(scope, checked)}
            />
          ))}
          <GroupActions>
            <Button
              type="submit"
              variant="primary"
              loading={create.isPending}
              disabled={!name.trim() || selected.length === 0}
            >
              {t("mcpToken.create")}
            </Button>
          </GroupActions>
        </Group>
      </form>
      {banner?.kind === "created" && (
        <Group label={t("mcpToken.copyNow")}>
          <pre className="conn-command">{command}</pre>
          <GroupActions>
            <Button variant="quiet" onClick={() => setBanner(null)}>
              {t("mcpToken.done")}
            </Button>
          </GroupActions>
        </Group>
      )}
      {banner?.kind === "mismatch" && (
        <Group label={t("mcpToken.scopeMismatchTitle")}>
          <p className="conn-text" role="alert">
            {t("mcpToken.scopeMismatchBody", {
              scopes: banner.token.scopes.map((scope) => t(SCOPE_KEY[scope])).join(", "),
            })}
          </p>
          <GroupActions>
            <Button variant="quiet" onClick={() => setBanner(null)}>
              {t("mcpToken.dismiss")}
            </Button>
            <Button
              variant="danger"
              loading={revoke.isPending && revoke.variables?.tokenId === banner.token.id}
              disabled={revoke.isPending}
              onClick={() => revokeToken(banner.token.id)}
            >
              {t("mcpToken.revoke")}
            </Button>
          </GroupActions>
        </Group>
      )}
      {tokens.isPending ? (
        <PartLoading />
      ) : tokens.isError ? (
        <PartError title={t("mcpToken.failed")} error={tokens.error} onRetry={() => void tokens.refetch()} />
      ) : (
        tokens.data.length > 0 && (
          <Group label={t("mcpToken.list")}>
            {tokens.data.map((token) => (
              <Row
                key={token.id}
                title={
                  <>
                    {token.name} <span className="conn-hint">…{token.hint}</span>
                  </>
                }
                detail={token.scopes.map((scope) => t(SCOPE_KEY[scope])).join(", ")}
                value={
                  <>
                    {t("mcpToken.expires", { date: date(token.expiresAt) })}
                    <small>
                      {token.lastUsedAt
                        ? t("mcpToken.used", { date: date(token.lastUsedAt) })
                        : t("mcpToken.never")}
                    </small>
                  </>
                }
                trailing={
                  <Button
                    variant="quiet"
                    size="sm"
                    loading={revoke.isPending && revoke.variables?.tokenId === token.id}
                    disabled={revoke.isPending}
                    aria-label={t("mcpToken.revokeOne", { name: token.name })}
                    onClick={() => revokeToken(token.id)}
                  >
                    {t("mcpToken.revoke")}
                  </Button>
                }
              />
            ))}
          </Group>
        )
      )}
    </>
  );
}
