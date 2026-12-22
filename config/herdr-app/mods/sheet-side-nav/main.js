// Clone of the shipped sheet-side (main layout), for main-nav. Local changes are in
// agents.js (NavGroup, usage, records, ...); here the Agents heading opens this mod's own
// sort menu, which adds NavGroup, the sub-agent records switch and the remote dotfiles check.

import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { agents, checking, exec, keys, layout, layoutOptions, openOverlay, props, run, setShared, shared, spaces, theme, updates, window } from "herdr";
import { AgentList, groupedBySpace, sortMenu, sortOf, usageCard, withFloats } from "./agents.js";
import { SidebarMenu, formatShortcut, icon } from "./menus.js";
import { MachineIcons, machineGlyph } from "./machine-icons.js";
import { SpaceList } from "./spaces.js";
import { DotfilesSync, SyncCardHost, cardClosed, outOfSync, syncCard, syncLabel, syncOf } from "./dotfiles-sync.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, sidebarMode, rememberWidth, toggleSidebar } from "./sidebar.js";

// Local (main-nav): the top row's Spaces button folds the spaces block to just the search
// field (40px; the layout's min) or gives it back its share. Folded goes by size, so dragging
// it that small folds it too. Folded, it shows only the search field; on the rail, nothing.
// The layout's "Search field" option hides the search field everywhere; folded spaces then
// take no room (the option drops the block's min to 0).
const searchHidden = () => layoutOptions().search_field === "hide";
const foldedSize = () => searchHidden() ? 0 : 40;
const spacesPx = () => findNode(layout(), "spaces")?.size?.px ?? Infinity;
const spacesHidden = () => spacesPx() <= 44;
const toggleSpaces = () => run("layout.resize", spacesHidden() ? { id: "spaces", weight: 1 } : { id: "spaces", px: foldedSize() });

// Local (main-nav): the top row's dotfiles button (dotfiles-sync.js): dim when this computer's
// dotfiles match upstream, amber with ↓/↑ counts when behind or ahead. Hovering opens the
// details card (commits, uncommitted files, Fetch now, Sync with Claude); a click pins it.
// None until the first check, or without the repo.

// Local (main-nav, macOS): the top row's cup keeps the Mac awake with caffeinate. It runs
// detached (exec caps a child at 10 minutes), so it outlives the app; the button finds it
// again by its exact command line, every 15s, so one started or killed elsewhere shows too.
const CAFFEINATE = "caffeinate -d -i -u -s";
const AMBER = t => t.warning ?? "#f59e0b";
const caffeinateRunning = async () => {
  try { return (await exec("pgrep", ["-fx", CAFFEINATE], { timeout: 5000 })).code === 0; } catch { return false; }
};
const setCaffeinate = on => exec("sh", ["-c", on ? `nohup ${CAFFEINATE} >/dev/null 2>&1 &` : `pkill -fx '${CAFFEINATE}'`], { timeout: 5000 });

export default class SheetSide extends View {
  init(_props, cx) {
    const options = props();
    if (options?.menu) { this.menu = new SidebarMenu(options, cx); return; }
    if (options?.sortMenu) { this.sortMenu = true; return; }
    if (options?.dotfilesCard) { this.dotfilesCard = options.dotfilesCard; this.overlay = options.overlay; return; }
    if (options?.usageCard) {
      // Says it's open, so the sidebar knows when it's closed from here (see AgentList.usageFooter).
      this.usageCard = options.usageCard;
      this.overlay = options.overlay;
      setShared("usage.card", this.overlay);
      return;
    }
    this.part = options?.part ?? "spaces";
    const persist = !checking();
    if (this.part === "spaces") {
      this.spaces = new SpaceList(cx, persist);
      if (persist) this.machineIcons = new MachineIcons(cx);
      this.scroll = ScrollHandle.new();
    } else if (this.part === "agents") {
      this.agents = new AgentList(cx, persist);
    } else if (this.part === "top" && persist) {
      this.dotfiles = new DotfilesSync(cx);
      this.syncHost = new SyncCardHost();
      this.caffeinated = false;
      const check = () => cx.spawn(async cx => {
        const on = await caffeinateRunning();
        if (on !== this.caffeinated && !this.caffeinating) { this.caffeinated = on; cx.notify(); }
      });
      check();
      cx.timer.every(15000, () => { if (window()?.visible) check(); });
    }
  }

  toggleCaffeinate(cx) {
    if (this.caffeinating) return;
    const on = !this.caffeinated;
    this.caffeinating = true;
    this.caffeinated = on;
    cx.notify();
    cx.spawn(async cx => {
      try { await setCaffeinate(on); } catch {}
      this.caffeinated = await caffeinateRunning();
      this.caffeinating = false;
      cx.notify();
    });
  }

  async close() {
    if (this.usageCard && shared("usage.card") === this.overlay) setShared("usage.card", null);
    if (this.dotfilesCard) cardClosed(this.overlay);
  }

  button(t, id, glyph, label, action) {
    return h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(7)
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(typeof glyph === "string" ? icon(glyph, 15) : glyph);
  }

  search(t, mac, width) {
    const hint = formatShortcut(keys().find(k => k.section === "global" && k.action === "app.palette")?.keys, mac);
    return h_flex().id("sheet-search").h(28).flex_1().min_w(0).items_center().px(9).gap(8).rounded(7)
      .bg(t.hover).text_color(t.dim).hover(s => s.bg(t.selected).text_color(t.foreground)).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => run("app.palette"))
      .child(image("frame/welcome/herdr.png").size(16).rounded(4).flex_none())
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).child("Search or run"))
      .when(Boolean(hint) && width >= 210, el => el.child(div().flex_none().text_size(11).child(hint)));
  }

  top(t, narrow, mac, width) {
    const label = narrow ? "Expand sidebar" : sidebarMode() === "hide" ? "Hide sidebar" : "Fold sidebar";
    const toggle = this.button(t, "sheet-sidebar-toggle", "sidebar", label,
      toggleSidebar);
    const hasLights = mac && !window()?.fullscreen;
    const folded = spacesHidden();
    // The search option changed while folded: fit the fold to what it now holds.
    if (folded && spacesPx() !== foldedSize()) run("layout.resize", { id: "spaces", px: foldedSize() });
    const spacesButton = h_flex().id("sheet-spaces-toggle").size(26).flex_none().items_center().justify_center().rounded(7)
      .text_color(folded ? t.dim : t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
      .tooltip(folded ? "Show spaces" : "Hide spaces")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(toggleSpaces)
      .child(svg("mods/sheet-side-nav/spaces-toggle.svg").size(15).flex_none());
    const awake = this.caffeinated;
    const cupButton = mac && this.caffeinated !== undefined ? h_flex().id("sheet-caffeinate").size(26).flex_none().items_center().justify_center().rounded(7)
      .text_color(awake ? AMBER(t) : t.dim).hover(s => s.bg(t.hover).text_color(awake ? AMBER(t) : t.foreground)).cursor_pointer()
      .tooltip(awake ? "Keeping the Mac awake: click to allow sleep" : "Keep the Mac awake (caffeinate)")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => this.toggleCaffeinate(cx))
      .child(svg("mods/sheet-side-nav/caffeinate.svg").size(15).flex_none()) : null;
    // Local: this computer's dotfiles vs upstream (dotfiles-sync.js).
    const sync = syncOf(null);
    const behind = outOfSync(sync);
    const cardOpen = shared("dotfiles.card")?.name === "";
    const syncButton = sync && this.syncHost ? this.syncHost.wire(h_flex().id("sheet-dotfiles-sync").h(26).min_w(26).flex_none().px(behind ? 6 : 0).gap(4).items_center().justify_center().rounded(7)
      .text_size(11.5).font_medium().text_color(behind ? AMBER(t) : t.dim).when(cardOpen, el => el.bg(t.hover)).hover(s => s.bg(t.hover).text_color(behind ? AMBER(t) : t.foreground)).cursor_pointer()
      .child(svg("mods/workspace-chrome/git-compare.svg").size(behind ? 14 : 15).flex_none())
      .when(behind, el => el.child(div().child(syncLabel(sync)))), null) : null;
    if (narrow) {
      // The bottom expand button stays clear of the native title bar at any zoom.
      const rail = h_flex().size_full().justify_center();
      return hasLights && window()?.titlebar === "none" ? rail : rail.pt(11).items_center().child(toggle);
    }

    // The window buttons take this row's left side, so the search field sits under them.
    // pt(11): the row's middle meets the tab labels' (46 - 35/2), one line across the top.
    if (hasLights || folded || searchHidden()) return h_flex().size_full().pt(11).pr(8).gap(3).items_center().justify_end().when(Boolean(syncButton), el => el.child(syncButton)).when(Boolean(cupButton), el => el.child(cupButton)).child(spacesButton).child(toggle);
    return h_flex().size_full().pt(11).pl(10).pr(8).gap(3).items_center().child(this.search(t, mac, width))
      .when(Boolean(syncButton), el => el.child(syncButton)).when(Boolean(cupButton), el => el.child(cupButton)).child(spacesButton).child(toggle);
  }

  // "Agents 12": the window has no status row to count them. Grouped by space, no
  // "Needs you" group says how many need you, so the heading does.
  agentsTitle(t) {
    const list = withFloats(agents());
    const needs = groupedBySpace() ? list.filter(a => a.status === "blocked").length : 0;
    return h_flex().gap(6).items_center().child("Agents")
      .when(list.length > 0, el => el.child(div().text_color(t.dim).opacity(0.8).child(String(list.length))))
      .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`${needs} ${needs === 1 ? "needs" : "need"} you`)));
  }

  heading(t, title) {
    return h_flex().h(30).flex_none().px(8).items_center().justify_between()
      .text_size(11.5).font_medium().text_color(t.dim).child(title);
  }

  footer(t, narrow) {
    const machine = spaces().find(s => s.active)?.machine ?? null;
    const label = machine ?? "This computer";
    const openMachines = () => openOverlay({ mod: "sheet-side-nav", kind: "popup", width: 220, height: 320,
      props: { menu: "machines" } });
    const settings = this.button(t, "sheet-settings", "settings", "Settings", () => run("app.settings"))
      .relative().when(Boolean(updates().app.ready), el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.accent)));
    if (narrow) return h_flex().size_full().items_center().justify_center()
      .child(this.button(t, "sheet-machines", machineGlyph(machine, 15, t.chrome), label, openMachines).w(22))
      .child(settings.w(22));

    // A hairline like the one over Agents: a long list ends here instead of running into the footer.
    return h_flex().size_full().px(8).items_center().justify_between().border_t(1).border_color(t.border)
      .child(h_flex().id("sheet-machines").h(28).min_w(0).px(8).gap(9).items_center().rounded(7)
        .text_size(12.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().on_click(openMachines)
        .child(machineGlyph(machine, 15, t.chrome))
        .child(div().min_w(0).truncate().child(label)).child(icon("chevron-down", 13)))
      .child(settings);
  }

  revealSpace() {
    if (this.spaces.activeAt >= 0) this.scroll.scroll_to_item(this.spaces.activeAt);
  }

  cancelSpaceDrag(cx) {
    if (this.spaces.pressed === null) return;
    this.spaces.pressed = this.spaces.over = null;
    cx.notify();
  }

  spaceList(t, narrow, mac, width) {
    if (spacesHidden()) return narrow || searchHidden() ? div().size_full()
      : v_flex().size_full().justify_center().child(h_flex().flex_none().px(8).child(this.search(t, mac, width)));
    const searchRow = mac && !narrow && !window()?.fullscreen && !searchHidden();
    const allSpaces = spaces();
    const spaceRows = this.spaces.rows(t, narrow, allSpaces);
    const active = allSpaces.find(s => s.active)?.id;
    if (active !== this.revealed || this.spaces.activeAt !== this.revealedAt || this.narrow !== narrow) {
      this.revealed = active;
      this.revealedAt = this.spaces.activeAt;
      this.narrow = narrow;
      this.revealSpace();
    }
    return v_flex().size_full().min_h(0).text_size(13)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") this.cancelSpaceDrag(cx);
      })
      .when(searchRow, el => el.child(h_flex().flex_none().px(8).child(this.search(t, mac, width))))
      .child(this.heading(t, narrow ? "" : "Spaces").mt(1).mx(narrow ? 0 : 8)
        .when(narrow, el => el.justify_center().px(0))
        .child(this.button(t, "sheet-new-space", "plus", "New space", () => run("space.new"))))
      .child(v_flex().id("sheet-spaces").flex_1().min_h(0).px(narrow ? 0 : 8)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .on_size_change((_size, cx) => {
          if (this.spaces.activeAt < 0) return;
          this.revealSpace();
          cx.notify();
        })
        .on_mouse_up("left", (_e, cx) => this.cancelSpaceDrag(cx))
        .children(spaceRows));
  }

  agentList(t, narrow) {
    const current = sortOf();
    const sort = this.button(t, "sheet-agent-sort", current.icon, `Sort agents: ${current.label}`,
      () => openOverlay({ mod: "sheet-side-nav", kind: "popup", width: 280, height: 243, props: { sortMenu: true } }));
    const rows = this.agents.rows(t, narrow);
    const usage = narrow ? null : this.agents.usageFooter(t);
    return v_flex().size_full().min_h(0).text_size(13)
      .when(!narrow, el => el.child(this.heading(t, this.agentsTitle(t)).mx(8).mt(6).child(sort)))
      .when(!narrow && agents().length === 0, el => el.child(div().px(16).text_size(12).line_height("18px").text_color(t.dim)
        .tooltip("Older versions and agents inside tmux may not report it.")
        .child("Agents show up here once they report their status.")))
      .child(v_flex().id("sheet-agents").flex_1().min_h(0).px(narrow ? 0 : 8)
        .overflow_y_scrollbar().mode("hover").children(rows))
      // Local: plan usage per account, under the list (rows() gathers it).
      .when(!narrow && Boolean(usage), el => el.child(usage))
      .when(narrow, el => el.child(h_flex().h(28).flex_none().items_center().justify_center()
        .child(div().id("sheet-agents-expand").text_color(t.dim).hover(s => s.text_color(t.foreground)).tooltip("Expand sidebar")
          .on_click(toggleSidebar).child("»"))));
  }

  render() {
    const t = theme();
    if (this.menu) return this.menu.render(t);
    if (this.sortMenu) return sortMenu(t);
    if (this.usageCard) return usageCard(t, this.usageCard);
    if (this.dotfilesCard) return syncCard(t, this.dotfilesCard.name, this.overlay);
    const root = layout();
    const node = findNode(root, SIDEBAR.id);
    const width = node?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = !expanded(width);
    if (this.part === "top") rememberWidth(root, node);
    switch (this.part) {
      case "top": return this.top(t, narrow, window()?.platform === "macos", width);
      case "foot": return this.footer(t, narrow);
      case "agents": return this.agents ? this.agentList(t, narrow) : div().size_full();
      default: return this.spaces ? this.spaceList(t, narrow, window()?.platform === "macos", width) : div().size_full();
    }
  }
}
