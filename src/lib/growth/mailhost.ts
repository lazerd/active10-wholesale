/**
 * Which cold addresses bounce? Measured 12/18/2026 on all 1,485 first letters to
 * chiropractors: Google, Microsoft, Proofpoint and free-mail boxes bounced about 3%,
 * boxes on small or self-run mail hosts about 10% (same gap before and after 12/1).
 * The planner writes to the small hosts last. The bounce guards are unchanged.
 */
import { FREE_MAIL } from "./config";

const BIG_HOST = /(^|\.)(google|googlemail|outlook|office365|ppe-hosted|pphosted)\.(com|us)$/;
const DOH = ["https://cloudflare-dns.com/dns-query", "https://dns.google/resolve"];

/** Domains whose mail runs on a small host (or that have no mail server). Lookups that fail are left out. */
export async function smallHostDomains(emails: string[], budgetMs = 15000): Promise<Set<string>> {
  const domains = Array.from(new Set(emails.map((e) => String(e).toLowerCase().split("@")[1] || "").filter((d) => d && !FREE_MAIL.has(d))));
  const small = new Set<string>();
  const end = Date.now() + budgetMs;
  let i = 0;
  await Promise.all(Array.from({ length: 20 }, async () => {
    while (i < domains.length && Date.now() < end) {
      const k = i++, d = domains[k];
      for (let a = 0; a < 2; a++) {
        try {
          const r = await fetch(`${DOH[(k + a) % 2]}?name=${encodeURIComponent(d)}&type=MX`, { headers: { accept: "application/dns-json" }, cache: "no-store", signal: AbortSignal.timeout(4000) });
          const j = await r.json();
          if (j.Status !== 0 && j.Status !== 3) continue; // lookup failed: try the other resolver
          const mx = (j.Answer || []).filter((x: any) => x.type === 15).map((x: any) => String(x.data).split(" "))
            .sort((x: string[], y: string[]) => Number(x[0]) - Number(y[0]))[0]?.[1]?.replace(/\.$/, "").toLowerCase();
          if (!mx || !BIG_HOST.test(mx)) small.add(d);
          break;
        } catch { /* try the other resolver */ }
      }
    }
  }));
  return small;
}
