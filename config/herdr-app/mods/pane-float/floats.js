// Floating panes: shared by this mod (toggle.js makes them, bar.js is their
// title bar) and sheet-tabs-nav (shows them with their tab), which has a copy
// of this file: mods can't import from another mod's folder. Keep the two
// files identical.
//
// A float belongs to the tab its pane was in. Herdr's overlay windows belong to
// the whole window, so the tab is emulated (like the Discuss windows of
// mods/questions): the registry shared(FLOATS) keeps terminal -> entry, and
// syncFloats() opens a float's window while its tab is shown and closes it
// otherwise (the bar also closes itself when another tab is shown).
//
// Entry: { state, tab, name, id, ...size (step, max, w, h, mw, mh) }.
//   id: the open window's, or null. Only valid in this run of this layout:
//   sheet-tabs-nav starts each copy with syncFloats({ fresh: true }), which
//   drops them all (a restart or a layout switch closed those windows).
//   state, moved on what panes() shows, never on a timer alone, so a slow
//   core (a remote machine) can't lose a terminal:
//   - "parking" { pane, since }: terminal.park sent; its old pane (pane) is
//     still listed until the core answers. Floating once that pane is gone
//     and the terminal has none; dropped if the terminal shows up in another
//     pane, or after PARK_GIVE_UP still in its pane (the park failed: it's
//     still tiled, nothing lost).
//   - "floating": no pane. Dropped if it gets one (pane-move, a peek's Keep)
//     or the terminal ends; its tab closed: tiled as a new tab ("docking").
//   - "docking" { place, since, rescued? }: terminal.keep sent, window closed.
//     Dropped once the terminal has a pane; back to "floating" (window again)
//     after DOCK_GIVE_UP without one.

import { spaces, panes, terminals, machines, shared, setShared, openOverlay, closeOverlay, run, notify } from "herdr";

export const FLOATS = "pane-float.windows";
export const DOCK = "pane-float.dock";
export const BAR_H = 30; // the title bar (bar.js)
export const GRIP = 6; // the resize strips (grip.js)
const PARK_GIVE_UP = 30000;
const DOCK_GIVE_UP = 15000;

// Window sizes (shares of the app window): −/+ step through these. Steps 0..3
// are the Discuss windows' (mods/discuss-bar, mods/questions: keep them alike);
// floats also go two smaller, steps -1 and -2 (negative so steps saved before
// keep their size). sizeAt(step) reads one.
const SMALLER = [[0.25, 0.3], [0.35, 0.4]];
const SIZES = [...SMALLER, [0.45, 0.5], [0.6, 0.65], [0.75, 0.8], [0.9, 0.92]];
export const MIN_STEP = -SMALLER.length;
export const MAX_STEP = SIZES.length - 1 - SMALLER.length;
export const DEFAULT_STEP = 1;
export const sizeAt = (step) => SIZES[(step ?? DEFAULT_STEP) - MIN_STEP] ?? SIZES[DEFAULT_STEP - MIN_STEP];

export const floats = () => shared(FLOATS) ?? {};
export const shownTab = () => spaces().find((s) => s.active)?.tabs.find((t) => t.active)?.id ?? null;

export function setFloat(terminal, value) {
  const all = { ...floats() };
  if (value) all[terminal] = value;
  else delete all[terminal];
  setShared(FLOATS, all);
}

// Opens (or, same key, replaces in place) a float's window: the title bar, the
// terminal with a resize strip on its right, and one along the bottom. Its
// size: entry.max fills the app window (its own key, so it opens at the top
// left and the floating spot is kept); else entry.w / entry.h (px, from a
// drag), else sizeAt(entry.step).
export function openFloat(terminal, entry) {
  const mod = (p, size) => ({ type: "block", size: { px: size }, content: { mod: "pane-float", props: { terminal, ...p } } });
  const [sw, sh] = sizeAt(entry.step);
  const id = openOverlay({
    kind: "window",
    ...(entry.max
      ? { key: `pane-float-max:${terminal}`, width: 1, height: 1, at: { x: 0, y: 0 } }
      : { key: `pane-float:${terminal}`, width: entry.w ?? sw, height: entry.h ?? sh }),
    layout: {
      type: "column",
      children: [
        mod({ tab: entry.tab, name: entry.name }, BAR_H),
        { type: "row", children: [{ type: "block", content: { terminal } }, mod({ grip: "right" }, GRIP)] },
        mod({ grip: "bottom" }, GRIP),
      ],
    },
  });
  setFloat(terminal, { ...entry, id });
}

// Tile a float back: close its window and give the terminal a pane (keep).
// The entry stays ("docking") until the pane shows, so a failed keep leaves
// it floating, not lost. target: the pane to tile beside (right/down).
export function dockFloat(terminal, place, target, rescued = false) {
  const f = floats()[terminal];
  if (!f) return;
  setFloat(terminal, { ...f, state: "docking", place, since: Date.now(), id: null, rescued });
  if (f.id) closeOverlay(f.id);
  if (place !== "tab" && target) {
    run("pane.focus", { pane: target });
    run("terminal.keep", { terminal, place });
  } else {
    run("terminal.keep", { terminal, place: "tab" });
  }
}

// A machine whose spaces may not be listed yet: its tabs can't be judged gone.
function machineReady(address) {
  const name = address.includes("/") ? address.split("/")[0] : null;
  if (name === null) return true;
  return machines().find((m) => m.name === name)?.layout === "ready";
}

// Brings every float in step with what's listed. Returns ms until a waiting
// state could give up (the caller re-renders then), or null.
export function syncFloats({ fresh = false } = {}) {
  let all = floats();
  if (!Object.keys(all).length) return null;
  if (fresh) {
    // Window ids of an earlier run or layout: those windows are closed (and
    // the ids may name other windows now). Dropped before any other check.
    all = Object.fromEntries(Object.entries(all).map(([k, f]) => [k, { ...f, id: null }]));
    setShared(FLOATS, all);
  }
  const live = new Set(terminals().map((t) => t.address));
  if (!live.size) return null; // live data not loaded yet
  const shown = shownTab();
  const ps = panes();
  const paneOf = (terminal) => ps.find((p) => p.terminal === terminal) ?? null;
  const tabs = new Set(spaces().flatMap((s) => s.tabs.map((t) => t.id)));
  const now = Date.now();
  let wake = null;
  const later = (ms) => (wake = Math.min(wake ?? Infinity, Math.max(ms, 50)));
  for (const terminal of Object.keys(all)) {
    if (!machineReady(terminal)) continue; // its terminals and tabs may not be listed yet
    const f = floats()[terminal];
    if (!f) continue;
    const drop = () => {
      if (f.id) closeOverlay(f.id);
      setFloat(terminal, null);
    };
    if (!live.has(terminal)) {
      drop();
      continue;
    }
    const pane = paneOf(terminal);
    const age = now - (f.since ?? 0);
    const state = f.state ?? "floating";
    if (state === "parking") {
      if (pane && pane.pane !== f.pane) {
        drop(); // moved elsewhere meanwhile
      } else if (pane) {
        if (age < PARK_GIVE_UP) later(PARK_GIVE_UP - age);
        else {
          drop(); // the park never happened: it's still tiled
          notify({ title: "Floating pane", body: `Couldn't float ${f.name || terminal}`, level: "warning", timeout: 4000 });
        }
      } else {
        setFloat(terminal, { ...f, state: "floating" });
        later(0); // its window follows on the next sync
      }
      continue;
    }
    if (state === "docking") {
      if (pane) {
        setFloat(terminal, null);
        if (f.rescued) notify({ title: "Floating pane", body: `Its tab closed; ${f.name || terminal} is a tab now`, level: "info", timeout: 4000 });
      } else if (age < DOCK_GIVE_UP) {
        later(DOCK_GIVE_UP - age);
      } else {
        setFloat(terminal, { ...f, state: "floating" });
        later(0);
        notify({ title: "Floating pane", body: `Couldn't tile ${f.name || terminal}; it's floating again`, level: "warning", timeout: 5000 });
      }
      continue;
    }
    // floating
    if (pane) {
      drop(); // tiled some other way
    } else if (!tabs.has(f.tab)) {
      dockFloat(terminal, "tab", null, true);
      later(0);
    } else if (shown === f.tab) {
      if (!f.id) openFloat(terminal, f);
    } else if (shown && f.id) {
      closeOverlay(f.id);
      setFloat(terminal, { ...f, id: null });
    }
  }
  return wake;
}
