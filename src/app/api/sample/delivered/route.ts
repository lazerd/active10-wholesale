import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getGmailAccess } from "@/lib/gmail";
import { sendMail } from "@/lib/growth/gmailx";
import { toHtml } from "@/lib/growth/config";
import { sampleDelivered } from "@/lib/growth/templates";

// The Stamps.com sync calls this when a sample shows Delivered: it records the delivery date (which
// starts the two-week follow-up clock) and sends the customer one "it arrived" note in the same
// thread as their tracking email (Darrin 12/12/26). Same credential as /api/sample/ship: the
// request's long random ship_token.
const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const token = String(body.token || "");
    if (!/^[a-f0-9]{32}$/.test(token)) return NextResponse.json({ error: "Link not found" }, { status: 404 });
    const { data: r } = await sb.from("sample_requests").select("*").eq("ship_token", token).limit(1).maybeSingle();
    if (!r) return NextResponse.json({ error: "Link not found" }, { status: 404 });
    if (r.status !== "shipped") return NextResponse.json({ error: "Not marked shipped yet" }, { status: 409 });

    const day = String(body.delivered_at || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return NextResponse.json({ error: "delivered_at must be YYYY-MM-DD" }, { status: 400 });
    const patch: Record<string, unknown> = { delivered_at: day, est_delivery: day };

    let emailed = !!r.delivered_emailed_at;
    // Only for a delivery in the last 3 days: an old delivery found late gets no "it arrived" note.
    const fresh = Date.now() - Date.parse(day + "T12:00:00Z") < 3 * 86400000;
    if (!emailed && fresh && r.email && r.tracking_emailed_at) {
      const gm = await getGmailAccess();
      if (!gm) return NextResponse.json({ error: "Email is not connected; nothing was saved." }, { status: 503 });
      const text = sampleDelivered(r.type);
      const subj = r.thread_subject ? (/^re:/i.test(r.thread_subject) ? r.thread_subject : `Re: ${r.thread_subject}`) : "Re: Your Active 10 samples are on the way";
      await sendMail(gm, { to: r.email, subject: subj, text, html: toHtml(text), threadId: r.thread_id || null, inReplyTo: r.thread_msgid || null });
      patch.delivered_emailed_at = new Date().toISOString();
      emailed = true;
      await sb.from("growth_events").insert({ email: String(r.email).toLowerCase(), kind: "sample_delivered_sent", meta: { delivered: day } });
    }
    const { error } = await sb.from("sample_requests").update(patch).eq("id", r.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, emailed });
  } catch (e: any) {
    return NextResponse.json({ error: String(e?.message || e).slice(0, 200) }, { status: 500 });
  }
}
