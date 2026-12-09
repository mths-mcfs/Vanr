import { isApiError } from "@vanr/client";
import { useApiQuery, useVanrClient } from "@vanr/client/react";
import type { InvitationPreview, Me } from "@vanr/contract";
import { Row, Spinner } from "@vanr/ui";
import { useState } from "react";
import { AppLink, useGo, useRouteParams } from "../../app/navigation.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { href } from "../../routes.ts";
import { useCompleteSignIn, useSession, useSignOut } from "../../session/react.tsx";
import { linkToken } from "../../session/redirect.ts";
import { AccountPage, LoadFailed, PrimaryAction, ServerProblem, useSubmit } from "./shared.tsx";

/** A date for a person; the raw text when it is not a date. */
function useDay() {
  const { locale } = useLocale();
  return (iso: string) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? iso
      : new Intl.DateTimeFormat(locale, { dateStyle: "long" }).format(date);
  };
}

/** `/invite/$token`: what the invitation is, and the one next step for whoever opened it. */
export function InvitationScreen() {
  const t = useMessages("account");
  const common = useMessages("common");
  // What stands in the address may not be a token at all: then there is no invitation to ask for.
  const token = linkToken(useRouteParams("invitation").token);
  const invitation = useApiQuery("getInvitation", token === undefined ? undefined : { invitationId: token }, {
    enabled: token !== undefined,
    retry: false,
  });
  const { me, isLoading, failed, error, retry } = useSession();

  if (token === undefined) return <Gone token={undefined} />;

  if (invitation.isPending || isLoading) {
    return (
      <AccountPage title={t("invite.loading")}>
        <Spinner label={common("state.loading")} />
      </AccountPage>
    );
  }
  if (failed) {
    return (
      <AccountPage title={t("invite.failed.title")}>
        <LoadFailed error={error} onRetry={retry} />
      </AccountPage>
    );
  }
  if (invitation.isError) {
    if (invitation.error.rawCode === "invitation.used") {
      return <Used hasSession={me !== null && me !== undefined} />;
    }
    return (
      <AccountPage title={t("invite.failed.title")}>
        <LoadFailed error={invitation.error} onRetry={() => void invitation.refetch()} />
      </AccountPage>
    );
  }
  // The client answers null for an invitation that does not exist, has expired or was withdrawn.
  if (invitation.data === null) return <Gone token={token} />;
  return <Open token={token} invitation={invitation.data} me={me} />;
}

/** What the invitation is, as rows of the group: the role, who sent it, for whom, until when. */
function Facts({ invitation }: { invitation: InvitationPreview }) {
  const t = useMessages("account");
  const day = useDay();
  return (
    <>
      <Row kind="property" title={t("invite.detail.role")} value={t(`invite.role.${invitation.role}`)} />
      {invitation.invitedByName !== null && (
        <Row kind="property" title={t("invite.detail.invitedBy")} value={invitation.invitedByName} />
      )}
      {invitation.email !== null && (
        <Row kind="property" title={t("invite.detail.email")} value={invitation.email} />
      )}
      <Row kind="property" title={t("invite.detail.expires")} value={day(invitation.expiresAt)} />
    </>
  );
}

function Open({
  token,
  invitation,
  me,
}: {
  token: string;
  invitation: InvitationPreview;
  me: Me | null | undefined;
}) {
  const t = useMessages("account");
  const { api } = useVanrClient();
  const go = useGo();
  const signOut = useSignOut();
  const completeSignIn = useCompleteSignIn();
  const here = href("invitation", { token });
  const carried = { redirect: here, ...(invitation.email !== null && { email: invitation.email }) };
  const [gone, setGone] = useState(false);

  const accept = useSubmit(async ({ signal }) => {
    try {
      const { workspaceId } = await api.acceptInvitation({ invitationId: token }, { signal });
      await completeSignIn();
      await go("home", { workspaceId }, { replace: true });
    } catch (cause) {
      // Expired or withdrawn between the preview and the click.
      if (isApiError(cause) && cause.status === 404) setGone(true);
      else throw cause;
    }
  });
  const switchAccount = useSubmit(() => signOut(carried));

  if (gone) return <Gone token={token} />;

  const member = me?.workspaces.some((workspace) => workspace.id === invitation.workspaceId) === true;
  const wrongEmail =
    me !== null &&
    me !== undefined &&
    !member &&
    ((invitation.email !== null && invitation.email !== me.user.email.toLowerCase()) ||
      (isApiError(accept.error) && accept.error.rawCode === "invitation.wrong_email"));

  const signedIn = me !== null && me !== undefined;
  return (
    <AccountPage
      title={t("invite.title", { workspace: invitation.workspaceName })}
      rows={<Facts invitation={invitation} />}
      // Signed out, the other path is creating an account with the invitation carried along.
      {...(me === null && {
        after: (
          <AppLink className="account__link" route="signup" params={{}} search={carried}>
            {t("invite.guest.signUp")}
          </AppLink>
        ),
      })}
    >
      {me === null && (
        <>
          <p className="account__why">
            {invitation.email === null
              ? t("invite.guest.why")
              : t("invite.guest.whyEmail", { email: invitation.email })}
          </p>
          <PrimaryAction onClick={() => void go("login", {}, { search: carried })}>
            {t("invite.guest.signIn")}
          </PrimaryAction>
        </>
      )}
      {signedIn && member && (
        <>
          <p className="account__why">{t("invite.member.body", { workspace: invitation.workspaceName })}</p>
          <PrimaryAction onClick={() => void go("home", { workspaceId: invitation.workspaceId })}>
            {t("invite.member.action", { workspace: invitation.workspaceName })}
          </PrimaryAction>
        </>
      )}
      {signedIn && wrongEmail && (
        <>
          <p className="account__why">
            {t("invite.wrongEmail.body", {
              invited: invitation.email ?? invitation.workspaceName,
              current: me.user.email,
            })}
          </p>
          <ServerProblem
            error={switchAccount.error}
            waitUntil={switchAccount.waitUntil}
            onRetry={() => void switchAccount.run()}
          />
          <PrimaryAction loading={switchAccount.busy} onClick={() => void switchAccount.run()}>
            {t("invite.wrongEmail.action")}
          </PrimaryAction>
        </>
      )}
      {signedIn && !member && !wrongEmail && (
        <>
          <p className="account__why">{t("invite.accept.why", { email: me.user.email })}</p>
          <ServerProblem
            error={accept.error}
            waitUntil={accept.waitUntil}
            onRetry={() => void accept.run()}
          />
          <PrimaryAction loading={accept.busy} onClick={() => void accept.run()}>
            {t("invite.accept.submit")}
          </PrimaryAction>
        </>
      )}
    </AccountPage>
  );
}

/** Expired, withdrawn or unknown: the person can ask whoever invited them for another. */
function Gone({ token }: { token: string | undefined }) {
  const t = useMessages("account");
  const { api } = useVanrClient();
  const [asked, setAsked] = useState(false);
  const ask = useSubmit(async ({ signal }) => {
    if (token === undefined) return;
    await api.requestInvitationNew({ invitationId: token }, { signal });
    setAsked(true);
  });
  return (
    <AccountPage title={t("invite.gone.title")} why={t("invite.gone.body")}>
      {asked ? (
        <p role="status">{t("invite.gone.requested")}</p>
      ) : (
        // Without a token there is nothing to ask a new one for.
        token !== undefined && (
          <>
            <ServerProblem error={ask.error} waitUntil={ask.waitUntil} onRetry={() => void ask.run()} />
            <PrimaryAction loading={ask.busy} onClick={() => void ask.run()}>
              {t("invite.gone.action")}
            </PrimaryAction>
          </>
        )
      )}
    </AccountPage>
  );
}

/** Already used: asking for another does not apply to it. */
function Used({ hasSession }: { hasSession: boolean }) {
  const t = useMessages("account");
  return (
    <AccountPage
      title={t("invite.used.title")}
      why={hasSession ? undefined : t("invite.used.body")}
      {...(!hasSession && {
        after: (
          <AppLink className="account__link" route="login" params={{}}>
            {t("invite.used.action")}
          </AppLink>
        ),
      })}
    />
  );
}
