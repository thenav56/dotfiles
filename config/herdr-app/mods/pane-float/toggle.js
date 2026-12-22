// The pane-float key: float the focused pane, or tile the focused floating one back.
// Bound in keys.json as `mod.open:pane-float` (mod+shift+f); the pane header
// (sheet-pane-nav) has a button that focuses its pane and opens this.
//
// Herdr has no floating panes, so a float is a window overlay holding the
// terminal (bar.js, a title bar on top to drag it by and tile it back).
// Floating: the terminal is parked (its pane goes, it keeps running), then
// shown in the window. It shows only while its tab is shown (floats.js), so a
// tab's only pane can't float: its tab would close.
//
// Tiling back: when the keyboard is in a floating terminal (focused().pane is
// null), this asks that window's bar to dock it (shared "pane-float.dock"):
// right of the focused pane of the shown tab.
//
// Live data is empty during init() of a freshly opened overlay, so this waits
// for it (like questions-toggle) and acts once, in a task.

import { div } from "gpui-kit";
import { props, closeOverlay, focused, panes, run, notify, setShared } from "herdr";
import { DOCK, openFloat } from "./floats.js";

export default class Toggle {
  init(_props, cx) {
    this.started = false;
    cx.timer.every(50, (cx) => this.start(cx));
  }

  dismiss() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  start(cx) {
    if (this.started || panes().length === 0) return;
    this.started = true;
    const f = focused();
    cx.spawn(async () => {
      try {
        this.toggle(f);
      } catch (e) {
        notify({ title: "Float pane", body: String(e?.message ?? e), level: "warning", timeout: 4000 });
      }
      this.dismiss();
    });
  }

  toggle(f) {
    if (!f) throw new Error("nothing focused");
    // A terminal with the keyboard but no pane: a floating window's (or a
    // layout terminal block's; no bar answers for those).
    if (!f.pane && f.terminal) {
      setShared(DOCK, { terminal: f.terminal, place: "right", at: Date.now() });
      return;
    }
    const info = panes().find((p) => p.pane === f.pane);
    if (!info?.terminal) throw new Error("the focused pane has no terminal");
    floatTerminal(info);
  }

  render(cx) {
    this.start(cx);
    return div();
  }
}

function floatTerminal(info) {
  const terminal = info.terminal;
  // Its tab must stay: the float lives on it (a lone pane's tab would close).
  if (panes().filter((p) => p.tab === info.tab).length < 2) throw new Error("the tab's only pane can't float");
  const name =
    info.name || ((info.program?.agent || info.program?.shell) && info.program.name) || (info.title !== terminal && info.title) || info.program?.name || terminal;
  // "parking" until its pane is gone (floats.js): a slow park can't lose it.
  run("terminal.park", { terminal });
  openFloat(terminal, { state: "parking", pane: info.pane, tab: info.tab, name, since: Date.now() });
}
