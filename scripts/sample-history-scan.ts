// Read-only: find everyone in the activeformulations mailbox who looks like they were sent a free
// sample, then mark who has ever ordered (QuickBooks + portal). Writes sample-history.json.
import fs from "fs";
import { createClient } from "@supabase/supabase-js";
import { getGmailAccess } from "../src/lib/gmail";
import { listIds, getMeta, addrOf } from "../src/lib/growth/gmailx";
import { loadQbContacts } from "../src/lib/growth/qb";
const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
const OURS = /activeformulation|junemunroe|darrinjco|@getactive10\.com|@active10\.net|mailer-daemon|postmaster|noreply|no-reply|notifications?@|quickbooks|intuit|shopify|google\.com|stamps\.com|usps|resend|supabase|vercel/i;
const QUERIES: [string, string][] = [
  ["fwd_to_orders", 'in:sent to:activeformulationorders@gmail.com (sample OR samples OR "free tubes" OR "free tube")'],
  ["we_said_sent", 'in:sent (sample OR samples OR "free tubes") ("on the road" OR "in the mail" OR "went out" OR "shipped" OR "sent out" OR "mailed" OR "on its way" OR "on their way" OR "heading your way")'],
  ["they_asked", '-in:sent (sample OR samples OR "free tubes") (send OR please OR address OR "would love" OR yes OR sure)'],
  ["we_offered_reply", 'in:sent subject:(sample OR samples OR "free tubes") subject:re'],
];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function slow<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { const v = await fn(); await sleep(150); return v; }
    catch (e: any) { if (i >= 6 || !/403|429|Quota|rate/i.test(String(e?.message || e))) throw e; await sleep(15000 * (i + 1)); }
  }
}
(async () => {
  const t = (await getGmailAccess())!;
  const people = new Map<string, any>();
  for (const [tag, q] of QUERIES) {
    const ids = await slow(() => listIds(t, q, 400));
    console.log(tag, ids.length);
    for (const id of ids) {
      let m; try { m = await slow(() => getMeta(t, id)); } catch { continue; }
      const addrs = new Set<string>();
      for (const h of ["from", "to", "cc"]) for (const a of String(m.h[h] || "").match(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []) addrs.add(a.toLowerCase());
      // forwards: the customer is inside the body snippet
      for (const a of String(m.snippet || "").match(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []) addrs.add(a.toLowerCase());
      for (const a of addrs) {
        if (OURS.test(a)) continue;
        const p = people.get(a) || { email: a, tags: {}, first: m.at, last: m.at, subjects: [], snippets: [] };
        p.tags[tag] = (p.tags[tag] || 0) + 1;
        if (m.at < p.first) p.first = m.at; if (m.at > p.last) p.last = m.at;
        if (p.subjects.length < 3 && !p.subjects.includes(m.h.subject)) p.subjects.push(m.h.subject);
        if (p.snippets.length < 2) p.snippets.push(String(m.snippet || "").slice(0, 160));
        people.set(a, p);
      }
    }
  }
  const qb = await loadQbContacts();
  const byEmail = new Map(qb.map((c: any) => [String(c.email).toLowerCase(), c]));
  const { data: custs } = await sb.from("customers").select("email,total_orders");
  const portal = new Map((custs || []).map((c: any) => [String(c.email || "").toLowerCase(), c.total_orders || 0]));
  const { data: sup } = await sb.from("growth_suppression").select("email,reason");
  const supp = new Map((sup || []).map((s: any) => [String(s.email).toLowerCase(), s.reason]));
  const { data: sr } = await sb.from("sample_requests").select("email");
  const inTable = new Set((sr || []).map((s: any) => String(s.email || "").toLowerCase()));
  const out = [...people.values()].map((p) => { const c: any = byEmail.get(p.email); return { ...p, qbOrders: c?.orders || 0, qbSpent: c?.spent || 0, qbLast: c?.lastDate || null, portalOrders: portal.get(p.email) ?? null, suppressed: supp.get(p.email) || null, inSampleTable: inTable.has(p.email) }; });
  fs.writeFileSync("sample-history.json", JSON.stringify(out, null, 1));
  const never = out.filter((p) => !p.qbOrders && !p.portalOrders);
  console.log("people", out.length, "| never ordered", never.length, "| with fwd/sent evidence", never.filter((p) => p.tags.fwd_to_orders || p.tags.we_said_sent).length);
})();
