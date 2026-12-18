import { createClient } from "@supabase/supabase-js";

/**
 * Stamps.com / Endicia REST API (SERA). Buys USPS labels out of June's Stamps.com postage
 * balance, the same account she prints from by hand, so every label shows in her history.
 *
 * Darrin 12/18/26: "June is okay with me sending her shipping labels for these sample
 * requests ... create the label 4x6 format and include it in the email into the orders folder.
 * The standard size is 10x6x6 1.25 lbs."
 *
 * One-time setup: developer account at developer.stamps.com → client id/secret →
 * env STAMPS_CLIENT_ID, STAMPS_CLIENT_SECRET, STAMPS_REDIRECT_URI (…/api/stamps/callback),
 * STAMPS_ENV (staging | production), STAMPS_FROM (JSON ship-from address). Then open
 * /api/stamps/connect?key=<GROWTH_SECRET> and sign in with the Stamps.com account once;
 * the refresh token lands in `stamps_tokens`.
 */
const sb = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

const PROD = process.env.STAMPS_ENV === "production";
export const STAMPS_SIGNIN = PROD ? "https://signin.stampsendicia.com" : "https://signin.testing.stampsendicia.com";
const API = PROD ? "https://api.stampsendicia.com/sera" : "https://api.testing.stampsendicia.com/sera";

/** The standard sample box: 10 x 6 x 6 in, 1.25 lb, USPS Ground Advantage. */
export const SAMPLE_BOX = { length: 10, width: 6, height: 6, weightOz: 20 };

export type Address = {
  name?: string | null; company_name?: string | null;
  address_line1: string; address_line2?: string | null;
  city: string; state_province: string; postal_code: string;
  country_code?: string; phone?: string | null;
};

export const stampsConfigured = () => !!(process.env.STAMPS_CLIENT_ID && process.env.STAMPS_CLIENT_SECRET && process.env.STAMPS_FROM);

export function authorizeUrl(state: string) {
  const q = new URLSearchParams({ response_type: "code", client_id: process.env.STAMPS_CLIENT_ID!, redirect_uri: process.env.STAMPS_REDIRECT_URI!, scope: "offline_access", state });
  return `${STAMPS_SIGNIN}/authorize?${q}`;
}

async function tokenCall(body: Record<string, string>) {
  const r = await fetch(`${STAMPS_SIGNIN}/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
    body: JSON.stringify({ client_id: process.env.STAMPS_CLIENT_ID, client_secret: process.env.STAMPS_CLIENT_SECRET, ...body }),
  });
  if (!r.ok) throw new Error(`Stamps token ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  const row = {
    id: "default", access_token: j.access_token, refresh_token: j.refresh_token || body.refresh_token,
    expires_at: new Date(Date.now() + (Number(j.expires_in) || 3600) * 1000 - 60000).toISOString(),
    env: PROD ? "production" : "staging", updated_at: new Date().toISOString(),
  };
  const { error } = await sb().from("stamps_tokens").upsert(row);
  if (error) throw new Error(`Stamps token store: ${error.message}`);
  return row.access_token as string;
}

export const exchangeCode = (code: string) => tokenCall({ grant_type: "authorization_code", code, redirect_uri: process.env.STAMPS_REDIRECT_URI! });

async function accessToken(): Promise<string> {
  const { data } = await sb().from("stamps_tokens").select("*").eq("id", "default").maybeSingle();
  if (!data?.refresh_token) throw new Error("Stamps.com is not connected (open /api/stamps/connect)");
  if (data.access_token && Date.parse(data.expires_at) > Date.now()) return data.access_token;
  return tokenCall({ grant_type: "refresh_token", refresh_token: data.refresh_token });
}

export async function stampsConnected() {
  if (!stampsConfigured()) return false;
  const { data } = await sb().from("stamps_tokens").select("refresh_token").eq("id", "default").maybeSingle();
  return !!data?.refresh_token;
}

async function call(method: string, path: string, body?: any, idem?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${await accessToken()}`, "Content-Type": "application/json", Accept: "application/json" };
  if (method !== "GET") headers["Idempotency-Key"] = idem || crypto.randomUUID();
  const r = await fetch(`${API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
  const text = await r.text();
  if (!r.ok) throw new Error(`Stamps ${path} ${r.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** USPS-validated version of an address, or an error saying why it would not validate. */
export async function validateAddress(a: Address): Promise<{ ok: true; address: Address } | { ok: false; why: string }> {
  const res = await call("POST", "/v1/addresses/validate", [{ ...a, country_code: a.country_code || "US" }]);
  const v = Array.isArray(res) ? res[0] : res;
  const m = v?.matched_address;
  const codes = (v?.validation_results?.result_details || v?.validation_results || []) as any;
  if (m?.address_line1 && m?.postal_code) {
    return { ok: true, address: { ...a, ...m, name: a.name || m.name, company_name: a.company_name || m.company_name, country_code: "US" } };
  }
  return { ok: false, why: `USPS could not match the address${codes ? ` (${JSON.stringify(codes).slice(0, 160)})` : ""}` };
}

export type Label = { labelId: string; tracking: string; cost: number | null; balance: number | null; pdf: Buffer };

/**
 * Buy one 4x6 PDF label for the standard sample box. `idem` should be stable per shipment
 * (the sample request id) so a retried call can never buy a second label.
 */
export async function buySampleLabel(to: Address, idem: string, ref?: string): Promise<Label> {
  const from = JSON.parse(process.env.STAMPS_FROM!);
  const shipDate = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  const j = await call("POST", "/v1/labels", {
    from_address: { country_code: "US", ...from },
    to_address: { ...to, country_code: "US" },
    service_type: "usps_ground_advantage",
    package: { packaging_type: "package", weight: SAMPLE_BOX.weightOz, weight_unit: "ounce", length: SAMPLE_BOX.length, width: SAMPLE_BOX.width, height: SAMPLE_BOX.height, dimension_unit: "inch" },
    delivery_confirmation_type: "tracking",
    label_options: { label_size: "4x6", label_format: "pdf", label_output_type: "base64" },
    ship_date: shipDate,
    is_test_label: !PROD,
    ...(ref ? { references: { printed_message1: ref.slice(0, 40) } } : {}),
  }, idem);
  const l = j?.labels?.[0] || {};
  let pdf: Buffer | null = null;
  const data = l.label_data || l.data || l.base64 || l.content;
  if (typeof data === "string" && data.length > 100) pdf = Buffer.from(data, "base64");
  if (!pdf && l.href) {
    const r = await fetch(l.href, { cache: "no-store" });
    if (r.ok) pdf = Buffer.from(await r.arrayBuffer());
  }
  if (!pdf) throw new Error(`Stamps label ${j?.label_id} bought (tracking ${j?.tracking_number}) but no PDF came back`);
  return {
    labelId: String(j.label_id), tracking: String(j.tracking_number),
    cost: j?.shipment_cost?.total_amount ?? null, balance: j?.account_balance?.amount_available ?? null, pdf,
  };
}

export const voidLabel = (labelId: string) => call("PUT", `/v1/labels/${encodeURIComponent(labelId)}/void`);

export async function trackUsps(tracking: string) {
  return call("GET", `/v1/tracking?carrier=usps&tracking_number=${encodeURIComponent(tracking)}`);
}
