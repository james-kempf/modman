// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUTTON, GamepadNav, startGamepadLoop } from "./gamepad";
import { setPad } from "./modality";
import { PAD_SKIP_ATTR } from "./spatial";

type Pad = { connected: boolean; buttons: { pressed: boolean }[]; axes: number[] };
const pad = (pressed: number[] = [], axes: number[] = [0, 0]): Pad => ({
  connected: true,
  buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.includes(i) })),
  axes,
});

/** navigator.getGamepads mocked to return whatever `state.pads` holds. */
function mockPads() {
  const state: { pads: (Pad | null)[] } = { pads: [] };
  Object.defineProperty(navigator, "getGamepads", {
    configurable: true,
    value: vi.fn(() => state.pads),
  });
  return state;
}

afterEach(() => {
  delete (navigator as { getGamepads?: unknown }).getGamepads;
  setPad(false);
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("gamepad mapping (mocked navigator.getGamepads)", () => {
  // Fails when B maps to "back" again (Escape's action, which focuses the view tab outside a dialog).
  it("A selects, B closes, once per press", () => {
    const s = mockPads();
    const nav = new GamepadNav();
    s.pads = [pad([BUTTON.A])];
    expect(nav.poll(0)).toEqual([{ type: "select" }]);
    // Held: no repeat.
    expect(nav.poll(16)).toEqual([]);
    s.pads = [pad([BUTTON.B])];
    expect(nav.poll(32)).toEqual([{ type: "close" }]);
    s.pads = [pad()];
    expect(nav.poll(48)).toEqual([]);
    s.pads = [pad([BUTTON.A])];
    expect(nav.poll(64)).toEqual([{ type: "select" }]);
  });

  // Fails when Start is unmapped, fires again while held, or reuses B's close action.
  it("Start toggles the menu, once per press", () => {
    const s = mockPads();
    const nav = new GamepadNav();
    s.pads = [pad([BUTTON.START])];
    expect(BUTTON.START).toBe(9);
    expect(nav.poll(0)).toEqual([{ type: "menu" }]);
    expect(nav.poll(16)).toEqual([]);
    s.pads = [pad()];
    expect(nav.poll(32)).toEqual([]);
    s.pads = [pad([BUTTON.START])];
    expect(nav.poll(48)).toEqual([{ type: "menu" }]);
  });

  it("shoulders switch tabs (LB previous, RB next)", () => {
    const s = mockPads();
    const nav = new GamepadNav();
    s.pads = [pad([BUTTON.RB])];
    expect(nav.poll(0)).toEqual([{ type: "tab", delta: 1 }]);
    s.pads = [pad([BUTTON.LB])];
    expect(nav.poll(16)).toEqual([{ type: "tab", delta: -1 }]);
  });

  // Fails when LT/RT are unmapped, fire again while held, or reuse the tab action (LB/RB's job).
  it("triggers page the view (LT previous, RT next), once per press", () => {
    const s = mockPads();
    const nav = new GamepadNav();
    s.pads = [pad([BUTTON.RT])];
    expect(nav.poll(0)).toEqual([{ type: "page", delta: 1 }]);
    expect(nav.poll(16)).toEqual([]);
    s.pads = [pad([BUTTON.LT])];
    expect(nav.poll(32)).toEqual([{ type: "page", delta: -1 }]);
  });

  // Fails when Y is unmapped or fires again while held.
  it("Y focuses search, once per press", () => {
    const s = mockPads();
    const nav = new GamepadNav();
    s.pads = [pad([BUTTON.Y])];
    expect(nav.poll(0)).toEqual([{ type: "search" }]);
    expect(nav.poll(16)).toEqual([]);
  });

  it("D-pad moves in four directions", () => {
    const s = mockPads();
    const nav = new GamepadNav();
    const seen = [BUTTON.UP, BUTTON.DOWN, BUTTON.LEFT, BUTTON.RIGHT].map((b, i) => {
      s.pads = [pad([b])];
      const a = nav.poll(i * 100);
      s.pads = [pad()];
      nav.poll(i * 100 + 50);
      return a;
    });
    expect(seen).toEqual([
      [{ type: "move", dir: "up" }],
      [{ type: "move", dir: "down" }],
      [{ type: "move", dir: "left" }],
      [{ type: "move", dir: "right" }],
    ]);
  });

  it("left stick moves past the deadzone only", () => {
    const s = mockPads();
    const nav = new GamepadNav();
    s.pads = [pad([], [0.3, 0.2])];
    expect(nav.poll(0)).toEqual([]);
    s.pads = [pad([], [0.1, 0.9])];
    expect(nav.poll(16)).toEqual([{ type: "move", dir: "down" }]);
    s.pads = [pad([], [-0.8, 0.1])];
    expect(nav.poll(32)).toEqual([{ type: "move", dir: "left" }]);
  });

  it("a held direction repeats after the delay", () => {
    const s = mockPads();
    const nav = new GamepadNav(undefined, { repeatDelay: 400, repeatEvery: 100 });
    s.pads = [pad([BUTTON.DOWN])];
    expect(nav.poll(0)).toHaveLength(1);
    expect(nav.poll(200)).toEqual([]);
    expect(nav.poll(400)).toEqual([{ type: "move", dir: "down" }]);
    expect(nav.poll(450)).toEqual([]);
    expect(nav.poll(500)).toEqual([{ type: "move", dir: "down" }]);
  });

  it("ignores disconnected and empty pad slots", () => {
    const s = mockPads();
    const nav = new GamepadNav();
    s.pads = [null, { ...pad([BUTTON.A]), connected: false }];
    expect(nav.poll(0)).toEqual([]);
  });

  it("the loop polls on animation frames once a pad connects", () => {
    const s = mockPads();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const got: unknown[] = [];
    const stop = startGamepadLoop((a) => got.push(a));
    expect(frames).toHaveLength(0);
    s.pads = [pad([BUTTON.A])];
    window.dispatchEvent(new Event("gamepadconnected"));
    frames.shift()!(0);
    expect(got).toEqual([{ type: "select" }]);
    stop();
  });

  // Fails when the diagnostic log (the only trace of what WebKitGTK exposes on a Deck) drops the pad's
  // id, mapping or button/axis counts, or skips the start/connect/disconnect lines.
  it("logs the exposed pads at start and on connect/disconnect", () => {
    const s = mockPads();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const lines: string[] = [];
    const stop = startGamepadLoop(() => {}, window, new GamepadNav(), (l) => lines.push(l));
    s.pads = [null, { ...pad(), axes: [0, 0, 0, 0], id: "Microsoft X-Box 360 pad 0", mapping: "standard" } as Pad];
    window.dispatchEvent(new Event("gamepadconnected"));
    s.pads = [];
    window.dispatchEvent(new Event("gamepaddisconnected"));
    expect(lines).toEqual([
      "start: api=yes pads=none",
      'gamepadconnected: api=yes pads=#1 "Microsoft X-Box 360 pad 0" mapping=standard buttons=17 axes=4',
      "gamepaddisconnected: api=yes pads=none",
    ]);
    stop();
  });

  // Fails when focus stays stranded on a tab controller mode just took out of navigation, or when the
  // waking D-pad press also moves on (skipping the panel's first control).
  it("the first pad press moves focus off a pad-skipped tab into its panel", () => {
    const s = mockPads();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    document.body.innerHTML = `<div role="tablist" data-nav-roving ${PAD_SKIP_ATTR}><button role="tab" tabindex="0" aria-controls="p">T</button></div><div id="p"><button>first</button><button>second</button></div>`;
    document.querySelector<HTMLElement>("[role=tab]")!.focus();
    const got: unknown[] = [];
    const stop = startGamepadLoop((a) => got.push(a));
    s.pads = [pad([BUTTON.DOWN])];
    window.dispatchEvent(new Event("gamepadconnected"));
    frames.shift()!(0);
    expect(document.activeElement?.textContent).toBe("first");
    expect(got).toEqual([]);
    stop();
  });
});
