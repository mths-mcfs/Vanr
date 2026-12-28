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

export function AccountPage({
  title,
  step,
  why,
  rows,
  children,
  after,
}: {
  title: string;
  step?: { current: number; total: number };
  why?: ReactNode;
  rows?: ReactNode;
  children?: ReactNode;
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
      <h1 className="account__title" tabIndex={-1} ref={heading}>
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
export const SERVER_WAIT_MAX_S = 60;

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
  error: unknown;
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
