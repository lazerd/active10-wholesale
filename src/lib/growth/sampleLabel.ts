import { SupabaseClient } from "@supabase/supabase-js";
import { Address, buySampleLabel, stampsConnected, validateAddress } from "@/lib/stamps";

/**
 * Pull a US shipping address out of a free-text email reply ("sure, send them to
 * Dr. Smith, 123 Main St Ste 4, Austin TX 78701"). Gemini reads it; the Stamps.com
 * USPS validation then decides whether it is real, so a bad read never buys a label.
 */
export async function extractAddress(text: string, hint: { business?: string | null; name?: string | null }): Promise<Address | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  const prompt = `This is an email reply to an offer of free product samples. Find the US shipping address the sender wants the samples sent to (often in the body or the signature).
Known practice name: ${hint.business || "unknown"}. Known contact: ${hint.name || "unknown"}.
Return JSON {"found": boolean, "name": string|null, "company_name": string|null, "address_line1": string|null, "address_line2": string|null, "city": string|null, "state_province": "2-letter"|null, "postal_code": string|null, "phone": string|null}.
- name = the person to address it to (e.g. "Dr. Jane Smith"), company_name = the practice/business.
- address_line2 = suite/unit only. Do not invent anything: if no full street address is present, found=false.

EMAIL:
${text.slice(0, 4000)}`;
  for (const model of ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-flash-latest"]) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0, responseMimeType: "application/json" } }),
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) continue;
      const j = await r.json();
      const p = JSON.parse(j?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
      if (!p.found || !p.address_line1 || !p.city || !/^[A-Za-z]{2}$/.test(p.state_province || "") || !/^\d{5}(-\d{4})?$/.test(p.postal_code || "")) return null;
      return {
        name: [p.name, hint.name].find((x) => x && !String(x).includes("@")) || null, company_name: p.company_name || hint.business || null,
        address_line1: p.address_line1, address_line2: p.address_line2 || null,
        city: p.city, state_province: p.state_province.toUpperCase(), postal_code: p.postal_code, phone: p.phone || null,
      };
    } catch { /* next model */ }
  }
  return null;
}

export type SampleLabelResult =
  | { ok: true; tracking: string; labelId: string; cost: number | null; balance: number | null; pdf: Buffer; to: Address }
  | { ok: false; why: string };

/**
 * Buy the 4x6 label for one sample_requests row and record it on the row. The row id is the
 * idempotency key, and a row that already has a label is refused, so nothing double-buys.
 */
export async function makeSampleLabel(sb: SupabaseClient, requestId: string, replyText: string): Promise<SampleLabelResult> {
  if (!(await stampsConnected())) return { ok: false, why: "Stamps.com is not connected yet" };
  const { data: row } = await sb.from("sample_requests").select("*").eq("id", requestId).maybeSingle();
  if (!row) return { ok: false, why: "sample request not found" };
  // Labels bought by hand on Stamps.com have a tracking number but no label_id.
  if (row.label_id || row.label_tracking) return { ok: false, why: `a label was already bought (tracking ${row.label_tracking})` };
  const raw = await extractAddress(replyText, { business: row.business, name: row.name });
  if (!raw) return { ok: false, why: "couldn't read a full street address in their reply" };
  const v = await validateAddress(raw);
  if (!v.ok) return { ok: false, why: v.why };
  try {
    const l = await buySampleLabel(v.address, `sample-${row.id}`, row.business || row.name || undefined);
    await sb.from("sample_requests").update({
      label_id: l.labelId, label_tracking: l.tracking, label_cost: l.cost, label_bought_at: new Date().toISOString(),
      ship_to: v.address,
    }).eq("id", row.id);
    return { ok: true, tracking: l.tracking, labelId: l.labelId, cost: l.cost, balance: l.balance, pdf: l.pdf, to: v.address };
  } catch (e: any) {
    return { ok: false, why: String(e?.message || e).slice(0, 240) };
  }
}

export const oneLine = (a: Address) =>
  [a.company_name, a.name, a.address_line1, a.address_line2, `${a.city}, ${a.state_province} ${a.postal_code}`].filter(Boolean).join("\n");
