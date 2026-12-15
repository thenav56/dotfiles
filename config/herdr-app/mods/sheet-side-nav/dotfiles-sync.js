// Dotfiles sync: how far each machine's ~/.dotfiles (else ~/dotfiles) is from its upstream
// branch. `git fetch` once a day per machine; counts, commits and uncommitted files every
// minute (no network). This computer always; other machines only with the sort menu's "Check
// dotfiles on other machines" (shared "dotfiles.remote", default off).
// The top part runs DotfilesSync and publishes shared("dotfiles.sync"): { [name, "" for this
// computer]: { ahead, behind, dirty, incoming, outgoing, changes, dir, branch, upstream,
// fetchedAt, fetching } }. A machine without the repo or an upstream: no entry.
// Shown by the top row's button (this computer; dim when in sync, amber ↓/↑ when not) and
// NavGroup machine headers (others, only when out of sync). Hovering either opens a card with
// the details (SyncCardHost / syncCard); a click pins it. The card's buttons fetch now
// (shared "dotfiles.refresh") or open Claude (plain, or claude-as's default account) in the repo
// on that machine with SYNC_PROMPT.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, exec, machines, openOverlay, run, setShared, shared, spaces, window } from "herdr";
import { machineGlyph } from "./machine-icons.js";

const FETCHED = "dotfiles.fetched"; // when to fetch next is due from (failed fetches retry sooner)
const LAST_FETCH = "dotfiles.lastFetch"; // last successful fetch, for the card
const DAY = 24 * 3600 * 1000;
const FETCH_RETRY = 3600 * 1000;
const LIST = 8;
const keyOf = name => name ?? "";
const loadJSON = k => { try { return JSON.parse(localStorage.getItem(k) ?? "{}") ?? {}; } catch { return {}; } };

export const remoteEnabled = () => shared("dotfiles.remote") === true;
export const syncOf = name => shared("dotfiles.sync")?.[keyOf(name)] ?? null;
export const outOfSync = s => Boolean(s && (s.ahead > 0 || s.behind > 0));
export const syncLabel = s => [s.behind > 0 && `↓${s.behind}`, s.ahead > 0 && `↑${s.ahead}`].filter(Boolean).join(" ");
const ago = at => {
  const m = Math.round((Date.now() - at) / 60000);
  return !at ? "never" : m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};

// $1 = 1: fetch first. Exit 3: no repo; 4: no upstream.
// hc runs it without the login session's SSH_AUTH_SOCK: without one, use 1Password's agent
// (Linux, then macOS) so an ssh remote can authenticate. No prompts: a fetch that needs one fails.
const LOG = `--format='%h%x09%cr%x09%s' -n ${LIST}`;
const PROBE = `
cd "$HOME/.dotfiles" 2>/dev/null || cd "$HOME/dotfiles" 2>/dev/null || exit 3
up=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null) || exit 4
f=-; err=
if [ "$1" = 1 ]; then
  if [ -z "$SSH_AUTH_SOCK" ]; then
    for s in "$HOME/.1password/agent.sock" "$HOME/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"; do
      [ -S "$s" ] && { export SSH_AUTH_SOCK="$s"; break; }
    done
  fi
  err=$(GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="\${GIT_SSH_COMMAND:-ssh} -o BatchMode=yes" git fetch --quiet 2>&1); f=$?
  err=$(printf '%s' "$err" | grep -v '^[[:space:]]*$' | tail -n 1)
fi
echo "$f"; echo "$err"; pwd -P; echo "$up"; git rev-parse --abbrev-ref HEAD
git rev-list --left-right --count HEAD...@{u}
git status --porcelain | wc -l
echo @in; git log ${LOG} HEAD..@{u}
echo @out; git log ${LOG} @{u}..HEAD
echo @dirty; git status --porcelain | head -n ${LIST}`;

const commit = line => {
  const [hash, when, ...rest] = line.split("\t");
  return { hash, when: (when ?? "").replace(/ ago$/, ""), subject: rest.join("\t") };
};

async function probe(name, fetch) {
  const r = await exec("sh", ["-c", PROBE, "sh", fetch ? "1" : "0"], { on: name ?? null, timeout: fetch ? 120000 : 15000 });
  if (r.code === 3 || r.code === 4) return { none: true };
  if (r.code !== 0) throw new Error(r.stderr || `exit ${r.code}`);
  const lines = r.stdout.replace(/\n$/, "").split("\n");
  const [f, fetchError, dir, upstream, branch, counts, dirty] = lines;
  const [ahead, behind] = (counts ?? "").trim().split(/\s+/).map(Number);
  const part = (from, to) => {
    const a = lines.indexOf(from) + 1, b = to ? lines.indexOf(to) : lines.length;
    return a > 0 ? lines.slice(a, b < 0 ? lines.length : b).filter(Boolean) : [];
  };
  return {
    fetched: f === "0", fetchError: f !== "-" && f !== "0" ? fetchError || `git fetch exited ${f}` : null, dir, upstream, branch, ahead: ahead || 0, behind: behind || 0, dirty: Number(dirty) || 0,
    incoming: part("@in", "@out").map(commit), outgoing: part("@out", "@dirty").map(commit),
    changes: part("@dirty").map(l => ({ code: l.slice(0, 2).trim() || "?", path: l.slice(3) })),
  };
}

export class DotfilesSync {
  constructor(cx) {
    this.fetched = loadJSON(FETCHED);
    this.lastFetch = loadJSON(LAST_FETCH);
    this.state = {};
    this.trying = new Set();
    this.fetchError = {}; // the last fetch's error, until one succeeds
    this.refreshSeen = shared("dotfiles.refresh")?.at ?? 0;
    this.tick(cx);
    cx.timer.every(60000, cx => this.tick(cx));
    // The card's Fetch now.
    cx.timer.every(500, cx => {
      const r = shared("dotfiles.refresh");
      if (!r || r.at === this.refreshSeen) return;
      this.refreshSeen = r.at;
      this.fetched[r.key] = 0;
      this.tick(cx, true);
    });
  }

  publish() {
    const out = {};
    for (const [k, s] of Object.entries(this.state)) if (!s.none) out[k] = s;
    if (JSON.stringify(out) !== JSON.stringify(shared("dotfiles.sync") ?? {})) setShared("dotfiles.sync", out);
  }

  tick(cx, now = false) {
    const ready = machines().filter(m => m.name && m.layout === "ready").map(m => m.name);
    const names = [null, ...(remoteEnabled() ? ready : [])];
    // Machines turned off or gone: drop their entries.
    const keep = new Set(names.map(keyOf));
    for (const k of Object.keys(this.state)) if (!keep.has(k)) delete this.state[k];
    this.publish();
    // Every minute while the window shows, else every five.
    if (!now && !window()?.visible && (this.idleTicks = (this.idleTicks ?? 0) + 1) % 5) return;
    for (const name of names) {
      const key = keyOf(name);
      if (this.trying.has(key)) continue;
      const fetch = Date.now() - (this.fetched[key] ?? 0) >= DAY;
      this.trying.add(key);
      if (fetch && this.state[key]) { this.state[key] = { ...this.state[key], fetching: true }; this.publish(); }
      cx.spawn(async () => {
        let s = null;
        try { s = await probe(name, fetch); } catch {}
        if (s && fetch) {
          // Fetch failed (offline, auth): try again in an hour.
          this.fetched[key] = s.none || s.fetched ? Date.now() : Date.now() - DAY + FETCH_RETRY;
          localStorage.setItem(FETCHED, JSON.stringify(this.fetched));
          if (s.fetched) { this.lastFetch[key] = Date.now(); localStorage.setItem(LAST_FETCH, JSON.stringify(this.lastFetch)); }
        }
        if (s && fetch) this.fetchError[key] = s.fetchError;
        if (s && keep.has(key) && (name === null || remoteEnabled()))
          this.state[key] = { ...s, fetchedAt: this.lastFetch[key] ?? null, fetchError: this.fetchError[key] ?? null };
        else if (this.state[key]?.fetching) this.state[key] = { ...this.state[key], fetching: false };
        this.publish();
        this.trying.delete(key);
      });
    }
  }
}

// $1: the prompt. hc runs it without a login shell: put claude-custom and claude-as on PATH (as mods/backlog).
// "claude": claude-custom (the shell's `claude`); "default": claude-as's default account.
const PATHS = 'PATH="$HOME/.local/bin:$HOME/.dotfiles/commands:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"';
const LAUNCHERS = { claude: 'claude-custom "$1"', default: 'claude-as default -- "$1"' };
const launch = via => `${PATHS}; ${LAUNCHERS[via]} || { printf '\\nclaude failed. Press Enter to close. '; read _; }`;

const SYNC_PROMPT = s => `My dotfiles repo (${s.dir}) is out of sync with ${s.upstream}: ${s.behind} commit(s) to pull, ${s.ahead} to push, ${s.dirty} uncommitted file(s).

Before changing anything, look and report only:
- \`git fetch\`, then \`git status\`, the incoming (\`git log --oneline HEAD..@{u}\`) and outgoing (\`git log --oneline @{u}..HEAD\`) commits, and the uncommitted files.
- Your plan for the steps below, given what you found (e.g. what to do with the uncommitted files, likely conflicts, which install steps the incoming changes need).
Then stop and wait for my go-ahead. Don't stash, commit, pull, install or push until I confirm.

Once I confirm, sync it:
1. Uncommitted changes: handle them as agreed (stash or commit).
2. Bring in upstream with \`git pull --rebase\` (fast-forward when nothing is outgoing); resolve conflicts, asking me when unsure.
3. Run whatever the incoming changes need here (e.g. install.conf.yaml -> ./install, skills.yaml -> commands/skills-cli sync, package lists, generated configs like the Claude settings).
4. Outgoing commits: ask me again before pushing.
Finish with a short summary of what changed.`;

// Opens a tab running Claude (`via`: a LAUNCHERS key) in the repo on `name`: in a space there
// already at that folder, else a new space.
export function openSync(name, via = "claude") {
  const s = syncOf(name);
  if (!s) return;
  const m = name ?? null;
  const argv = ["sh", "-c", launch(via), "sh", SYNC_PROMPT(s)];
  const space = spaces().find(sp => (sp.machine ?? null) === m && sp.folder?.replace(/\/+$/, "") === s.dir);
  if (space) run("tab.new", { space: space.id, name: "dotfiles sync", folder: s.dir, argv });
  else run("space.new", { machine: m ?? "", name: "dotfiles", folder: s.dir, tab: "dotfiles sync", argv });
}

// The card. A popup overlay of this mod (props { dotfilesCard: { name } }); it reads
// shared("dotfiles.sync") live, so a fetch shows in it. Open state is shared "dotfiles.card":
// { id, name, pinned, hover }, so the host knows when the pointer moved into it.
const CARD_WIDTH = 480;
const CARD_DELAY = 400;
const LEAVE_DELAY = 250;
const C = { pad: 12, header: 36, gap: 8, chips: 22, rule: 13, section: 22, row: 22, more: 18, buttons: 28, frame: 6 };

const sections = s => [
  s.behind > 0 && { id: "in", label: "Incoming", count: s.behind, rows: s.incoming ?? [] },
  s.ahead > 0 && { id: "out", label: "Outgoing", count: s.ahead, rows: s.outgoing ?? [] },
  s.dirty > 0 && { id: "dirty", label: "Uncommitted", count: s.dirty, rows: s.changes ?? [] },
].filter(Boolean);

function cardHeight(s) {
  const body = sections(s).reduce((h, x) => h + C.rule + C.section + C.row * x.rows.length + (x.count > x.rows.length ? C.more : 0), 0);
  return C.pad * 2 + C.header + C.gap + C.chips + body + C.rule + C.buttons + C.frame;
}

export class SyncCardHost {
  constructor() { this.box = {}; this.want = null; }

  card() { return shared("dotfiles.card") ?? null; }

  // Hover and click on `el` (the button or tag for machine `name`).
  wire(el, name) {
    const key = keyOf(name);
    return el
      .on_mouse_move(e => { if (e.bounds) this.box[key] = { x: e.position.x - e.local_position.x, y: e.position.y - e.local_position.y, width: e.bounds.width, height: e.bounds.height }; })
      .on_hover((over, cx) => (over ? this.hover(name, cx) : this.leave(name, cx)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.click(name); cx.notify(); });
  }

  hover(name, cx) {
    this.want = keyOf(name);
    cx.timer.after(CARD_DELAY, cx => {
      const c = this.card();
      if (this.want !== keyOf(name) || c?.pinned || c?.name === keyOf(name)) return;
      this.open(name, false);
      cx.notify();
    });
  }

  // Leaving the button: the card stays while the pointer is in it, or when pinned.
  leave(name, cx) {
    if (this.want === keyOf(name)) this.want = null;
    cx.timer.after(LEAVE_DELAY, () => {
      const c = this.card();
      if (c?.name === keyOf(name) && !c.pinned && !c.hover && this.want !== c.name) this.close();
    });
  }

  click(name) {
    const c = this.card();
    if (c?.name === keyOf(name) && c.pinned) this.close();
    else if (c?.name === keyOf(name)) setShared("dotfiles.card", { ...c, pinned: true });
    else this.open(name, true);
  }

  open(name, pinned) {
    const s = syncOf(name), box = this.box[keyOf(name)];
    if (!s || !box) return;
    this.close();
    const win = window();
    const room = (win?.height ?? 900) - box.y - box.height - 16;
    const height = Math.min(cardHeight(s), Math.max(200, room));
    const x = Math.max(8, Math.min(box.x, (win?.width ?? 1e5) - CARD_WIDTH - 8));
    const id = openOverlay({ mod: "sheet-side-nav", kind: "popup", width: CARD_WIDTH, height,
      at: { x, y: box.y + box.height + 6 }, props: { dotfilesCard: { name: name ?? null } } });
    setShared("dotfiles.card", { id, name: keyOf(name), pinned, hover: false });
  }

  close() {
    const c = this.card();
    if (c) closeOverlay(c.id);
    setShared("dotfiles.card", null);
  }
}

// The card's own side: hover in/out, and clearing the shared state when it closes (Esc, a click beside it).
export const cardHover = (overlay, over) => {
  const c = shared("dotfiles.card");
  if (c?.id !== overlay) return;
  if (!over && !c.pinned) { closeOverlay(overlay); setShared("dotfiles.card", null); return; }
  setShared("dotfiles.card", { ...c, hover: over });
};
export const cardClosed = overlay => { if (shared("dotfiles.card")?.id === overlay) setShared("dotfiles.card", null); };

export function syncCard(t, name, overlay) {
  const s = syncOf(name);
  const close = () => { closeOverlay(overlay); setShared("dotfiles.card", null); };
  const root = v_flex().id("dotfiles-card").size_full().overflow_hidden().p(C.pad).bg(t.popover).text_color(t.foreground)
    .on_hover(over => cardHover(overlay, over));
  if (!s) return root.child(div().text_size(12).text_color(t.dim).child("No dotfiles repo with an upstream here."));
  const amber = t.warning ?? "#f59e0b";
  const behind = outOfSync(s);
  const chip = (text, color) => h_flex().h(20).px(7).flex_none().items_center().rounded(5).bg(t.hover)
    .text_size(11).font_medium().text_color(color).child(text);
  const rule = () => div().h(1).flex_none().mt(6).mb(6).bg(t.border);
  const sectionHead = x => h_flex().h(C.section).flex_none().gap(6).items_center().text_size(11.5)
    .child(div().font_medium().text_color(t.muted).child(x.label))
    .child(div().font_medium().text_color(t.dim).child(String(x.count)));
  const commitRow = c => h_flex().h(C.row).flex_none().gap(8).px(4).items_center().text_size(12)
    .child(div().w(56).flex_none().text_size(11).text_color(t.dim).child(c.hash))
    .child(div().flex_1().min_w(0).truncate().child(c.subject))
    .child(div().flex_none().text_size(11).text_color(t.dim).child(c.when));
  const changeRow = c => h_flex().h(C.row).flex_none().gap(8).px(4).items_center().text_size(12)
    .child(div().w(22).flex_none().text_size(11).font_medium().text_color(amber).child(c.code))
    .child(div().flex_1().min_w(0).truncate().child(c.path));
  const more = x => x.count > x.rows.length
    ? [div().h(C.more).flex_none().px(4).text_size(11).text_color(t.dim).child(`+${x.count - x.rows.length} more`)] : [];
  const button = (id, label, primary, action) => h_flex().id(id).h(C.buttons).px(12).flex_none().items_center().justify_center().rounded(7)
    .text_size(12).font_medium().cursor_pointer()
    .bg(primary ? t.solid ?? t.accent : t.hover).text_color(primary ? t.solid_foreground ?? t.accent_foreground ?? t.background : t.foreground)
    .hover(el => el.opacity(0.85))
    .on_click(action).child(label);
  const fetching = Boolean(s.fetching);
  return root
    .child(h_flex().h(C.header).flex_none().gap(9).items_center()
      .child(name ? machineGlyph(name, 18, t.popover) : svg("mods/workspace-chrome/git-compare.svg").size(18).flex_none().text_color(behind ? amber : t.muted))
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_size(13).font_semibold().child(name ? `Dotfiles · ${name}` : "Dotfiles"))
        .child(div().truncate().text_size(11).text_color(t.dim).child(`${s.dir} · ${s.branch} → ${s.upstream}`)))
      .child(div().id("dotfiles-fetched").flex_none().text_size(11).text_color(s.fetchError && !fetching ? t.blocked ?? amber : t.dim)
        .when(Boolean(s.fetchError), el => el.tooltip(`Last fetch failed: ${s.fetchError}`))
        .child(fetching ? "fetching…" : s.fetchError ? "fetch failed" : `fetched ${ago(s.fetchedAt)}`)))
    .child(div().h(C.gap).flex_none())
    .child(h_flex().h(C.chips).flex_none().gap(6).items_center()
      .when(!behind, el => el.child(chip("In sync", t.done ?? t.muted)))
      .when(s.behind > 0, el => el.child(chip(`↓ ${s.behind} to pull`, amber)))
      .when(s.ahead > 0, el => el.child(chip(`↑ ${s.ahead} to push`, amber)))
      .when(s.dirty > 0, el => el.child(chip(`● ${s.dirty} uncommitted`, t.muted))))
    .child(v_flex().id("dotfiles-card-body").flex_1().min_h(0).overflow_y_scrollbar()
      .children(sections(s).flatMap(x => [rule(), sectionHead(x),
        ...x.rows.map(x.id === "dirty" ? changeRow : commitRow), ...more(x)])))
    .child(rule())
    .child(h_flex().h(C.buttons).flex_none().gap(8).items_center().justify_end()
      .child(button("dotfiles-fetch", fetching ? "Fetching…" : "Fetch now", false,
        () => { if (!fetching) setShared("dotfiles.refresh", { key: keyOf(name), at: Date.now() }); }))
      .child(button("dotfiles-claude", "Sync with Claude", behind || s.dirty > 0, () => { close(); openSync(name, "claude"); }))
      .child(button("dotfiles-claude-default", "Sync with claude-as default", false, () => { close(); openSync(name, "default"); })));
}
