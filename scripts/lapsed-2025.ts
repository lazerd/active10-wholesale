// Read-only: wholesale accounts whose most recent order was in 2025 (ordered in 2025, nothing in 2026).
import fs from "fs";
import { createClient } from "@supabase/supabase-js";
import { loadQbContacts } from "../src/lib/growth/qb";
import { looksWholesale } from "../src/lib/growth/config";
const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
(async () => {
  const qb = await loadQbContacts();
  const { data: sup } = await sb.from("growth_suppression").select("email,reason");
  const supp = new Map((sup || []).map((s: any) => [String(s.email).toLowerCase(), s.reason]));
  const { data: q } = await sb.from("growth_queue").select("email,lane,sent_at").eq("status", "sent").in("lane", ["winback", "winback_bump", "case_deal", "restock"]);
  const mailed = new Map<string, string[]>();
  for (const r of q || []) { const k = String(r.email).toLowerCase(); mailed.set(k, [...(mailed.get(k) || []), `${r.lane} ${String(r.sent_at).slice(0, 10)}`]); }
  const all = qb.filter((c: any) => c.lastDate && c.lastDate >= "2025-01-01" && c.lastDate <= "2025-12-31" && c.spent > 0);
  const rows = all.map((c: any) => ({ email: c.email, name: c.display, company: c.company, lastDate: c.lastDate, orders: c.orders, spent: Math.round(c.spent), retail: c.retail, wholesale: looksWholesale(c), house: c.spent >= 10000, suppressed: supp.get(String(c.email).toLowerCase()) || null, alreadyMailed: mailed.get(String(c.email).toLowerCase()) || [] }));
  fs.writeFileSync("lapsed-2025.json", JSON.stringify(rows, null, 1));
  const ws = rows.filter((r) => r.wholesale && !r.retail);
  const ok = ws.filter((r) => !r.house && !r.suppressed && !/kehe/i.test((r.company || "") + r.name + r.email));
  console.log("last order in 2025:", rows.length, "| wholesale:", ws.length, "| house $10k+:", ws.filter((r) => r.house).length, "| suppressed:", ws.filter((r) => r.suppressed).length, "| eligible:", ok.length, "| of those already got a win-back/case/restock email:", ok.filter((r) => r.alreadyMailed.length).length);
  console.log("eligible lifetime spend total", ok.reduce((n, r) => n + r.spent, 0));
  for (const r of ok.sort((a, b) => b.spent - a.spent).slice(0, 12)) console.log("  ", String(r.spent).padStart(6), r.lastDate, r.orders, (r.company || r.name).slice(0, 34).padEnd(34), r.alreadyMailed.join("; ").slice(0, 50));
})();
