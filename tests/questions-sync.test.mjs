// Question panel syncing between desktops (config/herdr-app/mods/questions).
//   node --test tests/questions-sync.test.mjs
//   SEED=500 SEEDS=100 node --test --test-name-pattern=fuzz tests/questions-sync.test.mjs
//     fuzz seeds 500-599; ranges can run side by side
//
// Runs the real panel as several desktops against a made-up network: writes
// are slow, land out of order, get lost, or land after hc gave up on them;
// desktops lose the machine; clocks disagree. herdr and gpui are stubs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { stamp } from "../config/herdr-app/mods/questions/sync.js";

const MOD = new URL("../config/herdr-app/mods/questions/", import.meta.url).href;
const envs = (globalThis.__envs = new Map());
const context = new AsyncLocalStorage();
const realNow = Date.now;
let clock = realNow();
Date.now = () => clock + (context.getStore()?.skew ?? 0);

const STUB = {
  "gpui-kit": ["View", "div", "svg"],
  "gpui-base": ["v_flex", "h_flex", "TextView", "Textarea", "TextareaState", "ScrollHandle"],
  herdr: ["terminals", "panes", "spaces", "focused", "theme", "shared", "setShared", "hc", "exec", "notify", "nextCommand", "run", "openOverlay", "closeOverlay"],
};
registerHooks({
  resolve(spec, ctx, next) {
    const env = new URL(ctx.parentURL ?? "file:///").searchParams.get("env");
    if (env && STUB[spec]) return { url: `stub:${spec}?env=${env}`, format: "module", shortCircuit: true };
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (!url.startsWith("stub:")) return next(url, ctx);
    const [, spec, env] = /^stub:(.*)\?env=(.*)$/.exec(url);
    return { format: "module", shortCircuit: true, source: STUB[spec].map((n) => `export const ${n} = globalThis.__envs.get("${env}").api.${n};`).join("\n") };
  },
});

// ------------------------------------------------------------------- stubs

const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

// The agent machine's terminals, and everything on its way to or from them.
class World {
  constructor(seed = 1) {
    this.random = rng(seed);
    this.terms = new Map([["m/t1", { labels: {} }]]);
    this.queue = []; // {at, run}
    this.sent = []; // messages the agent got
    this.writes = 0;
    this.desktops = [];
    this.net = { delay: () => 20, lose: () => false, loseReply: () => false };
  }
  later(ms, run) {
    this.queue.push({ at: clock + ms, run });
  }
  round(id, questions = 3) {
    this.terms.get("m/t1").labels["questions.round"] = JSON.stringify({ id, topic: id, questions: Array.from({ length: questions }, (_, i) => ({ id: `Q${i + 1}`, title: `T${i + 1}`, options: [{ label: "X" }, { label: "Y" }], recommended: "X" })) });
    this.changed();
  }
  // A desktop hears of label changes a moment later, in order.
  changed() {
    for (const d of this.desktops) this.echo(d);
  }
  echo(d) {
    const view = clone([...this.terms]);
    d.echoAt = Math.max(d.echoAt ?? 0, clock + this.net.delay(d));
    this.queue.push({ at: d.echoAt, run: () => d.online && (d.view = new Map(view)) });
  }
  async run(ms, step = 50) {
    for (const end = clock + ms; clock < end; ) {
      clock += step;
      const due = this.queue.filter((q) => q.at <= clock).sort((a, b) => a.at - b.at);
      this.queue = this.queue.filter((q) => q.at > clock);
      for (const q of due) q.run();
      await drain();
      for (const d of this.desktops) d.tick();
      await drain();
    }
  }
}
const drain = () => new Promise((r) => setImmediate(r));

let nth = 0;
class Desktop {
  constructor(world, { skew = 0, store = {}, crlf = false } = {}) {
    Object.assign(this, { world, skew, store, crlf, id: `d${++nth}`, online: true, view: new Map(clone([...world.terms])), timers: [], clicks: new Map(), boxes: new Set(), clipboard: null, notes: [], elements: 0, freed: 0 });
    world.desktops.push(this);
    envs.set(this.id, this);
    this.api = this.makeApi();
  }

  makeApi() {
    const self = this;
    const el = () => {
      let id = null;
      const e = new Proxy(function () {}, {
        get: (_t, k) => (...args) => {
          if (k === "id") id = args[0];
          else if (k === "on_click") self.clicks.set(id, args[0]);
          else if (k === "when" && args[0]) args[1](e);
          return e;
        },
      });
      return e;
    };
    class TextareaState {
      static new({ value = "" } = {}) {
        const s = new TextareaState();
        s.text = s.normal(value);
        s.on_ = {};
        self.boxes.add(s);
        return s;
      }
      normal(v) {
        return self.crlf ? v.replace(/\r\n/g, "\n") : v;
      }
      alive() {
        assert(self.boxes.has(this), "used a text box after release()");
      }
      value() {
        this.alive();
        return this.text;
      }
      set_value(v) {
        this.alive();
        this.text = this.normal(v);
        self.world.later(0, () => self.in(() => this.on_.change?.({}, self.cx)));
      }
      on(name, fn) {
        this.on_[name] = fn;
      }
      set_auto_grow() {}
      focus() {
        this.alive();
      }
      blur() {
        this.alive();
      }
      release() {
        this.alive();
        self.boxes.delete(this);
      }
    }
    const exec = (cmd, args, opts = {}) => {
      if (cmd === "sh") return new Promise((r) => self.world.later(1000, () => r(exec("hc", args.slice(3), opts))));
      assert.equal(cmd, "hc");
      return self.hc(args, opts);
    };
    this.cx = {
      focus_handle: () => ({ focus() {} }),
      notify() {},
      write_to_clipboard: (t) => (self.clipboard = t),
      spawn: (fn) => void fn(self.cx),
      timer: {
        every: (ms, fn) => self.timers.push({ ms, fn, at: clock + ms }),
        after: (ms, fn) => self.timers.push({ ms: null, fn, at: clock + ms }),
      },
    };
    return {
      View: class {},
      div: el,
      svg: el,
      v_flex: el,
      h_flex: el,
      TextView: { markdown: el },
      Textarea: { new: (s) => (s.alive(), el()) },
      TextareaState,
      ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
      terminals: () => (self.online ? [...self.view].map(([address, t]) => ({ address, labels: clone(t.labels) })) : []).concat([{ address: "t9", labels: {} }]),
      panes: () => [{ pane: "p1", tab: "tab", terminal: "m/t1", status: "idle" }, { pane: "p2", tab: "tab", mod: "questions", name: "Q" }],
      spaces: () => [{ active: true, tabs: [{ id: "tab", active: true, name: "tab" }] }],
      focused: () => ({ tab: "tab", terminal: "m/t1" }),
      theme: () => new Proxy({}, { get: () => "#000" }),
      shared: (k) => clone(self.store[k]),
      setShared: (k, v) => ((self.store[k] = clone(v)), null),
      hc: (args) => exec("hc", args),
      exec,
      notify: (n) => self.notes.push(n),
      nextCommand: () => new Promise(() => {}),
      run() {},
      openOverlay: () => "o1",
      closeOverlay() {},
    };
  }

  hc(args, { timeout = 60000 } = {}) {
    const { world } = this;
    if (!this.online) return Promise.resolve({ code: 1, stderr: "unreachable" });
    const [verb, address, value] = args;
    const go = world.net.delay(this);
    const lost = world.net.lose(this);
    if (!lost)
      world.later(go, () => {
        if (verb === "send") world.sent.push(value);
        else if (verb === "label") {
          world.writes++;
          const i = value.indexOf("=");
          const labels = world.terms.get(address).labels;
          if (value.slice(i + 1)) labels[value.slice(0, i)] = value.slice(i + 1);
          else delete labels[value.slice(0, i)];
          world.changed();
        }
      });
    return new Promise((resolve) => {
      const answer = lost || world.net.loseReply(this) ? Infinity : go + world.net.delay(this);
      if (answer < timeout) world.later(answer, () => resolve({ code: 0 }));
      else world.later(timeout, () => resolve({ code: 1, stderr: "timed out" }));
    });
  }

  in(fn) {
    return context.run(this, fn);
  }

  async open() {
    const { default: Questions } = await import(`${MOD}main.js?env=${this.id}`);
    this.timers = [];
    this.panel = new Questions();
    this.in(() => this.panel.init({ target: "m/t1" }, this.cx));
    this.render();
    return this;
  }
  async close() {
    const p = this.in(() => this.panel.close(this.cx));
    this.timers = [];
    this.panel = null;
    void p?.catch?.(() => {});
    await drain();
  }
  render() {
    this.clicks.clear();
    if (this.panel) this.in(() => this.panel.render(this.cx));
  }
  tick() {
    for (const t of [...this.timers]) {
      if (t.at > clock) continue;
      if (t.ms === null) this.timers.splice(this.timers.indexOf(t), 1);
      else t.at = clock + t.ms;
      this.in(() => t.fn(this.cx));
    }
    this.render();
  }
  offline(off = true) {
    this.online = !off;
    if (!off) this.world.echo(this);
  }

  // What a person does.
  box(qid) {
    return this.panel?.inputs.get(`${this.panel.inputRound}:${qid}`);
  }
  type(qid, text) {
    const s = this.box(qid);
    if (!s) return false;
    s.text = text;
    this.in(() => s.on_.change({}, this.cx));
    return true;
  }
  click(id) {
    this.render();
    const fn = this.clicks.get(id);
    assert(fn, `no ${id} to click`);
    this.in(() => fn({}, this.cx));
  }
  pick(qid, label) {
    this.in(() => this.panel.choose(this.panel.currentRound(), qid, label));
  }
  push() {
    this.in(() => this.panel.push(this.cx));
  }
  rounds() {
    return this.store.questions?.["m/t1"]?.rounds ?? [];
  }
  answer(qid, round = this.rounds().at(-1)) {
    return round?.answers?.[qid];
  }
  say(qid) {
    const a = this.answer(qid) ?? {};
    return { text: a.text || undefined, choice: a.choice, sent: a.sent };
  }
}

async function pair(options = {}, seed = 1) {
  const w = new World(seed);
  w.round("r1");
  const a = await new Desktop(w, options.a).open();
  const b = await new Desktop(w, options.b).open();
  await w.run(1000);
  return { w, a, b };
}
const kept = (d, qid) => Object.values(d.answer(qid)?.replaced ?? {}).map((r) => r.text);
const same = (a, b, qid) => assert.deepEqual(a.say(qid), b.say(qid));

// --------------------------------------------------------------- scenarios

test("a half-filled form continues on the other desktop, opened later", async () => {
  const w = new World();
  w.round("r1");
  const a = await new Desktop(w).open();
  await w.run(500);
  a.type("Q1", "half an ans");
  a.pick("Q2", "Y");
  a.type("#notes", "a note");
  await w.run(4000);
  await a.close();
  const b = await new Desktop(w).open();
  await w.run(1500);
  assert.equal(b.box("Q1").value(), "half an ans");
  assert.equal(b.say("Q2").choice, "Y");
  assert.equal(b.box("#notes").value(), "a note");
});

test("text typed just before closing the panel still gets across", async () => {
  const { w, a, b } = await pair();
  a.type("Q1", "last words");
  await a.close();
  await w.run(1500);
  assert.equal(b.box("Q1").value(), "last words");
});

test("closing with a write still on its way: the last one wins", async () => {
  const { w, a, b } = await pair();
  w.net.delay = () => 400;
  a.type("Q1", "one");
  await w.run(2100);
  a.type("Q1", "one two");
  await a.close();
  await w.run(5000);
  assert.equal(b.box("Q1").value(), "one two");
});

test("a write that arrives late can't replace a newer edit", async () => {
  const { w, a, b } = await pair();
  // A's write leaves now, lands in 9 s; B edits the same question meanwhile.
  w.net.delay = (d) => (d === a ? 9000 : 20);
  a.type("Q1", "older, slow");
  await w.run(4000);
  b.type("Q1", "newer");
  await w.run(30000);
  w.net.delay = () => 20;
  await w.run(30000);
  same(a, b, "Q1");
  assert.equal(b.box("Q1").value(), "newer");
  assert(kept(a, "Q1").concat(kept(b, "Q1")).includes("older, slow"), "the older text is still offered");
});

test("carrying on before the other desktop's text arrived keeps both", async () => {
  const { w, a, b } = await pair();
  b.type("Q1", "start");
  await w.run(8000);
  assert.equal(a.box("Q1").value(), "start");
  w.net.delay = (d) => (d === a ? 6000 : 20);
  a.type("Q1", "start plus a long thought");
  await w.run(2500);
  b.type("Q1", "start and something else");
  await w.run(40000);
  same(a, b, "Q1");
  assert.equal(b.say("Q1").text, "start and something else");
  assert(kept(b, "Q1").includes("start plus a long thought"));
  // "Use this" puts it back, everywhere.
  const device = Object.keys(b.answer("Q1").replaced)[0];
  b.click(`q-replaced-use-r1-Q1-${device}`);
  await w.run(20000);
  assert.equal(a.box("Q1").value(), "start plus a long thought");
  assert.equal(b.box("Q1").value(), "start plus a long thought");
  assert.deepEqual([kept(a, "Q1"), kept(b, "Q1")], [[], []]);
});

test("a box being typed in isn't replaced; one left focused on the old desktop is", async () => {
  const { w, a, b } = await pair();
  a.type("Q1", "mac draft");
  await w.run(7000);
  a.type("Q1", "mac draft more");
  b.type("Q1", "from the other");
  for (let i = 0; i < 6; i++) {
    a.type("Q1", `mac draft more ${"x".repeat(i)}`);
    await w.run(500);
    assert.equal(a.box("Q1").value(), `mac draft more ${"x".repeat(i)}`);
  }
  await w.run(8000);
  b.type("Q1", "carried on");
  await w.run(8000);
  assert.equal(a.box("Q1").value(), "carried on");
});

test("an edit made after seeing the other's wins even with a clock an hour behind", async () => {
  const { w, a, b } = await pair({ a: { skew: 3600_000 } });
  a.type("Q1", "ahead");
  await w.run(4000);
  b.type("Q1", "behind but later");
  await w.run(8000);
  same(a, b, "Q1");
  assert.equal(a.box("Q1").value(), "behind but later");
  assert.deepEqual(kept(a, "Q1"), []);
});

test("pushed answers turn read-only on the other desktop and aren't pushed twice", async () => {
  const { w, a, b } = await pair();
  a.type("Q1", "done");
  await w.run(3000);
  a.push();
  await w.run(2000);
  assert.equal(b.say("Q1").sent, true);
  assert.equal(b.box("Q1"), undefined);
  b.push();
  await w.run(2000);
  assert.equal(w.sent.length, 1);
});

test("typing while Push is on its way isn't lost", async () => {
  const { w, a, b } = await pair();
  a.type("Q1", "as pushed");
  w.net.delay = () => 3000;
  a.push();
  await w.run(1000);
  a.type("Q1", "as pushed, corrected");
  await w.run(20000);
  assert.match(w.sent[0], /Q1 \(T1\): as pushed$/m);
  assert.deepEqual(a.say("Q1"), { text: "as pushed", choice: undefined, sent: true });
  assert.deepEqual(kept(a, "Q1"), ["as pushed, corrected"]);
  same(a, b, "Q1");
});

test("notes written while Push is on its way survive closing the panel", async () => {
  const { w, a, b } = await pair();
  a.type("#notes", "first");
  w.net.delay = () => 3000;
  a.push();
  await w.run(500);
  a.type("#notes", "second");
  await a.close();
  await w.run(20000);
  await a.open();
  await w.run(3000);
  assert.equal(a.box("#notes").value(), "second");
  assert.equal(b.box("#notes").value(), "second");
});

test("unsent text on the desktop that didn't push is kept", async () => {
  const { w, a, b } = await pair();
  b.offline();
  b.type("Q1", "written on a train");
  a.type("Q1", "answer");
  a.push();
  await w.run(5000);
  b.offline(false);
  await w.run(5000);
  assert.deepEqual(b.say("Q1"), { text: "answer", choice: undefined, sent: true });
  assert.deepEqual(kept(b, "Q1"), ["written on a train"]);
});

test("a sent answer stands against later text from a desktop that hadn't heard", async () => {
  const { w, a, b } = await pair();
  a.type("Q1", "answer");
  a.push();
  await w.run(300);
  b.offline();
  await w.run(3000);
  b.panel.inputs.has("r1:Q1") && b.type("Q1", "later, offline");
  await w.run(3000);
  b.offline(false);
  await w.run(5000);
  same(a, b, "Q1");
  assert.deepEqual(b.say("Q1"), { text: "answer", choice: undefined, sent: true });
  b.push();
  await w.run(3000);
  assert.equal(w.sent.length, 1);
});

test("the other desktop's newer edit waits until the typing here has stopped", async () => {
  const { w, a, b } = await pair();
  a.type("Q1", "typing here");
  await w.run(500);
  b.type("Q1", "newer there");
  await w.run(3500);
  assert.equal(a.box("Q1").value(), "typing here");
  await w.run(5000);
  assert.equal(a.box("Q1").value(), "newer there");
  assert.deepEqual(kept(a, "Q1"), ["typing here"]);
});

test("an edit is always dated after the one it was made on", () => {
  const old = { text: "a", v: 5000, by: "aaaa", seen: {}, known: { bbbb: 7000 } };
  const next = stamp(old, { ...old, text: "b" }, "cccc", 100);
  assert.equal(next.v, 7001);
  assert.deepEqual(next.seen, { aaaa: 5000, bbbb: 7000 });
});

test("losing the machine keeps drafts, and they go out when it's back", async () => {
  const { w, a, b } = await pair();
  a.type("Q1", "before");
  await w.run(3000);
  a.offline();
  a.type("Q1", "before and during");
  a.type("Q2", "offline too");
  await w.run(60000);
  assert.equal(a.say("Q1").text, "before and during");
  a.offline(false);
  await w.run(5000);
  assert.equal(b.box("Q1").value(), "before and during");
  assert.equal(b.box("Q2").value(), "offline too");
});

test("another terminal's save doesn't drop drafts of an unreachable machine", async () => {
  const w = new World();
  w.round("r1");
  const a = await new Desktop(w, { store: { questions: { "other/t1": { rounds: [{ id: "x", at: clock, questions: [], answers: {} }] }, "m/t7": { rounds: [{ id: "y", at: clock, questions: [], answers: {} }] } } } }).open();
  await w.run(500);
  a.type("Q1", "hi");
  await w.run(3000);
  assert.deepEqual(Object.keys(a.store.questions).sort(), ["m/t1", "other/t1"]);
});

test("a round finished elsewhere isn't offered as unsent", async () => {
  const { w, a, b } = await pair();
  a.type("Q1", "draft");
  a.type("#notes", "note");
  await w.run(3000);
  await a.close();
  b.push();
  await w.run(3000);
  w.round("r2");
  await w.run(5000);
  await a.open();
  await w.run(3000);
  const r1 = a.rounds()[0];
  assert.equal(r1.answers.Q1.sent, true);
  a.render();
  assert.equal(a.clicks.has("q-unsent-push-r1"), false);
});

test("drafts from before syncing are uploaded, and sent ones stay sent", async () => {
  const w = new World();
  w.round("r1");
  const questions = JSON.parse(w.terms.get("m/t1").labels["questions.round"]).questions;
  const old = { questions: { "m/t1": { rounds: [{ id: "r1", at: clock - 1000, questions, notes: "old note", sentNotes: ["sent one"], answers: { Q1: { text: "old draft" }, Q2: { choice: "X", sent: true } } }] } } };
  const a = await new Desktop(w, { store: old }).open();
  const b = await new Desktop(w).open();
  await w.run(4000);
  assert.equal(b.box("Q1").value(), "old draft");
  assert.equal(b.box("#notes").value(), "old note");
  assert.equal(b.say("Q2").sent, true);
  assert.equal(a.box("#notes").value(), "old note");
});

test("junk in a label is ignored and can't take a question over", async () => {
  const { w, a } = await pair();
  a.type("Q1", "mine");
  await w.run(3000);
  const labels = w.terms.get("m/t1").labels;
  labels["questions.answers.evil"] = "{not json";
  labels["questions.answers.evil2"] = JSON.stringify({ round: "r1", q: { Q1: { text: "x", v: 1e300 }, Q2: { text: { a: 1 }, v: 5 }, Q3: null, __proto__: { v: 9 } }, notes: "x", done: { r1: 7 } });
  labels["questions.answers.evil3"] = JSON.stringify({ round: "r1", q: { Q1: { text: "future", v: clock + 9e9 } } });
  labels["questions.answers.UP/../x"] = JSON.stringify({ round: "r1", q: { Q1: { text: "bad id", v: clock + 1000 } } });
  labels["questions.answers.nullish"] = "null";
  w.changed();
  await w.run(3000);
  assert.equal(a.box("Q1").value(), "mine");
  a.type("Q1", "mine still");
  await w.run(3000);
  assert.equal(a.say("Q1").text, "mine still");
});

test("a box that changes line ends doesn't make the desktops edit in circles", async () => {
  const { w, a, b } = await pair({ b: { crlf: true } });
  a.type("Q1", "one\r\ntwo");
  await w.run(10000);
  const { writes } = w;
  const v = a.answer("Q1").v;
  await w.run(60000);
  assert.equal(w.writes, writes);
  assert.equal(b.answer("Q1").v, v);
});

test("nothing is written while nothing changes", async () => {
  const { w, a, b } = await pair();
  a.type("Q1", "x");
  b.type("Q2", "y");
  await w.run(10000);
  const { writes } = w;
  await w.run(10 * 60000);
  assert.equal(w.writes, writes);
});

test("a machine that swallows writes isn't hammered", async () => {
  const { w, a } = await pair();
  let tried = 0;
  w.net.lose = () => (tried++, true);
  a.type("Q1", "x");
  await w.run(10 * 60000);
  assert(tried < 40, `${tried} tries in 10 minutes`);
  w.net.lose = () => false;
  await w.run(60000);
  assert.equal(w.desktops[1].box("Q1").value(), "x");
});

test("Clear can be cancelled and used again", async () => {
  const { w, a } = await pair();
  for (let i = 0; i < 3; i++) {
    a.click("q-clear");
    a.render();
    const cancel = [...a.clicks.keys()].find((k) => /clear.*(cancel|keep)|cancel.*clear/.test(String(k)));
    assert(cancel, [...a.clicks.keys()].join());
    a.click(cancel);
    await w.run(200);
  }
});

// -------------------------------------------------------------------- leaks

test("no leaks: boxes, maps, labels and the store stay bounded", async () => {
  const { w, a, b } = await pair();
  // The same question edited back and forth, seen and unseen.
  const size = () => JSON.stringify(w.terms.get("m/t1").labels).length + JSON.stringify(a.store).length + JSON.stringify(b.store).length;
  // Plain back and forth keeps nothing extra, however long it goes on.
  const turns = async (n) => {
    for (let i = 0; i < n; i++) {
      (i % 2 ? a : b).type("Q2", `text ${1000 + i}`);
      await w.run(7000, 250);
    }
  };
  await turns(10);
  let before = size();
  await turns(100);
  assert(size() <= before + 20, `${before} -> ${size()} bytes after 100 more edits`);
  assert.deepEqual([kept(a, "Q2"), kept(b, "Q2")], [[], []]);
  // Both at once, never settled: 20 versions are kept, then the oldest goes.
  const clashes = async (n) => {
    for (let i = 0; i < n; i++) {
      a.type("Q1", `from a ${1000 + i}`);
      b.type("Q1", `from b ${1000 + i}`);
      await w.run(9000, 250);
    }
  };
  await clashes(30);
  before = size();
  await clashes(30);
  assert(size() <= before + 20, `${before} -> ${size()} bytes after 30 more clashes`);
  assert.equal(kept(a, "Q1").length, 20);

  // Opening and closing frees every box.
  for (let i = 0; i < 20; i++) {
    await a.close();
    assert.equal(a.boxes.size, 0);
    await a.open();
    await w.run(600);
  }
  // Many rounds.
  for (let i = 2; i < 40; i++) {
    w.round(`r${i}`);
    await w.run(1000);
    a.type("Q1", "answer");
    a.type("#notes", "note");
    a.push();
    await w.run(1500);
  }
  assert.equal(a.rounds().length, 12);
  const p = a.panel;
  assert(a.boxes.size <= 5, `${a.boxes.size} boxes`);
  for (const m of [p.inputs, p.bases, p.typedAt]) assert(m.size <= 4, `${m.size} entries`);
  assert(size() < 60000, `${size()} bytes`);
  const own = Object.keys(w.terms.get("m/t1").labels).filter((k) => k.startsWith("questions.answers."));
  assert.equal(own.length, 2);
  assert(own.every((k) => w.terms.get("m/t1").labels[k].length < 4000));
});

// --------------------------------------------------------------------- fuzz

// Random people on random networks. Whatever happens, once the network heals:
// every desktop shows the same answers; no write goes on; and every text a
// person typed is still an answer, was edited on by someone who had it in
// front of them, or is offered on some desktop.
async function fuzz(seed) {
  const w = new World(seed);
  const r = w.random;
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  w.round("r1", 2);
  const ds = [];
  for (let i = 0; i < 2 + (r() < 0.3); i++) ds.push(await new Desktop(w, { skew: Math.floor((r() - 0.5) * 20000), crlf: r() < 0.2 }).open());
  await w.run(1000);
  const slow = pick([50, 1000, 8000, 15000]);
  const loss = pick([0, 0.1, 0.5]);
  w.net = { delay: () => Math.floor(r() * slow), lose: () => r() < loss, loseReply: () => r() < loss };

  const typed = []; // {qid, text, over}: `over`: what the box held before
  let n = 0;
  for (let step = 0; step < 40; step++) {
    const d = pick(ds);
    const qid = pick(["Q1", "Q2", "#notes"]);
    const what = r();
    if (!d.panel) await d.open();
    else if (what < 0.55) {
      const s = d.box(qid);
      if (s) {
        const text = `<${++n}>`;
        typed.push({ qid, text, over: s.value() });
        d.type(qid, text);
      }
    } else if (what < 0.63 && qid !== "#notes" && d.panel.currentRound() && !d.answer(qid)?.sent) d.pick(qid, pick(["X", "Y"]));
    else if (what < 0.68) d.push();
    else if (what < 0.78) d.offline(d.online);
    else if (what < 0.85) await d.close();
    await w.run(pick([100, 700, 2500, 7000]), 100);
  }
  for (const d of ds) {
    if (!d.panel) await d.open();
    if (!d.online) d.offline(false);
  }
  w.net = { delay: () => 20, lose: () => false, loseReply: () => false };
  await w.run(90000, 250);

  const say = (d) => JSON.stringify([...["Q1", "Q2", "#notes"].map((q) => d.say(q)), d.rounds().at(-1).sentNotes?.map((x) => x.id).sort() ?? []]);
  for (const d of ds) assert.equal(say(d), say(ds[0]), "desktops differ");
  const { writes } = w;
  await w.run(60000, 500);
  assert.equal(w.writes, writes, "still writing");

  const safe = { Q1: new Set(), Q2: new Set(), "#notes": new Set() };
  for (const d of ds) {
    for (const [qid, set] of Object.entries(safe)) {
      set.add(d.say(qid).text);
      for (const t of kept(d, qid)) set.add(t);
    }
    for (const x of d.rounds().at(-1).sentNotes ?? []) safe["#notes"].add(x.text);
  }
  for (const t of typed) if (typed.some((u) => u.qid === t.qid && u.over === t.text)) safe[t.qid].add(t.text);
  for (const m of w.sent) for (const t of typed) if (m.includes(t.text)) safe[t.qid].add(t.text);
  const lost = typed.filter((t) => !safe[t.qid].has(t.text));
  assert.deepEqual(lost, [], "text lost");
}

const SEEDS = Number(process.env.SEEDS ?? (process.env.SEED ? 1 : 30));
test(`fuzz: ${SEEDS} random networks`, async () => {
  for (let seed = Number(process.env.SEED ?? 1), end = seed + SEEDS; seed < end; seed++) {
    try {
      await fuzz(seed);
    } catch (e) {
      throw new Error(`seed ${seed}: ${e.message}`, { cause: e });
    }
  }
});
