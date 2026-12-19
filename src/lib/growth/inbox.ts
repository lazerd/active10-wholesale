import { SupabaseClient } from "@supabase/supabase-js";
import { Settings } from "./config";
import { listIds, getMeta, getText, addrOf, threadAddresses, sendMail } from "./gmailx";
import { toHtml } from "./config";
import { sampleConfirm } from "./templates";
import { makeSampleLabel, oneLine } from "./sampleLabel";

/**
 * Reads the activeformulations@ inbox since the last tick and turns it into
 * events. The rule the whole engine hangs on: the moment a person writes to us
 * — anything at all — every planned email to them is cancelled and they are
 * left out of automated mail for 60 days. Darrin is in a conversation with
 * them now; a robot must not talk over him.
 */
const OURS = /activeformulation|junemunroe|darrinjco|@getactive10\.com|@active10\.net/i;
const AUTOMATED = /mailer-daemon|postmaster|no-?reply|donotreply|notifications?@|notify@|bounces?@|@shopify|@google\.com|@quickbooks|@intuit|@vercel|@github|@stripe|@squareup|@paypal|@amazon|@ups\.com|@fedex|@usps|@explee|@kurvpay|@resend/i;
const UNSUB = /\b(unsubscribe|remove me|take me off|no thanks|no thank you|not interested|stop (emailing|sending|contacting)|do not (email|contact)|please stop|rather not (hear|receive|get)|off (of )?(this|your|the) (e-?mail |mailing )?list|don.?t (email|contact|send))\b/i;
// A reply that opens with a plain "No, but thank you" (Titan Medical, 10/13/26).
const UNSUB_NO = /^\s*no\b[,.!]?\s*(but\s*)?thanks?( you)?\b/i;
// "No longer a customer" replies (10/8/26: Dr. Popa "I no longer sell anything in my office",
// Dr. Grant "Stop", a country that bans the product) only got the 60-day pause. These stop for good.
const DONE = /^\s*stop\b|\bno longer (sell|carry|stock|need|want|order|use|practic|offer)|\b(retired|retiring|closed (my|our|the) (practice|office|clinic|business)|out of business|passed away|bans? (all )?products?)\b/i;
const BOUNCE_SUBJ = /delivery status notification|undeliverable|undelivered mail|mail delivery (failed|subsystem)|returned mail|delivery (has )?failed|failure notice|address not found/i;
const SAMPLE_THREAD = /samples? for|free sample|free tubes?|fellow dca|pro shop|did the samples/i;
// A reply to one of our sample offers that says yes: a street address (ZIP) or a plain "send them".
const SAMPLE_OFFER = /samples? for|free sample|free tubes?|pro shop/i;
// "Could you please send over your price list?" is a question, not a yes. On 11/30/26 that reply
// (TLC Chiropractic) got the "samples are on the road" note with no address on file. A reply that
// asks for prices or information only is left for Darrin, unless it also carries a ZIP code.
const SAMPLE_INFO_ONLY = /^(?![\s\S]*\b\d{5}(-\d{4})?\b)[\s\S]*\b(price ?list|pricing|prices|catalog|brochure|more info|information|details|how much|cost)\b/i;
const SAMPLE_YES = /\b\d{5}(-\d{4})?\b|\b(yes|sure|please send|send (me |us |them |some|samples)|would (love|like)|mail (it|them)|welcome to send|feel free to send|go ahead|happy to try|give (it|them) a try|(?<!not |not be |n't be |never |longer )interested in (trying|sampling|the (free )?(samples|tubes)))\b/i;

/** Only the words they typed — drop the quoted original (which contains our own "no thanks" footer). */
const ownWords = (snippet: string) => snippet.split(/\bOn [^\n]{0,90}wrote:|-----Original Message-----|From: /i)[0];

/**
 * Everything THEY wrote in a full message: the text above the quoted letter plus a signature sitting
 * below it. Some mail apps put the signature (often the only place with the address) under the quote,
 * so the pack slip went out without it (12/18/26, Pristine Naturopathic).
 */
export function replyBody(full: string): string {
  let t = full.split(/<!doctype|<html|<head|<div|<p\b|<br|<span|<table/i)[0];
  if (!t.trim()) {
    // HTML-only reply: drop the quoted block, then the tags.
    t = full.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, "").split(/<blockquote|<div[^>]*(gmail_quote|divRplyFwdMsg|appendonsend)/i)[0]
      .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&");
  }
  const top = t.split(/\n>|(?:^|\n)On [^\n]*\n?[^\n]*wrote:|-----Original Message-----|\n_{10,}|\n\*?From: /i)[0].trim();
  const lines = t.split(/\r?\n/);
  let last = -1;
  lines.forEach((l, i) => { if (/^\s*>/.test(l)) last = i; });
  const sig = last < 0 ? "" : lines.slice(last + 1).join("\n").trim().slice(0, 800);
  return sig && !top.includes(sig) ? `${top}\n\n${sig}` : top;
}

/** A ZIP, or a street line when they left the ZIP off ("5301 Providence Rd, Suite 80, Virginia Beach, VA"). */
export const hasAddr = (t: string) => /\b\d{5}(-\d{4})?\b|\b\d{1,5} [^\n]{2,40}\b(st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way|hwy|highway|pkwy|parkway|ct|court|pl|place|suite|ste)\b/i.test(t);

async function event(sb: SupabaseClient, email: string, kind: string, gmailId: string | null, meta: any = {}) {
  await sb.from("growth_events").insert({ email: email.toLowerCase(), kind, gmail_id: gmailId, meta }); // unique (gmail_id, kind) makes re-runs no-ops
}
async function suppress(sb: SupabaseClient, email: string, reason: string) {
  await sb.from("growth_suppression").upsert({ email: email.toLowerCase(), reason }, { onConflict: "email", ignoreDuplicates: true });
}
/** Move an unsubscribe email to Trash (needs gmail.modify; a 403 on an older token is ignored). Only call after suppress(). */
async function trashMsg(token: string, id: string) {
  await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}/trash`, { method: "POST", headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
}
async function cancelPlanned(sb: SupabaseClient, email: string, reason: string): Promise<number> {
  const { data } = await sb.from("growth_queue").update({ status: "cancelled", skip_reason: reason }).ilike("email", email).eq("status", "planned").select("id");
  return data?.length || 0;
}

const FREEMAIL = /@(gmail|yahoo|hotmail|outlook|aol|icloud|me|msn|live|comcast|att|sbcglobal|protonmail|proton)\./i;
/**
 * Offices often answer from a different address than the one we wrote to (info@ gets the letter,
 * the doctor replies from their own). Everything below keys on the sender, so the address we wrote
 * to stayed on the list: Dynamic Wellness said "No thanks" 11/29/26 and was planned again for 12/21.
 * Find the letter by its subject; if several people got that subject, only a same-domain match counts.
 */
export async function wroteToInstead(sb: SupabaseClient, from: string, subj: string): Promise<string | null> {
  if (!/^\s*(re|aw)\s*:/i.test(subj)) return null;
  const base = subj.replace(/^(\s*(re|aw|fwd?)\s*:\s*)+/i, "").trim();
  if (base.length < 8) return null;
  const { data: own } = await sb.from("growth_queue").select("id").eq("email", from.toLowerCase()).eq("status", "sent").limit(1);
  if (own?.length) return null;
  const since = new Date(Date.now() - 90 * 86400000).toISOString();
  const { data } = await sb.from("growth_queue").select("email").in("subject", [base, `Re: ${base}`]).eq("status", "sent").gte("sent_at", since).order("sent_at", { ascending: false }).limit(1000);
  const sent = Array.from(new Set((data || []).map((q: any) => String(q.email).toLowerCase())));
  if (sent.length === 1) return sent[0];
  const dom = from.toLowerCase().slice(from.lastIndexOf("@"));
  const same = FREEMAIL.test(from) ? [] : sent.filter((e) => e.endsWith(dom));
  return same.length === 1 ? same[0] : null;
}

export async function scanInbox(sb: SupabaseClient, token: string, s: Settings) {
  const startedAt = new Date().toISOString();
  const since = s.last_inbox_scan ? Math.floor(Date.parse(s.last_inbox_scan) / 1000) - 900 : Math.floor(Date.now() / 1000) - 2 * 86400;
  const res = { checked: 0, replies: 0, bounces: 0, unsubscribes: 0, samples: 0, sampleConfirms: 0, cancelled: 0 };

  // Includes Trash: Darrin deletes bounce notices by hand, often before this scan runs.
  // 500, oldest first: a blast can draw dozens of "unsubscribe" replies between ticks, and the
  // old cap of 60 (newest first) silently dropped the older ones. Already-seen ids are skipped
  // below, so a normal tick still only fetches what's new.
  const ids = (await listIds(token, `after:${since} -in:sent -in:chats -in:drafts`, 500, true)).reverse();
  const { data: done } = ids.length ? await sb.from("growth_events").select("gmail_id").in("gmail_id", ids) : { data: [] as any[] };
  const seen = new Set((done || []).map((d: any) => d.gmail_id));

  for (const id of ids) {
    if (seen.has(id)) continue;
    res.checked++;
    const m = await getMeta(token, id);
    const from = addrOf(m.h.from || "");
    const subj = m.h.subject || "";
    if (!from || OURS.test(from)) continue;

    // "Delivery delayed, will retry" is not a bounce. A real failure follows if it fails.
    if (/\(delay\)|delayed|will (retry|keep trying)/i.test(subj)) continue;

    // Bounces: suppress the address we tried, forever.
    if (/mailer-daemon|postmaster/i.test(from) || BOUNCE_SUBJ.test(subj)) {
      const text = await getText(token, id).catch(() => m.snippet);
      const cands = Array.from(new Set((text.match(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).map((x) => x.toLowerCase())))
        .filter((x) => !OURS.test(x) && !/mailer-daemon|postmaster|google|gmail-smtp|@mail\.gmail\.com$/i.test(x));
      for (const e of cands) {
        const [{ data: q }, { data: p }] = await Promise.all([
          sb.from("growth_queue").select("id").ilike("email", e).eq("status", "sent").limit(1),
          sb.from("outreach_prospects").select("id").ilike("email", e).limit(1),
        ]);
        // A notice naming a single address is that address bouncing, even if it came from a
        // send outside this queue (Shopify campaigns, a hand-sent email).
        if (!q?.length && !p?.length && cands.length !== 1) continue;
        await suppress(sb, e, "bounced");
        await sb.from("outreach_prospects").update({ status: "dead" }).ilike("email", e);
        await event(sb, e, "bounce", id, { subject: subj });
        res.bounces++;
        res.cancelled += await cancelPlanned(sb, e, "bounced");
      }
      continue;
    }
    // A mail app's one-click unsubscribe (Apple Mail, Gmail) answers our List-Unsubscribe
    // mailto with subject "unsubscribe" and an Auto-Submitted header, so it has to be
    // honored before the automated-mail skip below throws it away.
    if (/^\s*unsubscribe\s*$/i.test(subj) && !AUTOMATED.test(from)) {
      await suppress(sb, from, "unsubscribe button");
      await event(sb, from, "unsubscribe", id, { subject: subj, via: "list-unsubscribe" });
      res.unsubscribes++;
      await trashMsg(token, id);
      res.cancelled += await cancelPlanned(sb, from, "unsubscribed");
      continue;
    }

    // Newsletters, social notifications, receipts: bulk mail always carries one
    // of these headers; a person hitting Reply never does.
    if (AUTOMATED.test(from) || m.h["list-unsubscribe"] || /bulk|list|junk/i.test(m.h.precedence || "") || /auto-/i.test(m.h["auto-submitted"] || "")) continue;

    // A human wrote in.
    const words = ownWords(m.snippet);
    await event(sb, from, "reply", id, { subject: subj, snippet: words.slice(0, 240) });
    res.replies++;
    res.cancelled += await cancelPlanned(sb, from, "they wrote in");
    await sb.from("outreach_prospects").update({ status: "replied" }).ilike("email", from).in("status", ["prospected", "contacted", "emailed", "followed_up"]); // "contacted" = naturopath loader (12/17)
    // Same treatment for the address we actually wrote to, when they answered from another one.
    const alt = await wroteToInstead(sb, from, subj);
    if (alt) {
      await event(sb, alt, "reply", null, { subject: subj, snippet: words.slice(0, 240), answered_from: from });
      res.cancelled += await cancelPlanned(sb, alt, `they wrote in from ${from}`);
      await sb.from("outreach_prospects").update({ status: "replied" }).eq("email", alt).in("status", ["prospected", "contacted", "emailed", "followed_up"]);
    }
    if (UNSUB.test(words) || UNSUB_NO.test(words) || UNSUB.test(subj.replace(/^re:\s*/i, "")) || DONE.test(words)) {
      await suppress(sb, from, "asked to stop");
      await event(sb, from, "unsubscribe", id, { snippet: words.slice(0, 240) });
      if (alt) {
        await suppress(sb, alt, `asked to stop (from ${from})`);
        await event(sb, alt, "unsubscribe", null, { snippet: words.slice(0, 240), answered_from: from });
      }
      res.unsubscribes++;
      await trashMsg(token, id);
    } else if (SAMPLE_OFFER.test(subj) && !/did the samples/i.test(subj) && SAMPLE_YES.test(words) && !SAMPLE_INFO_ONLY.test(words)) {
      // They asked for samples. Confirm right away in the same thread (Darrin 10/22/26: "an email
      // that goes back to the chiropractors that request the free sample confirming we'll get one on
      // the road"). Once per person; Darrin still forwards the thread to orders to get it packed.
      const { data: had } = await sb.from("growth_events").select("id").eq("email", from).eq("kind", "sample_confirm").limit(1);
      if (!had?.length) {
        try {
          const text = sampleConfirm();
          await sendMail(token, { to: from, subject: /^re:/i.test(subj) ? subj : `Re: ${subj}`, text, html: toHtml(text), threadId: m.threadId, inReplyTo: m.h["message-id"] || null });
          await event(sb, from, "sample_confirm", id, { subject: subj });
          res.sampleConfirms++;
          // Open a sample request right away so packing, tracking and the follow-up all hang off
          // one row (Darrin 12/9/26). When the reply carries a ZIP, send the pack slip to the
          // orders inbox ourselves; without an address Darrin still handles it by hand.
          const { data: have } = await sb.from("sample_requests").select("id").ilike("email", from).limit(1);
          if (!have?.length) {
            const { data: p } = await sb.from("outreach_prospects").select("id, name, business, type").ilike("email", alt || from).limit(1).maybeSingle();
            const shipToken = crypto.randomUUID().replace(/-/g, "");
            const tubes = /3 free tubes/i.test(subj) ? 3 : 1;
            const fullText = await getText(token, id).catch(() => m.snippet);
            const body = replyBody(fullText);
            const hasAddress = hasAddr(body);
            const { data: newRow, error: insErr } = await sb.from("sample_requests").insert({
              name: p?.name || p?.business || from, business: p?.business || null, email: from, type: p?.type || "chiropractor",
              status: "requested", tubes, packets: tubes === 3 ? 0 : 6, notes: "auto-logged from their reply", prospect_id: p?.id || null,
              ship_token: shipToken, thread_id: m.threadId, thread_subject: subj, thread_msgid: m.h["message-id"] || null, request_text: words.slice(0, 600),
            }).select("id").single();
            if (!insErr && hasAddress) {
              const who = p?.business || p?.name || from;
              // The snippet is ~200 chars, so addresses in a signature got cut off (12/17/26, Market
              // Place Naturopathic: June got a slip with no address). Use the whole message, minus the
              // quoted original, so the signature block with the address comes along.
              // No link or extra step for June (Darrin 12/9/26): she ships as usual and the tracking is
              // picked up from the Stamps.com history, which then emails the customer.
              // June OK'd getting the label itself (Darrin 12/18/26): buy a 4x6 Stamps.com label for the
              // standard sample box (10x6x6, 1.25 lb, Ground Advantage) and attach it. If the address
              // can't be read or validated, the slip goes out as before and she makes the label by hand.
              const lab = newRow?.id ? await makeSampleLabel(sb, newRow.id, body) : { ok: false as const, why: "no request row" };
              const tubeWord = `${tubes} free sample tube${tubes === 1 ? "" : "s"}`;
              const slip = lab.ok
                ? `Please ship ${tubeWord} to ${who}. The 4x6 shipping label is attached (USPS Ground Advantage, 10x6x6 box, 1.25 lb).

Ship to:
${oneLine(lab.to)}

Tracking: ${lab.tracking}

Their reply:
${body.slice(0, 2500)}

Email: ${from}`
                : `Please ship ${tubeWord} to ${who}.

${lab.why === "Stamps.com is not connected yet" ? "" : `(No label attached: ${lab.why}. Please make it in Stamps.com as usual.)\n\n`}Their reply (address is in it):
${body.slice(0, 2500)}

Email: ${from}`;
              try {
                await sendMail(token, {
                  to: "activeformulationorders@gmail.com",
                  subject: lab.ok ? `SAMPLE: label attached, ship ${tubes} tube${tubes === 1 ? "" : "s"} to ${who}` : `SAMPLE: ship ${tubes} tube${tubes === 1 ? "" : "s"} to ${who}`,
                  text: slip, html: toHtml(slip),
                  attachments: lab.ok ? [{ filename: `label-${who.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 40)}-${lab.tracking}.pdf`, mime: "application/pdf", data: lab.pdf }] : undefined,
                });
                await event(sb, from, "sample_pack_slip", id, { tubes, label: lab.ok ? { tracking: lab.tracking, cost: lab.cost, balance: lab.balance } : { failed: lab.why } });
              } catch (e: any) {
                await event(sb, from, "sample_pack_slip_failed", id, { error: String(e?.message || e).slice(0, 200) });
              }
            }
          }
        } catch (e: any) {
          await event(sb, from, "sample_confirm_failed", id, { error: String(e?.message || e).slice(0, 200) });
        }
      }
    }
  }

  // Samples: Darrin forwards a sample request to the orders inbox (that is how
  // it gets packed). Log it so the "did the samples make it?" follow-up fires.
  const fwd = await listIds(token, `after:${since} in:sent to:activeformulationorders@gmail.com`, 20);
  for (const id of fwd) {
    const m = await getMeta(token, id);
    if (!/^fwd?:/i.test(m.h.subject || "") || !SAMPLE_THREAD.test(m.h.subject || "")) continue;
    const people = (await threadAddresses(token, m.threadId)).filter((a) => !OURS.test(a) && !AUTOMATED.test(a));
    for (const e of people) {
      const { data: have } = await sb.from("sample_requests").select("id").ilike("email", e).limit(1);
      if (have?.length) continue;
      const { data: p } = await sb.from("outreach_prospects").select("id, name, business, type").ilike("email", e).limit(1).maybeSingle();
      const { error } = await sb.from("sample_requests").insert({
        name: p?.name || p?.business || e, business: p?.business || null, email: e, type: p?.type || "chiropractor",
        status: "shipped", shipped_at: m.at, notes: "auto-logged: sample request forwarded to orders", prospect_id: p?.id || null,
      });
      if (!error) { await event(sb, e, "sample_shipped", id); res.samples++; }
    }
  }

  // Nothing gets forgotten: a sample that was requested but not marked shipped after 2 days
  // earns a nudge to the orders inbox, at most once every 2 days, for up to 2 weeks.
  try {
    const { data: waiting } = await sb.from("sample_requests").select("id, business, name, email, tubes, ship_token, request_text, created_at, label_tracking").eq("status", "requested").not("ship_token", "is", null);
    for (const w of waiting || []) {
      const ageDays = (Date.now() - Date.parse(w.created_at)) / 86400000;
      if (ageDays < 3 || ageDays > 14 || !w.email) continue;
      const { data: last } = await sb.from("growth_events").select("at").eq("email", String(w.email).toLowerCase()).eq("kind", "sample_ship_nudge").order("at", { ascending: false }).limit(1);
      if (last?.length && Date.now() - Date.parse(last[0].at) < 4 * 86400000) continue;
      const who = w.business || w.name || w.email;
      const note = `${who} asked for free samples ${Math.floor(ageDays)} days ago and ${w.label_tracking ? `the label we sent (tracking ${w.label_tracking}) hasn't been scanned by USPS yet` : "no shipping label shows for them yet"}.

Their reply:
${w.request_text || "(see the original email)"}`;
      await sendMail(token, { to: "activeformulationorders@gmail.com", subject: `Still to ship: ${w.tubes ?? 3} sample tubes for ${who}`, text: note, html: toHtml(note) });
      await event(sb, String(w.email).toLowerCase(), "sample_ship_nudge", null as any, { days: Math.floor(ageDays) });
    }
  } catch { /* a failed nudge must never stop the inbox scan */ }

  await sb.from("growth_settings").update({ last_inbox_scan: startedAt, updated_at: startedAt }).eq("id", "default");
  return res;
}
