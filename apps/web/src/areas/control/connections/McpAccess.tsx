// The MCP access section of the settings: a person makes a personal token for an outside agent (a coding
// assistant) to search and read what they read here, nothing more. The token shows once, inside the command to
// paste; after that only its last four characters. Each token is the person's own: nobody else lists or revokes it.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { McpTokenCreated } from "@vanr/contract";
import { Button, Callout, EmptyState, Field, Input } from "@vanr/ui";
import { useState } from "react";
import { useRouteParams } from "../../../app/navigation.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../shared.tsx";
import { Block, PartError, PartLoading } from "./shared.tsx";

const NAME_MAX = 80;
/** The name the server gives itself in `serverInfo`. */
const SERVER_NAME = "vanr";

export function McpAccessSection() {
  const t = useMessages("control");
  const { locale } = useLocale();
  const outcome = useOutcome();
  const { workspaceId } = useRouteParams("settings");
  const [name, setName] = useState("");
  const [created, setCreated] = useState<McpTokenCreated | null>(null);
  const tokens = useApiQuery("listMcpTokens", { workspaceId });
  const reread = () => [{ method: "listMcpTokens" as const, args: { workspaceId } }];
  const create = useApiMutation("createMcpToken", { invalidates: reread });
  const revoke = useApiMutation("revokeMcpToken", { invalidates: reread });
  const date = (iso: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(iso));
  const command = created
    ? `claude mcp add --transport http ${SERVER_NAME} ${window.location.origin}/api/mcp \\\n  --header "Authorization: Bearer ${created.token}"`
    : "";

  const onCreate = () => {
    const trimmed = name.trim();
    if (!trimmed || create.isPending) return;
    create.mutate(
      { workspaceId, body: { name: trimmed } },
      {
        onSuccess: (token) => {
          setCreated(token);
          setName("");
        },
        onError: (error) => outcome.failed(error),
      },
    );
  };

  return (
    <Block title={t("mcpToken.title")} lead={t("mcpToken.lead")}>
      <form
        className="mcp-access__new"
        onSubmit={(e) => {
          e.preventDefault();
          onCreate();
        }}
      >
        <Field label={t("mcpToken.name")}>
          <Input
            value={name}
            maxLength={NAME_MAX}
            placeholder={t("mcpToken.namePlaceholder")}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Button type="submit" variant="primary" loading={create.isPending} disabled={!name.trim()}>
          {t("mcpToken.create")}
        </Button>
      </form>
      {created && (
        <Callout tone="warning" title={t("mcpToken.copyNow")}>
          <pre className="mcp-access__command">{command}</pre>
          <div className="approval__actions">
            <Button variant="secondary" size="sm" onClick={() => setCreated(null)}>
              {t("mcpToken.done")}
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
                onClick={() =>
                  revoke.mutate(
                    { workspaceId, tokenId: token.id },
                    { onError: (error) => outcome.failed(error) },
                  )
                }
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
