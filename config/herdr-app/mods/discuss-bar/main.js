// Title bar of a Discuss fork's floating window (opened by mods/questions):
// which question it is, Hide / Done / Close, and the grip to drag it by.
//
// Herdr's overlay windows belong to the whole window, not a tab, so the fork's
// tab is emulated here: when another tab is shown, the window closes itself and
// clears its entry in shared("questions.windows"); the question panel reopens
// it when its tab is shown again (unless it was hidden with Hide).
// Props: { terminal, tab, qid, title, overlay }.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { props, spaces, terminals, theme, shared, setShared, closeOverlay, hc, notify } from "herdr";

const WINDOWS = "questions.windows"; // fork address -> {id, tab, hidden?}; see mods/questions
// Same text as mods/questions' WRAP_UP.
const WRAP_UP = "Wrap up: post the discussion summary for the main session now (herdr-ask --discussion), as your instructions say.";

const shownTab = () => spaces().find((s) => s.active)?.tabs.find((t) => t.active)?.id ?? null;

function setWin(address, value) {
  const all = { ...(shared(WINDOWS) ?? {}) };
  if (value) all[address] = value;
  else delete all[address];
  setShared(WINDOWS, all);
}

export default class DiscussBar extends View {
  // No auto-focus: pane.focus can't reach a window's terminal block ("no such
  // pane"), and a window may focus only its own mod. A click focuses it.
  init() {
    this.closing = false;
    this.wrapping = false;
  }

  close(entry) {
    if (this.closing) return;
    this.closing = true;
    const { terminal, overlay } = props() ?? {};
    setWin(terminal, entry);
    if (overlay) closeOverlay(overlay);
  }

  button(t, id, label, tip, onClick) {
    return div()
      .id(id)
      .tooltip(tip)
      .flex_none()
      .px(8)
      .py(2)
      .rounded(5)
      .text_color(t.muted)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        onClick(cx);
        cx.notify();
      })
      .child(label);
  }

  render(cx) {
    const t = theme();
    const { terminal, tab, qid, title } = props() ?? {};
    // Live data is empty for a moment after opening; only act on a real answer.
    const shown = shownTab();
    if (shown && tab && shown !== tab) cx.timer.after(0, () => this.close(null));
    const term = terminals().find((x) => x.address === terminal);
    const st = term?.status ?? null;
    return h_flex()
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.surface)
      .border_b(1)
      .border_color(t.border)
      .text_size(12)
      .cursor_grab()
      .child(div().flex_none().text_color(t[st] ?? t.dim).child(st === "working" ? "◐" : "●"))
      .child(div().flex_none().font_semibold().text_color(t.foreground).child(`Discuss ${qid ?? ""}`))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(title ?? ""))
      .child(this.button(t, "hide", "Hide", "Hide this window; Show on the question card brings it back", () => this.close({ tab, hidden: true })))
      .child(
        this.button(t, "done", this.wrapping ? "summarizing…" : "Summarize", `Summarize into ${qid}'s answer box, then end the fork`, (cx) => {
          if (this.wrapping) return;
          this.wrapping = true;
          cx.spawn(async (cx) => {
            const r = await hc(["send", terminal, WRAP_UP]).catch((e) => ({ code: 1, stderr: String(e) }));
            if (r.code !== 0) {
              this.wrapping = false;
              notify({ title: "Discussion", body: (r.stderr || r.stdout || "hc send failed").trim(), level: "error", timeout: 6000 });
            }
            cx.notify();
          });
        }),
      )
      .child(
        this.button(t, "end", "End", "End the discussion without a summary", (cx) => {
          setWin(terminal, null);
          cx.spawn(async () => {
            await hc(["kill", terminal]).catch(() => null);
          });
        }),
      );
  }
}
