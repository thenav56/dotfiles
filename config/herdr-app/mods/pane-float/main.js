// Floating panes. Herdr has no floating panes, so a float is a window overlay
// holding the terminal, shown only while its tab is (floats.js). This one mod
// is both of its views (mods can't import from each other's folders):
//   - opened by `mod.open:pane-float` (mod+shift+f, the pane header's float
//     button): toggle.js floats the focused pane, or tiles a focused float back;
//   - inside a float's window: bar.js, its title bar (props.terminal), and
//     grip.js, its resize strips (props.grip).

import { props } from "herdr";
import { View } from "gpui-kit";
import Toggle from "./toggle.js";
import Bar from "./bar.js";
import Grip from "./grip.js";

export default class PaneFloat extends View {
  init(p, cx) {
    const own = props();
    this.role = own?.grip ? new Grip() : own?.terminal ? new Bar() : new Toggle();
    this.role.init(p, cx);
  }

  render(cx) {
    return this.role.render(cx);
  }
}
