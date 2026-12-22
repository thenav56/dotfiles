// Resize grips of a floating pane: a strip on the window's right edge
// (props.grip "right") and one along its bottom with the corner at its end
// ("bottom"). Herdr's overlay windows can't be resized by their edges, so a
// drag here reopens the window (same key: same spot) at the new size when the
// button is released; the size is kept in the float's registry entry (w, h).
//
// A drag starts from the window's size on screen, measured: the bottom strip
// spans its width, the right strip its height less the bar and the bottom
// strip (mw, mh in the entry).
// While maximized the strips do nothing (Restore first). −/+ in the bar go back
// to the fixed sizes.
// Props: { terminal, grip, overlay }.

import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { props, theme } from "herdr";
import { BAR_H, GRIP, floats, setFloat, openFloat } from "./floats.js";

const MIN_W = 320;
const MIN_H = 160;

export default class Grip {
  init() {
    this.terminal = props()?.terminal;
    this.edge = props()?.grip; // "right" | "bottom"
    this.drag = null; // { mode: "e" | "s" | "se", x, y, dx, dy }
  }

  // Remember the window's size in px (only one dimension per strip).
  measure(size) {
    const f = floats()[this.terminal];
    if (!f) return;
    const key = this.edge === "bottom" ? "mw" : "mh";
    const value = this.edge === "bottom" ? size.width : size.height + BAR_H + GRIP;
    if (f.max) return; // the app window's size, not the float's
    if (Math.abs((f[key] ?? 0) - value) > 1) setFloat(this.terminal, { ...f, [key]: Math.round(value) });
  }

  start(mode, e, cx) {
    cx.stop_propagation(); // else the press drags the window
    if (floats()[this.terminal]?.max) return; // maximized: Restore first
    this.drag = { mode, x: e.position.x, y: e.position.y, dx: 0, dy: 0 };
    cx.notify();
  }

  move(e, cx) {
    if (!this.drag) return;
    if (e.pressed_button !== "left") {
      this.drag = null; // released outside the app window
      cx.notify();
      return;
    }
    this.drag.dx = e.position.x - this.drag.x;
    this.drag.dy = e.position.y - this.drag.y;
  }

  end(e, cx) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    const dx = d.mode === "s" ? 0 : e.position.x - d.x;
    const dy = d.mode === "e" ? 0 : e.position.y - d.y;
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) {
      cx.notify();
      return;
    }
    const f = floats()[this.terminal];
    if (!f || f.max) return;
    // From the size on screen (measured), not the one asked for: the app
    // window may have shrunk since. Only the dragged direction changes (and
    // gets the minimum); the other keeps its step share or px size.
    // A px size asked for comes out a few px smaller (the window's frame): add
    // that back, so drags don't creep; a bigger gap is a squeezed window.
    const frame = (asked, measured) => (asked > 1 && asked - measured >= 0 && asked - measured <= 8 ? asked - measured : 0);
    const entry = { ...f };
    if (d.mode !== "s") {
      if (!f.mw) return; // not measured yet
      entry.w = Math.max(MIN_W, Math.round(f.mw + frame(f.w, f.mw) + dx));
    }
    if (d.mode !== "e") {
      if (!f.mh) return;
      entry.h = Math.max(MIN_H, Math.round(f.mh + frame(f.h, f.mh) + dy));
    }
    // Replaces this window (and this grip) in place.
    cx.spawn(async () => openFloat(this.terminal, entry));
  }

  handle(t, id, mode, el) {
    const active = this.drag?.mode === mode;
    return el
      .id(id)
      .bg(active ? t.accent : t.chrome)
      .hover((s) => s.bg(t.accent))
      .on_mouse_down("left", (e, cx) => this.start(mode, e, cx));
  }

  render(cx) {
    const t = theme();
    const root = (this.edge === "bottom" ? h_flex() : div())
      .id(`pf-grip-${this.edge}`)
      .size_full()
      .bg(t.chrome)
      .on_size_change((size) => this.measure(size))
      .on_window_mouse_move((e, cx) => this.move(e, cx))
      .on_window_mouse_up("left", (e, cx) => this.end(e, cx));
    if (this.edge === "bottom") {
      return root
        .child(this.handle(t, "pf-grip-s", "s", div().flex_1().h_full().cursor_ns_resize()))
        .child(this.handle(t, "pf-grip-se", "se", div().w(16).flex_none().h_full().cursor_nwse_resize()));
    }
    return root.child(this.handle(t, "pf-grip-e", "e", div().size_full().cursor_ew_resize()));
  }
}
