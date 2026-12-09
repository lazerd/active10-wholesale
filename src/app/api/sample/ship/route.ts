import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getGmailAccess } from "@/lib/gmail";
import { sendMail } from "@/lib/growth/gmailx";
import { toHtml } from "@/lib/growth/config";
import { sampleShipped } from "@/lib/growth/templates";

// The packer (June) opens /ship/<token> from the pack-slip email, pastes the USPS tracking number
// and presses one button. That marks the sample shipped, emails the customer their tracking in the
// same thread they replied on, and starts the clock for the two-weeks-after-arrival follow-up.
// The token in the link is the only credential: it is long, random and tied to one request.
const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
const TRANSIT_DAYS = 5;

function etaFrom(d: Date): Date {
  const x = new Date(d); let left = TRANSIT_DAYS;
  while (left > 0) { x.setDate(x.getDate() + 1); if (x.getDay() !== 0) left--; } // USPS does not deliver Sundays
  return x;
}
const pretty = (d: Date) => d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "America/Los_Angeles" });

async function load(token: string) {
  if (!/^[a-f0-9]{32}$/.test(token)) return null;
  const { data } = await sb.from("sample_requests").select("*").eq("ship_token", token).limit(1).maybeSingle();
  return data;
}

export async function GET(req: NextRequest) {
  const r = await load(req.nextUrl.searchParams.get("token") || "");
  if (!r) return NextResponse.json({ error: "Link not found" }, { status: 404 });
  return NextResponse.json({ ok: true, business: r.business || r.name, email: r.email, tubes: r.tubes, request: r.request_text, status: r.status, tracking: r.tracking, shipped_at: r.shipped_at, emailed: !!r.tracking_emailed_at });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const r = await load(String(body.token || ""));
    if (!r) return NextResponse.json({ error: "Link not found" }, { status: 404 });
    const tracking = String(body.tracking || "").replace(/\s+/g, "").slice(0, 40) || null;
    if (tracking && !/^[A-Za-z0-9]{8,40}$/.test(tracking)) return NextResponse.json({ error: "That doesn't look like a tracking number" }, { status: 400 });

    const now = new Date();
    const shippedAt = r.shipped_at ? new Date(r.shipped_at) : now;
    const eta = etaFrom(shippedAt);
    const patch: Record<string, unknown> = { status: "shipped", shipped_at: shippedAt.toISOString(), est_delivery: eta.toISOString().slice(0, 10) };
    if (tracking) patch.tracking = tracking;

    let emailed = !!r.tracking_emailed_at;
    if (!emailed && r.email) {
      const gm = await getGmailAccess();
      if (!gm) return NextResponse.json({ error: "Email is not connected; nothing was saved. Tell Darrin." }, { status: 503 });
      const text = sampleShipped(tracking, pretty(eta));
      const subj = r.thread_subject ? (/^re:/i.test(r.thread_subject) ? r.thread_subject : `Re: ${r.thread_subject}`) : "Your Active 10 samples are on the way";
      await sendMail(gm, { to: r.email, subject: subj, text, html: toHtml(text), threadId: r.thread_id || null, inReplyTo: r.thread_msgid || null });
      patch.tracking_emailed_at = now.toISOString();
      emailed = true;
      await sb.from("growth_events").insert({ email: String(r.email).toLowerCase(), kind: "sample_tracking_sent", meta: { tracking, eta: patch.est_delivery } });
    }
    const { error } = await sb.from("sample_requests").update(patch).eq("id", r.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, emailed, eta: pretty(eta) });
  } catch (e: any) {
    return NextResponse.json({ error: String(e?.message || e).slice(0, 200) }, { status: 500 });
  }
}
