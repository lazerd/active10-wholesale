// Read-only: Active 10 income by month, this year to date vs the same days last year (QuickBooks P&L).
// Used by the Top 10 dashboard weekly refresh. Prints JSON on the last line.
import { getQBTokens } from "../src/app/api/qb/lib";
const iso = (d: Date) => d.toISOString().slice(0, 10);
async function pl(t: any, start: string, end: string) {
  const u = `https://quickbooks.api.intuit.com/v3/company/${t.realm_id}/reports/ProfitAndLoss?start_date=${start}&end_date=${end}&summarize_column_by=Month&accounting_method=Accrual&minorversion=75`;
  const r = await fetch(u, { headers: { Authorization: `Bearer ${t.access_token}`, Accept: "application/json" } });
  if (!r.ok) throw new Error(`QB ${r.status} ${await r.text()}`);
  const j: any = await r.json();
  const cols = j.Columns.Column.map((c: any) => c.ColTitle);
  const inc = (j.Rows.Row || []).find((x: any) => x.group === "Income");
  const vals = inc ? inc.Summary.ColData.map((c: any) => parseFloat(c.value || "0")) : [];
  const months: number[] = []; let total = 0;
  cols.forEach((c: string, i: number) => { if (i === 0) return; if (/total/i.test(c)) total = vals[i] || 0; else months.push(vals[i] || 0); });
  return { months, total };
}
(async () => {
  const t = (await getQBTokens())!; if (!t) throw new Error("no QB tokens");
  const now = new Date(); const y = now.getFullYear();
  const end = iso(now); const endLy = `${y - 1}${end.slice(4)}`;
  const cur = await pl(t, `${y}-01-01`, end); const prev = await pl(t, `${y - 1}-01-01`, endLy);
  console.log(JSON.stringify({ year: y, end, cur, prev }));
})().catch(e => { console.error(String(e)); process.exit(1); });
