// What the account screens share: the page (the frame with one group on it), the language and
// theme controls, the form pieces and the rules of each field.
import { isApiError } from "@vanr/client";
import { Button, Group, Select, SelectItem, Wordmark } from "@vanr/ui";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { APPEARANCE, choiceOf, useAppearance } from "../../app/theme.tsx";
import { LOCALES } from "../../i18n/locales.ts";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useClock, useSecondsUntil } from "../../platform/clock.tsx";

/** The password rule of the sign-in service. */
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** What is wrong with an email, as a message key; undefined when it will do. */
export function emailProblem(
  value: string,
): "validation.emailRequired" | "validation.emailInvalid" | undefined {
  const text = value.trim();
  if (text === "") return "validation.emailRequired";
  return EMAIL.test(text) ? undefined : "validation.emailInvalid";
}

/** What is wrong with a new password, as a message key; undefined when it will do. */
export function newPasswordProblem(
  value: string,
): "validation.passwordRequired" | "validation.passwordShort" | "validation.passwordLong" | undefined {
  if (value === "") return "validation.passwordRequired";
  if (value.length < PASSWORD_MIN) return "validation.passwordShort";
  return value.length > PASSWORD_MAX ? "validation.passwordLong" : undefined;
}

/** The language and theme, which a person may want before they have an account. */
function Controls() {
  const t = useMessages("common");
  const { locale, setLocale } = useLocale();
  const { appearance, change } = useAppearance();
  return (
    <div className="account__controls">
      <Select
        size="sm"
        aria-label={t("language.label")}
        value={locale}
        onValueChange={(value) => {
          const next = LOCALES.find((candidate) => candidate === value);
          if (next !== undefined) setLocale(next);
        }}
      >
        {LOCALES.map((candidate) => (
          <SelectItem key={candidate} value={candidate}>
            {t(`language.${candidate}`)}
          </SelectItem>
        ))}
      </Select>
      <Select
        size="sm"
        aria-label={t("theme.label")}
        value={appearance.theme}
        onValueChange={(value) => {
          const next = choiceOf("theme", value);
          if (next !== undefined) change("theme", next);
        }}
      >
        {APPEARANCE.theme.map((candidate) => (
          <SelectItem key={candidate} value={candidate}>
            {t(`theme.${candidate}`)}
          </SelectItem>
        ))}
      </Select>
    </div>
  );
}

/**
 * The page of an account screen. These screens live outside the frame's card: the page is the
 * frame, and its one raised thing is a group under the product's mark. The group opens with one
 * sentence that says what this step is; under the group sits at most one quiet line, the way to
 * the other path. The sentence takes focus when the screen changes, so a keyboard or a screen
 * reader starts at the top of the new one.
 */
export function AccountPage({
  title,
  step,
  why,
  rows,
  children,
  after,
}: {
  /** What this step is, in one short sentence. It is also the document's title. */
  title: string;
  /** Where a screen of several steps is: "step 1 of 2". */
  step?: { current: number; total: number };
  /** A muted line under the sentence, only when it tells the person something they need. */
  why?: ReactNode;
  /** Rows of facts between the sentence and the rest, split by the group's hairlines. */
  rows?: ReactNode;
  children?: ReactNode;
  /** The quiet line under the group: the way to the neighbouring screen. */
  after?: ReactNode;
}) {
  const t = useMessages("account");
  useDocumentTitle(title);
  const heading = useRef<HTMLHeadingElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the title changing is the screen changing.
  useEffect(() => {
    heading.current?.focus();
  }, [title]);
  const head = (
    <div className="account__head">
      {step !== undefined && <p className="account__step">{t("step", step)}</p>}
      <h1 className="account__title" id={ACCOUNT_TITLE_ID} tabIndex={-1} ref={heading}>
        {title}
      </h1>
      {why !== undefined && <p className="account__why">{why}</p>}
    </div>
  );
  return (
    <div className="account">
      <Controls />
      <main className="account__column">
        <Wordmark variant="mark" size="lg" className="account__mark" />
        <Group className="account__group">
          {rows === undefined ? (
            <div className="account__body">
              {head}
              {children}
            </div>
          ) : (
            <>
              <div className="account__body">{head}</div>
              {rows}
              {children !== undefined && <div className="account__body">{children}</div>}
            </>
          )}
        </Group>
        {after !== undefined && <p className="account__after">{after}</p>}
      </main>
    </div>
  );
}

/** The id of the page's sentence, for a field the sentence itself names (one question per step). */
export const ACCOUNT_TITLE_ID = "account-title";

/** A form whose fields are validated by the screen, not by the browser's bubbles. */
export function AccountForm({ onSubmit, children }: { onSubmit: () => void; children: ReactNode }) {
  return (
    <form
      className="account__form"
      noValidate
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      {children}
    </form>
  );
}

/** The one primary action of the group, as wide as the group. */
export function PrimaryAction(props: {
  children: ReactNode;
  type?: "submit" | "button";
  loading?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}) {
  const { type = "button", children, ...rest } = props;
  return (
    <Button {...rest} type={type} variant="primary" size="lg" className="account__primary">
      {children}
    </Button>
  );
}

/** A busy server's wait is never shorter than this, also when it names none or names nonsense. */
export const SERVER_WAIT_MIN_S = 2;
/** Nor longer than this, whatever the server asks for. */
export const SERVER_WAIT_MAX_S = 60;

/**
 * The seconds to wait before sending again after `error`: only a busy server (503) asks for a
 * wait. What it asked for (see `parseRetryAfter`) is kept between the two limits above; a call
 * that carries no such header waits the shortest.
 */
export function serverWaitSeconds(error: unknown): number | undefined {
  if (!isApiError(error) || error.status !== 503) return undefined;
  const asked = error.params?.retryAfterSeconds;
  const seconds = typeof asked === "number" && Number.isFinite(asked) ? asked : SERVER_WAIT_MIN_S;
  return Math.min(SERVER_WAIT_MAX_S, Math.max(SERVER_WAIT_MIN_S, Math.ceil(seconds)));
}

/**
 * What the server said about a failed submit, as one calm sentence under the fields. A busy server
 * (503) adds the wait counting down and offers the retry when it is over.
 */
export function ServerProblem({
  error,
  waitUntil,
  onRetry,
}: {
  /** What the submit rejected with, or null when it did not fail. */
  error: unknown;
  /** The clock time the server's wait ends at; undefined when it asked for none. */
  waitUntil: number | undefined;
  onRetry: () => void;
}) {
  const t = useMessages("account");
  const common = useMessages("common");
  const describe = useErrorMessage();
  const seconds = useSecondsUntil(waitUntil);
  if (error === null) return null;
  if (waitUntil !== undefined) {
    return (
      <div className="account__problem account__problem--busy">
        <p role="alert">
          {describe(error)} {seconds > 0 ? t("busy.wait", { count: seconds }) : t("busy.ready")}
        </p>
        <Button size="sm" variant="quiet" disabled={seconds > 0} onClick={onRetry}>
          {common("action.retry")}
        </Button>
      </div>
    );
  }
  return (
    <p className="account__problem" role="alert">
      {describe(error)}
    </p>
  );
}

/**
 * Runs a form's submit. One at a time; nothing is sent while a busy server's wait runs, whichever
 * way the submit was asked for (the form's button, Enter or the retry); and leaving the screen
 * cancels the call, so an answer that arrives later changes nothing. The action receives the
 * signal to pass to its calls.
 */
export function useSubmit(action: (call: { signal: AbortSignal }) => Promise<void>) {
  const clock = useClock();
  const [state, setState] = useState<{ busy: boolean; error: unknown; waitUntil: number | undefined }>({
    busy: false,
    error: null,
    waitUntil: undefined,
  });
  const running = useRef<AbortController | null>(null);
  const waitUntil = useRef<number | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      running.current?.abort();
    };
  }, []);
  const run = async () => {
    if (running.current !== null) return;
    if (waitUntil.current !== undefined && clock.now() < waitUntil.current) return;
    const attempt = new AbortController();
    running.current = attempt;
    waitUntil.current = undefined;
    setState({ busy: true, error: null, waitUntil: undefined });
    try {
      await action({ signal: attempt.signal });
      if (mounted.current) setState({ busy: false, error: null, waitUntil: undefined });
    } catch (cause) {
      // The screen is gone: there is nobody to tell.
      if (!mounted.current) return;
      const wait = serverWaitSeconds(cause);
      waitUntil.current = wait === undefined ? undefined : clock.now() + wait * 1000;
      setState({ busy: false, error: cause ?? new Error("failed"), waitUntil: waitUntil.current });
    } finally {
      if (running.current === attempt) running.current = null;
    }
  };
  return { ...state, run };
}

/** Something an account screen needed did not load: what failed, as a sentence, and a retry. */
export function LoadFailed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const common = useMessages("common");
  const describe = useErrorMessage();
  return (
    <>
      <p className="account__problem" role="alert">
        {describe(error)}
      </p>
      <PrimaryAction onClick={onRetry}>{common("action.retry")}</PrimaryAction>
    </>
  );
}

/**
 * Runs a call that confirms a link (an email, a place on the waitlist) once per `key` while
 * `enabled`, and reports how it went. Once, even when the screen mounts twice: confirming is a
 * write, and a link is spent by its first use.
 */
export function useOnce(
  key: string,
  enabled: boolean,
  run: () => Promise<unknown>,
): "idle" | "working" | "done" | "failed" {
  const [outcome, setOutcome] = useState<{ key: string; status: "done" | "failed" } | null>(null);
  const started = useRef<string | null>(null);
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    if (!enabled || started.current === key) return;
    started.current = key;
    latest.current().then(
      () => setOutcome({ key, status: "done" }),
      () => setOutcome({ key, status: "failed" }),
    );
  }, [key, enabled]);
  if (!enabled) return "idle";
  return outcome?.key === key ? outcome.status : "working";
}
