import { SupabaseClient } from "@supabase/supabase-js";
import { db, loadSettings, ptParts, isInternal, nextWeekday } from "./config";
import { getGmailAccess } from "@/lib/gmail";
import { sendMail, sentCount, threadHasMessageFrom } from "./gmailx";
import { scanInbox } from "./inbox";
import { planDay } from "./planner";
import { sendDigest } from "./digest";
import { discover } from "./discover";
import { proposeChallengers } from "./abtest";
import { sendViaResend, checkResendBounces } from "./resendx";
import { chaseIfDue } from "@/lib/invoiceChaser";

/** Gemini with a model chain: each free-tier model has its own small daily quota. */
async function gemini(prompt: string) {
  for (const model of ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-2.5-flash"]) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json", temperature: 0.8 } }),
    });
    const j = await r.json().catch(() => ({}));
    const t = j?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (t) return JSON.parse(t);
  }
  throw new Error("Gemini unavailable");
}

/**
 * One heartbeat (pg_cron hits /api/growth/tick every 10 minutes):
 *   1. read the inbox — replies/bounces/"no thanks" cancel what's planned
 *   2. from 4pm PT: plan the NEXT weekday's batch and email the swipe link, so
 *      the deck can be swiped the evening before (6am same-day is the fallback)
 *   3. send whatever is due AND swiped right, two at most, each re-checked first
 *   4. spare time: find more chiropractors
 */
export async function tick() {
  const t0 = Date.now();
  const sb = db();
  const s = await loadSettings(sb);
  const pt = ptParts();
  const out: any = { pt };

  const token = await getGmailAccess();
  if (!token) {
    await sb.from("growth_settings").update({ last_error: "Gmail is disconnected. Reconnect at wholesale.getactive10.com → Admin → Outreach → Connect Gmail (sign in as activeformulations@gmail.com)." }).eq("id", "default");
    out.gmail = "disconnected";
  } else {
    if (s.last_error?.startsWith("Gmail")) await sb.from("growth_settings").update({ last_error: null }).eq("id", "default");
    try { out.inbox = await scanInbox(sb, token, s); } catch (e: any) { out.inbox = { error: e.message }; }
  }

  try { out.invoices = await chaseIfDue(sb, pt); } catch (e: any) { out.invoices = { error: e.message }; }

  const weekday = pt.weekday !== "Sat" && pt.weekday !== "Sun";
  const target = pt.minutes >= 16 * 60 || !weekday ? nextWeekday(pt.date) : pt.date;
  if (s.enabled && (!s.last_plan_date || s.last_plan_date < target) && (pt.minutes >= 6 * 60 || !weekday)) {
    const plan = await planDay({ date: target });
    out.plan = { date: plan.date, skipped: plan.skipped, counts: plan.counts, pools: plan.pools, notes: plan.notes };
    if (!plan.skipped) {
      try { await sendDigest(sb, await loadSettings(sb), plan); } catch (e: any) { out.digestError = e.message; }
      return out; // planning used this tick's budget
    }
  }

  const live = s.enabled && (!s.start_date || pt.date >= s.start_date) && s.paused_on !== pt.date && weekday;
  out.live = live;
  if (live && token && pt.minutes >= s.window_start - 5 && pt.minutes <= s.window_end + 90) {
    out.sent = await sendDue(sb, token, 8, s.require_approval !== false, s); // 8/tick ≈ 400/day across the 8:30am–5pm PT run (Darrin 12/17/26: send more every day)
  }

  // Resend bounces and spam complaints never reach Gmail; ask Resend.
  if (Date.now() - t0 < 25000) { try { out.resendDelivery = await checkResendBounces(sb); } catch (e: any) { out.resendDelivery = { error: e.message }; } }

  // Once a week: draft a new challenger letter for Darrin to approve at /abtests.
  const lastCh = s.last_challenger_date;
  if (Date.now() - t0 < 15000 && (!lastCh || Date.parse(pt.date) - Date.parse(lastCh) >= 7 * 86400000)) {
    await sb.from("growth_settings").update({ last_challenger_date: pt.date }).eq("id", "default");
    try { out.challengers = await proposeChallengers(sb, gemini); } catch (e: any) { out.challengers = { error: e.message }; }
  }

  if (Date.now() - t0 < 20000) {
    try { out.discover = await discover(sb, s, t0 + 100000); } catch (e: any) { out.discover = { error: e.message }; }
  }
  return out;
}

export async function sendDue(sb: SupabaseClient, token: string, max: number, requireApproval: boolean, s: any) {
  // Never before its PT plan_date, even if send_at was pulled earlier (10/8: send-now fired 10/9 + 10/12 rows early).
  let q = sb.from("growth_queue").select("*").eq("status", "planned").lte("send_at", new Date().toISOString()).lte("plan_date", ptParts().date);
  if (requireApproval) q = q.eq("approval", "approved"); // only what Darrin swiped right
  const { data: due } = await q.order("send_at").limit(max);
  const res: any[] = [];
  const stopped = new Map<string, string | null>();
  for (const row of due || []) {
    // Same-day bounce stop per lane (Resend is shared with ClubMode; 11/18 club_holiday hit 4/27).
    if (!stopped.has(row.lane)) stopped.set(row.lane, await laneBounceStop(sb, row.lane, row.plan_date));
    const why = stopped.get(row.lane);
    if (why) {
      await sb.from("growth_queue").update({ approval: "pending" }).eq("lane", row.lane).eq("plan_date", row.plan_date).eq("status", "planned").eq("approval", "approved");
      res.push({ email: String(row.email).toLowerCase(), lane: row.lane, held: why });
      continue;
    }
    // Claim it first — a second overlapping tick then finds nothing to send.
    const { data: claimed } = await sb.from("growth_queue").update({ status: "sending" }).eq("id", row.id).eq("status", "planned").select("id");
    if (!claimed?.length) continue;
    const e = String(row.email).toLowerCase();
    const skip = async (reason: string) => {
      await sb.from("growth_queue").update({ status: "skipped", skip_reason: reason }).eq("id", row.id);
      res.push({ email: e, lane: row.lane, skipped: reason });
    };
    try {
      const { data: sup } = await sb.from("growth_suppression").select("email").eq("email", e).maybeSingle();
      if (sup || isInternal(e)) { await skip("suppressed"); continue; }
      const { data: ev } = await sb.from("growth_events").select("id").ilike("email", e).in("kind", ["reply", "unsubscribe", "bounce"]).gte("at", row.created_at).limit(1);
      if (ev?.length) { await skip("they wrote in"); continue; }

      // Cold letters through Resend from the outreach subdomain (Gmail never sees them).
      if (row.meta?.via === "resend") {
        if (!s.cold_from) { await skip("cold_from not set"); continue; }
        const { data: prior } = await sb.from("growth_queue").select("id").ilike("email", e).eq("status", "sent").eq("lane", row.lane).limit(1);
        if (prior?.length) { await skip("already sent this lane"); continue; }
        const r = await sendViaResend({ from: s.cold_from, replyTo: s.cold_reply_to || "activeformulations@gmail.com", to: row.email, subject: row.subject, text: row.body_text, html: row.body_html, inReplyTo: row.meta?.inReplyTo || null });
        const now = new Date().toISOString();
        await sb.from("growth_queue").update({ status: "sent", sent_at: now, gmail_id: r.id, message_id_header: r.messageId }).eq("id", row.id);
        await sb.from("growth_events").insert({ email: e, kind: "contacted", gmail_id: r.id, meta: { lane: row.lane, via: "resend" } });
        if (row.prospect_id) {
          const { data: p } = await sb.from("outreach_prospects").select("id, touch_count").eq("id", row.prospect_id).maybeSingle();
          if (p) {
            const tc = (p.touch_count || 0) + 1;
            await sb.from("outreach_prospects").update({ status: tc > 1 ? "followed_up" : "emailed", touch_count: tc, last_contacted_at: now }).eq("id", p.id);
            await sb.from("outreach_touches").insert({ prospect_id: p.id, angle: row.lane, subject: row.subject, body: row.body_text, status: "sent", sent_at: now, channel: "email" });
          }
        }
        res.push({ email: e, lane: row.lane, sent: true, via: "resend" });
        continue;
      }

      // Gmail is the source of truth for what already went out.
      const threadId = row.meta?.threadId || null;
      if (threadId) {
        if (await threadHasMessageFrom(token, threadId, e)) { await skip("replied in the thread"); continue; }
      } else if (row.lane === "chiro" || row.lane === "club") {
        if (await sentCount(token, e, 90)) { await skip("already in Sent"); continue; }
      } else if (await sentCount(token, e, 14)) {
        await skip("emailed by hand in the last 2 weeks");
        continue;
      }

      const r = await sendMail(token, { to: row.email, subject: row.subject, text: row.body_text, html: row.body_html, threadId: row.meta?.newThread ? null : threadId, inReplyTo: row.meta?.inReplyTo || null });
      const now = new Date().toISOString();
      await sb.from("growth_queue").update({ status: "sent", sent_at: now, gmail_id: r.id, gmail_thread_id: r.threadId, message_id_header: r.messageId }).eq("id", row.id);
      await sb.from("growth_events").insert({ email: e, kind: "contacted", gmail_id: r.id, meta: { lane: row.lane } });

      // Keep the Outreach CRM in step so its reply tracking and counts stay true.
      if (row.prospect_id) {
        const { data: p } = await sb.from("outreach_prospects").select("id, touch_count").eq("id", row.prospect_id).maybeSingle();
        if (p) {
          const tc = (p.touch_count || 0) + 1;
          await sb.from("outreach_prospects").update({ status: tc > 1 ? "followed_up" : "emailed", touch_count: tc, last_contacted_at: now }).eq("id", p.id);
          await sb.from("outreach_touches").insert({ prospect_id: p.id, angle: row.lane, subject: row.subject, body: row.body_text, status: "sent", sent_at: now, channel: "email" });
        }
      }
      res.push({ email: e, lane: row.lane, sent: true });
    } catch (err: any) {
      await sb.from("growth_queue").update({ status: "failed", skip_reason: String(err?.message || err).slice(0, 300) }).eq("id", row.id);
      res.push({ email: e, lane: row.lane, error: String(err?.message || err) });
      if (/send (401|403)/.test(String(err?.message))) break;
    }
  }
  return res;
}

/**
 * Today's bounce rate for one lane: if at least 2 of the lane's letters sent on this
 * plan_date have bounced and that's over 4%, stop the lane for the day. The rest of its
 * rows go back to approval 'pending' (nothing is deleted; re-approve to resume).
 */
async function laneBounceStop(sb: SupabaseClient, lane: string, planDate: string): Promise<string | null> {
  const { data: sent } = await sb.from("growth_queue").select("email, sent_at").eq("lane", lane).eq("plan_date", planDate).eq("status", "sent");
  if (!sent?.length) return null;
  const emails = new Set(sent.map((r: any) => String(r.email).toLowerCase()));
  const first = sent.map((r: any) => r.sent_at).filter(Boolean).sort()[0];
  if (!first) return null;
  const { data: ev } = await sb.from("growth_events").select("email").eq("kind", "bounce").gte("at", first);
  const b = new Set((ev || []).map((e: any) => String(e.email).toLowerCase()).filter((e: string) => emails.has(e))).size;
  return b >= 2 && b / sent.length > 0.04 ? `bounce stop: ${b}/${sent.length} ${lane} letters bounced on ${planDate}` : null;
}
