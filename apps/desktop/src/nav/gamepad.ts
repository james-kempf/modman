// SPDX-License-Identifier: GPL-3.0-or-later
// Gamepad API polling -> navigation actions (standard mapping):
// A select, B closes the topmost dialog (nothing without one), Y focus the view's search, Start toggles the Start menu, LB/RB previous/next tab
// (a dialog's tabs while one is open), LT/RT previous/next page of the
// view's listing (Browse), D-pad or left stick move, right stick
// scrolls (smoothly, every frame, in proportion to the deflection).
// Directions repeat while held; buttons fire once per press.

import type { NavAction } from "./actions";
import { navArbiter, type NavArbiter, type NavInput } from "./arbiter";
import { isPad, setModality, setPad } from "./modality";
import { leavePadSkipped, type Dir } from "./spatial";

export const BUTTON = { A: 0, B: 1, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, START: 9, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 } as const;

/** Right stick deflection below this scrolls nothing. */
const SCROLL_DEADZONE = 0.15;
/** Scroll speed at full deflection, in px per ms (1 = 1000 px/s). */
const SCROLL_PX_PER_MS = 1;
/** A frame gap longer than this (a throttled or paused loop) scrolls at most this much. */
const MAX_FRAME_MS = 50;

export interface GamepadNavOptions {
  /** Stick deflection that counts as a direction. */
  deadzone?: number;
  /** ms before a held direction starts repeating. */
  repeatDelay?: number;
  /** ms between repeats. */
  repeatEvery?: number;
  /** ms within which a key and a pad reporting the same input count as one press (sets the arbiter's window). */
  dupWindow?: number;
  /** ms an input may read as released (pads handing over) and still continue the same hold. */
  releaseGrace?: number;
  /** Shared with installKeyboardNav; defaults to the app-wide one. */
  arbiter?: NavArbiter;
}

type PadLike = Pick<Gamepad, "buttons" | "axes" | "connected">;
export type GetPads = () => ReadonlyArray<PadLike | null>;

const defaultPads: GetPads = () =>
  typeof navigator !== "undefined" && navigator.getGamepads ? navigator.getGamepads() : [];

const pressed = (p: PadLike, i: number) => !!p.buttons[i]?.pressed;

export class GamepadNav {
  private held = new Map<NavInput, Set<number>>();
  private released = new Map<NavInput, { at: number; on: Set<number> }>();
  private dir: Dir | null = null;
  private dirSince = 0;
  private lastRepeat = 0;
  /** Fractional scroll pixels not yet applied (scrollTop takes whole pixels). */
  private scrollRem = 0;
  private lastPoll: number | null = null;
  private readonly deadzone: number;
  private readonly repeatDelay: number;
  private readonly repeatEvery: number;
  private readonly releaseGrace: number;
  readonly arbiter: NavArbiter;

  constructor(
    private readonly getPads: GetPads = defaultPads,
    opts: GamepadNavOptions = {},
  ) {
    this.deadzone = opts.deadzone ?? 0.5;
    this.repeatDelay = opts.repeatDelay ?? 400;
    this.repeatEvery = opts.repeatEvery ?? 120;
    this.releaseGrace = opts.releaseGrace ?? 50;
    this.arbiter = opts.arbiter ?? navArbiter;
    if (opts.dupWindow !== undefined) this.arbiter.dupWindow = opts.dupWindow;
  }

  /** Read every connected pad; returns the actions triggered since the last poll. */
  poll(now: number): NavAction[] {
    // Input -> indices of the pads holding it.
    const down = new Map<NavInput, Set<number>>();
    const hold = (k: NavInput, i: number) => down.set(k, (down.get(k) ?? new Set()).add(i));
    let dir: Dir | null = null;
    let stick = 0;
    for (const [i, p] of Array.from(this.getPads()).entries()) {
      if (!p?.connected) continue;
      for (const b of ["A", "B", "Y", "LB", "RB", "LT", "RT"] as const) if (pressed(p, BUTTON[b])) hold(b, i);
      if (pressed(p, BUTTON.START)) hold("Start", i);
      if (!stick) stick = rightStickY(p);
      if (dir) continue;
      dir = this.direction(p);
      if (dir) hold(dir, i);
    }
    for (const [k, on] of this.held) if (!down.has(k)) this.released.set(k, { at: now, on });
    // Steam's virtual pad and the physical pad can hand a press over with a
    // frame of neither: the same input back on another pad within the grace
    // continues the hold. Same pad = a real second press.
    const resumed = (k: NavInput) => {
      const r = this.released.get(k);
      if (!r || now - r.at >= this.releaseGrace) return false;
      return [...(down.get(k) ?? [])].some((i) => !r.on.has(i));
    };
    const edge = (k: NavInput) => down.has(k) && !this.held.has(k) && !resumed(k);

    const out: NavAction[] = [];
    // A new press the keyboard (Steam Input keys) already reported is dropped.
    const emit = (k: NavInput, a: NavAction) => {
      if (this.arbiter.padIsDuplicate(k, now)) return;
      this.arbiter.notePad(k, now);
      out.push(a);
    };
    if (edge("A")) emit("A", { type: "select" });
    if (edge("B")) emit("B", { type: "close" });
    if (edge("Y")) emit("Y", { type: "search" });
    if (edge("LB")) emit("LB", { type: "tab", delta: -1 });
    if (edge("RB")) emit("RB", { type: "tab", delta: 1 });
    if (edge("LT")) emit("LT", { type: "page", delta: -1 });
    if (edge("RT")) emit("RT", { type: "page", delta: 1 });
    if (edge("Start")) emit("Start", { type: "menu" });
    this.held = down;
    this.arbiter.notePoll(new Set(down.keys()), now);

    if (dir !== this.dir) {
      this.dir = dir;
      if (dir && !resumed(dir)) {
        this.dirSince = now;
        this.lastRepeat = now;
        emit(dir, { type: "move", dir });
      }
    } else if (dir && now - this.dirSince >= this.repeatDelay && now - this.lastRepeat >= this.repeatEvery) {
      // Own repeats are never dropped; they only refresh the arbiter.
      this.lastRepeat = now;
      this.arbiter.notePad(dir, now);
      out.push({ type: "move", dir });
    }
    const dy = this.scrollStep(stick, now);
    if (dy) out.push({ type: "scroll", dy });
    return out;
  }

  /**
   * Whole pixels to scroll this frame for the right stick at `v` (-1..1, up is
   * negative): quadratic response for fine control near the centre, time-based
   * so the speed does not depend on the frame rate, remainder carried over.
   */
  private scrollStep(v: number, now: number): number {
    const dt = this.lastPoll === null ? 0 : Math.min(now - this.lastPoll, MAX_FRAME_MS);
    this.lastPoll = now;
    if (!v) {
      this.scrollRem = 0;
      return 0;
    }
    this.scrollRem += Math.sign(v) * v * v * SCROLL_PX_PER_MS * dt;
    const whole = Math.trunc(this.scrollRem);
    this.scrollRem -= whole;
    return whole;
  }

  private direction(p: PadLike): Dir | null {
    if (pressed(p, BUTTON.UP)) return "up";
    if (pressed(p, BUTTON.DOWN)) return "down";
    if (pressed(p, BUTTON.LEFT)) return "left";
    if (pressed(p, BUTTON.RIGHT)) return "right";
    // Some pads report the d-pad as a hat axis pair (6, 7) instead of buttons.
    const hx = p.axes[6] ?? 0;
    const hy = p.axes[7] ?? 0;
    if (Math.max(Math.abs(hx), Math.abs(hy)) >= 0.5) {
      if (Math.abs(hx) > Math.abs(hy)) return hx > 0 ? "right" : "left";
      return hy > 0 ? "down" : "up";
    }
    const x = p.axes[0] ?? 0;
    const y = p.axes[1] ?? 0;
    if (Math.max(Math.abs(x), Math.abs(y)) < this.deadzone) return null;
    if (Math.abs(x) > Math.abs(y)) return x > 0 ? "right" : "left";
    return y > 0 ? "down" : "up";
  }
}

/** The right stick's vertical deflection past the deadzone, rescaled to -1..1 (0 when inside it). */
function rightStickY(p: PadLike): number {
  const y = p.axes[3] ?? 0;
  if (Math.abs(y) < SCROLL_DEADZONE) return 0;
  return (y - Math.sign(y) * SCROLL_DEADZONE) / (1 - SCROLL_DEADZONE);
}

/**
 * Poll on animation frames while a pad is connected. Returns a stop function.
 * WebKitGTK only exposes a pad after its first button press, so the loop
 * starts on `gamepadconnected` (and right away if one is already there).
 */
export function startGamepadLoop(
  dispatch: (a: NavAction) => void,
  win: Window = window,
  nav: GamepadNav = new GamepadNav(),
  log: (line: string) => void = () => {},
): () => void {
  // Diagnostic: what the webview exposes (a Steam Input pad that never shows up here is a backend issue).
  const report = (what: string) => log(`${what}: ${describePads(win)}`);
  const onPadEvent = (e: Event) => report(e.type);
  let frame = 0;
  let running = false;
  const tick = () => {
    const actions = nav.poll(win.performance.now());
    // Gamepad input fires no key event: switch the focus ring on here (scrolling alone does not).
    let woke = false;
    if (actions.some((a) => a.type !== "scroll")) {
      setModality("nav", win.document);
      const was = isPad(win.document);
      setPad(true, win.document);
      // Controller mode hides most tabs from focus: focus left on one moves into its panel, and that
      // counts as this press's move (a D-pad press then would skip past the panel's first control).
      woke = !was && leavePadSkipped(win.document);
    }
    for (const a of actions) if (!(woke && a.type === "move")) dispatch(a);
    frame = win.requestAnimationFrame(tick);
  };
  const start = () => {
    if (running) return;
    running = true;
    frame = win.requestAnimationFrame(tick);
  };
  const stopLoop = () => {
    const any = defaultPadsOf(win).some((p) => p?.connected);
    if (!any && running) {
      running = false;
      win.cancelAnimationFrame(frame);
      // No pad left: nothing may keep swallowing keys.
      nav.arbiter.reset();
    }
  };
  win.addEventListener("gamepadconnected", onPadEvent);
  win.addEventListener("gamepaddisconnected", onPadEvent);
  win.addEventListener("gamepadconnected", start);
  win.addEventListener("gamepaddisconnected", stopLoop);
  report("start");
  if (defaultPadsOf(win).some((p) => p?.connected)) start();
  return () => {
    win.removeEventListener("gamepadconnected", onPadEvent);
    win.removeEventListener("gamepaddisconnected", onPadEvent);
    win.removeEventListener("gamepadconnected", start);
    win.removeEventListener("gamepaddisconnected", stopLoop);
    running = false;
    win.cancelAnimationFrame(frame);
    nav.arbiter.reset();
  };
}

function defaultPadsOf(win: Window): ReadonlyArray<Gamepad | null> {
  const n = win.navigator;
  return n.getGamepads ? Array.from(n.getGamepads()) : [];
}

/** One line: whether the Gamepad API exists, then each exposed pad's slot, id, mapping and counts. */
function describePads(win: Window): string {
  if (!win.navigator.getGamepads) return "api=no";
  const pads = defaultPadsOf(win).flatMap((p, i) =>
    p ? [`#${i} ${JSON.stringify(p.id)} mapping=${p.mapping || '""'} buttons=${p.buttons.length} axes=${p.axes.length}`] : [],
  );
  return `api=yes pads=${pads.join("; ") || "none"}`;
}
