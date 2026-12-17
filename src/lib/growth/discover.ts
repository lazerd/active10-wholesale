import { SupabaseClient } from "@supabase/supabase-js";
import { FREE_MAIL, Settings, fetchAll } from "./config";

/**
 * Keeps the cold-chiro lane stocked. One city per tick: Brave search →
 * practice sites → the address the practice publishes on its own site →
 * Gemini cleans the practice name and doctor's surname (so the letter can say
 * "Dr. Olson," instead of a page title). Anything that isn't clearly one
 * practice's own site is dropped rather than emailed badly.
 */
export const CITIES = [
  "Sacramento CA", "Fresno CA", "Santa Rosa CA", "San Jose CA", "Oakland CA", "Long Beach CA", "Irvine CA", "Riverside CA", "Bakersfield CA", "Santa Barbara CA",
  "Pasadena CA", "Torrance CA", "Temecula CA", "Carlsbad CA", "Chico CA", "Redding CA", "Reno NV", "Henderson NV", "Tucson AZ", "Scottsdale AZ",
  "Mesa AZ", "Flagstaff AZ", "Salt Lake City UT", "Provo UT", "St. George UT", "Ogden UT", "Colorado Springs CO", "Fort Collins CO", "Boulder CO", "Aurora CO",
  "Spokane WA", "Tacoma WA", "Bellevue WA", "Vancouver WA", "Eugene OR", "Bend OR", "Salem OR", "Medford OR", "Coeur d'Alene ID", "Missoula MT",
  "Billings MT", "Bozeman MT", "Cheyenne WY", "Rapid City SD", "Sioux Falls SD", "Fargo ND", "Lincoln NE", "Des Moines IA", "Cedar Rapids IA", "Madison WI",
  "Milwaukee WI", "Green Bay WI", "St. Paul MN", "Rochester MN", "Duluth MN", "Wichita KS", "Overland Park KS", "Tulsa OK", "Oklahoma City OK", "Little Rock AR",
  "Springfield MO", "St. Louis MO", "Columbia MO", "Memphis TN", "Knoxville TN", "Chattanooga TN", "Franklin TN", "Louisville KY", "Lexington KY", "Cincinnati OH",
  "Columbus OH", "Cleveland OH", "Dayton OH", "Toledo OH", "Ann Arbor MI", "Lansing MI", "Kalamazoo MI", "Traverse City MI", "Fort Wayne IN", "Carmel IN",
  "Naperville IL", "Peoria IL", "Champaign IL", "Pittsburgh PA", "Harrisburg PA", "Lancaster PA", "Allentown PA", "Buffalo NY", "Rochester NY", "Albany NY",
  "Syracuse NY", "White Plains NY", "Stamford CT", "Hartford CT", "Providence RI", "Worcester MA", "Portland ME", "Burlington VT", "Manchester NH", "Princeton NJ",
  "Morristown NJ", "Wilmington DE", "Annapolis MD", "Frederick MD", "Richmond VA", "Virginia Beach VA", "Charlottesville VA", "Raleigh NC", "Charlotte NC", "Asheville NC",
  "Wilmington NC", "Greenville SC", "Charleston SC", "Columbia SC", "Savannah GA", "Athens GA", "Alpharetta GA", "Jacksonville FL", "Tampa FL", "Sarasota FL",
  "Orlando FL", "Naples FL", "Fort Lauderdale FL", "Boca Raton FL", "Tallahassee FL", "Pensacola FL", "Mobile AL", "Huntsville AL", "Birmingham AL", "Baton Rouge LA",
  "Lafayette LA", "Jackson MS", "Plano TX", "Frisco TX", "Fort Worth TX", "Houston TX", "The Woodlands TX", "San Antonio TX", "El Paso TX", "Lubbock TX",
  "Amarillo TX", "Corpus Christi TX", "Waco TX", "Santa Fe NM", "Las Cruces NM", "Anchorage AK", "Honolulu HI", "Kailua HI",
];

const SKIP_HOSTS = [
  "yelp.", "yellowpages.", "facebook.", "instagram.", "linkedin.", "mapquest.", "healthgrades.", "zocdoc.", "wellness.com", "chiropractic.org",
  "ratemds.", "indeed.", "ziprecruiter.", "bbb.org", "tripadvisor.", "youtube.", "wikipedia.", "amazon.", "groupon.", "nextdoor.", "apple.com",
  "google.", "vitals.com", "webmd.", "thejoint.com", "chirotouch", "birdeye.", "local.", "manta.", "angi.", "thumbtack.", "reddit.", "npiprofile", "sharecare.",
];
const BAD_LOCAL = ["no-reply", "noreply", "donotreply", "postmaster", "abuse", "privacy", "webmaster", "support", "billing", "careers", "jobs", "hr"];
const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };

async function brave(q: string, offset = 0) {
  const r = await fetch(`https://api.search.brave.com/res/v1/web/search?count=20&offset=${offset}&q=` + encodeURIComponent(q), {
    headers: { Accept: "application/json", "X-Subscription-Token": process.env.BRAVE_API_KEY || "" }, cache: "no-store",
  });
  if (!r.ok) throw new Error(`Brave ${r.status}`);
  const j = await r.json();
  return (j.web?.results || []).map((x: any) => ({ title: String(x.title || ""), url: String(x.url || "") }));
}

async function page(url: string, ms: number): Promise<string> {
  try {
    const r = await fetch(url, { redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; Active10/1.0)" }, signal: AbortSignal.timeout(ms), cache: "no-store" });
    return r.ok ? (await r.text()).slice(0, 400000) : "";
  } catch { return ""; }
}

function pickEmail(html: string, host: string): string | null {
  const found = (html.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).map((x) => x.toLowerCase().replace(GLUED, ""));
  const ok = found.filter((e) =>
    !/\.(png|jpe?g|gif|svg|webp|css|js)$/.test(e) && !/(sentry|wixpress|example|domain|yourname|placeholder|godaddy|squarespace|wordpress)\./.test(e) &&
    !/@(mysite|yoursite|email|website|test)\./.test(e) &&
    !BAD_LOCAL.some((b) => e.startsWith(b + "@")));
  // Only the practice's own domain (or a free-mail box it lists). A stray footer address
  // (web designer, site builder) and scraper decoys bounced 11/3-11/9 (11 of 164), and
  // Resend is shared with ClubMode, so drop anything else.
  const dom = (e: string) => e.split("@")[1] || "";
  const own = (e: string) => dom(e) === host || host.endsWith("." + dom(e)) || dom(e).endsWith("." + host);
  // e.g. columbia@thewellnessway.com on thewellnesswaycolumbia.com, toledochiropractic@ameritech.net on toledochiropractic.net
  const kin = (e: string) => { const l = e.split("@")[0], d1 = dom(e).split(".")[0]; return (d1.length >= 6 && host.includes(d1)) || (l.length >= 6 && host.includes(l)); };
  const good = ok.filter((e) => !JUNK_EMAIL.test(e) && (own(e) || kin(e) || FREE_MAIL.has(dom(e))));
  return good.find(own) || good[0] || null;
}

// Text stuck to the front of an address: "www.name@gmail.com", "516-7878.info@..." (both bounced 12/14-12/15), "u003einfo@...".
const GLUED = /^(?:u00[0-9a-f]{2}|www\.|(?:\d{3}[-.])?\d{3}[-.]\d{4}[-.]?(?=[a-z]))+/;
// Placeholders, URL-encoded junk ("%20name@...") and obfuscation decoys.
const JUNK_EMAIL = /%|^[._+-]|(placeholder|template|example|sample|dummy|lorem)[^@]*@|^(john|jane)(\.?doe)?@|@doe\.com$|^(name|user|your|you|someone|firstname|first\.last|email)@|^(?=[a-z0-9]{12,}@)(?:[a-z]*\d+(?!\d)){3}/;

const mxCache = new Map<string, boolean>();
async function hasMx(email: string): Promise<boolean> {
  const d = email.split("@")[1] || "";
  if (FREE_MAIL.has(d)) return true;
  if (mxCache.has(d)) return mxCache.get(d)!;
  let ok = false;
  try {
    const { resolveMx } = await import("node:dns/promises");
    const mx = await Promise.race([resolveMx(d), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("mx timeout")), 4000))]);
    ok = Array.isArray(mx) && mx.length > 0;
  } catch { ok = false; }
  mxCache.set(d, ok);
  return ok;
}

const textOf = (html: string) => html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim();

function heuristicName(title: string): string | null {
  const segs = title.split(/\s[|–—-]\s|\|/).map((x) => x.trim()).filter(Boolean);
  const seg = segs.find((x) => /chiro|spine|wellness|health|sport|rehab/i.test(x) && !/^(best |top |chiropractor in|chiropractors? near)/i.test(x)) || "";
  return seg && seg.length <= 50 ? seg : null;
}

async function clean(title: string, text: string): Promise<{ ok: boolean; business: string | null; last: string | null }> {
  const key = process.env.GEMINI_API_KEY;
  if (key) {
    const prompt = `A web search for chiropractors returned this site.\nTITLE: ${title}\nPAGE TEXT: ${text.slice(0, 2500)}\n\nReturn JSON {"is_single_practice": boolean, "practice_name": string|null, "doctor_last_name": string|null}.\n- is_single_practice: true only if this is ONE independent chiropractic / sports-chiro practice's own website (not a directory, article, franchise corporate page, school, or hospital system).\n- practice_name: the name the practice uses for itself, short, no city or tagline (e.g. "Nokomis Chiropractic").\n- doctor_last_name: the owner/lead chiropractor's surname ONLY if the page clearly names one doctor as the practice's chiropractor; null if several or unclear.`;
    for (const model of ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-flash-latest"]) {
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0, responseMimeType: "application/json" } }),
          signal: AbortSignal.timeout(12000),
        });
        if (!r.ok) continue;
        const j = await r.json();
        const p = JSON.parse(j?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
        const business = typeof p.practice_name === "string" && p.practice_name.length <= 60 ? p.practice_name.trim() : null;
        const last = typeof p.doctor_last_name === "string" && /^[A-Za-z' -]{2,25}$/.test(p.doctor_last_name) ? p.doctor_last_name.trim() : null;
        return { ok: !!p.is_single_practice && !!business, business, last };
      } catch { /* next model */ }
    }
  }
  const business = heuristicName(title);
  return { ok: !!business, business, last: null };
}

/**
 * Each pass through CITIES uses a different search (and, after those run out,
 * deeper result pages). Repeating "chiropractor <city>" on a second lap only
 * returned practices we already had, which is why discovery went quiet in
 * November with the cursor past one full lap.
 */
const QUERIES = [
  "chiropractor", "chiropractic clinic", "sports chiropractor", "family chiropractic", "chiropractic wellness center",
  "chiropractor near downtown", "spine and posture chiropractor", "chiropractic and massage", "auto injury chiropractor", "pediatric chiropractor",
];

/** Page titles arrive HTML-encoded ("Wellness &amp; Chiropractic"); 11/17 that reached 11 subject lines. */
const unentity = (t: string) =>
  t.replace(/&#(\d+);/g, (_m, n) => { const c = Number(n); return c === 8211 || c === 8212 ? "-" : String.fromCharCode(c); })
   .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
   .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&apos;|&rsquo;|&lsquo;/g, "'").replace(/&nbsp;/g, " ").replace(/&ndash;|&mdash;/g, "-");

/** One search's worth of Brave results, put through addPractices. */
async function searchOnce(sb: SupabaseClient, cursor: number, deadline: number, haveEmail: Set<string>, haveHost: Set<string>) {
  const lap = Math.floor(cursor / CITIES.length);
  const city = CITIES[cursor % CITIES.length];
  const q = `${QUERIES[lap % QUERIES.length]} ${city}`;
  const offset = Math.floor(lap / QUERIES.length) % 10; // Brave allows pages 0–9
  const r = await addPractices(sb, (await brave(q, offset)).map((x: { title: string; url: string }) => ({ ...x, city })), deadline, haveEmail, haveHost);
  return { q: offset ? `${q} (p${offset + 1})` : q, ...r };
}

/** Practice sites (6 at a time) → their own published email → Gemini-cleaned name → prospect. Also used by scripts/_osm-discover.ts. */
export async function addPractices(sb: SupabaseClient, results: { title: string; url: string; city: string | null }[], deadline: number, haveEmail: Set<string>, haveHost: Set<string>, notes?: string) {
  let added = 0, looked = 0;
  const todo = results.filter((r) => {
    const host = hostOf(r.url);
    if (!host || haveHost.has(host) || SKIP_HOSTS.some((x) => host.includes(x))) return false;
    haveHost.add(host);
    return true;
  });
  const one = async (r: { title: string; url: string; city: string | null }) => {
    if (Date.now() > deadline) return;
    const host = hostOf(r.url);
    looked++;
    const home = await page(`https://${host}`, 6000);
    if (!home) return;
    let email = pickEmail(home, host);
    if (!email) for (const p of ["/contact", "/contact-us"]) { if (Date.now() > deadline) break; email = pickEmail(await page(`https://${host}${p}`, 5000), host); if (email) break; }
    if (!email || haveEmail.has(email) || !(await hasMx(email))) return;
    haveEmail.add(email);
    const title = (home.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || r.title).trim();
    const c = await clean(title, textOf(home));
    if (!c.ok || !c.business) return;
    const { error } = await sb.from("outreach_prospects").insert({
      name: c.last ? `Dr. ${c.last}` : null, business: unentity(c.business), email, website: `https://${host}`, city: r.city, ...(notes ? { notes } : {}),
      type: "chiropractor", source: "growth discovery", status: "prospected", channel: "email", touch_count: 0,
    });
    if (!error) added++;
  };
  for (let i = 0; i < todo.length; i += 6) {
    if (Date.now() > deadline) break;
    await Promise.all(todo.slice(i, i + 6).map(one));
  }
  return { looked, added };
}

/** Keeps the chiro buffer stocked: as many searches as fit before `deadline`. */
export async function discover(sb: SupabaseClient, s: Settings, deadline: number, opts: { buffer?: number } = {}) {
  if (!process.env.BRAVE_API_KEY) return { skipped: "no BRAVE_API_KEY" };
  const want = opts.buffer ?? 600; // 200/day cold (12/17) → keep ~3 days ready
  const { count } = await sb.from("outreach_prospects").select("id", { count: "exact", head: true })
    .eq("type", "chiropractor").eq("status", "prospected").eq("source", "growth discovery");
  if ((count || 0) >= want) return { skipped: "buffer full", buffer: count };

  const [prospects, customers] = await Promise.all([
    fetchAll<any>(() => sb.from("outreach_prospects").select("email, website").order("id")),
    fetchAll<any>(() => sb.from("customers").select("email").order("id")),
  ]);
  const haveEmail = new Set<string>(), haveHost = new Set<string>();
  for (const p of prospects) { if (p.email) haveEmail.add(p.email.toLowerCase()); const h = hostOf(p.website || ""); if (h) haveHost.add(h); }
  for (const c of customers) { const e = (c.email || "").toLowerCase(); if (!e) continue; haveEmail.add(e); const d = e.split("@")[1]; if (d && !FREE_MAIL.has(d)) haveHost.add(d); }

  let cursor = s.city_cursor, added = 0;
  const runs: any[] = [];
  while (Date.now() < deadline - 8000 && (count || 0) + added < want) {
    await sb.from("growth_settings").update({ city_cursor: cursor + 1 }).eq("id", "default");
    let r;
    try { r = await searchOnce(sb, cursor, deadline, haveEmail, haveHost); }
    catch (e) {
      // The search failed (Brave 402 = monthly limit used up, 12/17/26): hand the city back, or every tick skips one.
      await sb.from("growth_settings").update({ city_cursor: cursor }).eq("id", "default").eq("city_cursor", cursor + 1);
      throw e;
    }
    cursor++;
    added += r.added;
    runs.push(r);
  }
  s.city_cursor = cursor;
  return { runs, added, buffer: (count || 0) + added };
}
