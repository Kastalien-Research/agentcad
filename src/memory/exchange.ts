import { z } from "zod";
import { check, id, integer, moduleName, resource, text, uid, type Session } from "./core.js";

export interface Work {
  work: string; channel: string; owner?: string; modules: string[]; generation: number;
  assumptions: string[]; inputs: string[];
}
export interface Reference {
  work: string; family: string; edition: string; property?: string;
  kind: "opened" | "cited" | "loaded" | "intent"; actor: string; evidence?: string;
}
export interface Reason {
  via: string; edition?: string; property?: string; evidence?: string;
}
export interface Review {
  id: string; work: string; change: string; producer: string; reasons: Reason[];
  label: "possible" | "confirmed"; reviewed?: string; checked: number;
  hubChange?: string; impactId?: string;
}
export interface Message {
  id: string; seq: number; review: string; generation: number; author: string;
  recipient: string; channel: string; modules: string[]; body: string;
  at: number; replyTo?: string; request: boolean; ack?: string; disposition?: string;
  route: "local" | "queued" | "stored" | "failed"; hubId?: string;
  retired?: boolean; follows?: string;
}
export interface Ping {
  id: string; message: string; recipient: string; number: number; at: number;
  handed?: number; attempts?: number; delivered?: number; failed?: number;
}
export interface Change {
  id: string; family: string; edition: string; serial: number; at: number; author: string;
  kind: "publish" | "withdraw" | "drift" | "correction"; summary: string; property?: string;
  assumptions: string[]; added: string[]; evidence?: string; prior?: string;
  hubId?: string; routed?: boolean; scopes?: string[]; proposal?: boolean; opening?: string;
}
export interface Exchanges {
  works: Work[]; references: Reference[]; reviews: Review[]; messages: Message[]; pings: Ping[];
  changes: Change[];
}

export function getWork(r: Exchanges, name: string): Work {
  const target = r.works.find(w => w.work === name);
  check(target, "UNAVAILABLE");
  return target;
}

export function matches(r: Exchanges, delta: Pick<Change, "family" | "property" | "assumptions" | "added">) {
  const found = new Map<string, Reason[]>();
  for (const w of r.works) {
    const reasons: Reason[] = [];
    for (const ref of r.references.filter(x => x.work === w.work && x.family === delta.family)) {
      if (ref.kind !== "opened" && delta.property && ref.property && ref.property !== delta.property) continue;
      reasons.push({ via: ref.kind, edition: ref.edition, property: ref.property, evidence: ref.evidence });
    }
    for (const key of w.assumptions.filter(v => delta.assumptions.includes(v))) {
      reasons.push({ via: "assumption", property: key });
    }
    if (delta.added.includes(w.work)) reasons.push({ via: "producer" });
    if (reasons.length) found.set(w.work, reasons);
  }
  // Follow retained outputs independently of agent leases and archive state.
  for (const work of found.keys()) {
    for (const w of r.works.filter(x => x.inputs.includes(work))) {
      if (!found.has(w.work)) found.set(w.work, []);
      found.get(w.work)!.push({ via: "downstream", evidence: work });
    }
  }
  return [...found].map(([work, reasons]) => ({
    ...getWork(r, work), reasons,
    label: reasons.some(x => x.via === "loaded" && x.property) ? "confirmed" as const : "possible" as const,
  }));
}

function post(s: Session, r: Exchanges, review: Review, author: string, recipient: string,
  body: string, request: boolean, replyTo?: string, disposition?: string): Message {
  const work = getWork(r, review.work);
  const m: Message = {
    id: uid(), seq: r.messages.length + 1, review: review.id, generation: work.generation,
    channel: work.channel, modules: recipient === work.owner ? work.modules :
      r.works.filter(w => w.owner === recipient).flatMap(w => w.modules),
    author, recipient, body, request, replyTo, disposition, at: s.now,
    route: s.project.workspace ? "queued" : "local",
  };
  r.messages.push(m);
  return m;
}

function notice(s: Session, r: Exchanges, review: Review) {
  const w = getWork(r, review.work);
  if (!w.owner) return;
  const change = r.changes.find(c => c.id === review.change)!;
  const body = `Workspace notice. ${review.label} dependency for ${w.work}. ${change.family} ${change.edition} (${change.kind}). ${change.summary} Check the affected input and reply in ${w.channel}.`;
  post(s, r, review, "workspace", w.owner, body, true);
}

export function schedule(s: Session, r: Exchanges) {
  for (const m of r.messages) {
    if (!m.request || m.retired || m.ack || s.now < m.at || s.now - m.at >= s.project.window) continue;
    const number = Math.floor((s.now - m.at) / s.project.interval);
    if (!r.pings.some(p => p.message === m.id && p.number === number)) {
      r.pings.push({ id: uid(), message: m.id, recipient: m.recipient, number, at: s.now });
    }
  }
}

export function discover(s: Session, r: Exchanges, delta: Change) {
  if (!r.changes.some(c => c.id === delta.id)) r.changes.push(delta);
  for (const match of matches(r, delta)) {
    const existing = r.reviews.find(x => x.change === delta.id && x.work === match.work);
    if (existing) {
      // Better evidence may arrive after a review opened. Do not create a
      // second question, restart reminders or silently treat it as answered.
      existing.reasons = match.reasons;
      if (match.label === "confirmed") existing.label = "confirmed";
      continue;
    }
    const review: Review = { id: uid(), work: match.work, change: delta.id, producer: delta.author,
      checked: delta.serial, label: match.label, reasons: match.reasons };
    r.reviews.push(review);
    if (delta.opening && match.owner) post(s, r, review, delta.author, match.owner, delta.opening, true);
    else notice(s, r, review);
  }
  schedule(s, r);
  return r.reviews.filter(x => x.change === delta.id).map(x => summary(s, r, x));
}

function summary(s: Session, r: Exchanges, review: Review) {
  const w = getWork(r, review.work);
  const change = r.changes.find(c => c.id === review.change)!;
  const messages = r.messages.filter(m => m.review === review.id && !m.retired);
  const authored = messages.find(m => m.author === review.producer);
  return { ...review, owner: w.owner, channel: w.channel, generation: w.generation,
    selfCheck: w.owner === review.producer, unassigned: !w.owner,
    obligation: authorAction(authored, w, review), proposal: Boolean(change.proposal),
    outreachMs: authored && !change.proposal ? authored.at - change.at : null,
    messages: messages.map(m => ({ ...m, overdue: m.request && !m.ack && s.now - m.at >= s.project.window })),
  };
}

function authorAction(opening: Message | undefined, w: Work, review: Review) {
  if (!w.owner) return "coordinator assignment required";
  if (review.producer === w.owner) return "check local work";
  if (!opening) return "contact the owner using send in this channel";
  return opening.route === "stored" || opening.route === "local" ? "posted" : "check route";
}

export const assign = z.object({ work: id, generation: integer, channel: id, owner: id.optional(),
  modules: z.array(moduleName).min(1).max(64), assumptions: z.array(id).max(64).default([]),
  inputs: z.array(id).max(64).default([]) }).strict();

export function assignWork(s: Session, r: Exchanges, raw: unknown) {
  const work = assign.parse(raw);
  check(work.owner !== "workspace");
  const old = r.works.find(w => w.work === work.work);
  check((old?.generation ?? 0) === work.generation, "FENCED");
  for (const input of work.inputs) getWork(r, input);
  work.generation++;
  r.works = [...r.works.filter(w => w !== old), work];
  for (const review of r.reviews.filter(x => x.work === work.work)) {
    const messages = r.messages.filter(m => m.review === review.id && !m.retired);
    const unresolved = messages.some(m => m.request && !m.ack);
    for (const m of messages) m.retired = true;
    // An old owner's receipt or impact never transfers.
    delete review.impactId;
    if (!review.reviewed || unresolved) notice(s, r, review);
  }
  schedule(s, r);
  return work;
}

export const reference = z.object({ work: id, family: resource, edition: id, property: text.optional(),
  evidence: id.optional(), kind: z.enum(["opened", "cited", "intent"]) }).strict();

export function recordReference(s: Session, r: Exchanges, ref: Omit<Reference, "actor">) {
  const w = getWork(r, ref.work);
  check(w.owner === s.binding.actor, "UNAVAILABLE");
  check(ref.kind !== "cited" || ref.property);
  if (!r.references.some(x => x.work === ref.work && x.kind === ref.kind && x.family === ref.family &&
      x.edition === ref.edition && x.property === ref.property && x.actor === w.owner)) {
    r.references.push({ ...ref, actor: w.owner });
    // A delayed callback or an explicitly pinned older run may first appear
    // after publication. Replay every intervening change, even a reverted one.
    const same = r.changes.filter(c => c.family === ref.family);
    const published = same.findIndex(c => c.kind === "publish" && !c.proposal && c.edition === ref.edition);
    if (published >= 0) for (const change of same.slice(published + 1)) discover(s, r, change);
  }
  return { recorded: true };
}

const letter = z.object({ review: id, generation: integer, body: text, replyTo: id.optional(),
  request: z.boolean().optional(), disposition: z.enum(["seen", "not_applicable", "reviewed", "dispute", "proposal",
    "agree", "result", "ruling"]).optional() }).strict();

export function send(s: Session, r: Exchanges, input: unknown) {
  const a = letter.parse(input);
  const actor = s.binding.actor;
  const review = r.reviews.find(x => x.id === a.review);
  check(review, "UNAVAILABLE");
  const w = getWork(r, review.work);
  check(w.owner && w.generation === a.generation && (w.owner === actor || review.producer === actor), "FENCED");
  const recipient = actor === w.owner ? review.producer : w.owner;
  const prior = r.messages.find(m => m.id === a.replyTo && m.review === review.id && !m.retired && m.generation === w.generation);
  if (a.replyTo) check(prior && prior.recipient === actor, "UNAVAILABLE");
  if (a.disposition === "ruling") check(s.binding.permissions.includes("assign"), "UNSUPPORTED");
  const addressed = prior?.follows ? r.messages.find(m => m.id === prior.follows && !m.retired) : prior;
  if (a.disposition === "seen") check(addressed?.request && !a.request);
  const followUp = actor === review.producer && !a.replyTo && r.messages.find(m =>
    m.review === review.id && m.generation === w.generation && m.author === "workspace");
  const message = post(s, r, review, actor, recipient, a.body, a.request ?? (!a.replyTo && !followUp),
    a.replyTo, a.disposition);
  if (followUp && !message.request) message.follows = followUp.id;
  if (addressed?.request && !addressed.ack) addressed.ack = message.id;
  if (actor === w.owner && prior && (a.disposition === "reviewed" || a.disposition === "not_applicable")) {
    review.reviewed = message.id;
  }
  schedule(s, r);
  return { id: message.id, route: message.route, replyTo: a.replyTo, review: review.id };
}

export function listReviews(s: Session, r: Exchanges) {
  return r.reviews.filter(x => x.producer === s.binding.actor || getWork(r, x.work).owner === s.binding.actor ||
    s.binding.permissions.includes("assign")).map(x => summary(s, r, x));
}

export function inbox(s: Session, r: Exchanges) {
  return r.messages.filter(m => m.recipient === s.binding.actor && !m.retired && m.request && !m.ack);
}

export function signals(s: Session, r: Exchanges) {
  schedule(s, r);
  return inbox(s, r).flatMap(m => {
    const latest = r.pings.filter(p => p.message === m.id).at(-1);
    if (!latest || latest.delivered || (latest.handed && latest.handed + 5000 > s.now) ||
      s.now - m.at >= s.project.window) return [];
    latest.attempts = (latest.attempts ?? 0) + 1;
    latest.handed = s.now;
    return [{ ...latest, author: m.author, review: m.review, channel: m.channel,
      body: m.body, generation: m.generation, receipt: "offered" }];
  });
}
