// Question panel: answer an agent's question rounds (e.g. /grilling) in a pane
// beside it, then push the answers back to it in one batch.
//
// The agent posts a round with `herdr-ask` (commands/herdr-ask), which stores
// it as JSON in its own terminal's `questions.round` label. terminals() is
// live, so a new round shows up without polling, for agents on other machines
// too. "Push to agent" pastes every answered, unsent question of the round
// into the agent with `hc send <address>`, as one message.
//
// Opened beside the agent (keys.json: pane.split {mod: "questions"}). The
// target is picked once, from the tab the panel opened in: the terminal with a
// round, else an agent, preferring the focused one. Rounds, drafts and what was
// sent live in shared("questions") by terminal address, so closing and
// reopening the panel loses nothing. sync.js keeps them in step with the panel
// on another desktop, through labels on the agent's terminal.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextView, Textarea, TextareaState, ScrollHandle } from "gpui-base";
import { terminals, panes, spaces, focused, theme, shared, setShared, hc, exec, notify, nextCommand, run, openOverlay, closeOverlay } from "herdr";
import { MAX_LABEL_BYTES, NOTES, PREFIX, TYPING_MS, Writer, content, keepReplaced, labelFor, mergeRounds, newDevice, newestOf, noteText, otherLabels, readLabel, stamp } from "./sync.js";

const LABEL = "questions.round";
const PANE_NAME = "❓ Questions"; // the pane header shows the mod's folder name otherwise
const DISCUSS_LABEL = "questions.discuss"; // on a Discuss fork: {target, round, qid}
// A fork's floating window: fork address -> {id, tab, hidden?}. Shared with
// mods/discuss-bar, which closes the window (and clears this) when another tab
// is shown; syncWindows() reopens it when its tab is shown again.
const WINDOWS = "questions.windows";
const WRAP_UP = "Wrap up: post the discussion summary for the main session now (herdr-ask --discussion), as your instructions say.";
const STORE = "questions";
// How long Push waits for hc send (it waits while the agent's input box holds a draft).
const PUSH_TIMEOUT_MS = 10000;
// How long a newly arrived round stays highlighted.
const FRESH_MS = 5000;
// Earlier rounds older than this don't nag about unsent answers.
const UNSENT_WINDOW_MS = 24 * 3600 * 1000;
const KEEP_ROUNDS = 12;
const DEVICE_KEY = "questions.device"; // this desktop's id, in its label's name
const WRITE_TIMEOUT_MS = 10000;
// Drafts of terminals on a machine that's gone for this long are dropped.
const GONE_MS = 14 * 24 * 3600 * 1000;

// What an Explain asks about one answer (an option or the recommendation).
const explainAsk = (focus) =>
  `Explain the answer "${focus}" in detail: what picking it would mean here concretely, how it would play out, what it costs or risks, what it rules out, and how it compares with the alternatives.`;
// What a Discuss fork is told (it already has the main session's context).
// `focus`: the answer an Explain opened it for, if any.
const forkSystemPrompt = (q, focus) =>
  `You are a side fork of the main Claude session, opened from the user's herdr question panel so they can dig into one question (${q.id}${q.title ? `: ${q.title}` : ""}) before answering it. ` +
  (focus ? `They opened it to understand one specific answer in depth: "${focus}". Center the discussion on that answer, bringing in the alternatives only to compare. ` : "") +
  `The main session is waiting and won't see this conversation; only your summary goes back. ` +
  `This is a DISCUSSION-ONLY session: explain, compare options, answer follow-ups, and read files or run read-only commands if it helps. ` +
  `Make no changes of any kind: don't edit or create files, don't commit, don't run commands that modify anything, and don't post question rounds (no herdr-ask except --discussion below). ` +
  `If the user asks for a change, say it belongs in the main session and include it in the summary instead. ` +
  `When the user asks you to wrap up, write a short summary for the main session (what was clarified, any decision or leaning the user stated, open concerns; a few bullet lines, no preamble) and post it with:\n` +
  `herdr-ask --discussion ${q.id} <<'EOF'\n<summary>\nEOF\n` +
  `If that says "command not found", run ~/.dotfiles/commands/herdr-ask the same way; don't give up or ask me to paste it. Then stop: this session ends once the summary is posted.`;
// The fork's first message, sent at launch.
const forkFirstPrompt = (q, focus) =>
  `[Side discussion from the question panel: ${q.id}${q.title ? ` (${q.title})` : ""}. This is a discussion-only fork: don't change anything.] ` +
  (focus
    ? `I want to understand one answer before picking it. ${explainAsk(focus)} Then wait for my questions.`
    : `I want to understand this question before answering it. Briefly lay out what it hinges on and the trade-offs, then wait for my questions.`);
// Hard stop on file edits; the system prompt covers the rest.
const FORK_DENIED_TOOLS = ["Edit", "Write", "NotebookEdit"];
const machineOf = (address) => (address.includes("/") ? address.slice(0, address.indexOf("/")) : null);

function discussOf(term) {
  try {
    return JSON.parse(term?.labels?.[DISCUSS_LABEL] ?? "null");
  } catch {
    return null;
  }
}

function roundOf(term) {
  const raw = term?.labels?.[LABEL];
  if (!raw) return null;
  try {
    const r = JSON.parse(raw);
    return r && r.id && Array.isArray(r.questions) ? r : null;
  } catch {
    return null;
  }
}

// Whether a terminal is a Discuss fork of the agent at `address`. The fork runs
// on the agent's machine, whose name differs per desktop (none where it's local).
const discusses = (term, address) => {
  const d = discussOf(term);
  return Boolean(d?.target && address) && bare(d.target) === bare(address) && machineOf(term.address) === machineOf(address);
};
const bare = (address) => address.slice(address.indexOf("/") + 1);
const termByAddress = (address) => terminals().find((t) => t.address === address) ?? null;
const shownTab = () => spaces().find((s) => s.active)?.tabs.find((t) => t.active)?.id ?? null;
const windows = () => shared(WINDOWS) ?? {};
// A fork window's size (− / + / Max on its bar). Keep SIZE_KEY, SIZES, sizeOf
// and discussWindow in step with mods/discuss-bar, which reopens it resized.
const SIZE_KEY = "questions.windowSize"; // fork address -> {step, max?}
const SIZES = [[0.45, 0.5], [0.6, 0.65], [0.75, 0.8], [0.9, 0.92]];
const DEFAULT_STEP = 1;
const sizeOf = (address) => ({ step: DEFAULT_STEP, max: false, ...(shared(SIZE_KEY)?.[address] ?? {}) });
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
function setWin(address, value) {
  const all = { ...windows() };
  if (value) all[address] = value;
  else delete all[address];
  setShared(WINDOWS, all);
}
// An answer is {text?, accept?, choice?, sent?, inbox?}: `choice` is a picked
// option's label, `accept` takes a `recommended` that isn't one of the options.
const answered = (a) => Boolean(a && (a.accept || a.choice || (a.text ?? "").trim()));
const answerText = (a) => {
  const text = (a.text ?? "").trim();
  const head = a.choice ?? (a.accept ? "yes" : "");
  if (!head || !text) return head || text;
  return /[.!?]$/.test(head) ? `${head} ${text}` : `${head}. ${text}`;
};
// Content text as selectable Markdown (herdr-app copies a selection).
const selectable = (id, md) => TextView.markdown(id, md).selectable(true);
// Typed text as Markdown that keeps its line breaks.
const typed = (s) => s.replace(/\n/g, "  \n");
// The option `recommended` names, if it names one: Accept then picks it.
const recOption = (q) => {
  const rec = (q.recommended ?? "").trim().toLowerCase();
  return rec ? q.options?.find((o) => o.label.toLowerCase() === rec)?.label ?? null : null;
};
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
// "just now", "5m ago", "3h ago", else the date.
function ago(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export default class Questions extends View {
  init(props, cx) {
    this.handle = cx.focus_handle();
    // questions-toggle passes the agent it opened beside; otherwise it's picked
    // from the tab on first sync.
    this.target = props?.target ? { address: props.target } : null;
    this.inputs = new Map(); // `${round}:${qid}` -> TextareaState
    this.bases = new Map(); // same keys -> {stored, value}: what the box was last filled with
    this.typedAt = new Map(); // same keys -> when it was last typed in
    this.inputRound = null;
    this.dirty = false;
    this.others = { key: "", labels: [] }; // the other desktops' labels, parsed
    this.held = false; // a merge waits for the typing to stop
    this.writer = null; // {address, writer}: writes this desktop's label
    this.stale = true; // the store changed since the label was last compared
    this.tooBig = false;
    this.wanted = null; // {address, open, value}: what this desktop's label should say
    this.unmerged = false; // a round just opened: merge even if the labels are the same
    this.closed = false;
    this.pushing = false;
    this.handoff = null; // a composed message on the clipboard, waiting for Mark as sent (see copy())
    this.syncing = false;
    this.open = new Set(); // expanded earlier rounds
    this.expanded = new Set(); // `${round}-${qid}` of sent/earlier questions shown in full
    this.launching = null; // `${round}:${qid}` of the Discuss fork being started
    this.hoverOption = null; // `${round}-${qid}-${i}`: the option row under the pointer (shows its Explain)
    this.clearing = null; // {round, tell}: the Clear confirmation bar, open for that round
    this.clearReason = null; // TextareaState for its optional reason (made in makeInputs)
    this.scroll = ScrollHandle.new();
    this.synced = false; // a sync ran: rounds seen after it are news
    this.fresh = null; // {id, until}: a round that just arrived, highlighted until then
    cx.timer.every(500, (cx) => {
      if (this.fresh && Date.now() > this.fresh.until) {
        this.fresh = null;
        cx.notify();
      }
    });
    this.summarizing = new Set(); // fork addresses asked to wrap up
    this.collected = new Set(); // fork addresses whose summary was taken
    cx.timer.every(2000, () => this.flush());
    cx.timer.every(500, (cx) => this.syncDesktops(cx));
    cx.timer.every(600, (cx) => this.collectDiscussions(cx));
    this.pendingShow = null; // {address, until}: a fork to show once the app sees it
    cx.timer.every(150, (cx) => this.showPending(cx));
    cx.timer.every(300, () => this.syncWindows());
    this.named = new Set(); // panes already renamed (once each, so a failure doesn't repeat)
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.handle.focus();
        else if (c === "push") this.push(cx);
        else if (c === "copy") this.copy(cx);
        cx.notify();
      }
    });
  }

  // Question panes get a proper header name; one someone renamed keeps theirs.
  // Checked on render (panes() is empty before the first one), so a new pane
  // is named right away; the rename itself runs just after, outside render.
  namePanes(cx) {
    const unnamed = panes().filter((p) => p.mod === "questions" && !p.name && !this.named.has(p.pane));
    if (!unnamed.length) return;
    for (const p of unnamed) this.named.add(p.pane);
    cx.timer.after(0, () => {
      for (const p of unnamed) run("pane.rename", { pane: p.pane, name: PANE_NAME });
    });
  }

  // ---------------------------------------------------------------- target

  pickTarget() {
    const f = focused();
    if (!f?.tab) return null;
    const inTab = panes().filter((p) => p.tab === f.tab && p.terminal);
    const score = (p) => (roundOf(termByAddress(p.terminal)) ? 4 : 0) + (p.status ? 2 : 0) + (p.terminal === f.terminal ? 1 : 0);
    const best = inTab.sort((a, b) => score(b) - score(a))[0];
    return best ? { address: best.terminal } : null;
  }

  retarget() {
    this.flush();
    this.target = this.pickTarget();
    this.inputRound = null; // rebuild inputs for the new target's round
  }

  // ---------------------------------------------------------------- store

  history() {
    const all = shared(STORE) ?? {};
    return this.target ? all[this.target.address]?.rounds ?? [] : [];
  }

  saveHistory(rounds) {
    const all = { ...(shared(STORE) ?? {}) };
    all[this.target.address] = { rounds: rounds.slice(-KEEP_ROUNDS) };
    // Drop entries for terminals that no longer exist. A machine that shows none
    // at all is just unreachable: its drafts stay.
    const addresses = terminals().map((t) => t.address);
    const live = new Set(addresses);
    const reachable = new Set(addresses.map(machineOf));
    const old = (k) => Date.now() - (all[k]?.rounds?.at(-1)?.at ?? 0) > GONE_MS;
    for (const k of Object.keys(all)) if (!live.has(k) && k !== this.target.address && (reachable.has(machineOf(k)) || old(k))) delete all[k];
    setShared(STORE, all);
    this.stale = true;
  }

  // ---------------------------------------------------------------- desktops

  device() {
    let id = shared(DEVICE_KEY);
    if (!id) setShared(DEVICE_KEY, (id = newDevice()));
    return id;
  }

  // An edit of a stored answer, made here at `at`.
  edited(round, qid, old, next, at = Date.now()) {
    return stamp(old, next, this.device(), at, newestOf(this.others.labels, round.id, qid));
  }

  // Takes in what the other desktops wrote on the agent's terminal, and writes
  // what changed here. Runs on a timer, so it does nothing when nothing changed.
  syncDesktops(cx) {
    const term = this.target ? termByAddress(this.target.address) : null;
    if (!term || !this.synced || this.closed) return;
    if (this.mergeOthers(term)) cx.notify();
    if (this.refreshBoxes()) cx.notify();
    this.publish(term);
  }

  mergeOthers(term) {
    const labels = otherLabels(term.labels, this.device());
    const key = JSON.stringify([term.address, labels]);
    if (key === this.others.key && !this.held && !this.unmerged) return false;
    if (key !== this.others.key) this.others = { key, labels: labels.map(([k, raw]) => readLabel(k, raw, Date.now())).filter(Boolean) };
    this.flush();
    this.unmerged = false;
    const before = this.history();
    const { rounds, held } = mergeRounds(before, this.others.labels, this.device(), this.typing());
    this.held = held;
    if (rounds === before) return false;
    this.saveHistory(rounds);
    return true;
  }

  typing() {
    const since = Date.now() - TYPING_MS;
    return new Set([...this.typedAt].filter(([, at]) => at > since).map(([key]) => key));
  }

  // Brings the boxes in line with the store after a merge. A box holding text
  // that isn't in the store yet is left alone.
  refreshBoxes() {
    const round = this.currentRound();
    if (!round || this.inputRound !== round.id) return false;
    let changed = false;
    for (const [key, s] of [...this.inputs]) {
      const a = round.answers?.[splitKey(key)[1]];
      const base = this.bases.get(key);
      if (!base || s.value() !== base.value) continue;
      if (a?.sent) this.dropInput(key);
      else if ((a?.text ?? "") !== base.stored) this.fill(key, a?.text ?? "");
      else continue;
      changed = true;
    }
    return changed;
  }

  fill(key, text) {
    const s = this.inputs.get(key);
    if (!s) return;
    s.set_value(text);
    // Compared with what the box reads back, so a box that alters the text
    // (line ends, say) doesn't look typed in.
    this.bases.set(key, { stored: text, value: s.value() });
  }

  dropInput(key) {
    this.inputs.get(key)?.release();
    this.inputs.delete(key);
    this.bases.delete(key);
    this.typedAt.delete(key);
  }

  dropInputs() {
    for (const key of [...this.inputs.keys()]) this.dropInput(key);
  }

  publish(term = this.target ? termByAddress(this.target.address) : null, last = false) {
    if (!term) return;
    const { address } = term;
    const name = PREFIX + this.device();
    if (this.writer?.address !== address) {
      this.writer = {
        address,
        writer: new Writer(async (value) => (await exec("hc", ["label", address, `${name}=${value ?? ""}`], { timeout: WRITE_TIMEOUT_MS })).code === 0),
      };
      this.stale = true;
    }
    const shown = term.labels?.[name] || undefined;
    if (this.stale || this.wanted?.address !== address || this.wanted.open !== roundOf(term)?.id) {
      const open = roundOf(term)?.id;
      this.wanted = { address, open, value: labelFor(this.history(), open, this.device()) };
      this.stale = false;
      const tooBig = byteLength(this.wanted.value ?? "") > MAX_LABEL_BYTES;
      if (tooBig && !this.tooBig) notify({ title: "Questions", body: "These answers are too long to show on your other desktop. They stay here, and Push still works.", level: "warning", timeout: 6000 });
      this.tooBig = tooBig;
    }
    if (this.tooBig) return;
    const { value } = this.wanted;
    const { writer } = this.writer;
    if (!last) writer.tick(shown, value, Date.now());
    else if (shown !== value) {
      // Closing: one last write, after the one still on its way if there is one.
      const write = ["label", address, `${name}=${value ?? ""}`];
      if (writer.busy(Date.now())) return exec("sh", ["-c", 'sleep 1; exec hc "$@"', "sh", ...write], { timeout: WRITE_TIMEOUT_MS });
      return exec("hc", write, { timeout: WRITE_TIMEOUT_MS });
    }
  }

  // Copies typed drafts into the store. Typing only touches memory (a shared
  // write re-renders every mod), so this runs on a timer, blur and push.
  flush() {
    if (!this.dirty || !this.target) return;
    this.dirty = false;
    const rounds = this.history().map((r) => ({ ...r, answers: { ...(r.answers ?? {}) } }));
    let changed = false;
    for (const [key, state] of this.inputs) {
      const value = state.value();
      if (value === this.bases.get(key)?.value) continue;
      const [rid, qid] = splitKey(key);
      const r = rounds.find((x) => x.id === rid);
      if (!r) continue;
      const old = r.answers[qid] ?? {};
      if (old.sent) continue;
      r.answers[qid] = this.edited(r, qid, old, { ...old, text: value }, this.typedAt.get(key));
      this.bases.set(key, { stored: value, value });
      changed = true;
    }
    if (changed) this.saveHistory(rounds);
  }

  // ---------------------------------------------------------------- sync

  // Live data is empty until the first render, and retained text state can't
  // be made during render, so render schedules this on a timer when needed.
  // (Not cx.spawn: TextareaState.new throws inside a spawned task.)
  needsSync() {
    if (panes().length === 0) return false;
    if (!this.target || !termByAddress(this.target.address)) return !this.target;
    const live = roundOf(termByAddress(this.target.address));
    if (live && !this.history().some((r) => r.id === live.id)) return true;
    const current = this.currentRound();
    if (!current) return false;
    return this.inputRound !== current.id || Object.values(current.answers ?? {}).some((a) => a?.inbox?.length);
  }

  sync() {
    if (!this.target) this.retarget();
    if (!this.target) return;
    const live = roundOf(termByAddress(this.target.address));
    let rounds = this.history();
    if (live && !rounds.some((r) => r.id === live.id)) {
      this.flush();
      rounds = [...this.history(), { id: live.id, topic: live.topic ?? "", at: Date.now(), questions: live.questions, session: live.session ?? null, cwd: live.cwd ?? null, configDir: live.configDir ?? null, answers: {} }];
      this.saveHistory(rounds);
      // A new round: highlight it and bring it into view; say so too, unless
      // it's simply what the panel found on opening.
      this.fresh = { id: live.id, until: Date.now() + FRESH_MS };
      this.scroll.scroll_to_item(0);
      if (this.synced) notify({ title: "Questions", body: `New round${live.topic ? `: ${live.topic}` : ""} (${live.questions.length} question${live.questions.length === 1 ? "" : "s"})`, level: "info", timeout: 3000 });
    }
    this.synced = true;
    const current = this.currentRound();
    if (current && this.inputRound !== current.id) {
      this.flush();
      this.makeInputs(current);
      this.unmerged = true;
    }
    if (current) this.takeInbox(current);
  }

  // Discussion summaries collectDiscussions() left on a question go to
  // the end of its answer box, where they can be edited before Push.
  takeInbox(round) {
    const waiting = round.questions.filter((q) => round.answers?.[q.id]?.inbox?.length);
    if (!waiting.length) return;
    this.flush();
    const rounds = this.history().map((r) => {
      if (r.id !== round.id) return r;
      const answers = { ...(r.answers ?? {}) };
      for (const q of waiting) {
        const { inbox = [], ...a } = answers[q.id] ?? {};
        const before = (a.text ?? "").trimEnd();
        // The panel on another desktop may have added it already.
        const added = inbox.filter((summary) => !before.includes(summary.trim())).map((summary) => `Discussion summary:\n${summary.trim()}`).join("\n\n");
        const text = [before, added].filter(Boolean).join("\n\n");
        answers[q.id] = a.sent || !added ? a : this.edited(r, q.id, a, { ...a, text });
      }
      return { ...r, answers };
    });
    this.saveHistory(rounds);
    this.refreshBoxes();
  }

  makeInputs(round) {
    this.dropInputs();
    this.inputRound = round.id;
    const add = (key, placeholder, value) => {
      const s = TextareaState.new({ placeholder, value });
      // One line at rest (text still grows it); room to write while focused.
      s.set_auto_grow(1, 10);
      const id = `${round.id}:${key}`;
      s.on("change", (_e, cx) => {
        // Filled by a merge, or released: not typing.
        if (this.inputs.get(id) !== s || s.value() === this.bases.get(id)?.value) return;
        this.dirty = true;
        this.typedAt.set(id, Date.now());
        cx.notify();
      });
      s.on("focus", (_e, cx) => {
        s.set_auto_grow(3, 10);
        cx.notify();
      });
      s.on("blur", (_e, cx) => {
        s.set_auto_grow(1, 10);
        this.flush();
        cx.notify();
      });
      this.inputs.set(id, s);
      this.bases.set(id, { stored: value, value: s.value() });
    };
    for (const q of round.questions) {
      const a = round.answers?.[q.id];
      if (a?.sent) continue;
      const placeholder = q.options ? "A note, or your own answer" : q.recommended ? "Your answer, or leave empty and Accept" : "Your answer";
      add(q.id, placeholder, a?.text ?? "");
    }
    add(NOTES, "Anything else to tell the agent (sent with the answers)", round.answers?.[NOTES]?.text ?? round.notes ?? "");
    if (!this.clearReason) {
      this.clearReason = TextareaState.new({ placeholder: "Reason (optional)" });
      this.clearReason.set_auto_grow(1, 4);
      this.clearReason.on("change", (_e, cx) => cx.notify());
      this.clearReason.on("submit", (_e, cx) => {
        const r = this.currentRound();
        if (r && this.clearing?.round === r.id) this.clearRound(cx, r);
      });
    }
  }

  notesText(round) {
    const s = this.inputs.get(`${round.id}:${NOTES}`);
    return (s ? s.value() : round.answers?.[NOTES]?.text ?? round.notes ?? "").trim();
  }

  // The round the agent's label shows now, else nothing: once it clears the
  // label (or the panel lost its agent), every round is history.
  currentRound() {
    if (!this.target) return null;
    const live = roundOf(termByAddress(this.target.address));
    return live ? this.history().find((r) => r.id === live.id) ?? null : null;
  }

  // ---------------------------------------------------------------- actions

  draft(round, qid) {
    const a = { ...(round.answers?.[qid] ?? {}) };
    const s = this.inputs.get(`${round.id}:${qid}`);
    if (s) a.text = s.value();
    return a;
  }

  // Applies fn to the stored answers of the round's questions in `qids`.
  patchAnswers(round, qids, fn) {
    this.flush();
    const rounds = this.history().map((r) => {
      if (r.id !== round.id) return r;
      const answers = { ...(r.answers ?? {}) };
      for (const qid of qids) {
        const old = answers[qid] ?? {};
        if (old.sent) continue;
        answers[qid] = this.edited(r, qid, old, fn({ ...old }, r.questions.find((q) => q.id === qid)));
      }
      return { ...r, answers };
    });
    this.saveHistory(rounds);
  }

  toggleAccept(round, qid) {
    this.patchAnswers(round, [qid], ({ choice, ...a }) => ({ ...a, accept: !a.accept }));
  }

  // Picks an option, or un-picks it when it's already the choice.
  choose(round, qid, label) {
    this.patchAnswers(round, [qid], ({ accept, choice, ...a }) => (choice === label ? a : { ...a, choice: label }));
  }

  // Open questions with a recommendation and no answer yet.
  acceptable(round) {
    return round.questions.filter((q) => {
      const a = this.draft(round, q.id);
      return q.recommended && !a.sent && !answered(a);
    });
  }

  acceptAll(round) {
    const qs = this.acceptable(round);
    if (!qs.length) return;
    this.patchAnswers(
      round,
      qs.map((q) => q.id),
      (a, q) => (recOption(q) ? { ...a, choice: recOption(q) } : { ...a, accept: true }),
    );
  }

  // The message Push (or Copy) hands the agent: every answered, unsent
  // question, plus the notes. Keeps a snapshot of what it holds, so it can be
  // marked sent later (after a paste) exactly as it went. null: nothing new.
  compose(round) {
    const ready = round.questions.filter((q) => {
      const a = this.draft(round, q.id);
      return !a.sent && answered(a);
    });
    const notes = this.notesText(round);
    if (ready.length === 0 && !notes) return null;
    const open = round.questions.filter((q) => {
      const a = this.draft(round, q.id);
      return !a.sent && !answered(a);
    });
    // A round the agent has since closed (cleared or replaced) says so.
    const late = round.id !== this.currentRound()?.id;
    const lines = [`Answers from the question panel${round.topic ? ` (${round.topic})` : ""}${late ? ", left unsent when that round closed" : ""}:`, ""];
    const answers = {};
    for (const q of ready) {
      const a = content(this.draft(round, q.id));
      answers[q.id] = a;
      lines.push(`${q.id}${q.title ? ` (${q.title})` : ""}: ${answerText(a).replace(/\n/g, "\n   ")}`);
    }
    if (notes) lines.push(...(ready.length ? [""] : []), "Notes:", notes);
    if (open.length) lines.push("", `Still open: ${open.map((q) => q.id).join(", ")}`);
    return { round: round.id, answers, notes, text: lines.join("\n") };
  }

  describe(msg) {
    const n = Object.keys(msg.answers).length;
    return [n ? `${n} answer${n === 1 ? "" : "s"}` : "", msg.notes ? "notes" : ""].filter(Boolean).join(" + ");
  }

  // Records a composed message as delivered: its answers become read-only and
  // its notes move to the sent list.
  markSent(msg) {
    this.flush();
    const rounds = this.history().map((r) => {
      if (r.id !== msg.round) return r;
      const answers = { ...(r.answers ?? {}) };
      for (const [qid, a] of Object.entries(msg.answers)) {
        const old = answers[qid] ?? {};
        if (old.sent) continue;
        const { text, choice, accept, ...rest } = old;
        const next = this.edited(r, qid, old, { ...rest, ...a, sent: true });
        // Changed while the message was on its way: it went out as it was, and
        // the card keeps the later version.
        const later = content(old);
        if (answered(later) && answerText(later) !== answerText(a)) Object.assign(next, keepReplaced(next.replaced, {}, { ...later, by: this.device(), v: next.v }));
        answers[qid] = next;
        this.dropInput(`${r.id}:${qid}`);
      }
      if (!msg.notes) return { ...r, answers };
      // Clear the notes unless they were edited since the message was made.
      const box = this.inputs.get(`${r.id}:${NOTES}`);
      const old = answers[NOTES] ?? {};
      const now = box ? box.value() : old.text ?? "";
      const keep = now.trim() !== msg.notes ? now : "";
      answers[NOTES] = this.edited(r, NOTES, old, { ...old, text: keep });
      if (box) this.fill(`${r.id}:${NOTES}`, keep);
      return { ...r, answers, sentNotes: [...(r.sentNotes ?? []), { id: `${this.device()}:${answers[NOTES].v ?? Date.now()}`, text: msg.notes }] };
    });
    this.saveHistory(rounds);
    this.publish(); // the other desktop should know at once, so it doesn't push them again
    if (this.handoff?.round === msg.round) this.handoff = null;
  }

  push(cx) {
    // Another desktop may just have pushed some of these.
    const term = this.target ? termByAddress(this.target.address) : null;
    if (term && !this.pushing && this.mergeOthers(term)) this.refreshBoxes();
    const round = this.currentRound();
    if (!round || this.pushing) return;
    const msg = this.compose(round);
    if (!msg) {
      notify({ title: "Questions", body: "Nothing new to push", level: "warning", timeout: 2500 });
      return;
    }
    this.deliver(cx, msg);
  }

  // Sends a composed message (of any round) and marks it sent; if it doesn't
  // go through in time, it lands on the clipboard with the handoff banner.
  deliver(cx, msg) {
    if (this.pushing || !this.target) return;
    const address = this.target.address;
    this.pushing = true;
    this.handoff = null;
    this.flush();
    cx.spawn(async (cx) => {
      const started = Date.now();
      let error = null;
      try {
        // hc send waits as long as the agent's input box holds an unsent
        // draft; the timeout ends that wait (and the hc process) instead of
        // leaving Push stuck and the answers landing whenever the draft goes.
        const r = await exec("hc", ["send", address, msg.text], { timeout: PUSH_TIMEOUT_MS });
        if (r.code !== 0) error = (r.stderr || r.stdout || `hc send exited ${r.code}`).trim();
      } catch (e) {
        error = String(e?.message ?? e);
      }
      this.pushing = false;
      const stuck = error && (Date.now() - started >= PUSH_TIMEOUT_MS - 500 || /timed? ?out/i.test(error));
      if (stuck) {
        cx.write_to_clipboard(msg.text);
        this.handoff = { ...msg, why: "stuck" };
        notify({ title: "Push didn't go through", body: "The agent's input box has an unsent draft. The answers are on the clipboard.", level: "warning", timeout: 6000 });
      } else if (error) {
        notify({ title: "Push failed", body: error, level: "error", timeout: 6000 });
      } else {
        this.markSent(msg);
        notify({ title: "Questions", body: `Pushed ${this.describe(msg)}`, level: "success", timeout: 2000 });
      }
      cx.notify();
    });
  }

  // Puts the message on the clipboard to paste by hand; Mark as sent (in the
  // banner) records it once it's pasted.
  copy(cx) {
    const round = this.currentRound();
    if (!round) return;
    const msg = this.compose(round);
    if (!msg) {
      notify({ title: "Questions", body: "Nothing new to copy", level: "warning", timeout: 2500 });
      return;
    }
    this.flush();
    cx.write_to_clipboard(msg.text);
    this.handoff = { ...msg, why: "copied" };
    notify({ title: "Questions", body: `Copied ${this.describe(msg)}: paste it into the agent, then Mark as sent`, level: "success", timeout: 3000 });
  }

  // The live Discuss fork for this question, if one is running.
  forkFor(round, qid) {
    return terminals().find((t) => {
      const d = discussOf(t);
      return d && discusses(t, this.target?.address) && d.round === round.id && d.qid === qid;
    }) ?? null;
  }

  // The tab the agent (and so its forks' windows) lives in.
  agentTab() {
    return panes().find((p) => p.terminal === this.target?.address)?.tab ?? null;
  }

  // Shows a fork in a floating window over the agent's tab (or focuses the
  // pane it already has, e.g. one given with terminal.keep). The window's
  // terminal can't be focused from here (pane.focus: "no such pane"); a click does.
  // Reopening replaces an open window in its place (same key), so this also
  // recovers one a layout switch closed.
  showFork(address) {
    if (panes().some((p) => p.terminal === address)) return run("pane.focus", { terminal: address });
    const tab = this.agentTab();
    const d = discussOf(termByAddress(address));
    const q = this.history().find((r) => r.id === d?.round)?.questions.find((x) => x.id === d?.qid);
    const title = [q?.title, d?.focus && `explain: ${d.focus}`].filter(Boolean).join(" · ");
    const id = openOverlay(discussWindow(address, { terminal: address, tab, qid: d?.qid ?? "", title }, sizeOf(address)));
    setWin(address, { id, tab });
  }

  // Keeps forks' windows to the agent's tab: reopens them when it's shown, closes them when it isn't (discuss-bar does that
  // too, in case this panel isn't running then), and forgets ended forks.
  syncWindows() {
    const all = windows();
    const live = new Set(terminals().map((t) => t.address));
    for (const address of Object.keys(all)) if (live.size && !live.has(address)) setWin(address, null);
    for (const set of [this.collected, this.summarizing]) for (const address of set) if (live.size && !live.has(address)) set.delete(address);
    const sizes = shared(SIZE_KEY) ?? {};
    const dead = Object.keys(sizes).filter((a) => live.size && !live.has(a));
    if (dead.length) {
      const kept = { ...sizes };
      for (const a of dead) delete kept[a];
      setShared(SIZE_KEY, kept);
    }
    if (!this.target) return;
    const tab = this.agentTab();
    const shown = shownTab();
    if (!tab || !shown) return;
    for (const t of terminals()) {
      const d = discussOf(t);
      if (!d || !discusses(t, this.target.address) || this.collected.has(t.address)) continue;
      if (panes().some((p) => p.terminal === t.address)) continue;
      const w = windows()[t.address];
      if (shown === tab && !w) this.showFork(t.address);
      else if (shown !== tab && w?.id) {
        closeOverlay(w.id);
        setWin(t.address, null);
      }
    }
  }

  showPending(cx) {
    const p = this.pendingShow;
    if (!p) return;
    if (terminals().some((t) => t.address === p.address)) {
      this.pendingShow = null;
      this.showFork(p.address);
      cx.notify();
    } else if (Date.now() > p.until) {
      this.pendingShow = null;
      notify({ title: "Discuss", body: `Started ${p.address}, but it never showed up here; use Show on the card to retry.`, level: "warning", timeout: 6000 });
      cx.notify();
    }
  }

  // Clear: what `herdr-ask --clear` does, from the panel. Empties the agent's
  // round label, so the round moves to Earlier rounds (unsent answers stay
  // there, with Copy / Re-push). The agent hears of it only when asked to:
  // after a /rewind the round is just dangling and it has nothing to learn.
  clearRound(cx, round) {
    const tell = Boolean(this.clearing?.tell);
    const reason = (this.clearReason?.value() ?? "").trim();
    const address = this.target?.address;
    this.clearing = null;
    this.clearReason?.blur();
    this.clearReason?.set_value("");
    if (!address) return;
    this.flush();
    cx.spawn(async (cx) => {
      const r = await hc(["label", address, `${LABEL}=`]).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (r.code !== 0) {
        notify({ title: "Couldn't clear the round", body: (r.stderr || r.stdout || "hc label failed").trim(), level: "error", timeout: 6000 });
      } else if (tell) {
        const topic = round.topic ? ` ("${round.topic}")` : "";
        const msg = `I cleared the question round${topic} from the question panel.${reason ? ` Reason: ${reason}` : ""}`;
        this.sendOrCopy(cx, address, msg, "Cleared the round and told the agent");
      } else notify({ title: "Questions", body: "Cleared the round", level: "success", timeout: 2000 });
      cx.notify();
    });
  }

  // Sends a running fork a follow-up. Timed like Push: hc send waits while the
  // fork's input box holds a draft.
  askFork(cx, address, text) {
    this.sendOrCopy(cx, address, text, null);
  }

  // Sends text to a terminal, timed like Push; if it doesn't go through, it
  // lands on the clipboard instead. `done`: a success note, if wanted.
  sendOrCopy(cx, address, text, done) {
    cx.spawn(async (cx) => {
      const r = await exec("hc", ["send", address, text], { timeout: PUSH_TIMEOUT_MS }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (r.code !== 0) {
        cx.write_to_clipboard(text);
        notify({ title: "Didn't go through", body: "Is there a draft in its input box? The message is on the clipboard to paste.", level: "warning", timeout: 6000 });
      } else if (done) notify({ title: "Questions", body: done, level: "success", timeout: 2000 });
      cx.notify();
    });
  }

  // Done: ask the fork to post its summary; collectDiscussions() takes it from there.
  wrapUp(cx, address) {
    if (this.summarizing.has(address)) return;
    this.summarizing.add(address);
    cx.spawn(async (cx) => {
      const r = await hc(["send", address, WRAP_UP]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) {
        this.summarizing.delete(address);
        notify({ title: "Discussion", body: (r.stderr || r.stdout || "hc send failed").trim(), level: "error", timeout: 6000 });
      }
      cx.notify();
    });
  }

  // Close: end the fork without a summary (--rm takes it away; its window
  // closes when its terminal ends).
  endFork(cx, address) {
    this.summarizing.delete(address);
    setWin(address, null);
    cx.spawn(async () => {
      await hc(["kill", address]).catch(() => null);
    });
  }

  // A fork that posted its summary (herdr-ask --discussion): put it in that
  // question's inbox (sync() appends it to the answer box) and end the fork.
  // Runs on a timer, so a summary posted while the panel was closed is picked
  // up when it opens.
  collectDiscussions(cx) {
    if (!this.target) return;
    for (const t of terminals()) {
      const d = discussOf(t);
      const raw = t.labels?.["questions.discussion"];
      if (!d || !raw || !discusses(t, this.target.address) || this.collected.has(t.address)) continue;
      let posted;
      try {
        posted = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!posted?.summary) continue;
      const rounds = this.history();
      if (!rounds.some((r) => r.id === d.round)) continue;
      this.collected.add(t.address);
      this.summarizing.delete(t.address);
      this.saveHistory(
        rounds.map((r) => {
          if (r.id !== d.round) return r;
          const a = { ...(r.answers?.[d.qid] ?? {}) };
          a.inbox = [...(a.inbox ?? []), posted.summary];
          return { ...r, answers: { ...(r.answers ?? {}), [d.qid]: a } };
        }),
      );
      notify({ title: "Discussion", body: `Summary added to ${d.qid}'s answer box; edit it there, then Push`, level: "success", timeout: 3000 });
      this.endFork(cx, t.address);
      cx.notify();
    }
  }

  // Forks the agent's Claude session on its machine, in its folder, and shows
  // the fork in a floating window over this tab. The main session is untouched.
  // `focus`: an answer to explain (Explain on an option or the recommendation);
  // a question's discussion already running is asked about it instead.
  discuss(cx, round, q, focus = null) {
    const running = this.forkFor(round, q.id);
    if (running) {
      this.showFork(running.address);
      if (focus) this.askFork(cx, running.address, explainAsk(focus));
      return;
    }
    // The agent's label is the source of truth; the stored copy may predate these fields.
    const live = roundOf(termByAddress(this.target.address));
    if (live?.id === round.id) round = { ...round, session: live.session ?? round.session, cwd: live.cwd ?? round.cwd, configDir: live.configDir ?? round.configDir };
    if (!round.session) {
      notify({ title: "Discuss", body: "This round has no Claude session id (posted by an older herdr-ask, or not from Claude Code).", level: "warning", timeout: 5000 });
      return;
    }
    if (this.launching) return;
    this.launching = `${round.id}:${q.id}`;
    const on = machineOf(this.target.address);
    const tag = JSON.stringify({ target: this.target.address, round: round.id, qid: q.id, ...(focus ? { focus: focus.slice(0, 200) } : {}) });
    // --rm: once killed it's gone, and its pane with it.
    const args = ["run", "--bg", "--json", "--no-parent", "--rm", ...(on ? ["--on", on] : []), ...(round.cwd ? ["--cwd", round.cwd] : []), "--label", `${DISCUSS_LABEL}=${tag}`, "--"];
    // The prompt goes first: --disallowedTools/--allowedTools take every value after them.
    // The fork runs on the agent's account: its CLAUDE_CONFIG_DIR, when the round has one.
    // hc runs it without a login shell, so ~/.dotfiles/commands (herdr-ask) isn't on PATH: add it.
    const withPath = ["sh", "-c", 'PATH="$HOME/.dotfiles/commands:$PATH" exec "$@"', "sh"];
    // Raw claude, not claude-as: set its account-dialog opt-out here too, or resuming a
    // session begun under another account stops at "This session belongs to another account".
    const argv = [...withPath, "env", "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1", ...(round.configDir ? [`CLAUDE_CONFIG_DIR=${round.configDir}`] : []), "claude", forkFirstPrompt(q, focus), "--resume", round.session, "--fork-session", "--append-system-prompt", forkSystemPrompt(q, focus), "--disallowedTools", ...FORK_DENIED_TOOLS, "--allowedTools", "Bash(herdr-ask --discussion:*)", "Bash(~/.dotfiles/commands/herdr-ask --discussion:*)"];
    cx.spawn(async (cx) => {
      try {
        const r = await hc([...args, ...argv]);
        const out = JSON.parse(r.stdout || "{}");
        if (r.code !== 0 || !out.address) throw new Error(out.error?.message || r.stderr || r.stdout || `hc run exited ${r.code}`);
        // Remote runs answer with machine/tN already; local ones with a bare id.
        // The app hears of the new terminal a moment later; terminal.keep fails
        // until then, so showPending() waits for it.
        this.pendingShow = { address: out.address, until: Date.now() + 10000 };
      } catch (e) {
        notify({ title: "Discuss failed", body: String(e?.message ?? e).trim(), level: "error", timeout: 8000 });
      }
      this.launching = null;
      cx.notify();
    });
  }

  // ---------------------------------------------------------------- render

  render(cx) {
    this.namePanes(cx);
    if (this.needsSync() && !this.syncing) {
      this.syncing = true;
      cx.timer.after(0, (cx) => {
        this.syncing = false;
        try {
          this.sync();
        } catch (e) {
          notify({ title: "Questions: sync failed", body: `${e?.message ?? e}`, level: "error", timeout: 15000 });
        }
        cx.notify();
      });
    }

    const t = theme();
    const term = this.target ? termByAddress(this.target.address) : null;
    const pane = this.target ? panes().find((p) => p.terminal === this.target.address) : null;
    const current = this.currentRound();
    const earlier = this.history().filter((r) => r !== current && r.id !== current?.id).reverse();

    const root = v_flex()
      .id("questions")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(t.surface)
      .text_color(t.foreground)
      .text_size(13);

    // Header: who the panel answers: its status, program and tab.
    const who = pane?.name || pane?.program?.name || term?.program?.name || term?.foreground?.name || "agent";
    const st = pane?.status ?? term?.status ?? null;
    const tabName = pane ? spaces().flatMap((s) => s.tabs).find((x) => x.id === pane.tab)?.name : null;
    root.child(
      h_flex()
        .flex_none()
        .items_center()
        .gap(8)
        .px(14)
        .py(10)
        .border_b(1)
        .border_color(t.border)
        .child(div().flex_none().text_size(14).font_semibold().child("Questions"))
        .child(
          h_flex()
            .id("q-who")
            .when(Boolean(this.target), (el) => el.tooltip(`Answers go to ${this.target.address}`))
            .flex_1()
            .min_w(0)
            .gap(6)
            .items_center()
            .text_size(11.5)
            .when(Boolean(term), (el) => el.child(div().flex_none().text_color(t[st] ?? t.dim).child(st === "working" ? "◐" : "●")))
            .child(div().flex_none().text_color(t.muted).child(term ? who : "no agent"))
            .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child([tabName && `tab ${tabName}`, st].filter(Boolean).join(" · "))),
        )
        .child(this.smallButton(t, "q-retarget", "Switch agent", () => this.retarget(), "Answer the agent focused in this tab instead")),
    );

    if (!this.target || !term) {
      return root.child(this.empty(t, this.target ? "That agent is gone. Focus an agent in this tab, then Switch agent." : "No terminal in this tab yet. Focus an agent, then Switch agent."));
    }

    const body = v_flex().id("q-scroll").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).p(12).gap(12);
    // Answers left unsent in rounds the agent has closed, first, so they aren't lost.
    const handoffElsewhere = this.handoff && this.handoff.round !== current?.id && earlier.some((r) => r.id === this.handoff.round);
    if (handoffElsewhere) body.child(this.handoffBanner(t, this.handoff, false));
    for (const r of earlier) {
      if (this.handoff?.round === r.id) continue;
      const b = this.unsentBanner(t, r);
      if (b) body.child(b);
    }
    if (current) {
      // Each question's child index in the scroll body, for the progress bar's jump.
      const first = (handoffElsewhere ? 1 : 0) + earlier.filter((r) => this.handoff?.round !== r.id && this.unsentBanner(t, r)).length;
      this.qIndex = new Map(current.questions.map((q, i) => [q.id, first + i]));
      // Sent questions fold to one line; a click shows them in full.
      body.children(current.questions.map((q) => (current.answers?.[q.id]?.sent ? this.foldable(t, current, q) : this.card(t, current, q))));
      body.child(this.notesCard(t, current));
    } else body.child(this.empty(t, "No open round. The agent posts one with herdr-ask."));

    if (earlier.length) {
      body.child(div().pt(8).text_size(11).font_semibold().text_color(t.dim).child("EARLIER ROUNDS"));
      for (const r of earlier) {
        body.child(this.roundHeader(t, r));
        if (!this.open.has(r.id)) continue;
        body.child(this.roundActions(t, r));
        body.children(r.questions.map((q) => this.foldable(t, r, q)));
        if (r.sentNotes?.length) body.child(this.notesCard(t, r, true));
      }
    }
    // The round's header (topic, x/y answered, progress) stays pinned above the scroll.
    if (current) root.child(div().flex_none().px(12).pt(12).child(this.currentHeader(t, current)));
    root.child(body);

    if (current && this.handoff?.round === current.id) root.child(this.handoffBanner(t, this.handoff));
    if (current) root.child(this.footer(t, current));
    return root;
  }

  // A message on the clipboard instead of sent: says why, and records it as
  // sent once it's been pasted.
  handoffBanner(t, msg, inFooter = true) {
    const r = this.history().find((x) => x.id === msg.round);
    const from = inFooter ? "" : `From "${r?.topic || "an earlier round"}": `;
    const text =
      msg.why === "stuck"
        ? `${from}Push didn't go through: the agent's input box has an unsent draft. ${this.describe(msg)} copied to the clipboard; paste it in, or clear the draft and Push again.`
        : `${from}${this.describe(msg)} copied to the clipboard; paste it into the agent.`;
    return v_flex()
      .flex_none()
      .gap(6)
      .when(inFooter, (el) => el.mx(12).mb(8))
      .p(10)
      .rounded(8)
      .border_1()
      .border_color(msg.why === "stuck" ? t.warning ?? t.accent : t.border)
      .bg(t.raised)
      .child(div().text_size(12).child(text))
      .child(
        h_flex()
          .gap(4)
          .justify_end()
          .child(this.smallButton(t, "q-handoff-dismiss", "Dismiss", () => (this.handoff = null), "Forget it; the answers stay unsent"))
          .child(
            this.smallButton(t, "q-handoff-copy", "Copy again", (cx) => cx.write_to_clipboard(msg.text), "Put the same message on the clipboard again"),
          )
          .child(this.smallButton(t, "q-handoff-sent", "Mark as sent", () => this.markSent(msg), "You pasted it: record these answers as sent")),
      );
  }

  // A round the agent closed (cleared, or replaced with a new one) while it
  // still had answers or notes that were never sent: offer to send or copy them.
  unsentBanner(t, r) {
    if (r.unsentAck || Date.now() - r.at > UNSENT_WINDOW_MS) return null;
    const msg = this.compose(r);
    if (!msg) return null;
    return v_flex()
      .flex_none()
      .gap(6)
      .p(10)
      .rounded(8)
      .border_1()
      .border_color(t.warning ?? t.accent)
      .bg(t.raised)
      .child(div().text_size(12).child(`"${r.topic || "Earlier round"}" closed with ${this.describe(msg)} unsent.`))
      .child(
        h_flex()
          .gap(4)
          .justify_end()
          .child(this.smallButton(t, `q-unsent-dismiss-${r.id}`, "Dismiss", () => this.ackUnsent(r), "Forget them; they stay in the round's history"))
          .child(
            this.smallButton(t, `q-unsent-copy-${r.id}`, "Copy", (cx) => {
              cx.write_to_clipboard(msg.text);
              this.handoff = { ...msg, why: "copied" };
            }, "Copy them to paste into the agent yourself"),
          )
          .child(this.smallButton(t, `q-unsent-push-${r.id}`, this.pushing ? "Pushing…" : "Push to agent", (cx) => this.deliver(cx, msg), "Send them to the agent now")),
      );
  }

  ackUnsent(r) {
    this.flush();
    this.saveHistory(this.history().map((x) => (x.id === r.id ? { ...x, unsentAck: true } : x)));
  }

  empty(t, text) {
    return div().p(16).text_size(12.5).text_color(t.muted).child(text);
  }

  // The open round: its topic, counts, and a bar with a segment per question
  // (solid: sent, faint: answered, empty: open).
  currentHeader(t, r) {
    const states = r.questions.map((q) => {
      const a = this.draft(r, q.id);
      return a.sent ? "sent" : answered(a) ? "ready" : "open";
    });
    const sent = states.filter((s) => s === "sent").length;
    const done = sent + states.filter((s) => s === "ready").length;
    // Just arrived: outlined, with a NEW tag, for FRESH_MS. The border is always
    // there (in the background color) so nothing moves when it goes.
    const fresh = this.fresh?.id === r.id;
    return v_flex()
      .gap(6)
      .p(8)
      .rounded(8)
      .border_1()
      .border_color(fresh ? t.accent : t.surface)
      .bg(fresh ? t.raised : t.surface)
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .when(fresh, (el) => el.child(div().flex_none().px(6).rounded(9).bg(t.accent).text_color(t.accent_foreground).text_size(10).font_semibold().child("NEW")))
          .child(div().flex_1().min_w(0).text_size(15).font_semibold().child(selectable(`q-topic-${r.id}`, r.topic || "Questions")))
          .child(div().flex_none().text_size(11.5).text_color(t.dim).child(`${done}/${states.length} answered${sent ? ` · ${sent} sent` : ""}`))
          .when(this.clearing?.round !== r.id, (el) =>
            el.child(
              this.smallButton(t, "q-clear", "Clear", () => {
                this.clearing = { round: r.id, tell: false };
                this.clearReason?.set_value("");
                this.clearReason?.focus();
              }, "Remove this round from the agent's panel, like herdr-ask --clear (asks first)"),
            ),
          ),
      )
      .when(this.clearing?.round === r.id, (el) => el.child(this.clearBar(t, r, done - sent)))
      .child(
        // A click on a segment scrolls its question into view; the hit area is
        // taller than the 4px bar.
        h_flex()
          .gap(3)
          .my(-4)
          .children(
            states.map((s, i) => {
              const q = r.questions[i];
              return div()
                .id(`q-bar-${q.id}`)
                .flex_1()
                .py(4)
                .cursor_pointer()
                .tooltip(q.title ? `${q.id}: ${q.title}` : q.id)
                .on_click((_e, cx) => {
                  const idx = this.qIndex?.get(q.id);
                  if (idx == null) return;
                  this.scroll.scroll_to_item(idx);
                  cx.notify();
                })
                .child(div().h(4).rounded(2).bg(s === "open" ? t.border : t.accent).when(s === "ready", (el) => el.opacity(0.45)));
            }),
          ),
      );
  }

  // Clear's confirmation: what clearing does, an optional reason, and whether
  // to tell the agent. Esc cancels; submit in the reason box confirms.
  clearBar(t, r, unsent) {
    const notes = Boolean(this.notesText(r));
    const kept = [unsent && `${unsent} unsent answer${unsent === 1 ? "" : "s"}`, notes && "unsent notes"].filter(Boolean).join(" and ");
    const tell = Boolean(this.clearing?.tell);
    const cancel = (cx) => {
      this.clearing = null;
      this.clearReason?.blur(); // not release(): the next Clear uses it again
      cx.notify();
    };
    return v_flex()
      .id("q-clear-bar")
      .gap(8)
      .p(10)
      .rounded(8)
      .border_1()
      .border_color(t.accent)
      .bg(t.background)
      .on_key_down((e, cx) => {
        if (e.keystroke !== "escape") return;
        cx.stop_propagation();
        cancel(cx);
      })
      .child(div().text_size(12.5).font_semibold().child("Clear this round?"))
      .child(
        div()
          .text_size(12)
          .text_color(t.muted)
          .child(
            `It leaves the agent's panel and moves to Earlier rounds${kept ? `; its ${kept} stay there (Copy / Re-push)` : ""}. ` +
              (tell ? "The agent gets a message that you cleared it, with the reason if you give one." : "The agent isn't told (right after a /rewind, say, when the round is left over)."),
          ),
      )
      .child(Textarea.new(this.clearReason).w_full().px(10).py(6).rounded(7).border_1().border_color(t.input).bg(t.surface).text_size(12.5).text_color(t.foreground))
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(
            h_flex()
              .id("q-clear-tell")
              .flex_1()
              .min_w(0)
              .gap(6)
              .items_center()
              .text_size(12)
              .cursor_pointer()
              .on_click((_e, cx) => {
                this.clearing = { ...this.clearing, tell: !tell };
                cx.notify();
              })
              .child(
                div()
                  .flex_none()
                  .size(14)
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(4)
                  .border_1()
                  .border_color(tell ? t.accent : t.input)
                  .bg(tell ? t.accent : t.background)
                  .text_color(t.accent_foreground)
                  .text_size(10)
                  .child(tell ? "✓" : ""),
              )
              .child(div().child("Send to the agent")),
          )
          .child(this.smallButton(t, "q-clear-cancel", "Cancel", cancel, "Keep the round (Esc)"))
          .child(
            h_flex()
              .id("q-clear-confirm")
              .flex_none()
              .h(26)
              .px(10)
              .items_center()
              .rounded(7)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(11.5)
              .font_medium()
              .cursor_pointer()
              .hover((s) => s.opacity(0.88))
              .on_click((_e, cx) => {
                this.clearRound(cx, r);
                cx.notify();
              })
              .child(tell ? "Clear and tell" : "Clear"),
          ),
      );
  }

  // An earlier round's Copy / Re-push: everything answered in it, sent again.
  roundActions(t, r) {
    const msg = this.recap(r);
    if (!msg) return div().px(8).text_size(11.5).text_color(t.dim).child("Nothing was answered in this round.");
    return h_flex()
      .gap(4)
      .px(4)
      .child(this.smallButton(t, `q-recap-copy-${r.id}`, "Copy answers", (cx) => {
        cx.write_to_clipboard(msg);
        notify({ title: "Questions", body: "Copied this round's answers", level: "success", timeout: 2000 });
      }, "Copy this round's answers to paste somewhere"))
      .child(this.smallButton(t, `q-recap-push-${r.id}`, "Re-push", (cx) => this.sendOrCopy(cx, this.target.address, msg, "Re-pushed the round's answers"), "Send this round's answers to the agent again"));
  }

  // An earlier round's answers as one message, like Push's.
  recap(r) {
    const qs = r.questions.filter((q) => answered(r.answers?.[q.id]) && !r.answers[q.id].elsewhere);
    const notes = (r.sentNotes ?? []).map(noteText).join("\n\n");
    if (!qs.length && !notes) return null;
    const lines = [`Answers from the question panel${r.topic ? ` (${r.topic})` : ""}, again from an earlier round:`, ""];
    for (const q of qs) lines.push(`${q.id}${q.title ? ` (${q.title})` : ""}: ${answerText(r.answers[q.id]).replace(/\n/g, "\n   ")}`);
    if (notes) lines.push(...(qs.length ? [""] : []), "Notes:", notes);
    return lines.join("\n");
  }

  roundHeader(t, r) {
    const total = r.questions.length;
    const sent = r.questions.filter((q) => r.answers?.[q.id]?.sent).length;
    const label = `${r.topic || "Round"} · ${sent}/${total} sent`;
    const open = this.open.has(r.id);
    return h_flex()
      .id(`q-round-${r.id}`)
      .gap(6)
      .items_center()
      .px(8)
      .py(6)
      .rounded(6)
      .cursor_pointer()
      .text_size(12)
      .text_color(t.muted)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        if (open) this.open.delete(r.id);
        else this.open.add(r.id);
        cx.notify();
      })
      .child(open ? "▾" : "▸")
      .child(div().flex_1().min_w(0).truncate().child(label))
      .child(div().id(`q-round-at-${r.id}`).tooltip(new Date(r.at).toLocaleString()).flex_none().text_size(11).text_color(t.dim).child(ago(r.at)));
  }

  chip(t, a) {
    const state = a.sent ? "sent" : answered(a) ? "ready" : "open";
    const [bg, fg, label] = { sent: [t.raised, t.dim, "✓ sent"], ready: [t.accent, t.accent_foreground, "ready"], open: [t.raised, t.muted, "open"] }[state];
    return div().flex_none().px(7).py(1).rounded(9).bg(bg).text_color(fg).text_size(10.5).child(label);
  }

  idBadge(t, q) {
    return div().flex_none().px(6).py(1).rounded(5).bg(t.raised).text_size(11.5).font_semibold().child(q.id);
  }

  // A question that's done with (sent, or in an earlier round): one line with
  // its answer, or the full card (read-only) once clicked.
  foldable(t, round, q) {
    const key = `${round.id}-${q.id}`;
    const toggle = (cx) => {
      if (this.expanded.has(key)) this.expanded.delete(key);
      else this.expanded.add(key);
      cx.notify();
    };
    if (this.expanded.has(key)) return this.card(t, round, q, true, toggle);
    const a = this.draft(round, q.id);
    const preview = a.elsewhere ? "sent from your other desktop" : answered(a) ? answerText(a).split("\n")[0] : "no answer";
    return h_flex()
      .id(`q-fold-${key}`)
      .items_center()
      .gap(8)
      .px(10)
      .py(7)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .opacity(0.8)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).opacity(1))
      .on_click((_e, cx) => toggle(cx))
      .child(div().flex_none().text_size(11).text_color(t.dim).child("▸"))
      .child(this.idBadge(t, q))
      .when(Boolean(q.title), (el) => el.child(div().flex_none().max_w(160).truncate().font_semibold().child(q.title)))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(preview))
      .child(this.chip(t, a));
  }

  // One-click choices; the picked one is the answer, the textarea adds a note.
  optionsList(t, round, q, a, key, canEdit) {
    const rec = recOption(q);
    const list = v_flex().gap(4);
    for (const [i, o] of q.options.entries()) {
      const picked = a.choice === o.label;
      const row = h_flex()
        .id(`q-opt-${key}-${i}`)
        .items_start()
        .gap(8)
        .px(10)
        .py(6)
        .rounded(8)
        .border_1()
        .border_color(picked ? t.accent : t.border)
        .bg(picked ? t.raised : t.background)
        .when(!picked && !canEdit, (el) => el.opacity(0.6))
        .when(canEdit, (el) =>
          el
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_mouse_down("left", (e) => this.press(e, `opt-${key}-${i}`))
            .on_mouse_up("left", (e, cx) => {
              if (!this.plainClick(e, `opt-${key}-${i}`)) return;
              this.choose(round, q.id, o.label);
              cx.notify();
            }),
        )
        .child(
          div()
            .flex_none()
            .w(18)
            .h(18)
            .mt(1)
            .flex()
            .items_center()
            .justify_center()
            .rounded(5)
            .bg(picked ? t.accent : t.raised)
            .text_color(picked ? t.accent_foreground : t.muted)
            .text_size(10.5)
            .font_semibold()
            .child(picked ? "✓" : LETTERS[i] ?? "•"),
        );
      const text = v_flex()
        .flex_1()
        .min_w(0)
        .gap(2)
        .child(
          h_flex()
            .gap(6)
            .items_center()
            .child(div().min_w(0).text_size(12.5).font_medium().child(selectable(`q-opt-label-${key}-${i}`, o.label)))
            .when(o.label === rec, (el) => el.child(div().flex_none().px(6).rounded(9).border_1().border_color(t.accent).text_color(t.accent).text_size(10).child("recommended"))),
        );
      if (o.desc) text.child(div().text_size(12).text_color(t.muted).child(selectable(`q-opt-desc-${key}-${i}`, o.desc)));
      row.child(text);
      // Shown on the hovered (or picked) option; kept in place, just invisible,
      // on the rest so rows don't shift as the pointer moves.
      if (canEdit) {
        const rowKey = `${key}-${i}`;
        row.on_hover((on, cx) => {
          if (on) this.hoverOption = rowKey;
          else if (this.hoverOption === rowKey) this.hoverOption = null;
          cx.notify();
        });
        row.child(this.explainButton(t, `q-opt-explain-${rowKey}`, round, q, o.label, 22).self_center().when(!picked && this.hoverOption !== rowKey, (el) => el.invisible()));
      }
      list.child(row);
    }
    return list;
  }

  // Opens (or asks the running) Discuss fork about one answer. Mouse-down stops
  // here so the option row under it isn't picked too.
  explainButton(t, id, round, q, focus, height = 26) {
    return h_flex()
      .id(id)
      .tooltip("Explain this answer in a side discussion (a fork of the agent's session)")
      .flex_none()
      .h(height)
      .px(8)
      .gap(4)
      .items_center()
      .rounded(7)
      .border_1()
      .border_color(t.input)
      .bg(t.background)
      .text_size(11.5)
      .text_color(t.muted)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        this.discuss(cx, round, q, focus);
        cx.notify();
      })
      .child(svg("mods/questions/explain.svg").size(13))
      .child("Explain");
  }

  card(t, round, q, readonly = false, onCollapse = null) {
    const a = this.draft(round, q.id);
    const input = this.inputs.get(`${round.id}:${q.id}`);
    const key = `${round.id}-${q.id}`;
    const live = !a.sent && !readonly && this.currentRound()?.id === round.id;
    const fork = live ? this.forkFor(round, q.id) : null;
    const starting = this.launching === `${round.id}:${q.id}`;

    const title = h_flex()
      .id(`q-title-${key}`)
      .items_center()
      .gap(8)
      .when(Boolean(onCollapse), (el) =>
        el
          .cursor_pointer()
          .on_mouse_down("left", (e) => this.press(e, `title-${key}`))
          .on_mouse_up("left", (e, cx) => this.plainClick(e, `title-${key}`) && onCollapse(cx))
          .child(div().flex_none().text_size(11).text_color(t.dim).child("▾")),
      )
      .child(this.idBadge(t, q))
      .child(div().flex_1().min_w(0).font_semibold().child(selectable(`q-title-text-${key}`, q.title ?? "")))
      .when(live && !fork, (el) => el.child(this.smallButton(t, `q-discuss-${key}`, starting ? "Starting…" : "Discuss", (cx) => this.discuss(cx, round, q), "Talk it through in a fork of the agent's session, in a floating window over this tab")))
      .child(this.chip(t, a));

    const card = v_flex()
      .id(`q-card-${key}`)
      .gap(8)
      .p(12)
      .rounded(10)
      .border_1()
      .border_color(!a.sent && answered(a) ? t.accent : t.border)
      .bg(t.background)
      .when(Boolean(a.sent), (el) => el.opacity(0.75))
      .child(title);

    if (q.body) card.child(div().text_size(12.5).text_color(t.muted).child(selectable(`q-body-${key}`, q.body)));

    if (q.options?.length) card.child(this.optionsList(t, round, q, a, key, live));

    // A recommendation that's one of the options is tagged on it instead.
    if (q.recommended && !recOption(q)) {
      const accepted = Boolean(a.accept);
      const canToggle = !a.sent && !readonly && this.currentRound()?.id === round.id;
      const rec = h_flex()
        .gap(8)
        .items_start()
        .p(8)
        .rounded(8)
        .bg(t.raised)
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(3)
            .child(div().text_size(10.5).font_semibold().text_color(accepted ? t.accent : t.dim).child(accepted ? "RECOMMENDED · ACCEPTED" : "RECOMMENDED"))
            .child(div().text_size(12.5).child(selectable(`q-rec-${key}`, q.recommended)))
            .when(accepted && canToggle, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("Anything you type below goes with it as a note (sent as \"yes. …\")."))),
        );
      // Explain and Accept: a pair of equal-height buttons at the box's top right.
      if (canToggle)
        rec.child(
          h_flex()
            .flex_none()
            .gap(6)
            .items_center()
            .child(this.explainButton(t, `q-rec-explain-${key}`, round, q, q.recommended))
            .child(this.acceptButton(t, round, q, key, accepted)),
        );
      else if (accepted) rec.child(div().flex_none().text_size(11.5).text_color(t.dim).child("✓ accepted"));
      card.child(rec);
    }

    if (input && !readonly) {
      card.child(Textarea.new(input).w_full().px(10).py(8).rounded(8).border_1().border_color(t.input).bg(t.surface).text_size(12.5).text_color(t.foreground));
    } else {
      // The picked option already shows above; only its note is left to show.
      const shown = a.choice && q.options?.length ? (a.text ?? "").trim() : answered(a) ? answerText(a) : "";
      if (shown) card.child(div().px(10).py(8).rounded(8).bg(t.surface).text_size(12.5).child(selectable(`q-answer-${key}`, typed(shown))));
    }
    if (a.elsewhere) card.child(div().text_size(11.5).text_color(t.dim).child("Answered from your other desktop. Anything shown here was a draft that wasn't sent."));
    this.replacedRows(t, card, round, q.id, !a.sent && !readonly);
    return this.withForkRow(t, card, q, key, fork);
  }

  // An answer another desktop's edit replaced before it had arrived there:
  // offered back, so a slow connection never loses text.
  replacedRows(t, card, round, qid, canUse) {
    const replaced = round.answers?.[qid]?.replaced ?? {};
    for (const [id, r] of Object.entries(replaced)) {
      const key = `${round.id}-${qid}-${id}`;
      const forget = ({ replaced: all, ...a }) => {
        const { [id]: _, ...left } = all ?? {};
        return Object.keys(left).length ? { ...a, replaced: left } : a;
      };
      card.child(
        v_flex()
          .gap(4)
          .p(8)
          .rounded(8)
          .border_1()
          .border_color(t.warning ?? t.accent)
          .child(div().text_size(10.5).font_semibold().text_color(t.dim).child(canUse ? "ALSO WRITTEN, REPLACED BY A NEWER EDIT" : "ALSO WRITTEN, NOT SENT"))
          .child(div().text_size(12.5).child(selectable(`q-replaced-${key}`, typed(answerText(r)))))
          .child(
            h_flex()
              .gap(4)
              .justify_end()
              .child(this.smallButton(t, `q-replaced-dismiss-${key}`, "Dismiss", () => this.patchKept(round, qid, forget), "Forget this version"))
              .child(this.smallButton(t, `q-replaced-copy-${key}`, "Copy", (cx) => cx.write_to_clipboard(answerText(r)), "Copy this version"))
              .when(canUse, (el) =>
                el.child(this.smallButton(t, `q-replaced-use-${key}`, "Use this", () => this.patchKept(round, qid, forget, r), "Make this version the answer again")),
              ),
          ),
      );
    }
  }

  // Changes the kept versions of an answer, and puts one back when `use` is given.
  patchKept(round, qid, forget, use = null) {
    this.flush();
    this.saveHistory(
      this.history().map((r) => {
        if (r.id !== round.id) return r;
        const old = r.answers?.[qid] ?? {};
        const { text, choice, accept, ...rest } = forget(old);
        const { sent, ...back } = content(use);
        const next = use && !old.sent ? this.edited(r, qid, old, { ...rest, ...back }) : forget(old);
        return { ...r, answers: { ...r.answers, [qid]: next } };
      }),
    );
    this.refreshBoxes();
  }

  // Rows that hold selectable text act on a plain click only: a drag or a
  // double-click selects text in them without picking or folding too. `press`
  // records a single press; `plainClick` says whether the release ends it in place.
  press(e, key) {
    this.pressed = e.click_count === 1 ? { key, x: e.position.x, y: e.position.y } : null;
  }

  plainClick(e, key) {
    const p = this.pressed;
    this.pressed = null;
    return p?.key === key && Math.abs(e.position.x - p.x) <= 3 && Math.abs(e.position.y - p.y) <= 3;
  }

  acceptButton(t, round, q, key, accepted) {
    return h_flex()
      .id(`q-accept-${key}`)
      .flex_none()
      .h(26)
      .px(10)
      .items_center()
      .rounded(7)
      .border_1()
      .border_color(accepted ? t.solid : t.input)
      .bg(accepted ? t.solid : t.background)
      .text_color(accepted ? t.solid_foreground : t.foreground)
      .text_size(11.5)
      .font_medium()
      .cursor_pointer()
      .hover((s) => s.opacity(0.88))
      .on_click((_e, cx) => {
        this.toggleAccept(round, q.id);
        cx.notify();
      })
      .child(accepted ? "✓ Accepted" : "Accept");
  }

  // A running Discuss fork: its controls get their own row, below the answer.
  withForkRow(t, card, q, key, fork) {
    if (fork) {
      const row = h_flex()
        .items_center()
        .gap(4)
        .pt(6)
        .border_t(1)
        .border_color(t.border)
        .child(div().flex_none().text_size(11).text_color(t[fork.status] ?? t.dim).child(fork.status === "working" ? "◐" : "●"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child("Discussion open"));
      if (this.summarizing.has(fork.address)) row.child(div().flex_none().text_size(11).text_color(t.dim).child("summarizing…"));
      else
        row
          .child(this.smallButton(t, `q-show-${key}`, "Show", () => this.showFork(fork.address), "Show the discussion window"))
          .child(this.smallButton(t, `q-done-${key}`, "Summarize", (cx) => this.wrapUp(cx, fork.address), `Summarize the discussion into ${q.id}'s answer box (edit it there before Push), then end the fork`))
          .child(this.smallButton(t, `q-close-${key}`, "End", (cx) => this.endFork(cx, fork.address), "End the discussion without a summary"));
      card.child(row);
    }
    return card;
  }

  // Free-form notes for the round: pushed with the answers (or alone), then
  // cleared; what was sent stays listed above the box.
  notesCard(t, round, readonly = false) {
    const input = this.inputs.get(`${round.id}:${NOTES}`);
    const card = v_flex()
      .id(`q-notes-${round.id}`)
      .gap(8)
      .p(12)
      .rounded(10)
      .border_1()
      .border_color(!readonly && this.notesText(round) ? t.accent : t.border)
      .bg(t.background)
      .child(div().font_semibold().child("Notes"));
    for (const [i, n] of (round.sentNotes ?? []).entries())
      card.child(
        h_flex()
          .id(`q-sent-note-${round.id}-${i}`)
          .items_start()
          .gap(6)
          .px(10)
          .py(8)
          .rounded(8)
          .bg(t.surface)
          .text_size(12.5)
          .opacity(0.75)
          .child(div().flex_none().child("✓"))
          .child(div().flex_1().min_w(0).child(selectable(`q-sent-note-text-${round.id}-${i}`, typed(noteText(n))))),
      );
    if (input && !readonly) card.child(Textarea.new(input).w_full().px(10).py(8).rounded(8).border_1().border_color(t.input).bg(t.surface).text_size(12.5).text_color(t.foreground));
    this.replacedRows(t, card, round, NOTES, !readonly);
    return card;
  }

  footer(t, round) {
    const ready = round.questions.filter((q) => {
      const a = this.draft(round, q.id);
      return !a.sent && answered(a);
    }).length;
    const open = round.questions.filter((q) => !this.draft(round, q.id).sent).length;
    const notes = Boolean(this.notesText(round));
    const copyable = ready > 0 || notes;
    const enabled = copyable && !this.pushing;
    const acceptable = this.acceptable(round).length;
    return h_flex()
      .flex_none()
      .items_center()
      .gap(10)
      .px(14)
      .py(10)
      .border_t(1)
      .border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`${ready} ready · ${open - ready} open${notes ? " · notes" : ""}`))
      .when(acceptable > 0, (el) =>
        el.child(
          h_flex()
            .id("q-accept-all")
            .tooltip("Accept the recommendation on every open question you haven't answered")
            .flex_none()
            .h(32)
            .px(12)
            .items_center()
            .rounded(8)
            .border_1()
            .border_color(t.input)
            .bg(t.background)
            .text_size(12.5)
            .font_medium()
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              this.acceptAll(round);
              cx.notify();
            })
            .child(`Accept ${acceptable} recommended`),
        ),
      )
      .child(
        // Copy sits against Push: the same message, pasted by hand.
        h_flex()
          .flex_none()
          .gap(4)
          .items_center()
          .child(this.pushButton(t, enabled, ready, notes))
          .child(
            h_flex()
              .id("q-copy")
              .tooltip("Copy the answers to paste into the agent yourself (cmd-shift-c)")
              .flex_none()
              .size(32)
              .items_center()
              .justify_center()
              .rounded(8)
              .border_1()
              .border_color(t.input)
              .bg(t.background)
              .text_color(copyable ? t.foreground : t.dim)
              .when(copyable, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
              .on_click((_e, cx) => {
                if (copyable) this.copy(cx);
                cx.notify();
              })
              .child(svg("mods/questions/copy.svg").size(15)),
          ),
      );
  }

  pushButton(t, enabled, ready, notes) {
    return h_flex()
      .id("q-push")
      .h(32)
      .px(14)
      .items_center()
      .rounded(8)
      .border_1()
      .border_color(enabled ? t.solid : t.input)
      .bg(enabled ? t.solid : t.raised)
      .text_color(enabled ? t.solid_foreground : t.dim)
      .text_size(12.5)
      .font_medium()
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)))
      .on_click((_e, cx) => {
        if (enabled) this.push(cx);
        cx.notify();
      })
      .child(this.pushing ? "Pushing…" : ready ? `Push ${ready}${notes ? " + notes" : ""} to agent` : notes ? "Push notes to agent" : "Push to agent");
  }

  smallButton(t, id, label, action, tip = null) {
    return h_flex()
      .id(id)
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .flex_none()
      .h(24)
      .px(8)
      .items_center()
      .rounded(6)
      .text_size(11)
      .text_color(t.muted)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        action(cx);
        cx.notify();
      })
      .child(label);
  }

  async close() {
    this.flush();
    this.closed = true;
    const write = this.synced ? this.publish(undefined, true) : null;
    this.dropInputs();
    this.clearReason?.release();
    this.clearReason = null;
    await write;
  }
}

function byteLength(s) {
  let n = 0;
  for (const c of s) n += c < "\u0080" ? 1 : c < "\u0800" ? 2 : c < "\u{10000}" ? 3 : 4;
  return n;
}

function splitKey(key) {
  const i = key.lastIndexOf(":");
  return [key.slice(0, i), key.slice(i + 1)];
}
