// Title bar of a Discuss fork's floating window (opened by mods/questions):
// which question it is, Hide / Done / Close, and the grip to drag it by.
//
// Herdr's overlay windows belong to the whole window, not a tab, so the fork's
// tab is emulated here: when another tab is shown, the window closes itself and
// clears its entry in shared("questions.windows"); the question panel reopens
// it when its tab is shown again (unless it was hidden with Hide).
// Overlay windows can't be resized by dragging an edge, so − / + step through
// SIZES and Max (or a double-click on the bar) fills the app window; both
// reopen the window at the new size. The choice is kept per fork in
// shared("questions.windowSize") so a reopen keeps it.
// Props: { terminal, tab, qid, title, overlay }.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { props, spaces, terminals, theme, shared, setShared, openOverlay, closeOverlay, hc, notify, window } from "herdr";

const WINDOWS = "questions.windows"; // fork address -> {id, tab, hidden?}; see mods/questions
// Same text as mods/questions' WRAP_UP.
const WRAP_UP = "Wrap up: post the discussion summary for the main session now (herdr-ask --discussion), as your instructions say.";
// Keep SIZE_KEY, SIZES, sizeOf and discussWindow in step with mods/questions.
const SIZE_KEY = "questions.windowSize"; // fork address -> {step, max?}
const SIZES = [[0.45, 0.5], [0.6, 0.65], [0.75, 0.8], [0.9, 0.92]];
const DEFAULT_STEP = 1;
const sizeOf = (address) => ({ step: DEFAULT_STEP, max: false, ...(shared(SIZE_KEY)?.[address] ?? {}) });
// The overlay spec of a fork's window. Max uses its own key so it opens at the
// top left, and Restore comes back where the normal window was dropped.
function discussWindow(address, bar, size) {
  const [width, height] = SIZES[size.step] ?? SIZES[DEFAULT_STEP];
  const layout = {
    type: "column",
    children: [
      { type: "block", size: { px: 30 }, content: { mod: "discuss-bar", props: bar } },
      { type: "block", content: { terminal: address } },
    ],
  };
  return size.max
    ? { kind: "window", key: `questions-discuss-max:${address}`, width: 1, height: 1, at: { x: 0, y: 0 }, layout }
    : { kind: "window", key: `questions-discuss:${address}`, width, height, layout };
}

const shownTab = () => spaces().find((s) => s.active)?.tabs.find((t) => t.active)?.id ?? null;

function setWin(address, value) {
  const all = { ...(shared(WINDOWS) ?? {}) };
  if (value) all[address] = value;
  else delete all[address];
  setShared(WINDOWS, all);
}

function setSize(address, size) {
  setShared(SIZE_KEY, { ...(shared(SIZE_KEY) ?? {}), [address]: size });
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

  // Reopens this window at a new size. Same key: replaced in place. Max toggled:
  // a different key, so the old one is closed after the new one is up.
  resize(size) {
    if (this.closing) return;
    const { terminal, tab, qid, title, overlay } = props() ?? {};
    if (!terminal) return;
    const was = sizeOf(terminal);
    setSize(terminal, size);
    this.closing = true;
    if (overlay && was.max !== size.max) closeOverlay(overlay);
    const id = openOverlay(discussWindow(terminal, { terminal, tab, qid, title }, size));
    setWin(terminal, { id, tab });
  }

  toggleMax() {
    const s = sizeOf(props()?.terminal);
    this.resize({ ...s, max: !s.max });
  }

  step(by) {
    const s = sizeOf(props()?.terminal);
    const step = Math.max(0, Math.min(SIZES.length - 1, s.step + by));
    if (s.max || step !== s.step) this.resize({ step, max: false });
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
    const size = sizeOf(terminal);
    // Maximized, the bar sits under macOS's traffic lights (titlebar "none").
    const w = window();
    const lights = size.max && w?.platform === "macos" && w?.titlebar === "none" && !w?.fullscreen;
    return h_flex()
      .size_full()
      .pl(lights ? 78 : 10)
      .pr(10)
      .gap(8)
      .items_center()
      .bg(t.surface)
      .border_b(1)
      .border_color(t.border)
      .text_size(12)
      .cursor_grab()
      .on_mouse_down("left", (e, cx) => {
        if (e.click_count === 2) {
          cx.stop_propagation();
          this.toggleMax();
        }
      })
      .child(div().flex_none().text_color(t[st] ?? t.dim).child(st === "working" ? "◐" : "●"))
      .child(div().flex_none().font_semibold().text_color(t.foreground).child(`Discuss ${qid ?? ""}`))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(title ?? ""))
      .child(this.button(t, "smaller", "−", "Smaller window", () => this.step(-1)))
      .child(this.button(t, "bigger", "+", "Bigger window", () => this.step(1)))
      // Same icons as the pane header's zoom button (mods/sheet-pane-nav).
      .child(this.button(t, "max", svg(`mods/pane/${size.max ? "unzoom" : "zoom"}.svg`).size(14),size.max ? "Back to the floating size (or double-click the bar)" : "Fill the app window (or double-click the bar)", () => this.toggleMax()))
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
