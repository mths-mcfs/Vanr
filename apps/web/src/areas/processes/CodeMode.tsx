// The code view of a spec, in one group: the spec as JSON in CodeMirror. Each change is read at once: a text that
// is a spec replaces the working copy, and its problems are underlined where they are and listed under the editor.
// A text that is not one (broken JSON, a field of the wrong shape) leaves the working copy as it was and hands the
// screen that text with its problems, which then keeps the person here until they fix it or put the code back.
// The screen keeps the text, so the view opens on it again after the person looks at a sub-view. For a person who
// may not change the process the text is locked and nothing is handed back.
import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { type Diagnostic, setDiagnostics } from "@codemirror/lint";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { Group } from "@vanr/ui";
import { useEffect, useId, useRef, useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { FORMULA_THEME } from "../files/bases/FormulaEditor.tsx";
import { type CodeProblem, type CodeReading, lineOf, readCode, specToCode } from "./code.ts";
import { useIssueText } from "./shared.tsx";
import {
  EFFECT_CLASSES,
  EFFORTS,
  MUTATE_OPERATIONS,
  MUTATE_TARGETS,
  type ProcessSpec,
  STEP_KINDS,
  TRIGGER_KINDS,
} from "./spec.ts";

/** The words the spec is written with, offered as the person types inside quotes. */
const WORDS = [
  ...new Set([
    ...[
      "version",
      "name",
      "description",
      "triggers",
      "entry",
      "steps",
      "edges",
      "caps",
      "kind",
      "event",
      "match",
    ],
    ...["id", "title", "config", "context", "model", "ui", "from", "to", "when", "x", "y"],
    ...[
      "source",
      "baseId",
      "viewId",
      "limit",
      "instructions",
      "agentId",
      "action",
      "policyPageIds",
      "question",
    ],
    ...["sectorIds", "durationMs", "timeoutMs", "service", "effect", "input", "target", "operation"],
    ...["wikiPages", "bases", "memory", "effort", "maxTokens", "maxCostCents", "maxAttempts"],
    ...STEP_KINDS,
    ...TRIGGER_KINDS,
    ...EFFECT_CLASSES,
    ...MUTATE_TARGETS,
    ...MUTATE_OPERATIONS,
    ...EFFORTS,
  ]),
];

export function completeSpecWord(context: CompletionContext): CompletionResult | null {
  const word = context.matchBefore(/"[A-Za-z0-9_]*/);
  if (word === null || (word.from === word.to && !context.explicit)) return null;
  const options: Completion[] = WORDS.map((label) => ({ label: `"${label}"`, apply: `"${label}"` }));
  return {
    from: word.from,
    to: word.to + (context.state.sliceDoc(word.to, word.to + 1) === '"' ? 1 : 0),
    options,
  };
}

/** A code text that is not a spec, with what is wrong with it. */
export type BrokenCode = { text: string; problems: CodeProblem[] };

const locked = (readOnly: boolean) => [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];

export function CodeMode({
  spec,
  broken,
  readOnly,
  onChange,
  onBlocked,
}: {
  spec: ProcessSpec;
  /** The text the view was left with when it was not a spec; the view opens on it instead of `spec`. */
  broken: BrokenCode | null;
  /** Locks the text: nothing typed, nothing handed back. */
  readOnly: boolean;
  onChange: (spec: ProcessSpec) => void;
  /** The text that is not a spec with its problems, or null once the text is one again. */
  onBlocked: (broken: BrokenCode | null) => void;
}) {
  const t = useMessages("processes");
  const issueText = useIssueText();
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  /** The spec this editor's text says: a spec from anywhere else replaces the text. */
  const written = useRef(spec);
  const latest = useRef({ onChange, onBlocked, readOnly });
  const lock = useRef(new Compartment());
  const [reading, setReading] = useState<{ text: string; result: CodeReading }>(() => {
    const text = broken?.text ?? specToCode(spec);
    return { text, result: readCode(text) };
  });

  const syntaxText = (problem: Extract<CodeProblem, { kind: "syntax" }>) =>
    problem.error.kind === "end"
      ? t("code.syntax.end")
      : problem.error.kind === "trailing"
        ? t("code.syntax.trailing")
        : t("code.syntax.unexpected", { char: problem.error.char === "" ? "∅" : problem.error.char });
  const message = (problem: CodeProblem) =>
    problem.kind === "syntax" ? syntaxText(problem) : issueText(problem.issue);
  latest.current = { onChange, onBlocked, readOnly };

  const read = (text: string) => {
    const result = readCode(text);
    setReading({ text, result });
    if (latest.current.readOnly) return;
    if (result.ok) {
      written.current = result.spec;
      latest.current.onBlocked(null);
      latest.current.onChange(result.spec);
    } else latest.current.onBlocked({ text, problems: result.problems });
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: the editor is made once and holds its own text.
  useEffect(() => {
    if (box.current === null) return;
    const editor = new EditorView({
      parent: box.current,
      state: EditorState.create({
        doc: reading.text,
        extensions: [
          history(),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          autocompletion({ override: [completeSpecWord], icons: false }),
          lock.current.of(locked(readOnly)),
          EditorView.theme(FORMULA_THEME),
          EditorView.theme({ ".cm-content": { minHeight: "calc(16 * var(--vr-text-sm-lh))" } }),
          EditorView.contentAttributes.of({
            "aria-labelledby": `${id}-label`,
            "aria-describedby": `${id}-problems`,
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) read(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = editor;
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, []);

  // The problems underlined in place, once the editor's own update is over. The text decides them; the words
  // follow the language, which does not change while the editor is open.
  // biome-ignore lint/correctness/useExhaustiveDependencies: redrawn only when the reading changes.
  useEffect(() => {
    const editor = view.current;
    if (editor === null) return;
    const diagnostics: Diagnostic[] = reading.result.problems.map((problem) => ({
      from: Math.min(problem.from, editor.state.doc.length),
      to: Math.min(Math.max(problem.to, problem.from), editor.state.doc.length),
      severity: reading.result.ok ? "warning" : "error",
      message: message(problem),
    }));
    editor.dispatch(setDiagnostics(editor.state, diagnostics));
  }, [reading]);

  useEffect(() => {
    view.current?.dispatch({ effects: lock.current.reconfigure(locked(readOnly)) });
  }, [readOnly]);

  // A spec that came from elsewhere (a version opened, a draft kept) replaces the text.
  useEffect(() => {
    const editor = view.current;
    if (editor === null || spec === written.current) return;
    written.current = spec;
    const text = specToCode(spec);
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: text } });
  }, [spec]);

  const problems = reading.result.problems;
  return (
    <Group className="processes__code">
      <div className="processes__field-row">
        <p id={`${id}-label`} className="processes__code-label">
          {t("code.label")}
        </p>
        <p className="processes__hint">{t("code.hint")}</p>
      </div>
      <div ref={box} className="processes__code-editor" />
      <div
        id={`${id}-problems`}
        role={reading.result.ok ? "status" : "alert"}
        className="processes__field-row processes__code-problems"
      >
        {problems.length === 0 ? (
          <p className="processes__ok">{t("code.clean")}</p>
        ) : (
          <>
            <p className="processes__code-verdict">
              {reading.result.ok ? t("code.issues") : t("code.blocked")}
            </p>
            <ul className="processes__issues" aria-label={t("code.problems")}>
              {problems.map((problem, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: problems have no id and keep their order.
                <li key={index}>
                  {t("code.line", { line: lineOf(reading.text, problem.from) })} {message(problem)}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </Group>
  );
}
