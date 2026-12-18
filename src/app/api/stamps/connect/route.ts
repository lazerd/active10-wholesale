import { NextRequest, NextResponse } from "next/server";
import { createHmac } from "crypto";
import { authorizeUrl, stampsConfigured } from "@/lib/stamps";

export const dynamic = "force-dynamic";

// One-time: sign in to the Stamps.com account that pays for the labels (June's).
// Guarded by GROWTH_SECRET so nobody else can swap in their own account.
export async function GET(req: NextRequest) {
  const key = req.nextUrl.searchParams.get("key") || "";
  if (!process.env.GROWTH_SECRET || key !== process.env.GROWTH_SECRET) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!stampsConfigured()) return NextResponse.json({ error: "Set STAMPS_CLIENT_ID, STAMPS_CLIENT_SECRET, STAMPS_REDIRECT_URI and STAMPS_FROM first" }, { status: 500 });
  const nonce = crypto.randomUUID();
  const state = `${nonce}.${createHmac("sha256", process.env.GROWTH_SECRET).update(nonce).digest("hex").slice(0, 24)}`;
  return NextResponse.redirect(authorizeUrl(state));
}
