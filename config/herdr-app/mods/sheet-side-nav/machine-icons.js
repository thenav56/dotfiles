// Machine icons. Each machine's icon and VM flag come from a probe of the machine, once a
// week: `uname -s` (apple / linux), on Linux its distro (/etc/os-release ID, else ID_LIKE:
// arch, ubuntu, debian, ...), and `systemd-detect-virt` (or `sysctl kern.hv_vmm_present`
// on macOS): anything but "none" sets vm. Not probed yet: server, or monitor for this computer.
// The spaces part loads them and publishes shared("machine.icons"): { [name, "" for this
// computer]: { icon, vm } }, so every mod draws the same (backlog reads it too).
// A VM is the icon with a small square badge at its bottom-right. OS and distro marks
// (Simple Icons; licenses in machine-icons/LICENSES.md) keep their brand color; the rest
// take the text color.

import { div, image, svg } from "gpui-kit";
import { exec, machines, readTextFile, setShared, shared, spaces, window } from "herdr";

export const ICON_DIR = "mods/sheet-side-nav/machine-icons";
// Brand-colored marks: the Tux and distros.
const COLORED = ["linux", "arch", "ubuntu", "debian", "fedora", "nixos", "alpine", "mint", "manjaro",
  "opensuse", "centos", "redhat", "rocky", "raspberrypi"];
// os-release ID (or an ID_LIKE word) -> icon.
const DISTROS = { arch: "arch", ubuntu: "ubuntu", debian: "debian", fedora: "fedora", nixos: "nixos",
  alpine: "alpine", linuxmint: "mint", manjaro: "manjaro", opensuse: "opensuse", suse: "opensuse",
  centos: "centos", rhel: "redhat", rocky: "rocky", raspbian: "raspberrypi" };
const PROBES = "machine.probe.v2";
const WEEK = 7 * 24 * 3600 * 1000;
const RETRY = 60 * 1000;

const keyOf = name => name ?? "";

export function machineIcon(name) {
  const got = shared("machine.icons")?.[keyOf(name)];
  const icon = got?.icon ?? (name ? "server" : "monitor");
  return { icon, vm: Boolean(got?.vm), color: COLORED.includes(icon) };
}

// The machine's icon at `size`; a VM gets its badge, ringed in `ring` (the color behind it).
// Colored by the text color it is drawn in.
export function machineGlyph(name, size, ring) {
  const { icon, vm, color } = machineIcon(name);
  const glyph = (color ? image : svg)(`${ICON_DIR}/${icon}.svg`).size(size).flex_none();
  if (!vm) return glyph;
  const badge = Math.max(5, Math.round(size * 0.42));
  return div().relative().flex_none().size(size).child(glyph)
    .child(div().absolute().right(-2).bottom(-2).size(badge + 2).p(1).rounded(2.5).bg(ring)
      .child(svg(`${ICON_DIR}/vm-badge.svg`).size(badge)));
}

async function probe(name) {
  const on = name ?? null;
  const ask = async (cmd, args) => { try { return await exec(cmd, args, { on, timeout: 10000 }); } catch { return null; } };
  const uname = await exec("uname", ["-s"], { on, timeout: 10000 });
  if (uname.code !== 0) throw new Error(uname.stderr || "uname failed");
  const os = uname.stdout.trim();
  let virt, icon = os === "Darwin" ? "apple" : os === "Linux" ? "linux" : null;
  if (os === "Linux") icon = distroOf(await readTextFile("/etc/os-release", { on }).catch(() => null)) ?? icon;
  if (os === "Darwin") virt = (await ask("sysctl", ["-n", "kern.hv_vmm_present"]))?.stdout.trim() === "1" ? "vm" : "none";
  else virt = (await ask("systemd-detect-virt", []))?.stdout.trim() || "none";
  return { icon, vm: virt !== "none", at: Date.now() };
}

function distroOf(osRelease) {
  const field = key => (osRelease?.match(new RegExp(`^${key}=["']?([^"'\\n]*)`, "m"))?.[1] ?? "").toLowerCase();
  for (const id of [field("ID"), ...field("ID_LIKE").split(/\s+/)]) {
    const known = DISTROS[id] ?? DISTROS[id.split("-")[0]]; // opensuse-tumbleweed
    if (known) return known;
  }
  return null;
}

export class MachineIcons {
  constructor(cx) {
    try { this.probed = JSON.parse(localStorage.getItem(PROBES) ?? "{}") ?? {}; } catch { this.probed = {}; }
    this.trying = new Set();
    this.failedAt = {};
    this.publish();
    this.tick(cx);
    cx.timer.every(15000, cx => { if (window()?.visible) this.tick(cx); });
  }

  tick(cx) {
    const ready = new Map(machines().map(m => [keyOf(m.name), m.layout === "ready"]));
    const names = new Set([null, ...machines().map(m => m.name), ...spaces().map(s => s.machine ?? null)]);
    for (const name of names) {
      const key = keyOf(name);
      if (name && !ready.get(key)) continue;
      if (Date.now() - (this.probed[key]?.at ?? 0) < WEEK || this.trying.has(key)) continue;
      if (Date.now() - (this.failedAt[key] ?? 0) < RETRY) continue;
      this.trying.add(key);
      cx.spawn(async () => {
        try {
          this.probed[key] = await probe(name);
          localStorage.setItem(PROBES, JSON.stringify(this.probed));
          this.publish();
        } catch { this.failedAt[key] = Date.now(); }
        this.trying.delete(key);
      });
    }
  }

  publish() {
    const out = {};
    for (const [key, { icon, vm }] of Object.entries(this.probed)) out[key] = { icon, vm, color: COLORED.includes(icon) };
    if (JSON.stringify(out) !== JSON.stringify(shared("machine.icons") ?? null)) setShared("machine.icons", out);
  }
}
