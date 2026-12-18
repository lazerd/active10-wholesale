import { NextRequest, NextResponse } from "next/server";
import { createHmac } from "crypto";
import { exchangeCode } from "@/lib/stamps";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get("code");
  const [nonce, sig] = (req.nextUrl.searchParams.get("state") || "").split(".");
  const good = !!process.env.GROWTH_SECRET && !!nonce && sig === createHmac("sha256", process.env.GROWTH_SECRET).update(nonce).digest("hex").slice(0, 24);
  if (!code || !good) return new NextResponse("Stamps.com connect failed: bad or missing code/state.", { status: 400 });
  try {
    await exchangeCode(code);
    return new NextResponse("Stamps.com is connected. Sample labels will now be attached to the pack slips. You can close this tab.", { headers: { "Content-Type": "text/plain" } });
  } catch (e: any) {
    return new NextResponse(`Stamps.com connect failed: ${String(e?.message || e).slice(0, 300)}`, { status: 500 });
  }
}
