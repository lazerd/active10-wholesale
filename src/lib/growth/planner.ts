import { smallHostDomains } from "./mailhost";
import {
  db, loadSettings, fetchAll, ptParts, ptToUtc, isWeekendDate, isInternal, greetingFor, withFooter, toHtml,
  FREE_MAIL, DAY_MS, LANE_ORDER, OVERFLOW_ORDER, DEFAULT_CAPS, Lane, fixMojibake, looksWholesale, shortGreeting, monthDay, monthYear, COLD_FIRST,
} from "./config";
import { variantStats, makePicker, renderVariant, coldBudget, retireLosers } from "./abtest";
import { laneStats, adaptCaps, multiplier, renderTemplate, Vars } from "./learning";
import { loadQbContacts, lastOrderSummary, Contact } from "./qb";
import * as T from "./templates";
import { getGmailAccess } from "@/lib/gmail";
import { latestSentTo, threadHasMessageFrom } from "./gmailx";

export type PlanRow = {
  plan_date: string; send_at: string; lane: Lane; step: number; email: string; name: string | null; business: string | null;
  subject: string; body_text: string; body_html: string; dedupe_key: string; reply_to_queue_id: string | null;
  prospect_id: string | null; qb_customer_id: string | null; meta: any; variant_id?: string | null; approval?: string;
};
type Cand = Omit<PlanRow, "plan_date" | "send_at" | "body_text" | "body_html"> & { text: string };
type Pre = { email: string; quiet: number; used?: boolean; repliedOkBefore?: number; build: () => Promise<Cand | null> };

export type PlanResult = {
  date: string; skipped?: string; rows: PlanRow[]; counts: Record<string, number>; pools: Record<string, number>; notes: string[];
};

/** Accounts this size are Darrin's personal relationships — never automated. */
const HOUSE_ACCOUNT = 10000;
const lower = (s?: string | null) => (s || "").trim().toLowerCase();
const domainOf = (e: string) => e.split("@")[1] || "";
/** A real practice name, not a domain or a page title ("X | Walk-In Care Near You"). */
const cleanBusiness = (b?: string | null) => {
  const s = (b || "").replace(/\s+/g, " ").trim();
  return !s || s.length > 45 || /\.(com|net|org|biz|us)\b|[|–—]|\s-\s|near you|walk-in|\bbest\b|\btop \d/i.test(s) ? null : s;
};
/** Website SEO titles scraped as the business name ("Family Chiropractor in Naples, FL", "Chiropractor DeForest WI"). */
const SEO_TITLE = (s: string) =>
  /\bin [A-Z][A-Za-z .'-]+,? ?[A-Z]{2}$/.test(s) ||
  /^[A-Z][A-Za-z .'-]+, ?[A-Z]{2} (chiropractors?|chiropractic)( clinic| office| center)?$/i.test(s) || // "Reno, NV Chiropractor" (12/10)
  /^((sports|family|trusted|pediatric|best) )?chiropractors?( clinic)?( (in|near))?( [A-Z][A-Za-z.'-]+)*(,? [A-Z]{2})?$/i.test(s) ||
  // 12/10b: "Provo Chiropractor", "Fort Collins Chiropractor" (city, no state; possessives like "Houston's Sports Chiropractor" stay)
  /^[A-Z][a-z]+( [A-Z][a-z]+)? [Cc]hiropractors?$/.test(s) ||
  // "Upper Cervical Chiropractor Scottsdale AZ"
  /\b[Cc]hiropractors? [A-Z][A-Za-z .'-]+,? [A-Z]{2}$/.test(s) ||
  // "Mobile Chiropractor In Utah", "Sports Massage in Temecula": service + in/near + place
  /\b(chiropractic|chiropractors?|massage|adjustments?|sports medicine|primary care)( care)? (in|near) (?!(motion|balance|action|harmony|touch|line|hand|mind)\b)[A-Z][A-Za-z.'-]+( [A-Z][A-Za-z.'-]+)?$/i.test(s); // 12/17: "Chiropractic Care in St Louis"; "Chiropractic in Motion" stays
/** Names that read as cannabis in a subject line ("3 free tubes for THC?"), unsafe under the 12/11/2026 hemp rule. Use the generic fallback. */
const RISKY_NAME = /\b(thc|cbd|hemp|cannabis|marijuana|weed|kratom|420)\b/i;
/** 12/10c: names made only of generic words ("Chiropractic Care", "Family Chiropractic", "The Wellness Center") make a weak, spammy subject. Use the generic fallback. */
const GENERIC_WORDS = new Set(["the", "and", "&", "of", "a", "chiropractic", "chiropractics", "chiropractor", "chiropractors", "chiro", "care", "clinic", "clinics", "center", "centre", "centers", "office", "wellness", "health", "family", "sports", "sport", "spine", "spinal", "back", "neck", "pain", "relief", "injury", "rehab", "rehabilitation", "physical", "therapy", "massage", "medical", "medicine", "integrative", "holistic", "natural", "group", "associates", "practice", "studio", "institute"]);
// also all-lowercase one-word handles scraped from an email or social profile ("drrofagha")
const GENERIC_NAME = (s: string) => { if (/^[a-z0-9_.]{4,}$/.test(s)) return true; const w = s.toLowerCase().replace(/[.,]/g, " ").split(/\s+/).filter(Boolean); return w.length > 0 && w.every((x) => GENERIC_WORDS.has(x)); };
/** "RAINCROSS CHIROPRACTIC & WELLNESS" -> "Raincross Chiropractic & Wellness" (short all-caps like "ABC" stay). */
const deCaps = (s: string | null) =>
  s && s.length > 6 && s === s.toUpperCase() && /[A-Z]{4}/.test(s) ? s.toLowerCase().replace(/(^|[\s(/-])([a-z])/g, (_m, a, b) => a + b.toUpperCase()) : s;
/** Franchise head offices — a cold letter to corporate reaches no one who stocks a front desk. */
const FRANCHISE = /@(thejoint\.com|100percentchiropractic\.com|atipt\.com|hsschiropractic\.com|chirofusion\.com)$/i;

export async function planDay(opts: { date?: string; dryRun?: boolean } = {}): Promise<PlanResult> {
  const sb = db();
  const s = await loadSettings(sb);
  const date = opts.date || ptParts().date;
  const dry = !!opts.dryRun;
  const empty = (skipped: string): PlanResult => ({ date, skipped, rows: [], counts: {}, pools: {}, notes: [] });
  if (!dry) {
    if (!s.enabled) return empty("disabled");
    if (s.start_date && date < s.start_date) return empty(`starts ${s.start_date}`);
    if (s.paused_on === date) return empty("paused today");
    if (isWeekendDate(date)) return empty("weekend");
    if (s.last_plan_date && s.last_plan_date >= date) return empty("already planned");
  }

  const notes: string[] = [];
  const t0 = Date.now();
  const mark = (label: string) => notes.push(`${label} @${((Date.now() - t0) / 1000).toFixed(1)}s`);
  let caps: Record<Lane, number> = { ...DEFAULT_CAPS, ...(s.lane_caps || {}) } as Record<Lane, number>;
  const cap = s.daily_cap;
  const ref = ptToUtc(date, 12 * 60).getTime();
  const age = (iso: string) => Math.floor((ref - Date.parse(iso.length === 10 ? iso + "T12:00:00Z" : iso)) / DAY_MS);

  // Expire what didn't go out on its own day — relative to TODAY, not the plan
  // date: tomorrow's batch is planned at 4pm while today's may still be sending.
  if (!dry) await sb.from("growth_queue").update({ status: "skipped", skip_reason: "not sent on its day" }).eq("status", "planned").lt("plan_date", ptParts().date);

  const [sup, events, queue, portal, prospects, samples, products] = await Promise.all([
    fetchAll<any>(() => sb.from("growth_suppression").select("email").order("email")),
    fetchAll<any>(() => sb.from("growth_events").select("email, kind, at").gte("at", new Date(ref - 60 * DAY_MS).toISOString()).order("id")),
    fetchAll<any>(() => sb.from("growth_queue").select("id, email, lane, step, status, dedupe_key, sent_at, subject, gmail_thread_id, message_id_header, meta, name, business, qb_customer_id").in("status", ["planned", "sending", "sent", "rejected"]).order("id")),
    fetchAll<any>(() => sb.from("customers").select("email").order("id")),
    fetchAll<any>(() => sb.from("outreach_prospects").select("id, name, business, email, type, source, status, touch_count, last_contacted_at, created_at").in("type", ["chiropractor", "club"]).order("id")),
    fetchAll<any>(() => sb.from("sample_requests").select("*").order("id")),
    fetchAll<any>(() => sb.from("products").select("name, qb_sku").order("id")),
  ]);
  const skuNames: Record<string, string> = {};
  for (const p of products) if (p.qb_sku) skuNames[String(p.qb_sku).toLowerCase()] = p.name;

  // ── learned from swipes: lane volume + Darrin's own wording ──
  const stats = await laneStats(sb);
  caps = adaptCaps(caps, stats);
  const overflow = [...OVERFLOW_ORDER].sort((a, b) => multiplier(stats[b]) - multiplier(stats[a]));

  // ── cold letters: warmup budget (5 → 25/day) split between chiro and club, A/B variants ──
  let coldCap = coldBudget(s, date);
  // Bounce guard: new cold letters stop while the 7-day bounce rate is over 4%
  // (at least 4 bounces, so one dead inbox can't trip it). Bumps and warm lanes still go.
  {
    const wk = events.filter((e) => Date.parse(e.at) >= ref - 7 * DAY_MS);
    const b = wk.filter((e) => e.kind === "bounce").length, c = wk.filter((e) => e.kind === "contacted").length;
    if (b >= 4 && b / Math.max(1, c) > 0.04) { coldCap = 0; notes.push(`bounce guard: ${b}/${c} bounced in 7 days, no new cold letters`); }
  }
  caps.club = Math.min(caps.club, Math.max(1, Math.round(coldCap * 0.2)));
  caps.chiro = coldCap - caps.club;
  if (coldCap === 0) caps.club = caps.chiro = 0;
  if (!dry) { try { notes.push(...(await retireLosers(sb))); } catch (e: any) { notes.push("retire: " + e.message); } }
  const pickVariant = makePicker(await variantStats(sb));
  // The sample follow-up always sends on its own (Darrin 12/9/26: "all of this needs to be
  // automated and not forgotten"). Left to the swipe deck it sat pending and was skipped.
  const autoLanes = new Set<string>([...(s.auto_lanes || ["chiro", "club", "cold_bump"]), "sample_followup"]);
  const { data: tpls } = await sb.from("growth_templates").select("lane, subject, body");
  const overrides: Record<string, { subject: string; body: string }> = {};
  for (const t of tpls || []) overrides[t.lane] = t;
  /** His template if he's rewritten this lane (and it can be filled for this person), else the built-in. */
  const finalize = (lane: Lane, m: { subject: string; text: string }, vars: Vars) => {
    const o = overrides[lane];
    const r = o ? renderTemplate(o, vars) : null;
    if (!r) return m;
    return { subject: lane.endsWith("bump") ? m.subject : r.subject, text: r.text };
  };

  const suppressed = new Set(sup.map((r) => lower(r.email)));
  const spoke = new Set(events.filter((e) => ["reply", "unsubscribe", "bounce"].includes(e.kind)).map((e) => lower(e.email)));
  const lastContact = new Map<string, number>();
  const touch = (e: string, at: string) => { const t = Date.parse(at); const k = lower(e); if (!(lastContact.get(k)! >= t)) lastContact.set(k, t); };
  for (const e of events) if (e.kind === "contacted") touch(e.email, e.at);
  for (const q of queue) if (q.status === "sent" && q.sent_at) touch(q.email, q.sent_at);
  const usedKeys = new Set(queue.map((q) => q.dedupe_key));
  // Anyone already waiting in a deck (today's or tomorrow's) is not planned twice.
  const taken = new Set<string>(queue.filter((q) => q.status === "planned" || q.status === "sending").map((q) => lower(q.email)));
  const quietDays = (e: string) => (lastContact.has(e) ? (ref - lastContact.get(e)!) / DAY_MS : Infinity);
  // "spoke" keeps the engine from mailing someone who is mid-conversation with Darrin. The sample
  // follow-up is the one lane where a reply is the reason they are on the list (they wrote in to
  // ASK for samples), so it only steps aside for a reply that came after the samples shipped.
  // Until 12/9/26 this rule silently blocked every sample follow-up.
  const hardStop = new Set(events.filter((e) => ["unsubscribe", "bounce"].includes(e.kind)).map((e) => lower(e.email)));
  const lastReply = new Map<string, number>();
  for (const e of events) if (e.kind === "reply") { const k = lower(e.email), t = Date.parse(e.at); if (!(lastReply.get(k)! >= t)) lastReply.set(k, t); }
  const blocked = (e: string, quiet: number, repliedOkBefore?: number) =>
    !e || isInternal(e) || suppressed.has(e) || taken.has(e) || quietDays(e) < quiet ||
    (repliedOkBefore === undefined ? spoke.has(e) : hardStop.has(e) || (lastReply.get(e) || 0) > repliedOkBefore);

  mark("db loaded");
  let contacts: Contact[] = [];
  try { contacts = await loadQbContacts(); } catch (e: any) { notes.push("QuickBooks unavailable, customer lanes skipped: " + e.message); }
  mark(`quickbooks loaded (${contacts.length} contacts)`);
  const byEmail = new Map(contacts.map((c) => [c.email, c]));
  const portalEmails = new Set(portal.map((c) => lower(c.email)).filter(Boolean));
  const customerEmails = new Set<string>([...Array.from(portalEmails), ...contacts.filter((c) => c.orders > 0).map((c) => c.email)]);
  const customerDomains = new Set(Array.from(customerEmails).map(domainOf).filter((d) => d && !FREE_MAIL.has(d)));
  const isCustomer = (e: string) => customerEmails.has(e) || customerDomains.has(domainOf(e));

  let token: string | null = null;
  const gmail = async () => (token ??= await getGmailAccess());

  const lanes: Record<Lane, Pre[]> = { sample_followup: [], restock: [], winback_bump: [], cold_bump: [], winback: [], chiro: [], club: [], case_deal: [] };
  const base = { reply_to_queue_id: null, prospect_id: null, qb_customer_id: null, meta: {} };

  // ── sample follow-up: a sample went out 8–60 days ago, no order since ──
  for (const r of samples) {
    // Count from the day the samples ARRIVED: the delivery date when we know it, else the
    // estimate set when the tracking email went out, else 5 days after it shipped. A request
    // that has not shipped yet never gets a follow-up (Darrin 12/9/26: two weeks after receipt).
    const e = lower(r.email);
    if (!e || r.ordered_at || r.status !== "shipped") continue;
    const shippedAt = r.shipped_at || r.created_at;
    if (!shippedAt) continue;
    const when = r.delivered_at || r.est_delivery || new Date(Date.parse(shippedAt) + 5 * 86400000).toISOString();
    const a = age(when);
    const c = byEmail.get(e);
    if (c?.lastDate && c.lastDate >= String(when).slice(0, 10)) continue; // ordered since: done
    // A newer request for the same person (a resend) replaces this one's follow-ups.
    if (samples.some((o: any) => o.id !== r.id && lower(o.email) === e && Date.parse(o.created_at) > Date.parse(r.created_at))) continue;
    // Every two weeks after arrival, three at most (Darrin 12/12/26): step 1 at 2 weeks, step 2 at
    // 4, step 3 at 6. Keys are per request, so a resend gets its own run (Dr. Rae, 12/12/26).
    // Requests logged before 12/12/26 keep their old per-email key for step 1 so nobody hears it twice.
    const legacy = Date.parse(r.created_at || shippedAt) < Date.parse("2026-12-12T00:00:00Z");
    const keyFor = (n: number) => (n === 1 && legacy ? `sample:${e}` : `sample:${r.id}:${n}`);
    let step = 0;
    if (!usedKeys.has(keyFor(1))) { if (a >= 14 && a <= 100) step = 1; } // 100: the autumn 2026 backlog's one follow-up
    // Steps 2 and 3 count from the previous follow-up, not from delivery, so the autumn backlog
    // (whose first follow-up went out 50-110 days after delivery) still gets its every-two-weeks run.
    else if (!usedKeys.has(keyFor(2))) step = 2;
    else if (!usedKeys.has(keyFor(3))) step = 3;
    if (!step) continue;
    const prev = step > 1 ? queue.find((q) => q.dedupe_key === keyFor(step - 1)) : null;
    if (step > 1 && (prev?.status !== "sent" || !prev.sent_at || ref - Date.parse(prev.sent_at) < 14 * DAY_MS)) continue;
    const key = keyFor(step);
    if (step > 1) {
      lanes.sample_followup.push({ email: e, quiet: 12, repliedOkBefore: Date.parse(shippedAt) + DAY_MS, build: async () => {
        const g = prev!.meta?.greeting || "Hello,";
        const m = step === 2 ? T.sampleFollowup2(g) : T.sampleFollowup3(g);
        const subject = /^re:/i.test(prev!.subject || "") ? prev!.subject : `Re: ${prev!.subject || "Following up on your Active 10 samples"}`;
        return { ...base, lane: "sample_followup", step, email: e, name: r.name, business: r.business, subject, text: m.text, dedupe_key: key, prospect_id: r.prospect_id || null,
          meta: { greeting: g, sampleAt: when, threadId: prev!.gmail_thread_id || null, inReplyTo: prev!.message_id_header || null } };
      } });
      continue;
    }
    lanes.sample_followup.push({ email: e, quiet: 5, repliedOkBefore: Date.parse(shippedAt) + DAY_MS, build: async () => {
      // 12/10b: a sample request with no person ("Function First" as both name and business) read as
      // a first name ("Hi Function,"), and SEO titles got "Hi Chiropractic in Virginia Beach, VA team,".
      const person = r.name && lower(r.name) !== lower(r.business) ? r.name : null;
      const biz = deCaps(cleanBusiness(r.business));
      const g = person ? greetingFor(person, null, null, r.business) : biz && !SEO_TITLE(biz) && !RISKY_NAME.test(biz) && !GENERIC_NAME(biz) ? greetingFor(null, null, null, biz) : "Hello,";
      const vars: Vars = { greeting: g, business: r.business };
      const m = finalize("sample_followup", T.sampleFollowup(g), vars);
      return { ...base, lane: "sample_followup", step: 1, email: e, name: r.name, business: r.business, subject: m.subject, text: m.text, dedupe_key: key, prospect_id: r.prospect_id || null, meta: { greeting: g, sampleAt: when, vars } };
    } });
  }

  // ── restock: past their own reorder cadence, not yet lapsed ──
  for (const c of contacts.filter((c) => c.lastDate && c.orders >= 2 && c.gapDays && c.spent < HOUSE_ACCOUNT && looksWholesale(c)).sort((a, b) => b.spent - a.spent)) {
    const d = age(c.lastDate!);
    const due = Math.max(45, Math.round(c.gapDays! * 1.15));
    if (d < due || d >= 150) continue;
    const key = `restock:${c.email}:${c.lastDate}`;
    if (usedKeys.has(key)) continue;
    lanes.restock.push({ email: c.email, quiet: 21, build: async () => {
      const g = greetingFor(c.display, c.given, c.family, c.company);
      const lastOrder = await lastOrderSummary(c.qbId, skuNames);
      const vars: Vars = { greeting: g, business: c.company, last_date: monthDay(c.lastDate!), weeks: `about ${Math.round(d / 7)} weeks`, gap: `every ${c.gapDays} days`, last_order: lastOrder };
      const m = finalize("restock", T.restock(g, { lastDate: c.lastDate!, days: d, gapDays: c.gapDays!, lastOrder, portal: portalEmails.has(c.email) }), vars);
      return { ...base, lane: "restock", step: 1, email: c.email, name: c.display, business: c.company, subject: m.subject, text: m.text, dedupe_key: key, qb_customer_id: c.qbId, meta: { greeting: g, lastDate: c.lastDate, days: d, gap: c.gapDays, spent: c.spent, vars } };
    } });
  }

  // ── second email: never a reminder (Darrin 10/10/26: no reply = not interested; 110 bumps → 0 orders).
  // A fresh first-style note in a NEW thread, 10–30 days later, with a bigger offer (T.secondOffer).
  // Skips anyone who replied to the first email or already got the case deal.
  const gotCase = new Set(queue.filter((q) => q.lane === "case_deal" && q.status !== "skipped" && q.status !== "cancelled").map((q) => lower(q.email)));
  for (const q of queue.filter((q) => q.lane === "winback" && q.step === 1 && q.status === "sent" && q.sent_at)) {
    const a = age(q.sent_at);
    if (a < 10 || a > 30 || gotCase.has(lower(q.email))) continue;
    const key = String(q.dedupe_key).replace(/:1$/, ":2");
    const c = byEmail.get(lower(q.email));
    if (usedKeys.has(key) || (c?.lastDate && q.meta?.lastDate && c.lastDate > q.meta.lastDate)) continue;
    lanes.winback_bump.push({ email: lower(q.email), quiet: 9, build: async () => {
      const t = await gmail();
      if (!t || !q.gmail_thread_id || (await threadHasMessageFrom(t, q.gmail_thread_id, q.email))) return null;
      const m = T.secondOffer("customer", q.meta?.greeting || "Hi,");
      return { ...base, lane: "winback_bump", step: 2, email: lower(q.email), name: q.name, business: q.business, subject: m.subject, text: m.text, dedupe_key: key, qb_customer_id: q.qb_customer_id, meta: { newThread: true, lastDate: q.meta?.lastDate, greeting: q.meta?.greeting } };
    } });
  }

  for (const p of prospects.filter((p) => p.status === "emailed" && p.touch_count === 1 && p.last_contacted_at).sort((a, b) => a.last_contacted_at.localeCompare(b.last_contacted_at))) {
    const e = lower(p.email), a = age(p.last_contacted_at);
    if (a < 10 || a > 30 || gotCase.has(e)) continue;
    const key = `cold:${e}:2`;
    if (usedKeys.has(key)) continue;
    const firstViaResend = queue.find((q) => lower(q.email) === e && (q.lane === "chiro" || q.lane === "club") && q.status === "sent" && q.meta?.via === "resend");
    const kind = p.type === "club" ? "club" : "chiro";
    lanes.cold_bump.push({ email: e, quiet: 9, build: async () => {
      let g = firstViaResend?.meta?.greeting as string | undefined;
      if (!firstViaResend) {
        const t = await gmail();
        if (!t) return null;
        const orig = await latestSentTo(t, e, 45);
        if (!orig || (await threadHasMessageFrom(t, orig.threadId, e))) return null;
        const sm = orig.snippet.match(/^(.{2,60}?,)\s(.{0,40})/);
        // "Hi Reno, NV Chiropractor team," would cut to "Hi Reno,": skip any greeting whose next word is a state code or "team".
        g = sm && !/^([A-Z]{2}\b|[^,]*\bteam,)/.test(sm[2]) ? sm[1] : undefined;
      }
      // 12/10b: the snippet regex had a bare "s" for \s, so every Gmail-sent bump fell through to here,
      // and a "Dr. Smith" name became "Hi Dr.,". Keep the surname; anything unclear gets "Hello,".
      if (!g && p.name) {
        const nm = String(p.name).trim();
        const dr = nm.match(/^Dr\.?\s+(?:[A-Za-z'-]+\s+)?([A-Za-z'-]{2,25})$/);
        const first = nm.split(/\s+/)[0];
        g = dr ? `Dr. ${dr[1]},` : /^Dr\.?$/i.test(first) || !/^[A-Za-z'-]{2,}$/.test(first) ? undefined : `Hi ${first},`;
      }
      g ||= "Hello,";
      const m = T.secondOffer(kind, g);
      return { ...base, lane: "cold_bump", step: 2, email: e, name: cleanBusiness(p.business) || shortGreeting(g), business: p.business, subject: m.subject, text: m.text, dedupe_key: key, prospect_id: p.id, meta: { newThread: true, greeting: g, ...(firstViaResend ? { via: "resend" } : {}) } };
    } });
  }

  // ── win-back: lapsed 4 months to 6 years, most recently lapsed first ──
  const lapsed = contacts
    .filter((c) => c.lastDate && c.spent > 0 && c.spent < HOUSE_ACCOUNT && looksWholesale(c))
    .map((c) => ({ c, d: age(c.lastDate!) }))
    .filter(({ c, d }) => d >= (c.orders >= 2 ? 150 : 120) && d <= 6 * 365)
    .sort((a, b) => Math.floor(a.d / 365) - Math.floor(b.d / 365) || b.c.spent - a.c.spent);
  for (const { c, d } of lapsed) {
    const key = `winback:${c.email}:${c.lastDate}:1`;
    if (usedKeys.has(key)) continue;
    lanes.winback.push({ email: c.email, quiet: 21, build: async () => {
      const g = greetingFor(c.display, c.given, c.family, c.company);
      const vars: Vars = { greeting: g, business: c.company, last_month_year: monthYear(c.lastDate!) };
      const m = finalize("winback", T.winback(g, { lastDate: c.lastDate!, portal: portalEmails.has(c.email) }), vars);
      return { ...base, lane: "winback", step: 1, email: c.email, name: c.display, business: c.company, subject: m.subject, text: m.text, dedupe_key: key, qb_customer_id: c.qbId, meta: { greeting: g, lastDate: c.lastDate, days: d, spent: c.spent, orders: c.orders, vars } };
    } });
  }

  // ── cold first touch: chiropractors (work domains first), then DCA clubs ──
  // Small mail hosts bounce about 3x as often, so they go last (mailhost.ts).
  const smallHost = coldCap > 0 ? await smallHostDomains(prospects.filter((p) => p.status === "prospected" && p.email).map((p) => p.email)) : new Set<string>();
  const risk = (p: any) => (smallHost.has(domainOf(lower(p.email))) ? 1 : 0);
  mark("mail hosts");
  const workFirst = (a: any, b: any) =>
    risk(a) - risk(b) || (FREE_MAIL.has(domainOf(lower(a.email))) ? 1 : 0) - (FREE_MAIL.has(domainOf(lower(b.email))) ? 1 : 0) || String(a.created_at).localeCompare(String(b.created_at));
  for (const p of prospects.filter((p) => p.type === "chiropractor" && p.status === "prospected" && p.email).sort(workFirst)) {
    const e = lower(p.email), raw = deCaps(cleanBusiness(p.business)), seo = !!raw && (SEO_TITLE(raw) || RISKY_NAME.test(raw) || GENERIC_NAME(raw)), business = seo ? "your practice" : raw;
    const key = `chiro:${e}:1`;
    if (!business || isCustomer(e) || FRANCHISE.test(e) || usedKeys.has(key)) continue;
    lanes.chiro.push({ email: e, quiet: 60, build: async () => {
      const g = p.name && /^Dr\.?\s+[A-Za-z' -]{2,25}$/.test(p.name) ? `${String(p.name).replace(/^Dr\.?\s+/, "Dr. ")},` : seo ? "Hello," : `Hi ${business} team,`;
      const vars: Vars = { greeting: g, business };
      const v = pickVariant("chiro");
      const m = (v && renderVariant(v, vars)) || finalize("chiro", T.chiroFirst(g, business), vars);
      return { ...base, lane: "chiro", step: 1, email: e, name: p.name, business, subject: m.subject, text: m.text, dedupe_key: key, prospect_id: p.id, variant_id: v?.id || null, meta: { greeting: g, vars, variant: v?.name || null, via: s.cold_from ? "resend" : "gmail" } };
    } });
  }
  for (const p of prospects.filter((p) => p.type === "club" && p.status === "prospected" && p.email).sort(workFirst)) {
    const e = lower(p.email);
    const key = `club:${e}:1`;
    if (isCustomer(e) || usedKeys.has(key) || /sleepy hollow/i.test(p.business || "")) continue;
    lanes.club.push({ email: e, quiet: 60, build: async () => {
      const first = p.name ? String(p.name).split(" ")[0] : null;
      const vars: Vars = { first_name: first, business: p.business, greeting: first ? `Hi ${first},` : "Hello," };
      const v = pickVariant("club");
      const m = (v && renderVariant(v, vars)) || finalize("club", T.clubFirst(p.name, p.business), vars);
      return { ...base, lane: "club", step: 1, email: e, name: p.name, business: p.business, subject: m.subject, text: m.text, dedupe_key: key, prospect_id: p.id, variant_id: v?.id || null, meta: { greeting: first ? `Hi ${first},` : null, vars, variant: v?.name || null, via: s.cold_from ? "resend" : "gmail" } };
    } });
  }

  // ── fill: each lane up to its cap in priority order, then overflow ──
  const chosen: Cand[] = [];
  const counts: Record<string, number> = {};
  const isCold = (l: Lane) => COLD_FIRST.includes(l);
  const used = (cold: boolean) => chosen.filter((c) => isCold(c.lane) === cold).length;
  const take = async (lane: Lane, limit: number) => {
    for (const pre of lanes[lane]) {
      if (used(isCold(lane)) >= (isCold(lane) ? coldCap : cap) || (counts[lane] || 0) >= limit) return;
      if (pre.used || blocked(pre.email, pre.quiet, pre.repliedOkBefore)) continue;
      pre.used = true;
      let c: Cand | null = null;
      try { c = await pre.build(); } catch (e: any) { notes.push(`${lane} ${pre.email}: ${String(e.message).slice(0, 120)}`); }
      if (!c) continue;
      taken.add(pre.email);
      chosen.push(c);
      counts[lane] = (counts[lane] || 0) + 1;
    }
  };
  for (const l of LANE_ORDER) { await take(l, caps[l]); mark(`lane ${l}`); }
  for (const l of overflow) if (used(false) < cap) await take(l, cap);
  // A short club list (or chiro list) hands its unused cold slots to the other.
  for (const l of COLD_FIRST) if (used(true) < coldCap) await take(l, coldCap);
  mark("filled");

  const pools: Record<string, number> = {};
  for (const l of LANE_ORDER) pools[l] = lanes[l].filter((p) => !p.used && !blocked(p.email, p.quiet, p.repliedOkBefore)).length;

  // ── schedule: interleave lanes, spread across the send window ──
  const buckets = LANE_ORDER.map((l) => chosen.filter((c) => c.lane === l));
  const ordered: Cand[] = [];
  while (ordered.length < chosen.length) for (const b of buckets) if (b.length) ordered.push(b.shift()!);
  const span = s.window_end - s.window_start;
  const step = span / Math.max(1, ordered.length);
  const rows: PlanRow[] = ordered.map((c, i) => {
    const minute = Math.round(s.window_start + i * step + Math.random() * step * 0.6);
    const body_text = withFooter(c.text, s.footer_address);
    const { text: _t, ...rest } = c;
    // Cold lanes send on their own; customer lanes wait for a right swipe.
    const approval = autoLanes.has(c.lane) ? "approved" : "pending";
    return { ...rest, plan_date: date, send_at: ptToUtc(date, minute).toISOString(), body_text, body_html: toHtml(body_text), approval };
  });

  if (!dry) {
    if (rows.length) {
      const { error } = await sb.from("growth_queue").insert(rows);
      if (error) for (const r of rows) { const { error: e1 } = await sb.from("growth_queue").insert(r); if (e1) notes.push(`queue ${r.email}: ${e1.message}`); }
    }
    const coldStart = !s.cold_start_date && rows.some((r) => COLD_FIRST.includes(r.lane)) ? { cold_start_date: date } : {};
    await sb.from("growth_settings").update({ last_plan_date: date, updated_at: new Date().toISOString(), ...coldStart }).eq("id", "default");
  }
  return { date, rows, counts, pools, notes };
}
