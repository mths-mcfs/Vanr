import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import * as runtimeMod from "@vanr/liquid-glass/controls/runtime";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Checkbox, SwitchControl } from "../src/components/Choice.tsx";

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let origGetContext: typeof HTMLCanvasElement.prototype.getContext;
let runtimeSpy: ReturnType<typeof spyOn> | null = null;
let invalidateCount = 0;

beforeAll(() => {
  GlobalRegistrator.register();
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  invalidateCount = 0;
  origGetContext = HTMLCanvasElement.prototype.getContext;
  // Report WebGL2 as available so useGlassCanvas registers with the runtime.
  HTMLCanvasElement.prototype.getContext = ((type: string) => {
    if (type === "webgl2") {
      return { getExtension: () => null } as unknown as WebGL2RenderingContext;
    }
    return null;
  }) as typeof HTMLCanvasElement.prototype.getContext;

  runtimeSpy = spyOn(runtimeMod, "getGlassRuntime").mockImplementation(async () => ({
    async createView() {
      return {
        invalidate: () => {
          invalidateCount += 1;
        },
        stats: () => ({ renders: 0, ms: 0 }),
        dispose: () => {},
      };
    },
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  runtimeSpy?.mockRestore();
  runtimeSpy = null;
  HTMLCanvasElement.prototype.getContext = origGetContext;
});

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("useGlassCanvas reactive invalidation in Choice controls", () => {
  test("does not invalidate on stable parent re-renders and repaints on checked/indeterminate/invalid changes", async () => {
    function Harness({
      tick,
      checked,
      swOn,
      invalid,
      disabled,
    }: {
      tick: number;
      checked: boolean | "indeterminate";
      swOn: boolean;
      invalid: boolean;
      disabled: boolean;
    }) {
      return (
        <div data-tick={tick}>
          <Checkbox
            label="Accept"
            checked={checked}
            aria-invalid={invalid}
            disabled={disabled}
            onCheckedChange={() => {}}
          />
          <SwitchControl
            checked={swOn}
            aria-invalid={invalid}
            disabled={disabled}
            onCheckedChange={() => {}}
          />
        </div>
      );
    }

    await act(async () => {
      root!.render(<Harness tick={0} checked={false} swOn={false} invalid={false} disabled={false} />);
    });
    await flushMicrotasks();

    // Reset counter after mount and perform 20 stable parent re-renders.
    invalidateCount = 0;
    for (let tick = 1; tick <= 20; tick++) {
      await act(async () => {
        root!.render(<Harness tick={tick} checked={false} swOn={false} invalid={false} disabled={false} />);
      });
    }
    expect(invalidateCount).toBe(0);

    // Controlled checkbox false -> true invalidates Checkbox once.
    await act(async () => {
      root!.render(<Harness tick={21} checked={true} swOn={false} invalid={false} disabled={false} />);
    });
    expect(invalidateCount).toBe(1);

    // Controlled checkbox true -> "indeterminate" invalidates Checkbox once.
    await act(async () => {
      root!.render(
        <Harness tick={22} checked="indeterminate" swOn={false} invalid={false} disabled={false} />,
      );
    });
    expect(invalidateCount).toBe(2);

    // Controlled switch false -> true invalidates SwitchControl once.
    await act(async () => {
      root!.render(
        <Harness tick={23} checked="indeterminate" swOn={true} invalid={false} disabled={false} />,
      );
    });
    expect(invalidateCount).toBe(3);

    // aria-invalid false -> true invalidates both controls.
    await act(async () => {
      root!.render(<Harness tick={24} checked="indeterminate" swOn={true} invalid={true} disabled={false} />);
    });
    expect(invalidateCount).toBe(5);

    // Another stable re-render causes 0 additional invalidations.
    await act(async () => {
      root!.render(<Harness tick={25} checked="indeterminate" swOn={true} invalid={true} disabled={false} />);
    });
    expect(invalidateCount).toBe(5);

    // Inline root style token changes invalidate controls even when parent re-renders with identical props.
    document.documentElement.style.setProperty("--vr-line-control", "#0000ff");
    await flushMicrotasks();
    expect(invalidateCount).toBe(7);

    // Subsequent stable parent re-renders still produce 0 extra invalidations.
    await act(async () => {
      root!.render(<Harness tick={26} checked="indeterminate" swOn={true} invalid={true} disabled={false} />);
    });
    expect(invalidateCount).toBe(7);
    document.documentElement.style.removeProperty("--vr-line-control");
  });
});
