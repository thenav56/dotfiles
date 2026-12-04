// Clone of the shipped sheet-side agents list (main layout), for main-nav. Local changes:
// - NavGroup sort: machine headers, then same-named spaces merged per machine, a dot per
//   space when a group holds several.
// - Plan usage per account (Claude, Codex) at the foot of the list, in every sort.
// - Sub-agent records (in-process sub-agents a program reports) as helper rows, toggled
//   from the sort menu (shared "agents.records", default on).
// - The last-change time fades with age.
// - A viewed done agent stays in Done until left.
// - Keeps shared "agents.recent" (agents you were in, latest first) for mods/agent-switcher.
// - An archive button on Claude Code rows (mods/backlog-archive).

import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, hc, run, shared, setShared, setAgentOrder, window, layoutOptions, openOverlay, closeOverlay, props } from "herdr";
import { markFill, spaceMark } from "./spaces.js";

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

// Keep the same title rules as the shipped Agents list.
const clean = s => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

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
      .tooltip("In-process sub-agents a program reports, e.g. Claude Code's Agent tool"));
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
    this.folded = new Set();
    this.pendingPins = new Map();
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
    const { byPriority, navGroup, folded, forced, machine, dot, archivable, branch } = opts;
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
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .when(Boolean(branch), el => el.child(treeSegment(t, branch)))
      .when(Boolean(dot), el => el.child(div().size(6).rounded(3).flex_none().bg(dot)))
      .when(Boolean(pic), el => el.child(div().id(`agent-icon-${a.address}`).flex_none().child(pic)
        .when(members.length > 0 && !forced, icon => icon.on_click(toggle))))
      .child(h_flex().flex_1().min_w(0).items_center().gap(5)
        .child(div().min_w(0).max_w(full && detail ? 112 : 200).truncate().text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground).child(title))
        .when(full && Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${detail}`))))
      .when(Boolean(machine) && !navGroup, el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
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

  // pass: the NavGroup segment for the parent's branch ("│" when more agents follow, "" after the last).
  subRow(t, parent, { terminal: k, status, lines }, shown, listed, byPriority, pass) {
    const pic = appIcon(k.program, 14, t);
    // A record has no terminal of its own: a click peeks its owner.
    const open = () => k.owner ? run("terminal.peek", { terminal: k.owner })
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
  // color from 80%. Reset times are in the tooltip. No live window: no row (null).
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
    const tip = [
      acctName(u),
      `5h: ${pctOf(h5)}${resetIn(u.h5r) ? `, resets in ${resetIn(u.h5r)}` : ""}`,
      `week: ${pctOf(wk)}${resetIn(u.wkr) ? `, resets in ${resetIn(u.wkr)}` : ""}`,
      `reported ${age(ago)} ago`,
    ].join("\n");
    return h_flex().id(`usage-${u.acct}`).px(8).h(20).flex_none().gap(6).items_center().text_size(11).tooltip(tip)
      .when(ago > 3600000, el => el.opacity(0.5))
      // The app's icon says which; its name only when the program has no icon.
      .child(pic ?? div().flex_none().text_color(t.muted).child(u.app))
      .when(Boolean(acct), el => el.child(div().min_w(0).truncate().text_color(t.dim).child(acct)))
      .child(div().flex_1())
      .child(usageWindow("5h", h5))
      .child(div().text_color(t.dim).child("·"))
      .child(usageWindow("wk", wk));
  }

  // The usage block under the list (after rows() ran); null when no account has a live window.
  usageFooter(t) {
    const now = Date.now();
    const rows = (this.usage ?? []).map(u => this.usageRow(t, u, this.usage, now)).filter(Boolean);
    if (!rows.length) return null;
    return v_flex().id("agent-usage").flex_none().mx(8).px(0).py(5).border_t(1).border_color(t.border).children(rows);
  }

  rows(t, rail) {
    const all = terminals();
    if (this.persist) this.restorePins(all);
    const list = agents().map(agent => {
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

    // NavGroup: machine, then space. This computer first, then machines by name;
    // same-named spaces on one machine share a group, at their first one's place.
    const machineOfSpace = new Map(spaces().map(s => [s.id, s.machine]));
    const machineOf = a => machineOfSpace.get(a.space) ?? (a.address.includes("/") ? a.address.split("/")[0] : null);
    const mk = a => (machineOf(a) == null ? "" : `~${machineOf(a)}`);
    const nameKey = a => `${mk(a)}/${a.space_name || ""}`;
    if (navGroup) {
      const first = new Map();
      rest.forEach(({ agent }, i) => { if (!first.has(nameKey(agent))) first.set(nameKey(agent), i); });
      rest.sort((x, y) => mk(x.agent).localeCompare(mk(y.agent)) || first.get(nameKey(x.agent)) - first.get(nameKey(y.agent)));
    }

    const ordered = [...pinned, ...rest];
    setAgentOrder(ordered.map(({ agent }) => agent.address));

    // Each account's newest usage report, with its agent's program for the icon. Child
    // terminals count too (e.g. a Codex run an agent started with `hc run`).
    // Claude before Codex, then by account. Read by usageFooter().
    // Also which accounts each machine's agents use, for the NavGroup machine headers' tags.
    const newest = new Map();
    const acctsOn = new Map();
    for (const { agent: a } of ordered) {
      for (const x of [a, ...helpers.get(a.address).map(k => k.terminal)]) {
        const u = usageOf(byAddress.get(x.address));
        if (!u) continue;
        const had = newest.get(u.acct);
        if (!((had?.at ?? -1) >= u.at)) newest.set(u.acct, { ...u, program: x.program ?? had?.program });
        const key = machineOf(a) ?? "";
        (acctsOn.get(key) ?? acctsOn.set(key, new Set()).get(key)).add(u.acct);
      }
    }
    this.usage = [...newest.values()].sort((x, y) => x.app.localeCompare(y.app) || x.acct.localeCompare(y.acct));
    // A fixed cell centered in the rail: the rail is wider where window buttons sit above it.
    if (rail) return ordered.map(({ agent: a }, i) => h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)
      .rounded(6).flex_none().items_center().when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
      .tooltip(`${a.space_name} · ${a.tab_name}`).on_click(() => run("pane.focus", { pane: a.pane }))
      .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))
      .child(mark(t, this.seen(a), true))));

    // A merged NavGroup group holding several spaces marks each agent with a dot per space:
    // its own color when that is free in the group, else the next free one.
    const dotColor = new Map();
    if (navGroup) {
      const idsOfName = new Map();
      for (const { agent: a } of rest) (idsOfName.get(nameKey(a)) ?? idsOfName.set(nameKey(a), new Set()).get(nameKey(a))).add(a.space);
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

    const titles = labelsFor(ordered.map(({ agent }) => agent));
    const shown = focused()?.agent;
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", members: pinned }] : [];
    let machineGroup = null;
    for (const item of rest) {
      const { agent, state } = item;
      if (navGroup) {
        const m = machineOf(agent);
        const id = `machine-${m ?? "local"}`;
        if (machineGroup?.id !== id) {
          machineGroup = { id, machine: true, label: m ?? "This computer", icon: m ? "server" : "monitor", members: [], accounts: [...(acctsOn.get(m ?? "") ?? [])] };
          groups.push(machineGroup);
        }
        machineGroup.members.push(item);
      }
      const section = state ?? "idle";
      const id = byPriority ? `status-${section}` : navGroup ? `name-${nameKey(agent)}` : `space-${agent.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(item);
      else groups.push({ id, label: byPriority ? sections[section] : agent.space_name || "",
        members: [item], state: byPriority ? section : null, nested: navGroup, space: agent.space });
    }

    const tagTone = u => {
      const live = [livePct(u.h5, u.h5r, now), livePct(u.wk, u.wkr, now)].filter(v => v != null);
      return live.length ? pctTone(t, Math.max(...live)) : t.border;
    };
    // A machine header (NavGroup): stronger, with a hairline above every machine but the first. Folding it hides its spaces too.
    const firstMachine = groups.find(g => g.machine);
    const machineRows = g => {
      const open = !this.folded.has(g.id);
      const header = h_flex().id(`agent-section-${g.id}`).mt(6).h(24).px(8).gap(7).flex_none().items_center()
        .text_size(11.5).font_semibold().text_color(t.muted).rounded(7).hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => { open ? this.folded.add(g.id) : this.folded.delete(g.id); cx.notify(); })
        .child(svg(`mods/workspace-chrome/${g.icon}.svg`).size(13).flex_none())
        .child(div().truncate().child(g.label))
        .child(div().font_medium().text_color(t.dim).child(String(g.members.length)))
        // The accounts its agents use, as tags: Claude before Codex, then by name.
        .children(g.accounts.map(acct => newest.get(acct)).filter(Boolean)
          .sort((x, y) => x.app.localeCompare(y.app) || x.acct.localeCompare(y.acct))
          .map(u => div().id(`acct-${g.id}-${u.acct}`).flex_none().h(16).px(5).flex().items_center().rounded(4)
            // Bordered in its usage color (the busier of its live 5h and weekly windows); none live: plain.
            .border(1).border_color(tagTone(u))
            .bg(t.hover).text_size(10).font_medium().text_color(t.dim).tooltip(acctName(u)).child(acctLabel(u))))
        .child(div().flex_1())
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
      const lead = !indent ? null : layoutOptions().space_headers === "folder"
        ? svg("mods/workspace-chrome/folder.svg").size(13).flex_none().text_color(t.dim)
        : spaceMark(t, label, (shared("space.colors") ?? {})[g.space]);
      const idle = state === "idle";
      const open = idle ? this.idleOpen : !this.folded.has(id);
      const top = members.reduce((top, { agent }) => urgency(agent.status) > urgency(top) ? agent.status : top, null);
      const header = h_flex().id(`agent-section-${id}`).mt(indent ? 2 : 4).h(indent ? 22 : 26).px(8).gap(7).flex_none().items_center().text_size(11.5)
        .text_color(idle ? t.muted : t[state] ?? t.dim).when(Boolean(lead), el => el.child(lead)).child(div().font_medium().truncate().child(label))
        .when(byPriority || !open, el => el.child(div().text_color(t.dim).child(String(members.length))))
        .rounded(7).hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => {
          if (idle) {
            this.idleOpen = !open;
            if (this.persist) localStorage.setItem("idle.open", String(this.idleOpen));
          } else if (open) this.folded.add(id);
          else this.folded.delete(id);
          cx.notify();
        })
        .child(div().flex_1())
        .when(!open && !byPriority && top && top !== "idle", el => el.child(mark(t, top, true)))
        .when(!open || idle, el => el.child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).text_color(t.dim)));
      const choices = helperChoices();
      return [header, ...(open ? members.flatMap(({ agent: a }, i) => {
        const kids = helpers.get(a.address);
        const forced = kids.some(k => k.status === "blocked");
        // Until the person chooses, the layout's option decides; a helper that needs you always shows.
        const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
        // Archive to the backlog: Claude Code sessions only, not a question panel's Discuss fork (throwaway).
        const archivable = a.app === "claude-code" && !byAddress.get(a.address)?.labels?.["questions.discuss"];
        const dot = navGroup && !a.pinned ? dotColor.get(a.space) ?? null : null;
        // Under a NavGroup space header, each agent branches off the header's tree line.
        const last = i === members.length - 1;
        const branch = indent ? (last ? "└" : "├") : null;
        const pass = indent ? (last ? "" : "│") : null;
        return [this.row(t, a, titles.get(a.address), kids, now, { byPriority, navGroup, folded, forced, machine: machineOf(a), dot, archivable, branch }),
          ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority, pass)))];
      }) : [])];
    });
  }
}
