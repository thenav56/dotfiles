// Keeps a round's answers in step between desktops (the Mac's Herdr.app and
// nav-machine's), through labels on the agent's own terminal.
//
// Each desktop writes only its own label, `questions.answers.<device>`, holding
// the last edit it made to each question. Nobody writes anyone else's, so a
// slow or late write can't erase another desktop's answers. Every panel merges
// all of those labels into its own store:
//   - a sent answer beats an unsent one, always;
//   - else the newest edit wins, per question;
//   - an edit that lost without the winner ever having seen it (it was still on
//     its way) isn't dropped: it's kept in `replaced`, and the card offers it.
//
// An answer in the store is its content {text, choice, accept, sent} plus:
//   v, by     when it was edited (ms, always above every edit it follows) and where
//   seen      {device: v} the edits it was made on top of
//   known     {device: v} the edits already merged here (so none is taken twice)
//   own       this desktop's last edit, once another desktop's has won
//   replaced  {"device:v": content} edits that lost unseen, until the person
//             dismisses them here or the answer contains them
//
// No herdr or gpui imports: tests/questions-sync.test.mjs runs this in node.

export const PREFIX = "questions.answers.";
export const NOTES = "#notes"; // the round's free-form notes, kept beside the question ids
// A box typed in this recently isn't replaced by another desktop's edit.
export const TYPING_MS = 5000;
// One argument can't pass 128 KiB on Linux.
export const MAX_LABEL_BYTES = 100 * 1024;
const KEEP_REPLACED = 20; // per question; each is a conflict nobody has settled
const MAX_SKEW_MS = 24 * 3600 * 1000; // stamps further ahead than this are junk
const DEVICE = /^[a-z0-9]{4,32}$/;

export const newDevice = () => Array.from({ length: 10 }, () => Math.floor(Math.random() * 36).toString(36)).join("");

// ------------------------------------------------------------------ answers

export function content(a) {
  const out = {};
  if (a?.text) out.text = a.text;
  if (a?.choice) out.choice = a.choice;
  if (a?.accept) out.accept = true;
  if (a?.sent) out.sent = true;
  return out;
}
const sameContent = (a, b) => JSON.stringify(content(a)) === JSON.stringify(content(b));
const isEmpty = (a) => Object.keys(content(a)).length === 0;

function maxed(...maps) {
  const out = {};
  for (const m of maps) for (const [d, v] of Object.entries(m ?? {})) out[d] = Math.max(out[d] ?? 0, v);
  return out;
}
const seenBy = (a) => maxed(a?.known, a?.v ? { [a.by]: a.v } : null);

// `next` as an edit of `old` made on `me`; unchanged content isn't an edit.
// `floor`: the newest stamp in sight that `old` doesn't include (a merge held
// back while typing), so this still counts as the newest.
export function stamp(old, next, me, now, floor = 0) {
  if (sameContent(old, next)) return next;
  const seen = seenBy(old);
  const v = Math.max(Math.floor(now), floor + 1, ...Object.values(seen).map((x) => x + 1));
  const { own, ...rest } = next;
  return { ...rest, v, by: me, seen, known: { ...seen, [me]: v } };
}

// An answer from before syncing: dated to its round.
function dated(a, me, at) {
  return !a || a.v || isEmpty(a) ? a : { ...a, v: at, by: me, seen: {}, known: { [me]: at } };
}

// Nothing in `lost` that isn't in `won` too.
const covers = (won, lost) =>
  (won.text ?? "").includes((lost.text ?? "").trim()) && (!lost.choice || lost.choice === won.choice) && (!lost.accept || Boolean(won.accept));

export function mergeAnswer(local, remote, me) {
  if (!remote?.v) return local;
  const a = local ?? {};
  if ((a.known?.[remote.by] ?? 0) >= remote.v) return local; // merged before, or late
  const known = maxed(a.known, { [remote.by]: remote.v });
  // Takes the remote edit over, keeping what isn't content (an inbox, say).
  const taken = () => {
    const { text, choice, accept, sent, elsewhere, ...rest } = a;
    return { ...rest, ...content(remote), v: remote.v, by: remote.by, seen: remote.seen, known: maxed(known, remote.seen) };
  };
  if (!a.v) return taken();

  const wins = Boolean(remote.sent) !== Boolean(a.sent) ? Boolean(remote.sent) : remote.v !== a.v ? remote.v > a.v : remote.by > a.by;
  const [won, lost] = wins ? [remote, a] : [a, remote];
  const unseen = lost.by !== won.by && lost.v > (won.seen?.[lost.by] ?? 0);
  const replaced = keepReplaced(a.replaced, won, unseen && !lost.sent ? lost : null);

  const out = wins ? taken() : { ...a, known };
  if (wins && a.by === me) out.own = { ...content(a), v: a.v, seen: a.seen };
  delete out.replaced;
  return { ...out, ...replaced };
}

// {replaced} with `lost` added, less what `won` contains; {} when none is left.
export function keepReplaced(replaced, won, lost = null) {
  const all = { ...(replaced ?? {}) };
  if (lost) all[`${lost.by}:${lost.v}`] = { ...content(lost), v: lost.v };
  const left = Object.entries(all)
    .filter(([, r]) => !covers(won, r))
    .sort(([, x], [, y]) => x.v - y.v)
    .slice(-KEEP_REPLACED);
  return left.length ? { replaced: Object.fromEntries(left) } : {};
}

// ------------------------------------------------------------------- labels

export const noteText = (n) => (typeof n === "string" ? n : n.text);
const isMap = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

function cleanStamps(m, limit) {
  const out = {};
  if (isMap(m)) for (const [d, v] of Object.entries(m)) if (DEVICE.test(d) && Number.isSafeInteger(v) && v > 0 && v <= limit) out[d] = v;
  return out;
}

// Another desktop's label, or null when it isn't one. Labels can be set by
// anything on that machine, so nothing in it is taken on trust.
export function readLabel(key, raw, now) {
  const by = key.slice(PREFIX.length);
  if (!key.startsWith(PREFIX) || !DEVICE.test(by) || !raw) return null;
  let d;
  try {
    d = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isMap(d)) return null;
  const limit = now + MAX_SKEW_MS;
  const q = new Map();
  for (const [id, a] of Object.entries(isMap(d.q) ? d.q : {})) {
    if (!isMap(a) || !Number.isSafeInteger(a.v) || a.v <= 0 || a.v > limit) continue;
    const str = (x) => (typeof x === "string" ? x : undefined);
    q.set(id, { ...content({ text: str(a.text), choice: str(a.choice), accept: a.accept === true, sent: a.sent === true }), v: a.v, by, seen: cleanStamps(a.seen, limit) });
  }
  const notes = (Array.isArray(d.notes) ? d.notes : []).filter((n) => isMap(n) && typeof n.id === "string" && typeof n.text === "string").map((n) => ({ id: n.id, text: n.text }));
  const done = new Map();
  for (const [rid, x] of Object.entries(isMap(d.done) ? d.done : {}))
    if (isMap(x)) done.set(rid, { q: new Set(Array.isArray(x.q) ? x.q : []), n: cleanStamps(x.n, limit) });
  return { by, round: typeof d.round === "string" ? d.round : null, q, notes, done };
}

// Every other desktop's label on a terminal: [key, raw], in a fixed order.
export const otherLabels = (labels, me) =>
  Object.entries(labels ?? {})
    .filter(([k]) => k.startsWith(PREFIX) && k !== PREFIX + me)
    .sort(([a], [b]) => (a < b ? -1 : 1));

const idsOf = (round) => [...round.questions.map((q) => q.id), NOTES];

// What this desktop's label should say: its own last edits in the open round,
// and which answers of earlier rounds went out (a desktop that was closed then
// must not offer to send them again). undefined: no label.
export function labelFor(rounds, openId, me) {
  const out = { round: openId ?? null, q: {} };
  const open = rounds.find((r) => r.id === openId);
  if (open) {
    for (const id of idsOf(open)) {
      const a = open.answers?.[id];
      const mine = a?.by === me ? a : a?.own;
      if (mine?.v) out.q[id] = { ...content(mine), v: mine.v, seen: mine.seen ?? {} };
    }
    const notes = (open.sentNotes ?? []).filter((n) => n.id?.startsWith(`${me}:`));
    if (notes.length) out.notes = notes;
  }
  const done = {};
  for (const r of rounds) {
    if (r.id === openId) continue;
    const sent = r.questions.map((q) => q.id).filter((id) => r.answers?.[id]?.sent);
    const n = r.sentNotes?.length ? seenBy(r.answers?.[NOTES]) : {};
    if (sent.length || Object.keys(n).length) done[r.id] = { q: sent, n };
  }
  if (Object.keys(done).length) out.done = done;
  return Object.keys(out.q).length || out.notes || out.done ? JSON.stringify(out) : undefined;
}

// Merges the other desktops' labels into the stored rounds. Returns the same
// array when nothing changed. `typing`: `${round}:${question}` keys not to
// replace right now; `held` says one was skipped, so merge again later.
export function mergeRounds(rounds, others, me, typing = new Set()) {
  let held = false;
  let changed = false;
  const out = rounds.map((r) => {
    const before = r.answers ?? {};
    let answers = before;
    let sentNotes = r.sentNotes;
    const put = (id, a) => {
      if (a !== answers[id]) answers = { ...answers, [id]: a };
    };
    // Notes used to be a plain string on the round.
    if (r.notes && !answers[NOTES]) put(NOTES, { text: r.notes });
    for (const o of others) {
      if (o.round === r.id) {
        for (const id of idsOf(r)) {
          const remote = o.q.get(id);
          if (!remote) continue;
          const local = dated(answers[id], me, r.at);
          const merged = mergeAnswer(local, remote, me);
          if (merged === local) continue;
          // A sent answer goes in at once: typing on would answer it twice.
          if (!remote.sent && typing.has(`${r.id}:${id}`)) held = true;
          else put(id, merged);
        }
        const have = new Set((sentNotes ?? []).map((n) => n.id));
        const extra = o.notes.filter((n) => !have.has(n.id));
        if (extra.length) sentNotes = [...(sentNotes ?? []), ...extra];
      }
      const done = o.done.get(r.id);
      if (!done) continue;
      for (const q of r.questions) if (done.q.has(q.id) && !answers[q.id]?.sent) put(q.id, { ...(answers[q.id] ?? {}), sent: true, elsewhere: true });
      const n = answers[NOTES];
      if (n?.text && n.v && (done.n[n.by] ?? 0) >= n.v) put(NOTES, { ...n, text: "" });
    }
    // Answers from before syncing get a date, so they're published too.
    for (const id of idsOf(r)) put(id, dated(answers[id], me, r.at));
    if (answers === before && sentNotes === r.sentNotes) return r;
    changed = true;
    const { notes, ...rest } = r;
    return { ...rest, answers, ...(sentNotes ? { sentNotes } : {}) };
  });
  return { rounds: changed ? out : rounds, held };
}

// The newest stamp on a question in the other desktops' labels.
export const newestOf = (others, rid, qid) => Math.max(0, ...others.filter((o) => o.round === rid).map((o) => o.q.get(qid)?.v ?? 0));

// ------------------------------------------------------------------ writing

// Brings a label to the wanted value, one write at a time. It compares with
// what the terminal really shows rather than trusting a write's result, so a
// write that was lost, or that landed late over a newer one, gets redone.
export class Writer {
  // write(value) resolves to true when it went through.
  constructor(write) {
    this.write = write;
    this.busyUntil = 0;
    this.last = null; // {value, at}: the write waiting to show up on the terminal
    this.tries = 0;
    this.nextAt = 0;
  }

  busy(now) {
    return now < this.busyUntil;
  }

  tick(shown, wanted, now) {
    if (this.busy(now)) return null;
    if (shown === wanted) {
      this.last = null;
      this.tries = 0;
      this.nextAt = 0;
      return null;
    }
    // A new value goes out at once unless writes are failing.
    if (now < this.nextAt && (this.last === null || this.last.value === wanted)) return null;
    this.busyUntil = now + 30000; // a write that never settles frees the slot
    const token = (this.token = {});
    return this.write(wanted).then(
      (ok) => this.settled(token, ok, wanted, now),
      () => this.settled(token, false, wanted, now),
    );
  }

  settled(token, ok, value, now) {
    if (this.token !== token) return;
    this.busyUntil = 0;
    this.last = ok ? { value } : null;
    this.tries = Math.min(this.tries + 1, 6);
    this.nextAt = now + Math.min(1500 * 2 ** this.tries, 30000);
  }
}
