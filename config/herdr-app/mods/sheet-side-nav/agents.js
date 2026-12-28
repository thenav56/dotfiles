// Clone of the shipped sheet-side agents list (main layout), for main-nav. Local changes:
// - NavGroup sort: machine headers, then same-named spaces merged per machine, a dot per
//   space when a group holds several.
// - Plan usage per account (Claude, Codex) at the foot of the list, in every sort, with an
//   agent count; hovering a row opens a card with reset times and the agents on it.
// - Sub-agent records (in-process sub-agents a program reports) as helper rows, toggled
//   from the sort menu (shared "agents.records", default on).
// - The last-change time fades with age.
// - A viewed done agent stays in Done until left.
// - Keeps shared "agents.recent" (agents you were in, latest first) for mods/agent-switcher.
// - An archive button on Claude Code rows (mods/backlog-archive).
// - NavGroup space headers lead with the space's mark (spaces.js spaceMark) or a folder
//   icon (layout option "Space headers"); beside the mark, a leading emoji isn't repeated.
// - Machine headers draw the machine's own icon (machine-icons.js); so do pinned rows, before the agent's.
// - Spaces without an agent as dim terminal rows (their front pane): in place in NavGroup and
//   Grouped, a folded "No agent" section in Priority; toggled from the sort menu (shared
//   "agents.empty", default on). Not in the agent order, counts, usage or the rail. Backlog
//   spaces left out (the top bar's Backlog button goes there).
// - 💬 after an agent's title while its question round (mods/questions) has unsent questions.
// - Other machines' dotfiles behind/ahead of upstream as an amber tag on their machine headers
//   (dotfiles-sync.js), when the sort menu's "Check dotfiles on other machines" is on (shared
//   "dotfiles.remote", default off); hovering opens the details card, a click pins it.
// - You-are-here on headers: when no visible row shows where focus is (a pane without an agent,
//   a folded space or machine), the nearest visible header holding it is drawn selected.

import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, hc, run, shared, setShared, setAgentOrder, window, layoutOptions, openOverlay, closeOverlay, props } from "herdr";
import { markFill, nameBesideMark, spaceMark } from "./spaces.js";
import { compareMachines, machineGlyph } from "./machine-icons.js";
import { SyncCardHost, outOfSync, remoteEnabled, syncLabel, syncOf } from "./dotfiles-sync.js";

// Question ids of a round sent from any desktop: each writes its own
// `questions.answers.<device>` label (mods/questions/sync.js).
function sentElsewhere(labels, round) {
  const sent = new Set();
  for (const [key, raw] of Object.entries(labels ?? {})) {
    if (!key.startsWith("questions.answers.")) continue;
    try {
      const d = JSON.parse(raw);
      if (d.round === round) for (const [id, a] of Object.entries(d.q ?? {})) if (a?.sent === true) sent.add(id);
    } catch {}
  }
  return sent;
}

// Questions not yet sent in a terminal's live round; same rule as sheet-tabs-nav's Questions badge.
function pendingQuestions(term, store) {
  const raw = term?.labels?.["questions.round"];
  if (!raw) return 0;
  let r = null;
  try { r = JSON.parse(raw); } catch {}
  if (!Array.isArray(r?.questions)) return 0;
  const saved = store[term.address]?.rounds?.find(s => s.id === r.id);
  const sent = sentElsewhere(term.labels, r.id);
  return r.questions.filter(q => !saved?.answers?.[q.id]?.sent && !sent.has(q.id)).length;
}

const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
const urgency = status => rank[status] ?? 0;
const sections = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };

export const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
  { id: "navgroup", label: "NavGroup", icon: "server" },
];
export const sortOf = () => SORTS.find(s => s.id === shared("agents.sort")) ?? SORTS[0];
// Grouped by space in any form: no "Needs you" section, so the heading counts them.
export const groupedBySpace = () => sortOf().id !== "priority";
const showRecords = () => shared("agents.records") !== false;
const showEmpty = () => shared("agents.empty") !== false;

// Keep the same title rules as the shipped Agents list.
const clean = s => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

// Floating panes (mods/pane-float) have no pane, so agents() leaves out their
// agents. Their registry (shared "pane-float.windows") says which tab each
// belongs to: they're listed there, after that tab's agents. (Discuss forks,
// also paneless, aren't floats: they stay out.) A float has `pane: null` and
// `float: true`; goTo() shows its tab, which shows the float.
function floatAgents() {
  const reg = shared("pane-float.windows") ?? {};
  const addresses = Object.keys(reg);
  if (!addresses.length) return [];
  const byAddress = new Map(terminals().map(k => [k.address, k]));
  const where = new Map(spaces().flatMap(s => s.tabs.map(t => [t.id, { s, t }])));
  const on = focused()?.terminal;
  return addresses.flatMap(address => {
    const k = byAddress.get(address);
    const w = where.get(reg[address].tab);
    if (!k || k.state !== "live" || !w || !(k.program?.agent || k.agent)) return [];
    const status = k.status === "error" ? "blocked" : ["working", "blocked", "idle", "done"].includes(k.status) ? k.status : "idle";
    return [{
      address, pane: null, float: true, space: w.s.id, space_name: w.s.name, tab: w.t.id, tab_index: w.t.index, tab_name: w.t.name,
      status, since: k.since ?? null, app: k.app ?? k.agent ?? null, program: k.program, title: k.title ?? k.name ?? reg[address].name ?? "",
      pane_name: null, seq: 0, pinned: Boolean(k.pinned ?? k.labels?.["herdr.pinned"]), focused: on === address,
    }];
  });
}

// agents() plus floating ones, each after the last agent of its tab (else of
// its space, else at the end), keeping agents()'s space/tab order.
export function withFloats(list) {
  const extra = floatAgents().filter(f => !list.some(a => a.address === f.address));
  if (!extra.length) return list;
  const out = [...list];
  for (const f of extra) {
    let at = -1;
    out.forEach((a, i) => { if (a.tab === f.tab) at = i; });
    if (at < 0) out.forEach((a, i) => { if (a.space === f.space) at = i; });
    out.splice(at < 0 ? out.length : at + 1, 0, f);
  }
  return out;
}

// Show an agent: focus its pane, or for a float (no pane), show its tab.
export function goTo({ pane, tab, space }) {
  if (pane) return run("pane.focus", { pane });
  const id = space ?? spaces().find(s => s.tabs.some(t => t.id === tab))?.id;
  if (id) run("space.select", { id });
  if (tab) run("tab.select", { id: tab });
}

// The tab a floating terminal belongs to, or null (not a float).
const floatTab = address => (shared("pane-float.windows") ?? {})[address]?.tab ?? null;

function labelsFor(list) {
  const leads = new Map();
  for (const pane of panes()) {
    if (!pane.terminal) continue;
    const lead = leads.get(pane.tab);
    if (!lead || (!lead.program?.agent && (pane.program?.agent || (!lead.focused && pane.focused)))) leads.set(pane.tab, pane);
  }
  const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
  const counts = new Map();
  for (const a of list) counts.set(a.tab, (counts.get(a.tab) ?? 0) + 1);
  const labels = new Map();
  const seen = new Map();
  for (const a of list) {
    const tab = tabs.get(a.tab);
    const many = counts.get(a.tab) > 1;
    const lead = many ? a : leads.get(a.tab);
    const program = lead?.program?.name;
    const live = clean(lead?.title);
    const path = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = live && live !== (lead?.terminal ?? lead?.address) && live !== program && !path && !live.includes("@") && live.toLowerCase() !== lead?.program?.key;
    const label = tab ? ((tab.name === program || !tab.named || many) && telling ? live : tab.name) : a.title || a.program?.name || "";
    const detail = /^\d+$/.test(label) ? null : label;
    const key = JSON.stringify([a.space_name, detail]);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    labels.set(a.address, { label, detail, key });
  }
  for (const entry of labels.values()) {
    if (entry.detail === null && seen.get(entry.key) > 1) entry.detail = entry.label;
  }
  return labels;
}

function age(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

// Last-change time fades with age: fresh reads bright, a day on reads dim.
const FRESH = 30 * 60000;
const ageTone = (t, ms) => (ms < FRESH ? t.foreground : ms < 86400000 ? t.muted : t.dim);

// Plan usage (5h / weekly %) of Claude Code and Codex sessions, set as the terminal label
// `agent.usage` by commands/agent-usage-publish (Claude's status line, Codex's Stop hook).
// Usage is per account, not per machine.
const usageOf = term => {
  try {
    const u = JSON.parse(term?.labels?.["agent.usage"] ?? "null");
    return u?.acct ? { app: "claude", ...u } : null;
  } catch {
    return null;
  }
};
// A window whose reset has passed says nothing about the new one.
const livePct = (pct, resetAt, now) => (pct == null || (resetAt && resetAt * 1000 <= now) ? null : pct);
// Tells accounts of one app apart: "tc-labs@…" → "tc", "codex:4fdc30b7-…" → "4fdc".
const acctShort = u => (u.app === "codex" ? u.acct.replace(/^codex:?/, "").slice(0, 4) || "codex" : u.acct.split("@")[0].split(/[-._]/)[0]);
// An account's short name for a tag: its email's name, else (a Codex login without one) a short id.
const acctLabel = u => {
  const email = u.app === "codex" ? u.email : u.acct;
  return email ? email.split("@")[0] : acctShort(u);
};
// A usage percent's color, in the usage rows and the account tags: the theme's green under
// 50%, yellow/orange from 50%, red from 80%.
const pctTone = (t, v) => (v == null ? t.dim : v < 50 ? t.ansi2 ?? t.done : v < 80 ? t.ansi3 ?? t.working : t.ansi1 ?? t.blocked);
const acctName = u => (u.app === "codex" ? `Codex · ${u.email ?? (u.acct.includes(":") ? `ChatGPT account ${acctShort(u)}…` : "ChatGPT")}` : `Claude · ${u.acct}`);

// NavGroup space dots skip green (ansi2), teal (ansi6) and red (ansi1): they read as status.
const DOTS = ["ansi4", "ansi5", "ansi3"];

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).flex_none();
}

function mark(t, status, compact = false) {
  if (status === "blocked") return h_flex().h(18).px(compact ? 4 : 6).flex_none().items_center().justify_center().rounded(5)
    .bg(t.blocked + "26").text_color(t.blocked).text_size(10.5).font_semibold().child(compact ? "!" : "Needs you");
  const slot = h_flex().w(14).flex_none().items_center().justify_center();
  if (status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
  const dot = div().size(7).rounded_full();
  if (status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
  return status === "done" ? slot.child(dot.bg(t.done)) : slot;
}

// A NavGroup tree segment: "├" / "└" branch to this row, "│" passes by, "" is blank.
// The row's full height, from 4px above it, so the line runs on unbroken row to row.
function treeSegment(t, kind, mr = 0) {
  const line = div().absolute().top(-4).left(0).border_l(1.5).border_color(t.input);
  return div().relative().self_stretch().w(9).mr(mr).flex_none()
    .when(kind === "│" || kind === "├", el => el.child(line.bottom(0)))
    .when(kind === "├" || kind === "└", el => el.child(div().absolute().top(-4).left(0).w(9).h(17)
      .border_l(1.5).border_b(1.5).rounded_bl(6).border_color(t.input)));
}

// The sort popup (opened by the Agents heading's button with props { sortMenu: true }).
export function sortMenu(t) {
  const on = sortOf().id;
  const item = (id, glyph, label, checked, action) => h_flex().id(id).h(31).px(8).gap(9).rounded(7).items_center()
    .text_color(t.foreground).hover(el => el.bg(t.hover)).cursor_pointer()
    .on_click(() => { action(); closeOverlay(props().overlay); })
    .child(svg(`mods/workspace-chrome/${glyph}.svg`).size(14).flex_none().text_color(t.muted))
    .child(div().flex_1().child(label))
    .when(checked, el => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)));
  return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
    .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
    .children(SORTS.map(s => item(`sort-${s.id}`, s.icon, s.label, s.id === on, () => setShared("agents.sort", s.id))))
    .child(div().h(1).mx(8).my(4).bg(t.border))
    .child(item("show-records", "layers", "Show sub-agent records", showRecords(), () => setShared("agents.records", !showRecords()))
      .tooltip("In-process sub-agents a program reports, e.g. Claude Code's Agent tool"))
    .child(item("show-empty", "terminal", "Show spaces without agents", showEmpty(), () => setShared("agents.empty", !showEmpty()))
      .tooltip("A row per space no agent is in: the terminal it shows first"))
    .child(item("dotfiles-remote", "git-compare", "Check dotfiles on other machines", remoteEnabled(), () => setShared("dotfiles.remote", !remoteEnabled()))
      .tooltip("Daily fetch; machine headers show commits to pull/push (NavGroup)"));
}

// Spaces no agent is in, each with the pane it shows first: the active tab's focused
// terminal, else its first, else any of the space's terminals, else a mod pane (e.g. Backlog);
// none, a click selects the space. Backlog spaces (mods/backlog) aren't listed: the top bar's
// Backlog button goes there.
function emptySpaces(list) {
  const busy = new Set(list.map(a => a.space));
  const all = panes();
  const ps = all.filter(p => p.terminal);
  return spaces().filter(s => !busy.has(s.id)).map(s => {
    const tab = s.tabs.find(c => c.active) ?? s.tabs[0];
    const inTab = ps.filter(p => p.tab === tab?.id);
    const tabs = new Set(s.tabs.map(c => c.id));
    return { space: s, pane: inTab.find(p => p.focused) ?? inTab[0] ?? ps.find(p => tabs.has(p.tab)) ?? all.find(p => tabs.has(p.tab)) ?? null };
  }).filter(e => e.pane?.mod !== "backlog");
}

// The usage hover card: an account's windows with reset times, the machines its agents run
// on, and the agents, most urgent first. A popup overlay (tooltips take only text), opened by AgentList.hoverUsage()
// with a snapshot of the row's data as props; this mod renders it (main.js: props().usageCard).
const CARD_WIDTH = 320;
const CARD_DELAY = 450;
const STALE = 3600000;
// The gap the card keeps from the window's top.
const CARD_MARGIN = 8;
const CARD = { pad: 12, header: 34, gap: 12, window: 30, rule: 13, section: 22, machine: 24, agent: 24, more: 20, frame: 6 };

function cardData(u, now) {
  const left = r => (r && r * 1000 > now ? r * 1000 - now : null);
  return {
    app: u.app === "codex" ? "Codex" : "Claude",
    who: u.app === "codex" ? u.email ?? (u.acct.includes(":") ? `ChatGPT account ${acctShort(u)}…` : "ChatGPT") : u.acct,
    icon: u.program?.icon ?? null, tint: Boolean(u.program?.tint),
    h5: livePct(u.h5, u.h5r, now), h5Left: left(u.h5r),
    wk: livePct(u.wk, u.wkr, now), wkLeft: left(u.wkr),
    ago: now - u.at * 1000,
    agents: u.agents ?? [],
  };
}

// The machines an account's agents run on, in compareMachines order; each with its
// agent count and their most urgent status.
function cardMachines(c) {
  const byName = new Map();
  for (const a of c.agents) {
    const m = byName.get(a.machine ?? "") ?? byName.set(a.machine ?? "", { name: a.machine, count: 0, status: null }).get(a.machine ?? "");
    m.count++;
    if (urgency(a.status) > urgency(m.status)) m.status = a.status;
  }
  return [...byName.values()].sort((x, y) => compareMachines(x.name, y.name));
}

// The card's height showing `shown` of its agents (all by default), with a "+N more" line for the rest.
function cardHeight(c, shown = c.agents.length) {
  const n = c.agents.length;
  const machines = n ? CARD.rule + CARD.section + CARD.machine * cardMachines(c).length : 0;
  const list = machines + (n ? CARD.rule + CARD.section + CARD.agent * shown + (shown < n ? CARD.more : 0) : 0);
  return CARD.pad * 2 + CARD.header + CARD.gap + CARD.window * 2 + CARD.gap / 2 + list + CARD.frame;
}

// How many agents fit in `room` px: all when they do, else as many as leave room for "+N more".
function cardFit(c, room) {
  let shown = c.agents.length;
  while (shown > 0 && cardHeight(c, shown) > room) shown--;
  return shown;
}

const cardIcon = (c, size, t) => (!c.icon ? null : c.tint
  ? svg(c.icon).size(size).flex_none().text_color(t.foreground)
  : image(c.icon).size(size).flex_none());

export function usageCard(t, c) {
  const track = /^#[0-9a-f]{6}$/i.test(t.muted) ? t.muted + "40" : t.border;
  const usageWindow = (label, v, left) => v_flex().h(CARD.window).flex_none().justify_center().gap(5)
    .child(h_flex().items_center().gap(6).text_size(11.5)
      .child(div().text_color(t.muted).child(label))
      .child(div().flex_1())
      .when(left != null, el => el.child(div().text_size(11).text_color(t.dim).child(`resets in ${age(left)}`)))
      .child(div().w(38).text_right().text_size(12.5).font_semibold().text_color(pctTone(t, v)).child(v == null ? "–" : `${v}%`)))
    .child(div().w_full().h(5).rounded(3).bg(track)
      .when(v != null, el => el.child(div().h_full().rounded(3).bg(pctTone(t, v)).w(`${Math.max(2, Math.min(v, 100))}%`))));
  // A pinned card can be reached: a click on an agent goes to it.
  const agentRow = (a, i) => h_flex().id(`card-agent-${i}`).h(CARD.agent).flex_none().gap(7).px(4).items_center().rounded(5).text_size(12)
    .when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
    .on_click(() => { goTo({ pane: a.pane, tab: a.tab, space: a.spaceId }); closeOverlay(props().overlay); })
    .child(mark(t, a.status, true))
    .when(Boolean(a.icon), el => el.child(cardIcon(a, 13, t)))
    .child(h_flex().flex_1().min_w(0).gap(5).items_center()
      .child(div().min_w(0).flex_none().max_w(150).truncate().text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground).child(a.space))
      .when(Boolean(a.detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${a.detail}`))))
    .when(Boolean(a.machine), el => el.child(div().flex_none().h(16).px(5).flex().items_center().rounded(4)
      .bg(t.hover).text_size(10).text_color(t.dim).child(a.machine)));
  const section = (label, count) => h_flex().h(CARD.section).flex_none().gap(6).items_center().text_size(11.5)
    .child(div().font_medium().text_color(t.muted).child(label))
    .child(div().font_medium().text_color(t.dim).child(String(count)));
  const rule = () => div().h(1).flex_none().mt(6).mb(6).bg(t.border);
  // As the NavGroup machine headers: the machine's icon (machine-icons.js).
  const machineRow = m => h_flex().h(CARD.machine).flex_none().gap(7).px(4).items_center().text_size(12)
    .child(machineGlyph(m.name, 13, t.popover).text_color(t.muted))
    .child(div().flex_1().min_w(0).truncate().child(m.name ?? "This computer"))
    .child(div().flex_none().font_medium().text_color(t.dim).child(String(m.count)))
    .child(mark(t, m.status, true));
  const machines = cardMachines(c);
  const shown = c.agents.slice(0, c.fit ?? c.agents.length);
  const stale = c.ago > STALE;
  return v_flex().size_full().overflow_hidden().p(CARD.pad).bg(t.popover).text_color(t.foreground)
    .child(h_flex().h(CARD.header).flex_none().gap(9).items_center()
      .child(cardIcon(c, 18, t) ?? div().text_color(t.muted).child(c.app))
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_size(13).font_semibold().child(c.app))
        .child(div().truncate().text_size(11).text_color(t.dim).child(c.who)))
      .child(div().flex_none().text_size(11).text_color(stale ? t.ansi3 ?? t.working : t.dim)
        .child(stale ? `stale · ${age(c.ago)} ago` : `${age(c.ago)} ago`)))
    .child(div().h(CARD.gap).flex_none())
    .child(usageWindow("5-hour", c.h5, c.h5Left))
    .child(div().h(CARD.gap / 2).flex_none())
    .child(usageWindow("Weekly", c.wk, c.wkLeft))
    .when(c.agents.length > 0, el => el
      .child(rule())
      .child(section("Machines", machines.length))
      .children(machines.map(machineRow))
      .child(rule())
      .child(section("Agents", c.agents.length))
      .children(shown.map(agentRow))
      .when(c.agents.length > shown.length, el => el.child(div().h(CARD.more).flex_none().px(4).flex().items_center()
        .text_size(11).text_color(t.dim).child(`+${c.agents.length - shown.length} more`))));
}

// Agent address -> helpers folded (true) or shown (false), as the person last chose. Read fresh
// each time: several copies of this mod share the store, and none may write over another's click.
function helperChoices() {
  try {
    const value = JSON.parse(localStorage.getItem("helpers.folded") ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
const saveHelperChoices = choices => localStorage.setItem("helpers.folded", JSON.stringify(choices));

export class AgentList {
  constructor(cx, persist) {
    this.persist = persist;
    this.idleOpen = localStorage.getItem("idle.open") === "true";
    this.emptyOpen = localStorage.getItem("empty.open") === "true";
    this.folded = new Set();
    this.pendingPins = new Map();
    this.usageBox = {};
    this.writingPins = new Set();
    this.restoringPins = new Set();
    try { this.changed = JSON.parse(localStorage.getItem("agents.changed") ?? "{}"); }
    catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};

    if (persist) cx.timer.every(30000, cx => { if (window()?.visible && agents().length) cx.notify(); });
  }

  restorePins(all) {
    const stored = localStorage.getItem("agents.pendingPins");
    if (!stored) return;
    let pins;
    try { pins = JSON.parse(stored); } catch { return; }
    if (!Array.isArray(pins) || !pins.length) return;

    const live = new Map(all.filter(terminal => terminal.state === "live").map(terminal => [terminal.address, terminal]));
    // The core's label is the confirmation, even if the write was sent earlier.
    const pending = pins.filter(address => {
      if (typeof address !== "string" || !address) return false;
      const terminal = live.get(address);
      if (!terminal || terminal.labels?.["herdr.pinned"]) {
        this.restoringPins.delete(address);
        return !terminal;
      }
      if (!this.restoringPins.has(address)) {
        this.restoringPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length !== pins.length) localStorage.setItem("agents.pendingPins", JSON.stringify(pending));
  }

  togglePin(agent, cx) {
    const request = this.pendingPins.get(agent.address);
    this.writePin(agent.address, !(request?.visible ? request.pinned : agent.pinned), cx);
  }

  writePin(address, pinned, cx) {
    const request = { pinned, accepted: false, visible: true };
    this.pendingPins.set(address, request);
    this.hovered = null;
    cx.notify();
    // The feedback can expire while an older request still holds up this one.
    cx.timer.after(4000, cx => {
      if (this.pendingPins.get(address) !== request) return;
      request.visible = false;
      if (request.accepted) this.pendingPins.delete(address);
      cx.notify();
    });

    // Use the same core label as terminal.pin, with a result we can check.
    // Serialize clicks on one row so a slow pin cannot overwrite a newer unpin.
    if (this.writingPins.has(address)) return;
    this.writingPins.add(address);
    cx.spawn(async cx => {
      try {
        for (let next = this.pendingPins.get(address); next; next = this.pendingPins.get(address)) {
          let accepted = false;
          try {
            const result = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
            accepted = result.code === 0;
          } catch {}
          if (this.pendingPins.get(address) !== next) continue;
          if (accepted && next.visible) next.accepted = true;
          else this.pendingPins.delete(address);
          cx.notify();
          break;
        }
      } finally {
        this.writingPins.delete(address);
      }
    });
  }

  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const status = a.status === "done" ? "idle" : a.status;
      const previous = this.changed[a.address];
      if ((previous?.s ?? previous?.status) === status) continue;
      this.changed[a.address] = { s: status, at: now };
      dirty = true;
    }
    if (!dirty) return;
    const addresses = new Set(list.map(a => a.address));
    for (const [address, entry] of Object.entries(this.changed)) {
      if (!addresses.has(address) && now - entry.at > 30 * 86400000) {
        delete this.changed[address];
      }
    }
    // A fold outlives its agent only as long as the agent's age record does.
    if (this.persist) {
      const choices = helperChoices();
      const stale = Object.keys(choices).filter(a => !addresses.has(a) && !(a in this.changed));
      if (stale.length) { for (const a of stale) delete choices[a]; saveHelperChoices(choices); }
    }
    if (this.persist) localStorage.setItem("agents.changed", JSON.stringify(this.changed));
  }

  // Looking at a done agent makes it idle; it stays with Done until you leave
  // it rather than drop away under you. Any other change moves it at once.
  hold(list) {
    const cur = list.find(a => a.focused);
    const same = cur && cur.address === this.held?.address;
    if (!same || cur.status !== "idle") this.held = cur ? { address: cur.address, status: cur.status } : null;
  }

  seen(a) {
    return a.address === this.held?.address && this.held.status === "done" && a.status === "idle" ? "done" : a.status;
  }

  // Agents you were in, latest first (shared "agents.recent"): the agent switcher
  // offers the one before this. Only this copy's own focus changes write, so two
  // windows focused on different agents don't take turns rewriting it.
  remember(list) {
    const cur = list.find(a => a.focused)?.address;
    if (!cur || cur === this.focusedWas) return;
    this.focusedWas = cur;
    const was = shared("agents.recent") ?? [];
    if (was[0] !== cur) setShared("agents.recent", [cur, ...was.filter(x => x !== cur)].slice(0, 20));
  }

  archive(a, label, machine, cx) {
    openOverlay({
      mod: "backlog-archive", kind: "dialog", width: 480, height: 330,
      props: {
        address: a.address, pane: a.pane, machine, title: clean(a.title) || label,
        meta: { machine, space: a.space, space_name: a.space_name, tab: a.tab, tab_name: label, terminal: a.address },
      },
    });
    this.hovered = null;
    cx.notify();
  }

  row(t, a, { label, detail }, members, now, opts) {
    const { byPriority, navGroup, folded, forced, machine, dot, archivable, branch, asking } = opts;
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const since = now - this.changed[a.address].at;
    const pic = appIcon(a.program, 15, t);
    const full = byPriority || a.pinned;
    const title = full ? a.space_name || label : detail ?? (/^\d+$/.test(label) ? a.program?.name || label : label);
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    const hovered = this.hovered === a.address;
    const tool = (id, glyph, tip, action) => div().id(`${id}-${a.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
      .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
      .child(svg(`mods/workspace-chrome/${glyph}.svg`).size(13));
    // NavGroup is dense and indents rows under their space; a header already names the machine.
    return h_flex().id(`agent-${a.address}`).h(navGroup ? 26 : 30).pl(branch ? 15 : 8).pr(8).gap(7).rounded(7).flex_none().items_center()
      .when(a.focused, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip([a.space_name, detail, machine].filter(Boolean).join(" · "))
      .on_hover((over, cx) => {
        if (over) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        cx.notify();
      })
      .on_click(() => goTo(a))
      .when(Boolean(branch), el => el.child(treeSegment(t, branch)))
      .when(Boolean(dot), el => el.child(div().size(6).rounded(3).flex_none().bg(dot)))
      // Pinned rows sit outside their machine's group: its icon says where, before the agent's.
      .when(a.pinned, el => el.child(div().flex_none().text_color(t.muted).child(machineGlyph(machine, 13, a.focused ? t.selected : t.chrome))))
      .when(Boolean(pic), el => el.child(div().id(`agent-icon-${a.address}`).flex_none().child(pic)
        .when(members.length > 0 && !forced, icon => icon.on_click(toggle))))
      .child(h_flex().flex_1().min_w(0).items_center().gap(5)
        .child(div().min_w(0).max_w(full && detail ? 112 : 200).truncate().text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground).child(title))
        .when(full && Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${detail}`)))
        .when(asking > 0, el => el.child(div().id(`asking-${a.address}`).flex_none().text_size(11.5)
          .tooltip(`${asking} question${asking === 1 ? "" : "s"} waiting`).child("💬")))
        // A floating pane's agent (mods/pane-float): the pane header's float icon.
        .when(Boolean(a.float), el => el.child(div().id(`float-${a.address}`).flex_none().text_color(t.dim)
          .tooltip("Floating window").child(svg("mods/sheet-pane-nav/float.svg").size(12)))))
      .when(Boolean(machine) && !navGroup && !a.pinned, el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
      .when(members.length > 0, el => el.child(h_flex().id(`helper-fold-${a.address}`).gap(2).flex_none().items_center()
        .text_size(11.5).text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
        .when(!forced, btn => btn.h(18).px(3).rounded(4).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(toggle).tooltip(folded ? "Show helpers" : "Hide helpers"))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11))
        .when(folded, btn => btn.child(String(members.length)))))
      .when(hovered && archivable, el => el.child(tool("archive", "archive", "Archive to backlog", cx => this.archive(a, label, machine, cx))))
      .when(hovered, el => el.child(tool("pin", a.pinned ? "pin-off" : "pin", a.pinned ? "Unpin" : "Pin to the top", cx => this.togglePin(a, cx))))
      .when(!hovered, el => el.child(div().flex_none().text_size(11.5).text_color(ageTone(t, since))
        .when(since < FRESH, el => el.font_semibold()).child(age(since))))
      .child(mark(t, this.seen(a), byPriority && !a.pinned));
  }

  // A space without an agent: its front pane's program (and a telling title), dim, no status.
  // full (Priority): the space's name first, as agent rows there.
  emptyRow(t, { space: s, pane: p }, { full, navGroup, branch, dot }) {
    // A mod pane (no terminal) goes by its tab's name (its own title isn't telling); it has no program.
    const mod = p && !p.terminal;
    const program = mod ? s.tabs.find(c => c.id === p.tab)?.name || p.mod : p?.program?.name;
    const live = mod ? "" : clean(p?.name || p?.title);
    const path = /^[~/]|^[A-Za-z]:\\/.test((p?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = live && live !== program && !path && !live.includes("@") && live.toLowerCase() !== p?.program?.key ? live : null;
    const what = p ? program || "terminal" : "No terminal";
    const title = full ? s.name : what;
    const detail = full ? telling ?? (p ? what : null) : telling;
    const here = focused()?.space === s.id;
    const pic = (p && !mod ? appIcon(p.program, 15, t) : null) ?? svg(`mods/workspace-chrome/${mod ? "square" : "terminal"}.svg`).size(14).flex_none().text_color(t.dim);
    return h_flex().id(`empty-${s.id}`).h(navGroup ? 26 : 30).pl(branch ? 15 : 8).pr(8).gap(7).rounded(7).flex_none().items_center()
      .when(here, el => el.bg(t.selected)).hover(el => el.bg(t.hover)).cursor_pointer()
      .tooltip([s.name, p ? telling ?? what : "No terminal", s.machine].filter(Boolean).join(" · "))
      .on_click(() => (p ? run("pane.focus", { pane: p.pane }) : run("space.select", { id: s.id })))
      .when(Boolean(branch), el => el.child(treeSegment(t, branch)))
      .when(Boolean(dot), el => el.child(div().size(6).rounded(3).flex_none().bg(dot)))
      .child(div().flex_none().opacity(here ? 1 : 0.6).child(pic))
      .child(h_flex().flex_1().min_w(0).items_center().gap(5)
        .child(div().min_w(0).max_w(detail ? 112 : 200).truncate().text_color(here ? t.foreground : t.muted).child(title))
        .when(Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${detail}`))))
      .when(Boolean(s.machine) && !navGroup, el => el.child(div().text_size(10).text_color(t.dim).child(s.machine)))
      .child(mark(t, null));
  }

  // pass: the NavGroup segment for the parent's branch ("│" when more agents follow, "" after the last).
  subRow(t, parent, { terminal: k, status, lines }, shown, listed, byPriority, pass) {
    const pic = appIcon(k.program, 14, t);
    // A record has no terminal of its own: a click peeks its owner.
    // A floating one (mods/pane-float) has no pane: show its tab, which shows it.
    const open = () => k.owner ? run("terminal.peek", { terminal: k.owner })
      : floatTab(k.address) ? goTo({ tab: floatTab(k.address) })
      : run(listed.has(k.address) ? "pane.focus" : "terminal.peek", { terminal: k.address });
    return h_flex().id(`helper-${parent}-${k.address}`).h(26).pl(pass != null ? 15 : 28).pr(8).rounded(7).flex_none().items_center()
      .when(k.address === shown, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
      .on_click(open)
      .when(pass != null, el => el.child(treeSegment(t, pass, 10)))
      .children(lines.map(line => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(line), el => el.border_l(1.5).border_color(t.input))
        .when(line === "└" || line === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().min_w(0).truncate().text_color(k.address === shown ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(mark(t, status, byPriority));
  }

  // At the foot of the list, a row per account the agents use (Claude, Codex):
  //   [icon] tc-labs        5h ▰▰▱▱ 70% · wk ▰▰▰▱ 59%
  // Each window a thin bar and its percent: muted under 50%, bright from 50%, the blocked
  // color from 80%. Hovering opens a card with reset times and the agents. No live window: no row (null).
  // A report over an hour old is dimmed.
  usageRow(t, u, all, now) {
    const h5 = livePct(u.h5, u.h5r, now);
    const wk = livePct(u.wk, u.wkr, now);
    if (h5 == null && wk == null) return null;
    const pctOf = v => (v == null ? "–" : `${v}%`);
    const resetIn = r => (r && r * 1000 > now ? age(r * 1000 - now) : null);
    // Fixed widths so 9% and 70% line up row to row.
    const usageWindow = (name, v) => h_flex().gap(4).items_center()
      .child(div().text_color(t.dim).child(name))
      .child(div().w(28).h(4).flex_none().rounded(2).bg(/^#[0-9a-f]{6}$/i.test(t.muted) ? t.muted + "40" : t.border)
        .when(v != null, el => el.child(div().h_full().rounded(2).bg(pctTone(t, v)).w(Math.max(2, Math.round(28 * Math.min(v, 100) / 100))))))
      .child(div().w(28).flex_none().text_right().text_color(pctTone(t, v)).when(v >= 80, el => el.font_semibold()).child(pctOf(v)));
    const pic = appIcon(u.program, 12, { foreground: t.muted });
    // Which account: its email's name; a Codex login without one, a short id when the machine uses two.
    const email = u.app === "codex" ? u.email : u.acct;
    const acct = email ? email.split("@")[0] : all.filter(x => x.app === u.app).length > 1 ? acctShort(u) : "";
    const ago = now - u.at * 1000;
    const count = u.agents?.length ?? 0;
    // Details (reset times, the agents) are in a hover card beside the sidebar: see usageCard().
    return h_flex().id(`usage-${u.acct}`).px(8).h(20).flex_none().gap(6).items_center().text_size(11)
      .rounded(5).when(this.card?.acct === u.acct, el => el.bg(this.card.pinned ? t.selected : t.hover))
      .cursor_pointer().on_click((_e, cx) => this.clickUsage(u.acct, cx))
      .on_mouse_move(e => { if (e.bounds) this.usageBox[u.acct] = { x: e.position.x - e.local_position.x, y: e.position.y - e.local_position.y, width: e.bounds.width, height: e.bounds.height }; })
      .on_hover((over, cx) => (over ? this.hoverUsage(u.acct, cx) : this.leaveUsage(u.acct, cx)))
      // Backup for the close: the pointer left the row though no hover-out came (the card took it).
      .on_window_mouse_move((e, cx) => {
        if (this.card?.acct !== u.acct || !e.bounds) return;
        const { x, y } = e.local_position;
        if (x < 0 || y < 0 || x > e.bounds.width || y > e.bounds.height) this.leaveUsage(u.acct, cx);
      })
      .when(ago > 3600000, el => el.opacity(0.5))
      // The app's icon says which; its name only when the program has no icon.
      .child(pic ?? div().flex_none().text_color(t.muted).child(u.app))
      .when(Boolean(acct), el => el.child(div().min_w(0).truncate().text_color(t.dim).child(acct)))
      // How many agents use this account (they're named in the hover card).
      .when(count > 0, el => el.child(div().flex_none().font_medium().text_color(t.dim).child(String(count))))
      .child(div().flex_1())
      .child(usageWindow("5h", h5))
      .child(div().text_color(t.dim).child("·"))
      .child(usageWindow("wk", wk));
  }

  // Resting on a usage row opens its card after a beat; leaving the row closes it. A pinned
  // card (clicked) stays, and hovering another row leaves it be.
  hoverUsage(acct, cx) {
    this.cardWant = acct;
    cx.timer.after(CARD_DELAY, cx => {
      if (this.cardWant !== acct || this.card?.acct === acct || this.card?.pinned) return;
      if (this.openCard(acct, false)) cx.notify();
    });
  }

  leaveUsage(acct, cx) {
    if (this.cardWant === acct) this.cardWant = null;
    if (this.card?.acct !== acct || this.card.pinned) return;
    this.closeCard();
    cx.notify();
  }

  // A click pins the row's card (opening it if the hover hasn't yet); a click on a pinned
  // row closes it. Esc or a click beside the card closes it too (the popup's own dismiss).
  clickUsage(acct, cx) {
    if (this.card?.acct === acct && this.card.pinned) this.closeCard();
    else if (this.card?.acct === acct) this.card.pinned = true;
    else this.openCard(acct, true);
    cx.notify();
  }

  openCard(acct, pinned) {
    const u = this.usage?.find(x => x.acct === acct);
    const box = this.usageBox[acct];
    if (!u || !box) return false;
    this.closeCard();
    const card = cardData(u, Date.now());
    // Right of the sidebar, its foot level with the row's (the rows sit at the window's foot),
    // growing up as far as the window's top: everything it holds, or as much as fits there.
    const room = box.y + box.height - CARD_MARGIN;
    card.fit = cardFit(card, room);
    const height = Math.min(cardHeight(card, card.fit), room);
    const at = { x: box.x + box.width + 14, y: box.y + box.height - height };
    this.card = { acct, pinned, id: openOverlay({ mod: "sheet-side-nav", kind: "popup", width: CARD_WIDTH, height, at, props: { usageCard: card } }) };
    return true;
  }

  closeCard() {
    if (this.card) closeOverlay(this.card.id);
    this.card = null;
  }

  // The usage block under the list (after rows() ran); null when no account has a live window.
  usageFooter(t) {
    // The card says it's open in shared "usage.card" (main.js); once it has and no longer does,
    // it was closed from its side (Esc, a click beside it, an agent clicked).
    const open = shared("usage.card");
    if (this.card && open === this.card.id) this.card.seen = true;
    else if (this.card?.seen) this.card = null;
    const now = Date.now();
    const rows = (this.usage ?? []).map(u => this.usageRow(t, u, this.usage, now)).filter(Boolean);
    if (!rows.length) return null;
    return v_flex().id("agent-usage").flex_none().mx(8).px(0).py(5).border_t(1).border_color(t.border).children(rows);
  }

  rows(t, rail) {
    const all = terminals();
    if (this.persist) this.restorePins(all);
    const list = withFloats(agents()).map(agent => {
      const request = this.pendingPins.get(agent.address);
      if (!request?.visible) return agent;
      if (request.accepted && agent.pinned === request.pinned) {
        this.pendingPins.delete(agent.address);
        return agent;
      }
      return { ...agent, pinned: request.pinned };
    });
    this.hold(list);
    if (this.persist) this.remember(list);
    const listed = new Map(list.map(a => [a.address, a.status]));
    const byAddress = new Map(all.map(k => [k.address, k]));
    const questionStore = shared("questions") ?? {};
    const families = new Map();
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push(k);
    }
    // A terminal's records (programs reporting on several things, e.g. Claude Code's
    // in-process sub-agents) follow its child terminals as helpers.
    const recordsOf = owner => !showRecords() || !owner?.records ? [] : Object.entries(owner.records).map(([id, r]) => ({
      address: `${owner.address}#${id}`, owner: owner.address, name: r.title || id, status: r.state, program: owner.program, state: "live",
    }));
    const tree = (parent, lead = []) => {
      const members = [...(families.get(parent) ?? []), ...recordsOf(byAddress.get(parent))];
      return members.flatMap((k, i) => {
        const last = i === members.length - 1;
        const status = listed.get(k.address) ?? (k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status);
        return [{ terminal: k, status, lines: [...lead, last ? "└" : "├"] }, ...tree(k.address, [...lead, last ? "" : "│"])];
      });
    };
    const helpers = new Map(list.map(a => [a.address, tree(a.address)]));
    const nested = new Set([...helpers.values()].flatMap(ks => ks.map(k => k.terminal.address)));
    const status = a => [this.seen(a), ...helpers.get(a.address).map(k => k.status === "done" ? "idle" : k.status)]
      .reduce((top, next) => urgency(next) > urgency(top) ? next : top, null);
    const now = Date.now();
    this.track(list, now);
    const top = list.filter(a => rail || a.pinned || !nested.has(a.address)).map(a => ({ agent: a, state: status(a) }));
    const sort = sortOf().id;
    const byPriority = sort === "priority";
    const navGroup = sort === "navgroup";
    if (byPriority) top.sort((a, b) => urgency(b.state) - urgency(a.state)
      || this.changed[b.agent.address].at - this.changed[a.agent.address].at
      || b.agent.seq - a.agent.seq);
    const pinned = top.filter(item => item.agent.pinned);
    const rest = top.filter(item => !item.agent.pinned);

    // NavGroup: machine (compareMachines order), then space;
    // same-named spaces on one machine share a group, at their first one's place.
    const machineOfSpace = new Map(spaces().map(s => [s.id, s.machine]));
    const machineOf = a => machineOfSpace.get(a.space) ?? (a.address.includes("/") ? a.address.split("/")[0] : null);
    const mk = a => (machineOf(a) == null ? "" : `~${machineOf(a)}`);
    const nameKey = a => `${mk(a)}/${a.space_name || ""}`;
    if (navGroup) {
      const first = new Map();
      rest.forEach(({ agent }, i) => { if (!first.has(nameKey(agent))) first.set(nameKey(agent), i); });
      rest.sort((x, y) => compareMachines(machineOf(x.agent), machineOf(y.agent)) || first.get(nameKey(x.agent)) - first.get(nameKey(y.agent)));
    }

    const ordered = [...pinned, ...rest];
    // Floats stay out: agent.next would peek at them over the shown tab.
    setAgentOrder(ordered.filter(({ agent }) => !agent.float).map(({ agent }) => agent.address));

    // Each account's newest usage report, with its agent's program for the icon. Child
    // terminals count too (e.g. a Codex run an agent started with `hc run`).
    // Claude before Codex, then by account. Read by usageFooter().
    // Also which accounts each machine's agents use, for the NavGroup machine headers' tags.
    // And the agents on each account (an agent counts once, by its own or a helper's report).
    const titles = labelsFor(ordered.map(({ agent }) => agent));
    const newest = new Map();
    const acctsOn = new Map();
    const agentsOn = new Map();
    for (const { agent: a, state } of ordered) {
      for (const x of [a, ...helpers.get(a.address).map(k => k.terminal)]) {
        const u = usageOf(byAddress.get(x.address));
        if (!u) continue;
        const had = newest.get(u.acct);
        if (!((had?.at ?? -1) >= u.at)) newest.set(u.acct, { ...u, program: x.program ?? had?.program });
        const key = machineOf(a) ?? "";
        (acctsOn.get(key) ?? acctsOn.set(key, new Set()).get(key)).add(u.acct);
        const { label, detail } = titles.get(a.address) ?? {};
        (agentsOn.get(u.acct) ?? agentsOn.set(u.acct, new Map()).get(u.acct)).set(a.address, {
          space: a.space_name || label || "", detail: a.space_name ? detail ?? null : null, machine: machineOf(a),
          status: state ?? "idle", focused: Boolean(a.focused), pane: a.pane, tab: a.tab, spaceId: a.space,
          icon: a.program?.icon ?? null, tint: Boolean(a.program?.tint),
        });
      }
    }
    const agentsOf = acct => [...(agentsOn.get(acct)?.values() ?? [])]
      .sort((x, y) => urgency(y.status) - urgency(x.status) || x.space.localeCompare(y.space));
    this.usage = [...newest.values()].map(u => ({ ...u, agents: agentsOf(u.acct) }))
      .sort((x, y) => x.app.localeCompare(y.app) || x.acct.localeCompare(y.acct));
    // A fixed cell centered in the rail: the rail is wider where window buttons sit above it.
    if (rail) return ordered.map(({ agent: a }, i) => h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)
      .rounded(6).flex_none().items_center().when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
      .tooltip(`${a.space_name} · ${a.tab_name}${a.float ? " · floating" : ""}`).on_click(() => goTo(a))
      .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))
      .child(mark(t, this.seen(a), true))));

    // Spaces without an agent join the groups (NavGroup: their machine, a same-named space's
    // group, else after the machine's agents; Grouped: in space order), or close the Priority list.
    const empties = showEmpty() ? emptySpaces(list).map(e => ({ empty: e })) : [];
    const spaceOf = item => (item.empty ? item.empty.space.id : item.agent.space);
    const spaceNameOf = item => (item.empty ? item.empty.space.name : item.agent.space_name);
    const machineOfItem = item => (item.empty ? item.empty.space.machine ?? null : machineOf(item.agent));
    const nameKeyOf = item => `${machineOfItem(item) == null ? "" : `~${machineOfItem(item)}`}/${spaceNameOf(item) || ""}`;
    let seq = rest;
    if (empties.length && navGroup) {
      const first = new Map();
      rest.forEach((item, i) => { if (!first.has(nameKeyOf(item))) first.set(nameKeyOf(item), i); });
      const alone = new Map();
      empties.forEach((item, i) => { if (!first.has(nameKeyOf(item)) && !alone.has(nameKeyOf(item))) alone.set(nameKeyOf(item), rest.length + i); });
      const at = item => first.get(nameKeyOf(item)) ?? alone.get(nameKeyOf(item));
      seq = [...rest, ...empties].sort((x, y) => compareMachines(machineOfItem(x), machineOfItem(y))
        || at(x) - at(y) || Number(Boolean(x.empty)) - Number(Boolean(y.empty)));
    } else if (empties.length && !byPriority) {
      const index = new Map(spaces().map((s, i) => [s.id, i]));
      seq = [...rest, ...empties].sort((x, y) => (index.get(spaceOf(x)) ?? 1e9) - (index.get(spaceOf(y)) ?? 1e9));
    }

    // A merged NavGroup group holding several spaces marks each agent with a dot per space:
    // its own color when that is free in the group, else the next free one.
    const dotColor = new Map();
    if (navGroup) {
      const idsOfName = new Map();
      for (const item of seq) (idsOfName.get(nameKeyOf(item)) ?? idsOfName.set(nameKeyOf(item), new Set()).get(nameKeyOf(item))).add(spaceOf(item));
      const spaceColors = shared("space.colors") ?? {};
      for (const ids of idsOfName.values()) {
        if (ids.size < 2) continue;
        const used = new Set();
        [...ids].forEach((id, i) => {
          const own = spaceColors[id] ?? "ansi6";
          const c = DOTS.includes(own) && !used.has(own) ? own : (DOTS.find(d => !used.has(d)) ?? DOTS[i % DOTS.length]);
          used.add(c);
          dotColor.set(id, markFill(t, c));
        });
      }
    }

    const shown = focused()?.agent;
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", members: pinned }] : [];
    let machineGroup = null;
    for (const item of seq) {
      const { state } = item;
      if (navGroup) {
        const m = machineOfItem(item);
        const id = `machine-${m ?? "local"}`;
        if (machineGroup?.id !== id) {
          machineGroup = { id, machine: true, name: m ?? null, label: m ?? "This computer", members: [], accounts: [...(acctsOn.get(m ?? "") ?? [])] };
          groups.push(machineGroup);
        }
        machineGroup.members.push(item);
      }
      const section = state ?? "idle";
      const id = byPriority ? `status-${section}` : navGroup ? `name-${nameKeyOf(item)}` : `space-${spaceOf(item)}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(item);
      else groups.push({ id, label: byPriority ? sections[section] : spaceNameOf(item) || "",
        members: [item], state: byPriority ? section : null, nested: navGroup, space: spaceOf(item) });
    }
    if (byPriority && empties.length) groups.push({ id: "status-empty", label: "No agent", members: empties, state: "empty", nested: false });

    const tagTone = u => {
      const live = [livePct(u.h5, u.h5r, now), livePct(u.wk, u.wkr, now)].filter(v => v != null);
      return live.length ? pctTone(t, Math.max(...live)) : t.border;
    };
    const agentCount = members => members.filter(m => !m.empty).length;
    // Where focus is: its agent's row, else its space's empty row. A header stands in when that row is hidden or missing.
    const hereSpace = focused()?.space ?? null;
    const isHere = item => (item.empty ? item.empty.space.id === hereSpace : Boolean(item.agent.focused));
    const holdsSpace = members => hereSpace != null && members.some(m => spaceOf(m) === hereSpace);
    // A machine header (NavGroup): stronger, with a hairline above every machine but the first. Folding it hides its spaces too.
    const firstMachine = groups.find(g => g.machine);
    const machineRows = g => {
      const open = !this.folded.has(g.id);
      const here = !open && holdsSpace(g.members);
      const sync = g.name && remoteEnabled() ? syncOf(g.name) : null;
      const header = h_flex().id(`agent-section-${g.id}`).mt(6).h(24).px(8).gap(7).flex_none().items_center()
        .text_size(11.5).font_semibold().text_color(here ? t.foreground : t.muted).rounded(7)
        .when(here, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => { open ? this.folded.add(g.id) : this.folded.delete(g.id); cx.notify(); })
        .child(machineGlyph(g.name, 13, t.chrome))
        .child(div().truncate().child(g.label))
        .when(agentCount(g.members) > 0, el => el.child(div().font_medium().text_color(t.dim).child(String(agentCount(g.members)))))
        .child(div().flex_1())
        .when(outOfSync(sync), el => el.child((this.syncHost ??= new SyncCardHost()).wire(h_flex().id(`dotfiles-${g.id}`).flex_none().h(16).px(4).gap(3).items_center().rounded(4)
          .text_size(10).font_medium().text_color(t.warning ?? "#f59e0b").hover(s => s.bg(t.hover)).cursor_pointer()
          .child(svg("mods/workspace-chrome/git-compare.svg").size(11).flex_none()).child(div().child(syncLabel(sync))), g.name)))
        // The accounts its agents use, as tags on the right: Claude before Codex, then by name.
        .children(g.accounts.map(acct => newest.get(acct)).filter(Boolean)
          .sort((x, y) => x.app.localeCompare(y.app) || x.acct.localeCompare(y.acct))
          .map(u => div().id(`acct-${g.id}-${u.acct}`).flex_none().h(16).px(5).flex().items_center().rounded(4)
            // Bordered in its usage color (the busier of its live 5h and weekly windows); none live: plain.
            .border(1).border_color(tagTone(u))
            .bg(t.hover).text_size(10).font_medium().text_color(t.dim).tooltip(acctName(u)).child(acctLabel(u))))
        .when(!open, el => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(13).text_color(t.dim)));
      const divider = g === firstMachine && !pinned.length ? [] : [div().flex_none().h(1).mx(8).mt(6).bg(t.border)];
      return [...divider, header];
    };

    let machineFolded = false;
    return groups.flatMap(g => {
      if (g.machine) {
        machineFolded = this.folded.has(g.id);
        return machineRows(g);
      }
      if (g.nested && machineFolded) return [];
      const { id, label, members, state, nested: indent } = g;
      // NavGroup space headers lead with the space's mark (as the Spaces list draws it) or a
      // folder icon: the layout's "Space headers" option. A merged group shows its first space's.
      const folder = layoutOptions().space_headers === "folder";
      const lead = !indent ? null : folder
        ? svg("mods/workspace-chrome/folder.svg").size(13).flex_none().text_color(t.dim)
        : spaceMark(t, label, (shared("space.colors") ?? {})[g.space]);
      // The mark already shows a leading emoji: don't repeat it in the name.
      const title = indent && !folder ? nameBesideMark(label) : label;
      // Idle and No agent (Priority) open on a click and stay as left; other groups fold.
      const idle = state === "idle" || state === "empty";
      const openKey = state === "empty" ? "emptyOpen" : "idleOpen";
      const open = idle ? this[openKey] : !this.folded.has(id);
      const top = members.reduce((top, m) => m.agent && urgency(m.agent.status) > urgency(top) ? m.agent.status : top, null);
      const count = state === "empty" ? members.length : agentCount(members);
      // Its row is folded away, or (a space group) focus is in a pane of it without an agent row.
      const here = (!open && members.some(isHere))
        || (!byPriority && id !== "pinned" && holdsSpace(members) && !members.some(isHere));
      const header = h_flex().id(`agent-section-${id}`).mt(indent ? 2 : 4).h(indent ? 22 : 26).px(8).gap(7).flex_none().items_center().text_size(11.5)
        .text_color(idle ? t.muted : t[state] ?? t.dim).when(Boolean(lead), el => el.child(lead)).child(div().font_medium().truncate().child(title))
        .when((byPriority || !open) && count > 0, el => el.child(div().text_color(t.dim).child(String(count))))
        .rounded(7).when(here, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => {
          if (idle) {
            this[openKey] = !open;
            if (this.persist) localStorage.setItem(state === "empty" ? "empty.open" : "idle.open", String(this[openKey]));
          } else if (open) this.folded.add(id);
          else this.folded.delete(id);
          cx.notify();
        })
        .child(div().flex_1())
        .when(!open && !byPriority && top && top !== "idle", el => el.child(mark(t, top, true)))
        .when(!open || idle, el => el.child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).text_color(t.dim)));
      const choices = helperChoices();
      return [header, ...(open ? members.flatMap((item, i) => {
        // Under a NavGroup space header, each row branches off the header's tree line.
        const lastRow = i === members.length - 1;
        if (item.empty) return [this.emptyRow(t, item.empty, { full: byPriority, navGroup,
          branch: indent ? (lastRow ? "└" : "├") : null, dot: navGroup ? dotColor.get(item.empty.space.id) ?? null : null })];
        const a = item.agent;
        const kids = helpers.get(a.address);
        const forced = kids.some(k => k.status === "blocked");
        // Until the person chooses, the layout's option decides; a helper that needs you always shows.
        const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
        // Archive to the backlog: Claude Code sessions only, not a question panel's Discuss fork (throwaway).
        const archivable = !a.float && a.app === "claude-code" && !byAddress.get(a.address)?.labels?.["questions.discuss"];
        const dot = navGroup && !a.pinned ? dotColor.get(a.space) ?? null : null;
        // Under a NavGroup space header, each agent branches off the header's tree line.
        const last = i === members.length - 1;
        const branch = indent ? (last ? "└" : "├") : null;
        const pass = indent ? (last ? "" : "│") : null;
        return [this.row(t, a, titles.get(a.address), kids, now, { byPriority, navGroup, folded, forced, machine: machineOf(a), dot, archivable, branch,
          asking: pendingQuestions(byAddress.get(a.address), questionStore) }),
          ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority, pass)))];
      }) : [])];
    });
  }
}
