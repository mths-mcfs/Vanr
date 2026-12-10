// The agent's browser, live. Whoever may use the runner watches it at one frame a second; whoever took
// control drives it at fifteen: mouse, touch, keys with Ctrl or Cmd, drag and paste go to the agent's
// browser, and a native dialog the page opens (alert, confirm, prompt, leave warning) is theirs to answer.
import type { AnyRealtimeEvent, BrowserEventName } from "@vanr/client";
import { useRealtime } from "@vanr/client/react";
import { Button, Input } from "@vanr/ui";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
  type TouchEvent,
  useEffect,
  useId,
  useRef,
  useState,
  type WheelEvent,
} from "react";
import { useMessages } from "../../i18n/react.tsx";
import {
  applyLive,
  EMPTY_VIEW,
  keyEvents,
  type LiveDialog,
  type LiveView,
  modifiersOf,
  pagePoint,
  pasteEvents,
} from "./live-input.ts";

const LIVE_EVENTS: BrowserEventName[] = [
  "live_view.frame",
  "live_view.status",
  "live_view.dialog_waiting",
  "live_view.dialog",
  "live_view.ended",
  "live_view.unavailable",
];
/** Mouse and touch moving: at most one event this often, so the queue doesn't fill. */
const MOVE_MS = 50;
/** After a touch, the watcher's browser makes up mouse events: those don't go. */
const TOUCH_MOUSE_MS = 800;

export function LiveBrowser({
  agentId,
  agentName,
  meId,
}: {
  agentId: string;
  agentName: string;
  meId: string | undefined;
}) {
  const t = useMessages("agents");
  const realtime = useRealtime();
  const [view, setView] = useState<LiveView>(EMPTY_VIEW);
  const [watch, setWatch] = useState(0);
  const [text, setText] = useState("");
  const [address, setAddress] = useState<string | null>(null);
  const img = useRef<HTMLImageElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  /** The mouse buttons pressed on the screen and not yet let go. */
  const held = useRef(new Set<number>());
  const lastMove = useRef(0);
  const lastTouch = useRef(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `watch` asks the server again after the stream ended.
  useEffect(() => {
    if (!realtime) return;
    setView(EMPTY_VIEW);
    let shown: string | null = null;
    const onEvent = (event: AnyRealtimeEvent) => {
      let src: string | undefined;
      if (event.type === "live_view.frame" && event.payload.agentId === agentId) {
        src = URL.createObjectURL(new Blob([event.payload.image.slice()], { type: "image/jpeg" }));
        if (shown) URL.revokeObjectURL(shown);
        shown = src;
      }
      // The signal carries no text: the screen asks for it, and the server checks this person first.
      if (
        event.type === "live_view.dialog_waiting" &&
        event.payload.agentId === agentId &&
        event.payload.dialogId
      )
        realtime.fetchLiveDialog(agentId);
      setView((v) => applyLive(v, event, agentId, src));
    };
    const offs = LIVE_EVENTS.map((type) => realtime.on(type, onEvent as never));
    realtime.watchLiveView(agentId);
    return () => {
      for (const off of offs) off();
      realtime.unwatchLiveView(agentId);
      if (shown) URL.revokeObjectURL(shown);
    };
  }, [realtime, agentId, watch]);

  const inControl = meId !== undefined && view.mode === "control" && view.controllingUserId === meId;
  const send = (events: Record<string, unknown>[]) => {
    if (inControl && events.length > 0) realtime?.sendLiveViewInput(agentId, events);
  };
  const point = (e: { clientX: number; clientY: number }) =>
    pagePoint(e, img.current?.getBoundingClientRect(), view);
  const mods = (e: Parameters<typeof modifiersOf>[0]) => {
    const m = modifiersOf(e);
    return m ? { modifiers: m } : {};
  };
  const fromTouch = () => performance.now() - lastTouch.current < TOUCH_MOUSE_MS;
  const press = (action: "down" | "up", e: globalThis.MouseEvent | MouseEvent) => ({
    type: "mouse",
    action,
    ...point(e),
    button: e.button === 2 ? "right" : e.button === 1 ? "middle" : "left",
    buttons: e.buttons,
    clickCount: Math.min(Math.max(e.detail, 1), 3),
    ...mods(e),
  });
  const mouse = (action: "down" | "up") => (e: MouseEvent<HTMLDivElement>) => {
    if (!inControl || fromTouch()) return;
    e.preventDefault();
    if (action === "down") {
      e.currentTarget.focus({ preventScroll: true });
      held.current.add(e.button);
    } else held.current.delete(e.button);
    send([press(action, e)]);
  };
  // A button let go outside the screen: the page still gets its release, once, or it would stay held.
  const releaseOutside = useRef((_: globalThis.MouseEvent) => {});
  releaseOutside.current = (up) => {
    if (up.target instanceof Node && screenRef.current?.contains(up.target)) return;
    if (held.current.delete(up.button)) send([press("up", up)]);
  };
  useEffect(() => {
    const onUp = (up: globalThis.MouseEvent) => releaseOutside.current(up);
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, []);
  const move = (e: MouseEvent) => {
    if (!inControl || fromTouch()) return;
    const now = performance.now();
    if (now - lastMove.current < MOVE_MS) return;
    lastMove.current = now;
    send([{ type: "mouse", action: "move", ...point(e), buttons: e.buttons, ...mods(e) }]);
  };
  const wheel = (e: WheelEvent) => {
    if (!inControl) return;
    send([{ type: "wheel", ...point(e), dx: Math.round(e.deltaX), dy: Math.round(e.deltaY), ...mods(e) }]);
  };
  const touch = (e: TouchEvent) => {
    if (!inControl) return;
    const now = performance.now();
    lastTouch.current = now;
    const points = Array.from(e.touches)
      .slice(0, 5)
      .map((each) => ({ ...point(each), id: each.identifier % 32 }));
    const action =
      e.type === "touchstart"
        ? "start"
        : e.type === "touchcancel"
          ? "cancel"
          : e.type === "touchend" && points.length === 0
            ? "end"
            : "move";
    if (e.type === "touchmove") {
      if (now - lastMove.current < MOVE_MS) return;
      lastMove.current = now;
    }
    send([
      { type: "touch", action, points: action === "end" || action === "cancel" ? [] : points, ...mods(e) },
    ]);
  };
  const key = (e: KeyboardEvent) => {
    if (!inControl) return;
    const events = keyEvents(e);
    if (!events) return;
    e.preventDefault();
    send(events);
  };
  const paste = (e: ClipboardEvent) => {
    if (!inControl) return;
    const pasted = e.clipboardData.getData("text/plain");
    if (!pasted) return;
    e.preventDefault();
    send(pasteEvents(pasted));
  };

  const status = view.unavailable
    ? t(`live.unavailable.${view.unavailable}`)
    : view.ended
      ? t("live.ended")
      : view.src === null
        ? t("live.loading")
        : null;
  const label = t("live.label", { agent: agentName });

  return (
    <section
      className="live"
      aria-label={label}
      data-driver={inControl ? "you" : view.mode === "control" ? "other" : undefined}
    >
      <p className="live__driver" role="status">
        {inControl
          ? t("live.youDrive")
          : view.mode === "control"
            ? t("live.someoneDrives")
            : t("live.watching", { agent: agentName })}
      </p>
      {inControl ? (
        // Whoever has control goes to any public site, bank and e-mail included (the agent doesn't).
        <form
          className="live__bar"
          onSubmit={(e) => {
            e.preventDefault();
            const url = (address ?? view.url ?? "").trim();
            if (!url) return;
            send([{ type: "navigate", url }]);
            setAddress(null);
          }}
        >
          <Input
            mono
            aria-label={t("live.address")}
            value={address ?? view.url ?? ""}
            maxLength={4000}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setAddress(e.target.value)}
          />
          <Button variant="quiet" type="submit" size="sm" disabled={!(address ?? view.url)}>
            {t("live.go")}
          </Button>
        </form>
      ) : (
        view.url !== null && <p className="live__url">{view.url}</p>
      )}
      <div className="live__stage">
        {/* The screen relays the person's pointer and keys to the agent's browser, like the page it shows. */}
        <div
          ref={screenRef}
          className="live__screen"
          role="application"
          style={{ aspectRatio: `${view.width} / ${view.height}` }}
          tabIndex={inControl ? 0 : -1}
          aria-label={inControl ? t("live.screenControl") : label}
          onMouseDown={mouse("down")}
          onMouseUp={mouse("up")}
          onMouseMove={move}
          onWheel={wheel}
          onTouchStart={touch}
          onTouchMove={touch}
          onTouchEnd={touch}
          onTouchCancel={touch}
          onKeyDown={key}
          onPaste={paste}
          onContextMenu={(e) => inControl && e.preventDefault()}
        >
          {status !== null ? (
            <div className="live__empty">
              <p>{status}</p>
              {(view.ended || view.unavailable !== null) && (
                <Button size="sm" variant="quiet" onClick={() => setWatch((n) => n + 1)}>
                  {t("live.again")}
                </Button>
              )}
            </div>
          ) : (
            <img ref={img} src={view.src ?? undefined} alt={label} draggable={false} />
          )}
        </div>
        {view.dialog !== null && view.unavailable === null && (
          <DialogPanel
            key={view.dialog.id}
            dialog={view.dialog}
            inControl={inControl}
            onAnswer={(id, accept, promptText) =>
              send([{ type: "dialog", id, accept, ...(promptText !== undefined ? { promptText } : {}) }])
            }
          />
        )}
      </div>
      {inControl && (
        <form
          className="live__bar"
          onSubmit={(e) => {
            e.preventDefault();
            if (!text) return;
            send([{ type: "text", text }]);
            setText("");
          }}
        >
          <Input
            aria-label={t("live.type")}
            placeholder={t("live.type")}
            value={text}
            maxLength={2000}
            onChange={(e) => setText(e.target.value)}
          />
          <Button variant="quiet" type="submit" size="sm" disabled={!text}>
            {t("live.send")}
          </Button>
          <Button
            size="sm"
            variant="quiet"
            onClick={() =>
              send([
                { type: "key", action: "down", key: "Enter", code: "Enter" },
                { type: "key", action: "up", key: "Enter", code: "Enter" },
              ])
            }
          >
            {t("live.enter")}
          </Button>
        </form>
      )}
    </section>
  );
}

/**
 * The page's native dialog over the screen. Whoever drives answers it (the runner passes it to Chrome);
 * whoever only watches sees what the page asked and that the answer is the driver's.
 */
function DialogPanel({
  dialog,
  inControl,
  onAnswer,
}: {
  dialog: LiveDialog;
  inControl: boolean;
  onAnswer: (id: string, accept: boolean, promptText?: string) => void;
}) {
  const t = useMessages("agents");
  const [answer, setAnswer] = useState(dialog.defaultPrompt ?? "");
  const leaving = dialog.type === "beforeunload";
  const titleId = useId();
  const said = (
    <>
      <p id={titleId} className="live__dialog-title">
        {t(`live.dialog.${dialog.type}`)}
      </p>
      {dialog.message !== "" && <p className="live__dialog-message">{dialog.message}</p>}
    </>
  );
  if (!inControl)
    return (
      <div className="live__dialog" role="status">
        {said}
        <p className="page__muted">{t("live.dialog.driverAnswers")}</p>
      </div>
    );
  return (
    <div className="live__dialog" role="alertdialog" aria-labelledby={titleId}>
      {said}
      <form
        className="live__dialog-form"
        onSubmit={(e) => {
          e.preventDefault();
          onAnswer(dialog.id, true, dialog.type === "prompt" ? answer : undefined);
        }}
      >
        {dialog.type === "prompt" && (
          <Input
            aria-label={t("live.dialog.answer")}
            value={answer}
            maxLength={2000}
            onChange={(e) => setAnswer(e.target.value)}
          />
        )}
        <div className="live__dialog-actions">
          {dialog.type !== "alert" && (
            <Button variant="quiet" onClick={() => onAnswer(dialog.id, false)}>
              {t(leaving ? "live.dialog.stay" : "live.dialog.cancel")}
            </Button>
          )}
          <Button type="submit" variant="primary">
            {t(leaving ? "live.dialog.leave" : "live.dialog.ok")}
          </Button>
        </div>
      </form>
    </div>
  );
}
