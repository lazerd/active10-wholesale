import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { fetchAll } from "@/lib/growth/config";
import { generatePitch, generateLinkedInPitch, nextAngle, ANGLES } from "@/lib/outreachPitch";
import { getGmailAccess, gmailSend, gmailRepliesFrom, gmailCreateDraft, gmailExistingDraftKeys } from "@/lib/gmail";
import { prepareBatch } from "@/lib/outreachBatch";

const supabaseAdmin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

async function isAdmin(req: NextRequest): Promise<boolean> {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  const { data } = await supabaseAdmin.auth.getUser(token);
  const email = data?.user?.email?.toLowerCase();
  if (!email) return false;
  // Exact case-insensitive match, not ilike: PostgREST does not honor escaped
  // LIKE wildcards, so an account whose address contains "_" (legal in an email)
  // would pattern-match an admin row and inherit admin on this route.
  const { data: admins } = await supabaseAdmin.from("admin_emails").select("email");
  const ad = (admins || []).some((r: { email: string | null }) => (r.email || "").toLowerCase() === email);
  return !!ad;
}

// Pulls human-readable text from a prospect's website (title, description,
// headings, visible copy) so the AI can personalize with real details.
async function researchSite(website: string): Promise<string> {
  const grab = async (url: string) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 7000);
    try {
      const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120", Accept: "text/html" }, signal: ctrl.signal, redirect: "follow" });
      return r.ok ? await r.text() : "";
    } catch { return ""; } finally { clearTimeout(t); }
  };
  const textify = (html: string) => {
    const title = (html.match(/<title[^>]*>([^<]+)<\/title>/i) || [])[1] || "";
    const desc = (html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)/i) || [])[1] || "";
    const heads = Array.from(html.matchAll(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/gi)).map((m) => m[1].replace(/<[^>]+>/g, " "));
    const body = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<nav[\s\S]*?<\/nav>/gi, " ").replace(/<footer[\s\S]*?<\/footer>/gi, " ")
      .replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim();
    return [title, desc, heads.join(". "), body.slice(0, 900)].filter(Boolean).join("\n").replace(/\s+/g, " ").trim();
  };
  const home = await grab(website);
  let out = home ? textify(home) : "";
  if (out.length < 300) {
    const about = await grab(website.replace(/\/$/, "") + "/about");
    if (about) out = (out + "\n" + textify(about)).trim();
  }
  return out.slice(0, 1500);
}

export async function POST(req: NextRequest) {
  try {
    if (!(await isAdmin(req))) return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
    const body = await req.json();
    const action = body.action;

    if (action === "list") {
      const [prospects, touches, { data: settings }] = await Promise.all([
        fetchAll<any>(() => supabaseAdmin.from("outreach_prospects").select("*").order("created_at", { ascending: false }).order("id")),
        fetchAll<any>(() => supabaseAdmin.from("outreach_touches").select("id, prospect_id, angle, subject, body, connect_note, channel, status, sent_at").order("created_at", { ascending: false }).order("id")),
        supabaseAdmin.from("outreach_settings").select("standing_instructions").eq("id", "default").single(),
      ]);
      const ps = prospects || [], ts = touches || [];
      const byProspect: Record<string, any[]> = {};
      for (const t of ts) (byProspect[t.prospect_id] = byProspect[t.prospect_id] || []).push(t);

      // Winning-angle analytics
      const angleStats: Record<string, { sent: number; replied: number }> = {};
      for (const t of ts) {
        if (!t.angle) continue;
        if (t.status === "sent" || t.status === "replied") {
          angleStats[t.angle] = angleStats[t.angle] || { sent: 0, replied: 0 };
          angleStats[t.angle].sent++;
          if (t.status === "replied") angleStats[t.angle].replied++;
        }
      }
      const angles = Object.entries(angleStats).map(([angle, s]) => ({ angle, ...s, rate: s.sent ? Math.round((s.replied / s.sent) * 100) : 0 })).sort((a, b) => b.rate - a.rate || b.sent - a.sent);

      // Only drafts are editable on the page; leaving out sent letters keeps the full list under Vercel's 4.5 MB reply limit.
      const rows = ps.map((p) => ({ ...p, touches: (byProspect[p.id] || []).map((t) => ({ id: t.id, angle: t.angle, subject: t.subject, body: t.status === "draft" ? t.body : "", connect_note: t.connect_note, channel: t.channel, status: t.status, sent_at: t.sent_at })) }));
      const funnel = {
        total: ps.length,
        prospected: ps.filter((p) => p.status === "prospected").length,
        emailed: ps.filter((p) => p.status === "emailed" || p.status === "followed_up").length,
        connected: ps.filter((p) => p.status === "connected").length,
        replied: ps.filter((p) => p.status === "replied").length,
        won: ps.filter((p) => p.status === "won").length,
        dead: ps.filter((p) => p.status === "dead").length,
      };
      return NextResponse.json({ ok: true, prospects: rows, funnel, angles, aiOn: !!process.env.GEMINI_API_KEY, searchOn: !!process.env.BRAVE_API_KEY, standingInstructions: settings?.standing_instructions || "" });
    }

    if (action === "save_settings") {
      await supabaseAdmin.from("outreach_settings").upsert({ id: "default", standing_instructions: String(body.standing_instructions || ""), updated_at: new Date().toISOString() });
      return NextResponse.json({ ok: true });
    }

    if (action === "generate") {
      const { prospectId } = body;
      const { data: p } = await supabaseAdmin.from("outreach_prospects").select("*").eq("id", prospectId).single();
      if (!p) return NextResponse.json({ error: "Prospect not found" }, { status: 404 });
      const { data: prior } = await supabaseAdmin.from("outreach_touches").select("angle").eq("prospect_id", prospectId);
      const used = (prior || []).map((t) => t.angle).filter(Boolean) as string[];
      // Clear any unsent draft so we don't pile up drafts for one prospect.
      await supabaseAdmin.from("outreach_touches").delete().eq("prospect_id", prospectId).eq("status", "draft");
      // Optional steering: explicit angle override + tone/length/custom instructions.
      const angle = body.angle && (ANGLES[p.type || "chiropractor"] || ANGLES.other).some((a) => a.key === body.angle) ? body.angle : nextAngle(p.type || "chiropractor", used);
      // Research their website once (cached) so the pitch can reference real details.
      let research: string = p.research || "";
      if (!research && p.website) {
        try {
          research = await researchSite(p.website);
          if (research) await supabaseAdmin.from("outreach_prospects").update({ research }).eq("id", prospectId);
        } catch {}
      }
      // Standing instructions (saved rules) always apply; one-off direction is appended after.
      const { data: cfg } = await supabaseAdmin.from("outreach_settings").select("standing_instructions").eq("id", "default").single();
      const merged = [cfg?.standing_instructions, body.instructions].filter(Boolean).join("\n");
      const prospectInfo = { name: p.name, business: p.business, city: p.city, type: p.type, research };

      // LinkedIn prospects get a connection note (<=300) + a post-accept message.
      if (p.channel === "linkedin") {
        const li = await generateLinkedInPitch(prospectInfo, angle, { tone: body.tone, length: body.length, instructions: merged || undefined });
        const { data: touch } = await supabaseAdmin.from("outreach_touches").insert({ prospect_id: prospectId, angle, channel: "linkedin", connect_note: li.connectNote, body: li.message, status: "draft" }).select().single();
        return NextResponse.json({ ok: true, touch, source: li.source, aiError: li.aiError || null, aiKey: !!process.env.GEMINI_API_KEY, angleLabel: (ANGLES[p.type || "chiropractor"] || ANGLES.other).find((a) => a.key === angle)?.label || angle });
      }

      const pitch = await generatePitch(prospectInfo, angle, { tone: body.tone, length: body.length, instructions: merged || undefined });
      const { data: touch } = await supabaseAdmin.from("outreach_touches").insert({ prospect_id: prospectId, angle, subject: pitch.subject, body: pitch.body, status: "draft" }).select().single();
      return NextResponse.json({ ok: true, touch, source: pitch.source, aiError: pitch.aiError || null, aiKey: !!process.env.GEMINI_API_KEY, angleLabel: (ANGLES[p.type || "chiropractor"] || ANGLES.other).find((a) => a.key === angle)?.label || angle });
    }

    if (action === "update_touch") {
      const { touchId, subject, body: tbody, connect_note } = body;
      const upd: any = {};
      if (subject != null) upd.subject = subject;
      if (tbody != null) upd.body = tbody;
      if (connect_note != null) upd.connect_note = connect_note;
      await supabaseAdmin.from("outreach_touches").update(upd).eq("id", touchId);
      return NextResponse.json({ ok: true });
    }

    if (action === "mark_sent") {
      const { touchId, prospectId } = body;
      await supabaseAdmin.from("outreach_touches").update({ status: "sent", sent_at: new Date().toISOString() }).eq("id", touchId);
      const { data: p } = await supabaseAdmin.from("outreach_prospects").select("touch_count").eq("id", prospectId).single();
      const tc = (p?.touch_count || 0) + 1;
      await supabaseAdmin.from("outreach_prospects").update({ status: tc > 1 ? "followed_up" : "emailed", touch_count: tc, last_contacted_at: new Date().toISOString() }).eq("id", prospectId);
      return NextResponse.json({ ok: true });
    }

    if (action === "send_gmail") {
      const { touchId, prospectId } = body;
      const token = await getGmailAccess();
      if (!token) return NextResponse.json({ error: "Gmail isn't connected. Connect it in the Outreach tab first." }, { status: 400 });
      const { data: t } = await supabaseAdmin.from("outreach_touches").select("*").eq("id", touchId).single();
      const { data: p } = await supabaseAdmin.from("outreach_prospects").select("email, touch_count").eq("id", prospectId).single();
      if (!t || !p?.email) return NextResponse.json({ error: "Missing prospect email or draft" }, { status: 400 });
      const ok = await gmailSend(token, p.email, t.subject, t.body);
      if (!ok) return NextResponse.json({ error: "Gmail failed to send" }, { status: 502 });
      await supabaseAdmin.from("outreach_touches").update({ status: "sent", sent_at: new Date().toISOString() }).eq("id", touchId);
      const tc = (p.touch_count || 0) + 1;
      await supabaseAdmin.from("outreach_prospects").update({ status: tc > 1 ? "followed_up" : "emailed", touch_count: tc, last_contacted_at: new Date().toISOString() }).eq("id", prospectId);
      return NextResponse.json({ ok: true });
    }

    // Push the CRM drafts into the connected Gmail account as REAL drafts, so
    // they can be reviewed and sent from Gmail itself. Needs the gmail.compose
    // scope — an account connected before that scope was added returns 403 and
    // has to be reconnected once.
    if (action === "push_gmail_drafts") {
      const token = await getGmailAccess();
      if (!token) return NextResponse.json({ error: "Gmail isn't connected. Connect it in the Outreach tab first." }, { status: 400 });

      const limit = Math.min(Number(body.limit) || 30, 60);
      const wantTypes: string[] | null = Array.isArray(body.types) && body.types.length ? body.types : null;

      const { data: touches } = await supabaseAdmin
        .from("outreach_touches")
        .select("id, prospect_id, subject, body, status")
        .eq("status", "draft")
        .order("created_at", { ascending: false })
        .limit(500);

      const ids = Array.from(new Set((touches || []).map((t: any) => t.prospect_id)));
      const { data: pros } = await supabaseAdmin
        .from("outreach_prospects")
        .select("id, email, type, business")
        .in("id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]);
      const byId = new Map((pros || []).map((p: any) => [p.id, p]));

      // Gmail is its own record of what has already been drafted — there is no
      // column on outreach_touches to hold a draft id, so a duplicate would
      // otherwise appear on every run.
      const already = await gmailExistingDraftKeys(token);

      let created = 0;
      const skipped: string[] = [];
      const failed: string[] = [];
      for (const t of touches || []) {
        if (created >= limit) break;
        const p: any = byId.get(t.prospect_id);
        if (!p?.email) continue;
        if (wantTypes && !wantTypes.includes(p.type)) continue;
        const key = p.email.toLowerCase() + "|" + (t.subject || "").toLowerCase();
        if (already.has(key)) { skipped.push(p.email); continue; }
        const id = await gmailCreateDraft(token, p.email, t.subject, t.body);
        if (id) { created++; already.add(key); } else { failed.push(p.email); }
      }

      return NextResponse.json({
        ok: true,
        created,
        skipped: skipped.length,
        failed: failed.length,
        ...(failed.length
          ? { error: "Some drafts failed. If all of them failed, reconnect Gmail — the saved token predates the compose permission." }
          : {}),
      });
    }

    if (action === "check_replies") {
      const token = await getGmailAccess();
      if (!token) return NextResponse.json({ error: "Gmail isn't connected." }, { status: 400 });
      const ps = await fetchAll<any>(() => supabaseAdmin.from("outreach_prospects").select("id, email, status").in("status", ["emailed", "followed_up"]).order("id"));
      const list = (ps || []).filter((p) => p.email);
      if (!list.length) return NextResponse.json({ ok: true, replies: 0 });
      const repliedEmails = await gmailRepliesFrom(token, list.map((p) => p.email as string));
      let replies = 0;
      for (const p of list) {
        if (repliedEmails.has((p.email as string).toLowerCase())) {
          await supabaseAdmin.from("outreach_prospects").update({ status: "replied" }).eq("id", p.id);
          const { data: lastSent } = await supabaseAdmin.from("outreach_touches").select("id").eq("prospect_id", p.id).eq("status", "sent").order("created_at", { ascending: false }).limit(1).single();
          if (lastSent) await supabaseAdmin.from("outreach_touches").update({ status: "replied" }).eq("id", lastSent.id);
          replies++;
        }
      }
      return NextResponse.json({ ok: true, replies });
    }

    if (action === "set_status") {
      const { prospectId, status, touchId } = body;
      await supabaseAdmin.from("outreach_prospects").update({ status }).eq("id", prospectId);
      if (status === "replied" && touchId) await supabaseAdmin.from("outreach_touches").update({ status: "replied" }).eq("id", touchId);
      return NextResponse.json({ ok: true });
    }

    // Draft-and-approve daily engine (shared with the cron). Prepares — does NOT
    // send — the day's club drafts; Darrin reviews + one-click sends each.
    if (action === "prepare_batch") {
      // Optional { types: ["chiropractor"] } to draft one campaign only.
      const res = await prepareBatch(Array.isArray(body.types) ? { types: body.types } : {});
      return NextResponse.json({ ok: true, ...res });
    }

    if (action === "delete") {
      await supabaseAdmin.from("outreach_prospects").delete().eq("id", body.prospectId);
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (err: any) {
    console.error("outreach/admin error:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
