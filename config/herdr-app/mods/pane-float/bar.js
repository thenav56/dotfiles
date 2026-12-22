// Title bar of a floating pane (the window overlay floats.js opens).
// Drag it to move the window. Its buttons tile the terminal back into the
// shown tab: right of / below the focused pane, or as a new tab. The
// pane-float key (mod+shift+f) on a floating terminal asks for "right" through
// shared "pane-float.dock", which the bar holding that terminal answers.
//
// Tiling: dockFloat (floats.js) closes the window, then terminal.keep gives
// the terminal a pane, right/down of the tab's focused pane (or the one
// focused last, while the float has the keyboard); a tab with no panes gets
// it as a new tab. The registry entry stays until the pane shows.
//
// The window closes itself when another tab is shown (sheet-tabs-nav reopens it
// with its tab, see floats.js), when its terminal ends (Herdr does that), and
// when the terminal has a pane again some other way (pane-move, a peek's
// Keep). No auto-focus: pane.focus can't reach a window's terminal; a click
// focuses it.
// Sizes, as the Discuss windows (mods/discuss-bar): − / + step through sizes
// (dropping a size dragged with the grips), Max (or a double-click on the bar)
// fills the app window. Each reopens the window at the new size; the size is
// kept in the float's registry entry (step, max, w, h).
// Props: { terminal, tab, name, overlay }.

import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { props, closeOverlay, panes, terminals, run, theme, shared, setShared } from "herdr";
import { DOCK, MIN_STEP, MAX_STEP, DEFAULT_STEP, floats, setFloat, shownTab, openFloat, dockFloat } from "./floats.js";

export default class Bar {
  init(_props, cx) {
    this.terminal = props()?.terminal;
    this.opened = Date.now();
    this.done = false;
    this.lastPane = null; // the pane last focused in its tab: tile beside it
  }

  // Close this window (the registry entry stays: syncFloats owns it) when
  // another tab is shown, or when this terminal isn't floating any more
  // (tiling back, or it got a pane some other way).
  settle(cx) {
    if (this.done || !this.terminal || !terminals().length) return;
    const shown = shownTab();
    const tab = props()?.tab;
    const focusedHere = panes().find((p) => p.focused && p.tab === tab);
    if (focusedHere) this.lastPane = focusedHere.pane;
    const f = floats()[this.terminal];
    const away = shown && tab && shown !== tab;
    const over = !f || f.state === "docking" || ((f.state ?? "floating") === "floating" && panes().some((p) => p.terminal === this.terminal));
    if (!away && !over) return;
    this.done = true;
    const terminal = this.terminal;
    const id = props()?.overlay;
    cx.spawn(async () => {
      const now = floats()[terminal];
      if (now?.id === id) setFloat(terminal, { ...now, id: null });
      if (id) closeOverlay(id);
    });
  }

  // While the float has the keyboard no pane is marked focused, so the tab's
  // pane focused last (seen in settle) is the one it goes beside.
  dock(place) {
    if (this.done || !this.terminal) return;
    this.done = true;
    const tab = props()?.tab ?? shownTab();
    const inTab = panes().filter((p) => p.tab === tab);
    const target = inTab.find((p) => p.focused) || inTab.find((p) => p.pane === this.lastPane) || inTab.find((p) => p.terminal) || inTab[0];
    dockFloat(this.terminal, place, target?.pane ?? null);
  }

  // A dock request from the pane-float key, for this terminal. Ignores ones
  // from before this window opened (shared values are persisted).
  answer(cx) {
    const sig = shared(DOCK);
    if (!sig || sig.terminal !== this.terminal || !(sig.at >= this.opened - 1000)) return;
    cx.spawn(async () => {
      setShared(DOCK, null);
      this.dock(sig.place || "right");
    });
  }

  // Reopens this window at a new size. Same key: replaced in place. Max
  // toggled: another key, so the old window is closed after the new one is up.
  resize(change) {
    const f = floats()[this.terminal];
    if (this.done || !f) return;
    const next = { ...f, ...change };
    const was = props()?.overlay;
    openFloat(this.terminal, next);
    if (was && Boolean(f.max) !== Boolean(next.max)) closeOverlay(was);
  }

  step(by) {
    const f = floats()[this.terminal];
    if (!f) return;
    const now = f.step ?? DEFAULT_STEP;
    const step = Math.max(MIN_STEP, Math.min(MAX_STEP, now + by));
    if (f.max || step !== now || f.w != null) this.resize({ step, max: false, w: null, h: null });
  }

  toggleMax() {
    this.resize({ max: !floats()[this.terminal]?.max });
  }

  control(t, id, child, tip, act) {
    return div()
      .id(id)
      .tooltip(tip)
      .flex_none()
      .px(5)
      .py(2)
      .rounded(4)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        act();
      })
      .child(child);
  }

  button(t, id, icon, tip, place) {
    return div()
      .id(id)
      .tooltip(tip)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.dock(place);
      })
      .child(svg(icon).size(14));
  }

  render(cx) {
    this.settle(cx);
    this.answer(cx);
    const t = theme();
    const info = terminals().find((x) => x.address === this.terminal);
    const name = props()?.name || info?.name || info?.program?.name || this.terminal || "terminal";
    const pic = info?.program?.icon;
    const max = Boolean(floats()[this.terminal]?.max);
    return h_flex()
      .id("pane-float-bar")
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.chrome)
      .border_b_1()
      .border_color(t.border)
      .text_size(12.5)
      .cursor_grab()
      .on_mouse_down("left", (e, cx) => {
        if (e.click_count !== 2) return;
        cx.stop_propagation();
        this.toggleMax();
      })
      .child(
        pic && info.program.tint
          ? svg(pic).size(14).flex_none().text_color(t.muted)
          : svg("mods/workspace-chrome/terminal.svg").size(14).flex_none().text_color(t.muted),
      )
      .child(div().flex_1().truncate().font_medium().text_color(t.foreground).child(name))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(this.terminal || ""))
      .child(this.control(t, "pf-smaller", "−", "Smaller window", () => this.step(-1)))
      .child(this.control(t, "pf-bigger", "+", "Bigger window", () => this.step(1)))
      // Same icons as the pane header's zoom button (mods/sheet-pane-nav).
      .child(this.control(t, "pf-max", svg(`mods/pane/${max ? "unzoom" : "zoom"}.svg`).size(14), max ? "Back to the floating size (or double-click the bar)" : "Fill the app window (or double-click the bar)", () => this.toggleMax()))
      .child(div().flex_none().w(1).h(14).bg(t.border))
      .child(this.button(t, "pf-right", "mods/workspace-chrome/panel-right.svg", "Tile right (mod+shift+f)", "right"))
      .child(this.button(t, "pf-down", "mods/workspace-chrome/panel-bottom.svg", "Tile below", "down"))
      .child(this.button(t, "pf-tab", "mods/pane-float/tab.svg", "Tile as new tab", "tab"));
  }
}
