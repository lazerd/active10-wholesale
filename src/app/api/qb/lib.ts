import { createClient } from "@supabase/supabase-js";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const QB_BASE =
  process.env.QB_ENVIRONMENT === "sandbox"
    ? "https://sandbox-quickbooks.api.intuit.com"
    : "https://quickbooks.api.intuit.com";

// ONE refresh at a time, across every app that shares this row (wholesale portal, Shopify sync, PLUS store).
// Intuit rotates the refresh token on use. On 12/7/26 two apps refreshed in the same second, the older answer was saved
// last, and QuickBooks rejected everything an hour later. So: claim the row first (compare-and-swap on updated_at),
// and anyone who loses the claim waits and re-reads instead of calling Intuit.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function sharedQbTokens(sb: any, windowMs: number, force = false): Promise<{ access_token: string; realm_id: string } | null> {
  for (let i = 0; i < 8; i++) {
    const { data, error } = await sb.from("qb_tokens").select("*").eq("id", "default").single();
    if (error || !data) return null;
    const fresh = new Date(data.expires_at).getTime() > Date.now() + windowMs;
    const justTouched = Date.now() - new Date(data.updated_at).getTime() < 20_000;
    if (fresh && (!force || justTouched || i > 0)) return { access_token: data.access_token, realm_id: data.realm_id };
    if (!fresh && justTouched) { await sleep(1500); continue; } // someone else is mid-refresh
    const { data: won } = await sb.from("qb_tokens").update({ updated_at: new Date().toISOString() }).eq("id", "default").eq("updated_at", data.updated_at).select("id");
    if (!won?.length) { await sleep(1500); continue; }
    const res = await fetch("https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${process.env.QB_CLIENT_ID}:${process.env.QB_CLIENT_SECRET}`).toString("base64")}`,
        Accept: "application/json",
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: data.refresh_token }),
      cache: "no-store",
    });
    if (!res.ok) {
      console.error("QB token refresh failed:", res.status, (await res.text()).slice(0, 200));
      return null;
    }
    const t = await res.json();
    const { error: saveErr } = await sb.from("qb_tokens").update({ access_token: t.access_token, refresh_token: t.refresh_token, expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString(), updated_at: new Date().toISOString() }).eq("id", "default");
    if (saveErr) console.error("QB token refreshed but NOT saved:", saveErr.message);
    return { access_token: t.access_token, realm_id: data.realm_id };
  }
  return null;
}

export async function getQBTokens() {
  return sharedQbTokens(supabase, 5 * 60 * 1000);
}

export async function qbApi(
  realmId: string,
  accessToken: string,
  endpoint: string,
  method: "GET" | "POST" = "GET",
  body?: Record<string, unknown>
) {
  const url = `${QB_BASE}/v3/company/${realmId}/${endpoint}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!res.ok) {
    const errText = await res.text();
    console.error(`QB API error [${method} ${endpoint}]:`, errText);
    throw new Error(`QB API error: ${res.status} - ${errText}`);
  }

  return res.json();
}
