import { useVanrClient } from "@vanr/client/react";
import type { Me } from "@vanr/contract";
import { Field, Input, Textarea } from "@vanr/ui";
import { useEffect, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useSearch } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useCompleteSignIn, useDraft, useSession, useSignOut } from "../../session/react.tsx";
import { AccountForm, AccountPage, PrimaryAction, ServerProblem, useSubmit } from "./shared.tsx";

/** The step is in the address, so the browser's back goes from the second question to the first. */
const Search = z.object({ step: z.enum(["context"]).optional() });
const NO_SEARCH: z.infer<typeof Search> = {};
const STEPS = 2;
const CONTEXT_HINT_ID = "onboarding-context-hint";

/** The browser's time zone, for the workspace's schedule; UTC when the browser will not say. */
function browserTimeZone(): string {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * `/onboarding`: the first workspace of an account, or another one, one question per step: its
 * name, then what the team does. Creating it ends in the workspace's Home, the conversation with
 * its Principal Agent. What is typed is kept as a draft, so a session that ends in the middle does
 * not cost the person the text.
 */
export function NewWorkspaceScreen() {
  const { me } = useSession();
  return <NewWorkspaceForm key={me?.user.id} me={me} />;
}

function NewWorkspaceForm({ me }: { me: Me | null | undefined }) {
  const t = useMessages("account");
  const common = useMessages("common");
  const { api } = useVanrClient();
  const go = useGo();
  const signOut = useSignOut();
  const leave = useSubmit(() => signOut());
  const completeSignIn = useCompleteSignIn();
  const [name, setName, discardName] = useDraft("onboarding.name");
  const [context, setContext, discardContext] = useDraft("onboarding.context");
  const [checked, setChecked] = useState(false);
  const [createdId, setCreatedId] = useState<string>();
  const nameError = name.trim() === "" ? ("validation.workspaceNameRequired" as const) : undefined;

  const submit = useSubmit(async ({ signal }) => {
    let workspaceId = createdId;
    if (workspaceId === undefined) {
      const { workspace } = await api.createWorkspace(
        {
          body: {
            name: name.trim(),
            ...(context.trim() !== "" && { context: context.trim() }),
            timezone: browserTimeZone(),
          },
        },
        { signal },
      );
      workspaceId = workspace.id;
      setCreatedId(workspaceId);
      discardName();
      discardContext();
    }
    await completeSignIn();
    await go("home", { workspaceId }, { replace: true });
  });

  // The second step needs a name: an address that skips the first one starts there.
  const step = useSearch(Search, NO_SEARCH).step;
  const onContext = step === "context" && (createdId !== undefined || nameError === undefined);
  // The address then says the first step too, or the first letter of a name would jump to the second.
  const skipped = step === "context" && !onContext;
  useEffect(() => {
    if (skipped) void go("onboarding", {}, { search: {}, replace: true });
  }, [skipped, go]);

  const after = me !== null && me !== undefined && (
    <>
      {t("workspace.signedInAs", { email: me.user.email })}{" "}
      <button
        type="button"
        className="account__link-button"
        disabled={leave.busy}
        onClick={() => void leave.run()}
      >
        {t("workspace.signOut")}
      </button>
    </>
  );
  const leaving = (
    <ServerProblem error={leave.error} waitUntil={leave.waitUntil} onRetry={() => void leave.run()} />
  );

  if (!onContext) {
    return (
      <AccountPage title={t("workspace.title")} step={{ current: 1, total: STEPS }} after={after}>
        {leaving}
        <AccountForm
          onSubmit={() => {
            setChecked(true);
            if (createdId !== undefined || nameError === undefined)
              void go("onboarding", {}, { search: { step: "context" } });
          }}
        >
          <Field
            label={t("workspace.name")}
            error={checked && nameError !== undefined ? t(nameError) : undefined}
          >
            <Input
              size="lg"
              name="workspace"
              autoComplete="off"
              value={name}
              disabled={createdId !== undefined}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <PrimaryAction type="submit">{t("workspace.next")}</PrimaryAction>
        </AccountForm>
      </AccountPage>
    );
  }
  return (
    <AccountPage title={t("workspace.context")} step={{ current: 2, total: STEPS }} after={after}>
      {leaving}
      <AccountForm onSubmit={() => void submit.run()}>
        <div className="account__field">
          <Textarea
            name="context"
            rows={4}
            // The step's sentence is the question, so no visible label repeats it.
            aria-label={t("workspace.context")}
            aria-describedby={CONTEXT_HINT_ID}
            value={context}
            disabled={createdId !== undefined}
            onChange={(event) => setContext(event.target.value)}
          />
          <p className="account__hint" id={CONTEXT_HINT_ID}>
            {t("workspace.contextHint")}
          </p>
        </div>
        <ServerProblem error={submit.error} waitUntil={submit.waitUntil} onRetry={() => void submit.run()} />
        <PrimaryAction type="submit" loading={submit.busy}>
          {createdId === undefined ? t("workspace.submit") : common("action.retry")}
        </PrimaryAction>
        <AppLink className="account__aside" route="onboarding" params={{}}>
          {t("workspace.back")}
        </AppLink>
      </AccountForm>
    </AccountPage>
  );
}
