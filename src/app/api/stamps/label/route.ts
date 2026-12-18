import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getGmailAccess } from "@/lib/gmail";
import { sendMail } from "@/lib/growth/gmailx";
import { toHtml } from "@/lib/growth/config";
import { makeSampleLabel, oneLine } from "@/lib/growth/sampleLabel";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// By hand: POST { requestId, text? } with Bearer GROWTH_SECRET. Buys the 4x6 label for a sample
// request (address read from `text`, else the stored reply) and emails it to the orders inbox.
export async function POST(req: NextRequest) {
  if (!process.env.GROWTH_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.GROWTH_SECRET}`) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  const b = await req.json().catch(() => ({}));
  const { data: row } = await sb.from("sample_requests").select("*").eq("id", String(b.requestId || "")).maybeSingle();
  if (!row) return NextResponse.json({ error: "sample request not found" }, { status: 404 });
  const lab = await makeSampleLabel(sb, row.id, String(b.text || row.request_text || ""));
  if (!lab.ok) return NextResponse.json({ ok: false, why: lab.why });
  const who = row.business || row.name || row.email;
  const tubes = row.tubes ?? 3;
  const slip = `Please ship ${tubes} free sample tube${tubes === 1 ? "" : "s"} to ${who}. The 4x6 shipping label is attached (USPS Ground Advantage, 10x6x6 box, 1.25 lb).

Ship to:
${oneLine(lab.to)}

Tracking: ${lab.tracking}

Email: ${row.email}`;
  const token = await getGmailAccess();
  if (!token) return NextResponse.json({ ok: false, why: "label bought but Gmail is not connected", tracking: lab.tracking });
  await sendMail(token, {
    to: "activeformulationorders@gmail.com", subject: `SAMPLE: label attached, ship ${tubes} tube${tubes === 1 ? "" : "s"} to ${who}`, text: slip, html: toHtml(slip),
    attachments: [{ filename: `label-${who.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 40)}-${lab.tracking}.pdf`, mime: "application/pdf", data: lab.pdf }],
  });
  return NextResponse.json({ ok: true, tracking: lab.tracking, cost: lab.cost, balance: lab.balance, to: lab.to });
}
