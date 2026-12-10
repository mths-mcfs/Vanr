// The workspace's skills: one group with a row per skill and a switch for whether the Principal Agent
// has it. A skill opens as a sub-view (`?skill=`): what it is, where it came from, its instructions, and
// for whoever manages agents the ways to edit it, import it again or delete it. Adding or editing one is
// another sub-view (`?edit=new` or `?edit=<id>`): write it here or import it from GitHub. Everyone reads
// the catalog and downloads a skill as its SKILL.md. The first skills show at once; the rest open with
// "Show all", where a search filters by name and description.
import { useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { Skill, SkillDetail } from "@vanr/contract";
import {
  Button,
  Callout,
  ConfirmDialog,
  EmptyState,
  Field,
  Group,
  GroupActions,
  Icon,
  IdentityRow,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Row,
  Screen,
  Switch,
  SwitchRow,
  Textarea,
  Tile,
} from "@vanr/ui";
import { ArrowLeft, Download, MoreHorizontal, Plus, RefreshCw, Sparkles } from "lucide-react";
import { type FormEvent, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import {
  PartError,
  PartLoading,
  SKILL_BODY_MAX,
  SKILL_DESCRIPTION_MAX,
  SKILL_NAME_MAX,
  SKILL_NAME_RE,
  useAgentRights,
  useOutcome,
} from "./shared.tsx";

/** How many skills show before "Show all". */
export const SHORT_LIST = 6;
const URL_MAX = 500;
/** `?edit=new` opens the editor for a skill that does not exist yet. */
const NEW = "new";

const View = z.object({ skill: z.string().optional(), edit: z.string().optional() });
const LIST: z.infer<typeof View> = {};

/** The skills whose name or description holds the words typed, ignoring case. */
export function filterSkills(skills: readonly Skill[], query: string): Skill[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return skills.filter((skill) => {
    const text = `${skill.name} ${skill.description}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function SkillsScreen() {
  const { workspaceId } = useRouteParams("skills");
  // Another workspace starts over: nothing opened in one stays open in the next.
  return <Catalog key={workspaceId} workspaceId={workspaceId} />;
}

/** Which skills the Principal Agent has, and the switch that changes it. */
type Principal = {
  name: string;
  /** Whether it has the skill; undefined while that is not known yet. */
  has: (skillId: string) => boolean | undefined;
  /** Whether the signed-in person may change it now. */
  canChange: boolean;
  set: (skill: Skill, enabled: boolean) => void;
};

function usePrincipal(workspaceId: string): Principal | undefined {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const agents = useApiQuery("listAgents", { workspaceId });
  const agent = agents.data?.find((each) => each.isPrimary === true && each.archivedAt === null);
  const rights = useAgentRights(workspaceId, agent);
  const args = { workspaceId, agentId: agent?.id ?? "" };
  const skills = useApiQuery("listAgentSkills", args, { enabled: agent !== undefined });
  const change = useApiMutation("setAgentSkills", {
    invalidates: (asked) => [
      {
        method: "listAgentSkills" as const,
        args: { workspaceId: asked.workspaceId, agentId: asked.agentId },
      },
    ],
  });
  if (agent === undefined) return undefined;
  return {
    name: agent.name,
    has: (skillId) => skills.data?.find((skill) => skill.id === skillId)?.enabled,
    canChange: rights.editLook && !change.isPending,
    set: (skill, enabled) =>
      change.mutate(
        { ...args, body: { skills: [{ id: skill.id, enabled }] } },
        {
          onSuccess: () =>
            outcome.done(
              t(enabled ? "skill.onDone" : "skill.offDone", { agent: agent.name, name: skill.name }),
            ),
          onError: outcome.failed,
        },
      ),
  };
}

function Catalog({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("agents");
  const shell = useMessages("shell");
  const rights = useAgentRights(workspaceId);
  const skills = useApiQuery("listSkills", { workspaceId });
  const principal = usePrincipal(workspaceId);
  const view = useSearch(View, LIST);
  useDocumentTitle(shell("route.skills"));

  if (skills.isPending) return <ScreenLoading />;
  if (skills.isError) {
    return (
      <ScreenError
        title={t("skills.failed")}
        error={skills.error}
        onRetry={() => void skills.refetch()}
        namespace="agents"
      />
    );
  }
  if (rights.manage && view.edit !== undefined) {
    return <Editor workspaceId={workspaceId} skillId={view.edit === NEW ? null : view.edit} />;
  }
  if (view.skill !== undefined) {
    const skill = skills.data.find((each) => each.id === view.skill);
    return (
      <Screen width="narrow">
        <Back workspaceId={workspaceId} />
        {skill === undefined ? (
          <>
            <Title />
            <EmptyState title={t("skill.missing")} description={t("skill.missingBody")} />
          </>
        ) : (
          <SkillView
            key={skill.id}
            skill={skill}
            workspaceId={workspaceId}
            manage={rights.manage}
            principal={principal}
          />
        )}
      </Screen>
    );
  }
  return <List skills={skills.data} workspaceId={workspaceId} manage={rights.manage} principal={principal} />;
}

/** The page's name for screen readers: the list, the editor and the missing skill have no identity row. */
function Title() {
  const shell = useMessages("shell");
  return <h1 className="vr-visually-hidden">{shell("route.skills")}</h1>;
}

/** The way back to the list, or to the skill an editor was opened from. */
function Back({ workspaceId, skillId }: { workspaceId: string; skillId?: string }) {
  const t = useMessages("agents");
  return (
    <div className="agents-head">
      <AppLink
        className="app-link skills-back"
        route="skills"
        params={{ workspaceId }}
        search={skillId === undefined ? {} : { skill: skillId }}
      >
        <ArrowLeft size={16} aria-hidden="true" /> {t(skillId === undefined ? "skill.back" : "skill.backTo")}
      </AppLink>
    </div>
  );
}

function List({
  skills,
  workspaceId,
  manage,
  principal,
}: {
  skills: Skill[];
  workspaceId: string;
  manage: boolean;
  principal: Principal | undefined;
}) {
  const t = useMessages("agents");
  const shell = useMessages("shell");
  const go = useGo();
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState("");
  const add = manage && (
    <Button
      variant="primary"
      icon={<Plus size={16} />}
      onClick={() => void go("skills", { workspaceId }, { search: { edit: NEW } })}
    >
      {t("skills.add")}
    </Button>
  );
  if (skills.length === 0) {
    return (
      <Screen>
        <Title />
        <EmptyState
          title={t("skills.empty")}
          description={t(manage ? "skills.emptyBody" : "skills.emptyAsk")}
          action={add || undefined}
        />
      </Screen>
    );
  }
  const shown = all ? filterSkills(skills, query) : skills.slice(0, SHORT_LIST);
  return (
    <Screen>
      <Title />
      {add && <div className="agents-head skills-bar">{add}</div>}
      {all && (
        <div className="skills-search">
          <Field label={t("skills.search")}>
            <Input type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
          </Field>
        </div>
      )}
      {shown.length === 0 ? (
        <p className="skills-note" role="status">
          {t("skills.noMatch", { query: query.trim() })}
        </p>
      ) : (
        <Group list aria-label={shell("route.skills")}>
          {shown.map((skill) => (
            <SkillRow key={skill.id} skill={skill} workspaceId={workspaceId} principal={principal} />
          ))}
        </Group>
      )}
      {skills.length > SHORT_LIST && (
        <div className="skills-more">
          <Button variant="quiet" onClick={() => setAll(!all)}>
            {all ? t("skills.showFewer") : t("skills.showAll", { count: skills.length })}
          </Button>
        </div>
      )}
    </Screen>
  );
}

/** What a skill lets the agent do, or that something in it needs fixing. */
function SkillLine({ skill }: { skill: Skill }) {
  const t = useMessages("agents");
  if (skill.problems.length === 0) return skill.description;
  return <span className="skills-problem">{t("skills.problemCount", { count: skill.problems.length })}</span>;
}

function SkillRow({
  skill,
  workspaceId,
  principal,
}: {
  skill: Skill;
  workspaceId: string;
  principal: Principal | undefined;
}) {
  const open = { route: "skills", params: { workspaceId }, search: { skill: skill.id } } as const;
  if (principal === undefined) {
    return <Row title={skill.name} detail={<SkillLine skill={skill} />} link={<AppLink {...open} />} />;
  }
  const has = principal.has(skill.id);
  return (
    <SwitchRow
      className="skills-row"
      // The name opens the skill; clicking it never flips the switch, since a link inside a label keeps its own click.
      title={
        <AppLink {...open} className="skills-row__name">
          {skill.name}
        </AppLink>
      }
      detail={<SkillLine skill={skill} />}
      checked={has === true}
      disabled={has === undefined || !principal.canChange}
      onCheckedChange={(enabled) => principal.set(skill, enabled)}
    />
  );
}

function SkillView({
  skill,
  workspaceId,
  manage,
  principal,
}: {
  skill: Skill;
  workspaceId: string;
  manage: boolean;
  principal: Principal | undefined;
}) {
  const t = useMessages("agents");
  const go = useGo();
  const outcome = useOutcome();
  const { api } = useVanrClient();
  const [deleting, setDeleting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const args = { workspaceId, skillId: skill.id };
  const detail = useApiQuery("getSkill", args);
  const refetch = () => [{ method: "listSkills" as const, args: { workspaceId } }];
  const reimport = useApiMutation("reimportSkill", {
    invalidates: () => [...refetch(), { method: "getSkill" as const, args }],
  });
  const remove = useApiMutation("deleteSkill", { invalidates: refetch });
  const has = principal?.has(skill.id);
  const download = async () => {
    setExporting(true);
    try {
      const md = await api.getSkillSkillMd(args);
      const url = URL.createObjectURL(new Blob([md.markdown], { type: "text/markdown" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `${md.name}.md`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      outcome.failed(error);
    } finally {
      setExporting(false);
    }
  };
  return (
    <>
      <Group>
        <IdentityRow
          tile={<Tile tone="ink" icon={Sparkles} />}
          name={skill.name}
          nameAs="h1"
          description={skill.description === "" ? undefined : skill.description}
          trailing={
            principal === undefined ? null : (
              <Switch
                label={t("skill.on")}
                labelPosition="start"
                checked={has === true}
                disabled={has === undefined || !principal.canChange}
                onCheckedChange={(enabled) => principal.set(skill, enabled)}
              />
            )
          }
        />
        <Row
          kind="property"
          className="skills-source"
          title={t("skill.source")}
          value={
            <span>
              {skill.source === "github" && skill.sourceUrl !== null
                ? skill.sourceUrl
                : t(`skill.source.${skill.source}`)}
            </span>
          }
        />
        <Row
          kind="property"
          title={t("skill.versionTitle")}
          value={t("skill.version", { version: skill.version })}
        />
        <GroupActions>
          {/* Editing is the skill's one action; downloading and importing again wait in "more". */}
          <Menu>
            <MenuTrigger asChild>
              <Button
                variant="quiet"
                icon={<Icon icon={MoreHorizontal} />}
                loading={exporting || reimport.isPending}
                aria-label={t("skill.more")}
              />
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem icon={<Icon icon={Download} />} onSelect={() => void download()}>
                {t("skill.download")}
              </MenuItem>
              {manage && skill.source === "github" && (
                <MenuItem
                  icon={<Icon icon={RefreshCw} />}
                  onSelect={() =>
                    reimport.mutate(args, {
                      onSuccess: () => outcome.done(t("skill.reimported", { name: skill.name })),
                      onError: outcome.failed,
                    })
                  }
                >
                  {t("skill.reimport")}
                </MenuItem>
              )}
            </MenuContent>
          </Menu>
          {manage && (
            <Button
              variant="quiet"
              disabled={reimport.isPending}
              onClick={() => void go("skills", { workspaceId }, { search: { edit: skill.id } })}
            >
              {t("skill.edit")}
            </Button>
          )}
        </GroupActions>
      </Group>
      {skill.problems.length > 0 && (
        <Group label={t("skill.problems")} list={false}>
          <ul className="skills-problems">
            {skill.problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Group>
      )}
      <Group label={t("skill.body")} list={false}>
        {detail.isPending ? (
          <PartLoading />
        ) : detail.isError ? (
          <PartError
            title={t("skill.loadFailed")}
            error={detail.error}
            onRetry={() => void detail.refetch()}
          />
        ) : (
          <div className="skills-text">{detail.data.body}</div>
        )}
      </Group>
      {manage && (
        <Group>
          <Row
            className="skills-remove"
            title={t("skill.deleteRow")}
            disabled={reimport.isPending}
            onClick={() => setDeleting(true)}
          />
        </Group>
      )}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        tone="danger"
        title={t("skill.deleteTitle", { name: skill.name })}
        description={t("skill.deleteBody")}
        confirmLabel={t("skill.delete")}
        cancelLabel={t("skill.keep")}
        confirming={remove.isPending}
        onConfirm={() =>
          remove.mutate(args, {
            onSuccess: () => {
              setDeleting(false);
              outcome.done(t("skill.deleted", { name: skill.name }));
              void go("skills", { workspaceId });
            },
            onError: (error) => {
              setDeleting(false);
              outcome.failed(error);
            },
          })
        }
      />
    </>
  );
}

/** Writing a new skill or importing one, or editing one that exists. */
function Editor({ workspaceId, skillId }: { workspaceId: string; skillId: string | null }) {
  const t = useMessages("agents");
  const detail = useApiQuery(
    "getSkill",
    { workspaceId, skillId: skillId ?? "" },
    { enabled: skillId !== null },
  );
  return (
    <Screen width="narrow">
      <Title />
      <Back workspaceId={workspaceId} {...(skillId !== null && { skillId })} />
      {skillId === null ? (
        <>
          <SkillForm workspaceId={workspaceId} skill={null} />
          <ImportForm workspaceId={workspaceId} />
        </>
      ) : detail.isPending ? (
        <PartLoading />
      ) : detail.isError ? (
        <PartError title={t("skill.loadFailed")} error={detail.error} onRetry={() => void detail.refetch()} />
      ) : (
        // A newer version (saved or imported again meanwhile) starts the form over from it.
        <SkillForm key={detail.data.version} workspaceId={workspaceId} skill={detail.data} />
      )}
    </Screen>
  );
}

function ImportForm({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("agents");
  const describe = useErrorMessage("agents");
  const outcome = useOutcome();
  const go = useGo();
  const [url, setUrl] = useState("");
  const importing = useApiMutation("importSkill", {
    // The agent's list too: it is what says whether the new skill is in use.
    invalidates: () => [
      { method: "listSkills" as const, args: { workspaceId } },
      { method: "listAgentSkills" as const, args: { workspaceId } },
    ],
  });
  return (
    <form
      aria-label={t("skill.import")}
      onSubmit={(event) => {
        event.preventDefault();
        if (url.trim() === "") return;
        importing.mutate(
          { workspaceId, body: { url: url.trim() } },
          {
            onSuccess: (skill) => {
              outcome.done(t("skill.imported", { name: skill.name }));
              void go("skills", { workspaceId }, { search: { skill: skill.id } });
            },
          },
        );
      }}
    >
      <Group label={t("skill.import")} list={false}>
        <div className="skills-fields">
          <Field label={t("skill.url")} hint={t("skill.urlHint")}>
            <Input
              type="url"
              value={url}
              maxLength={URL_MAX}
              placeholder="https://github.com/…"
              onChange={(event) => setUrl(event.target.value)}
            />
          </Field>
          {importing.isError && (
            <Callout tone="danger" role="alert">
              {describe(importing.error)}
            </Callout>
          )}
        </div>
        <GroupActions>
          <Button type="submit" variant="quiet" disabled={url.trim() === ""} loading={importing.isPending}>
            {t("skill.importAction")}
          </Button>
        </GroupActions>
      </Group>
    </form>
  );
}

function SkillForm({ workspaceId, skill }: { workspaceId: string; skill: SkillDetail | null }) {
  const t = useMessages("agents");
  const common = useMessages("common");
  const describe = useErrorMessage("agents");
  const outcome = useOutcome();
  const go = useGo();
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [text, setText] = useState(skill?.body ?? "");
  const invalidates = () => [{ method: "listSkills" as const, args: { workspaceId } }];
  const create = useApiMutation("createSkill", {
    // The agent's list too: it is what says whether the new skill is in use.
    invalidates: () => [...invalidates(), { method: "listAgentSkills" as const, args: { workspaceId } }],
  });
  const update = useApiMutation("updateSkill", {
    invalidates: (args) => [
      ...invalidates(),
      { method: "getSkill" as const, args: { workspaceId, skillId: args.skillId } },
    ],
  });
  const failed = create.error ?? update.error;
  const nameWrong = name.trim() !== "" && !SKILL_NAME_RE.test(name.trim());
  const valid = name.trim() !== "" && !nameWrong && description.trim() !== "" && text.trim() !== "";
  const body = { name: name.trim(), description: description.trim(), body: text };
  const done = (saved: SkillDetail) => {
    outcome.done(t("skill.saved", { name: saved.name }));
    void go("skills", { workspaceId }, { search: { skill: saved.id } });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    if (skill === null) create.mutate({ workspaceId, body }, { onSuccess: done });
    else update.mutate({ workspaceId, skillId: skill.id, body }, { onSuccess: done });
  };
  const skipped = skill?.files.filter((file) => file.status === "skipped") ?? [];
  const title = t(skill === null ? "skill.write" : "skill.editTitle");
  return (
    <>
      {skill?.source === "github" && (
        <p className="skills-note">{t("skill.importedFrom", { url: skill.sourceUrl ?? "" })}</p>
      )}
      <form aria-label={title} onSubmit={submit}>
        <Group label={title} list={false}>
          <div className="skills-fields">
            <Field label={t("skill.name")} error={nameWrong ? t("skill.nameWrong") : undefined}>
              <Input
                value={name}
                maxLength={SKILL_NAME_MAX}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field label={t("skill.description")} hint={t("skill.descriptionHint")}>
              <Textarea
                rows={2}
                value={description}
                maxLength={SKILL_DESCRIPTION_MAX}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
            <Field label={t("skill.body")}>
              <Textarea
                rows={12}
                mono
                value={text}
                maxLength={SKILL_BODY_MAX}
                onChange={(event) => setText(event.target.value)}
              />
            </Field>
            {failed !== null && (
              <Callout tone="danger" role="alert">
                {describe(failed)}
              </Callout>
            )}
          </div>
          <GroupActions>
            <Button
              variant="quiet"
              onClick={() =>
                void go("skills", { workspaceId }, { search: skill === null ? {} : { skill: skill.id } })
              }
            >
              {common("action.cancel")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!valid}
              loading={create.isPending || update.isPending}
            >
              {t("skill.save")}
            </Button>
          </GroupActions>
        </Group>
      </form>
      {skill !== null && skill.files.length > 0 && (
        <>
          <Group label={t("skill.files")}>
            {skill.files.map((file) => (
              <Row
                key={file.path}
                kind="property"
                title={<code>{file.path}</code>}
                {...(file.status === "skipped" && { value: t("skill.skipped") })}
              />
            ))}
          </Group>
          {skipped.length > 0 && (
            <p className="skills-note">{t("skill.skippedHint", { count: skipped.length })}</p>
          )}
        </>
      )}
    </>
  );
}
