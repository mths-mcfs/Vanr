// A page's links, from its published version: the outline (when there is more than one heading), the pages
// that link here with a readable snippet, the pages that name it without a link, and the links that leave it
// (marked when the page is missing, in the trash or the anchor is gone). A view of the page's drawer.
import { useApiQuery } from "@vanr/client/react";
import type { WikiPage } from "@vanr/contract";
import { Button, Callout, Group, GroupLabel, Row, Skeleton } from "@vanr/ui";
import { AppLink } from "../../../app/navigation.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { plainSnippet } from "../shared.tsx";

/** Two heading texts the editor treats as the same one (it matches ignoring case and outer spaces). */
const sameHeading = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function Links({
  workspaceId,
  page,
  onHeading,
  onCreate,
}: {
  workspaceId: string;
  page: WikiPage;
  /** Scrolls the editor to the heading with this text. */
  onHeading: (text: string, nth: number) => void;
  onCreate: (target: string) => void;
}) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  // The panel follows the published version: asked again when a new one is out.
  const panel = useApiQuery("getWikiPagePanel", { workspaceId, pageId: page.slug });
  // The server lists a link once per time it appears: here each destination and anchor shows once.
  const outgoing = [
    ...new Map(
      (panel.data?.outgoing ?? []).map((link) => [`${link.target}#${link.anchor ?? ""}`, link]),
    ).values(),
  ];

  if (panel.data === undefined)
    return panel.isError ? (
      <Callout
        tone="danger"
        role="alert"
        title={t("side.failed")}
        actions={
          <Button size="sm" variant="quiet" onClick={() => void panel.refetch()}>
            {common("action.retry")}
          </Button>
        }
      />
    ) : (
      <div aria-busy="true">
        <Skeleton />
        <Skeleton />
      </div>
    );

  const backlinks = t("side.backlinks", { count: panel.data.inboundLinks.length });
  const mentions = t("side.mentions", { count: panel.data.mentions.length });
  const out = t("side.outgoing", { count: outgoing.length });
  return (
    <>
      {panel.data.outline.length > 1 && (
        <nav className="wiki-links__section" aria-label={t("side.outline")}>
          <Group label={t("side.outline")}>
            {panel.data.outline.map((heading, index, all) => (
              <Row
                key={`${heading.line}`}
                kind="property"
                className="wiki-outline__row"
                title={
                  <span
                    className="wiki-outline__heading"
                    style={{ paddingInlineStart: `${(heading.level - 1) * 0.875}rem` }}
                  >
                    {heading.text}
                  </span>
                }
                onClick={() =>
                  // Which of the headings with this text: the second "Notes" goes to the second one.
                  onHeading(
                    heading.text,
                    all.slice(0, index).filter((each) => sameHeading(each.text, heading.text)).length,
                  )
                }
              />
            ))}
          </Group>
        </nav>
      )}
      <section className="wiki-links__section" aria-label={backlinks}>
        {panel.data.inboundLinks.length === 0 ? (
          <>
            <GroupLabel>{backlinks}</GroupLabel>
            <p className="wiki-about__empty">{t("side.noBacklinks")}</p>
          </>
        ) : (
          <Group label={backlinks}>
            {panel.data.inboundLinks.map((link) => (
              <Row
                key={link.slug}
                kind="property"
                title={
                  <AppLink route="wikiPage" params={{ workspaceId, pageId: link.slug }}>
                    {link.title}
                  </AppLink>
                }
                {...(link.snippet !== "" && { detail: plainSnippet(link.snippet) })}
                {...(link.count > 1 && { value: `×${link.count}` })}
              />
            ))}
          </Group>
        )}
      </section>
      {panel.data.mentions.length > 0 && (
        <section className="wiki-links__section" aria-label={mentions}>
          <Group label={mentions}>
            {panel.data.mentions.map((mention) => (
              <Row
                key={mention.slug}
                kind="property"
                title={
                  <AppLink route="wikiPage" params={{ workspaceId, pageId: mention.slug }}>
                    {mention.title}
                  </AppLink>
                }
                detail={plainSnippet(mention.snippet)}
              />
            ))}
          </Group>
        </section>
      )}
      <section className="wiki-links__section" aria-label={out}>
        {outgoing.length === 0 ? (
          <>
            <GroupLabel>{out}</GroupLabel>
            <p className="wiki-about__empty">{t("side.noOutgoing")}</p>
          </>
        ) : (
          <Group label={out}>
            {outgoing.map((link) => (
              <Row
                key={`${link.target}#${link.anchor ?? ""}`}
                kind="property"
                title={
                  link.page === null ? (
                    <button
                      type="button"
                      className="wiki-about__missing"
                      onClick={() => onCreate(link.target)}
                    >
                      {link.label ?? link.target}
                    </button>
                  ) : (
                    <AppLink route="wikiPage" params={{ workspaceId, pageId: link.page.slug }}>
                      {link.label ?? link.page.title}
                    </AppLink>
                  )
                }
                {...(link.state !== "ok" && { value: t(`side.state.${link.state}`) })}
              />
            ))}
          </Group>
        )}
      </section>
    </>
  );
}
