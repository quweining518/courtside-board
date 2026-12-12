// Reads live class spots from the clubs' own booking systems and writes status.json at the repo root.
// Runs in GitHub Actions (see .github/workflows/scrape-status.yml) with a real headless browser.
// Polite by design: one page at a time, a pause between pages, stop on a rate-limit page.
// Output: { ck, ok: {maywood,tprime,centercourt,wilmette}, cls: [{p, date, t, r, g, st, title?, u?}], sec: {"316018-04": "wl", ...} }
// st codes match the app: di drop-in open, op spots open, wl waitlist, fu full.
import { chromium } from "playwright";
import { writeFileSync, readFileSync, existsSync } from "node:fs";

const OUT = new URL("../status.json", import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MON = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const nyToday = () => new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
const iso = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
// Year for a month/day with no year: the next one on or after today (allowing a week back).
function yearFor(m, d) { const t = nyToday(), y = t.getFullYear(), c = new Date(y, m - 1, d); return c < new Date(t.getTime() - 7 * 864e5) ? y + 1 : y; }
// "6:30p" / "10a" / "03:00 PM" -> "18:30"
function hhmm(s) {
  const m = String(s).trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])/i); if (!m) return "";
  let h = +m[1] % 12; if (/p/i.test(m[3])) h += 12; return `${String(h).padStart(2, "0")}:${m[2] || "00"}`;
}
// NTRP range in a title: "2.5-3.0" or "3.0"
function rangeOf(s) { const m = String(s).replace(/[–—]/g, "-").match(/(\d\.\d)(?:\s*-\s*(\d\.\d))?/); return m ? (m[2] ? `${m[1]}-${m[2]}` : m[1]) : ""; }
const gender = (s) => (/\b(ladies|women'?s)\b/i.test(s) ? "f" : /\bmen'?s\b/i.test(s) ? "m" : "");

const out = { ck: new Date().toISOString(), ok: {}, cls: [], sec: {} };
const browser = await chromium.launch();
const page = await browser.newPage({ userAgent: "Mozilla/5.0 (compatible; CourtsideBoard/1.0; daily class-availability check)" });
page.setDefaultTimeout(15000);
// Time budget per club, so one slow or blocked site can't use up the whole job.
let until = 0; const budget = (min) => { until = Date.now() + min * 60e3; }; const late = () => Date.now() > until;
const T0 = Date.now(), log = (...a) => console.log(`[${Math.round((Date.now() - T0) / 1000)}s]`, ...a);
// What the page looks like from the runner (title + start of the text), logged once per club to diagnose blocks and layout changes.
const seenDiag = new Set();
async function diag(tag) { if (seenDiag.has(tag)) return; seenDiag.add(tag);
  const t = await page.title().catch(() => ""), b = (await page.locator("body").innerText({ timeout: 5000 }).catch(() => "")).replace(/\s+/g, " ").slice(0, 400);
  log(tag, "page:", JSON.stringify(t), "|", b); }
const go = (u) => page.goto(u, { waitUntil: "domcontentloaded", timeout: 45000 });
const blocked = async () => /Error 1015|rate limited|Access denied|Attention Required|Just a moment|Verify you are human/i.test(await page.title() + " " + (await page.locator("body").innerText().catch(() => "")).slice(0, 400));

// ---------- Maywood Racquets Club (CourtReserve) ----------
async function maywood() {
  const horizon = new Date(nyToday().getTime() + 21 * 864e5);
  await go("https://book.maywoodracquetsclub.com/Online/Public/EmbedCode/8892/58528");
  await page.getByText("Details").first().waitFor({ timeout: 20000 }).catch(() => {});
  await diag("maywood list");
  if (await blocked()) throw new Error("Maywood list blocked");
  log("maywood list loaded");
  const list = await page.evaluate(() => {
    const out = [];
    document.querySelectorAll("a").forEach((a) => {
      if (a.innerText.trim() !== "Details" || !/Events\/Details\/8892\//.test(a.href)) return;
      let c = a; for (let i = 0; i < 6 && c && !/\d{1,2}(st|nd|rd|th),/.test(c.innerText); i++) c = c.parentElement;
      out.push({ href: a.href.split("?")[0], text: c ? c.innerText : "" });
    });
    return out;
  });
  const seen = new Set();
  for (const it of list) {
    const code = it.href.split("/").pop();
    if (seen.has(code)) continue; seen.add(code);
    const lines = it.text.split("\n").map((x) => x.trim()).filter(Boolean);
    const title = lines[1] || lines[0] || "";
    if (!/clinic/i.test(title) || /cardio|rally|intro|hot shots|round robin|private/i.test(title)) continue;
    const dm = it.text.match(/[A-Z][a-z]{2}, ([A-Z][a-z]{2}) (\d{1,2})/); if (!dm) continue;
    const m0 = MON[dm[1].toUpperCase()], d0 = +dm[2], first = new Date(yearFor(m0, d0), m0 - 1, d0);
    if (first > horizon) continue;
    if (late()) { log("maywood time budget used; stopping"); break; }
    await sleep(2500);
    await go(it.href);
    await page.getByText(/Register|Full|Waitlist|Dates/).first().waitFor({ timeout: 15000 }).catch(() => {});
    await diag("maywood detail");
    if (await blocked()) { log("Maywood rate-limited; stopping early"); break; }
    log("maywood", code);
    const tab = page.getByRole("tab", { name: /Dates/ });
    if (await tab.count()) { await tab.first().click().catch(() => {}); await sleep(400); }
    const main = await page.locator("main").innerText({ timeout: 3000 }).catch(() => page.locator("body").innerText({ timeout: 3000 }).catch(() => ""));
    const h1 = await page.locator("h1").first().innerText({ timeout: 3000 }).catch(() => title);
    const r = rangeOf(h1), g = gender(h1);
    const di = main.indexOf("Dates (");
    if (di >= 0) {
      // rows like: "SUN\n13\nDEC\n6:30p - 8p\nFull\n$65.00\nFull"  or  "MON\n14\nDEC\n10:30a - 12p\n$65.00\nRegister"
      const rows = main.slice(di).replace(/\n+/g, " ").split(/(?=\b(?:SUN|MON|TUE|WED|THU|FRI|SAT) \d{1,2} [A-Z]{3}\b)/);
      for (const row of rows) {
        const m = row.match(/^(?:SUN|MON|TUE|WED|THU|FRI|SAT) (\d{1,2}) ([A-Z]{3}) (\d{1,2}(?::\d{2})?[ap])/); if (!m) continue;
        const mo = MON[m[2]], dd = +m[1], date = iso(yearFor(mo, dd), mo, dd);
        out.cls.push({ p: "maywood", date, t: hhmm(m[3]), r, g, st: /\bFull\b/.test(row) ? "wl" : "di", title: h1 });
      }
    } else {
      // single-date event: header shows the date, time and either Register or Full/Join Waitlist
      const m = main.match(/[A-Z][a-z]{2}, ([A-Z][a-z]{2}) (\d{1,2})[a-z]{2}(?: \d{4})?\s*\n\s*(\d{1,2}(?::\d{2})?[ap])/);
      if (m) { const mo = MON[m[1].toUpperCase()], dd = +m[2];
        out.cls.push({ p: "maywood", date: iso(yearFor(mo, dd), mo, dd), t: hhmm(m[3]), r, g, st: /\bFull\b|Join Waitlist/.test(main.slice(0, 600)) ? "wl" : "di", title: h1 }); }
    }
  }
  out.ok.maywood = true;
}

// ---------- PlayByPoint clubs (Tennis Prime, Centercourt) ----------
// Each program page lists "Upcoming sessions": date, time, coach (sometimes missing), then Open / Full / Closed.
async function pbp(p, list, skip) {
  await go(list);
  await page.locator('a[href*="/programs/"]').first().waitFor({ timeout: 20000 }).catch(() => {});
  await diag(p + " list");
  const links = [...new Set(await page.$$eval('a[href*="/programs/"]', (as) => as.map((a) => a.href)))].filter((h) => !skip || !skip.test(h));
  let pages = 0;
  log(p, links.length, "program pages");
  for (const href of links) {
    if (late()) { log(p, "time budget used; stopping"); break; }
    await sleep(1500);
    await go(href);
    await page.getByText(/Event Dates|Upcoming sessions|Pricing/).first().waitFor({ timeout: 15000 }).catch(() => {});
    await diag(p + " program");
    const t = await page.locator("body").innerText();
    const i = t.search(/Event Dates|Upcoming sessions/); if (i < 0) continue;
    pages++;
    const re = /[A-Z][a-z]{2}, ([A-Z][a-z]{2}) (\d{1,2})\s*\n\s*(\d{1,2}:\d{2} [AP]M) - [^\n]+\n(?:(?!Open|Full|Closed)[^\n]*\n)?\s*(Full|Open|Closed)/g;
    let m; const sl = t.slice(i);
    while ((m = re.exec(sl))) {
      if (m[4] === "Closed") continue;
      const mo = MON[m[1].toUpperCase()], dd = +m[2];
      out.cls.push({ p, date: iso(yearFor(mo, dd), mo, dd), t: hhmm(m[3]), r: "", g: "", st: m[4] === "Full" ? "fu" : "di", u: href.split("?")[0] });
    }
  }
  out.ok[p] = pages > 0;
}
const tprime = () => pbp("tprime", "https://fortlee.playbypoint.com/programs?facility_id=571&category=Adult+Clinics&search=&view=grid");
const centercourt = () => pbp("centercourt", "https://centercourtchatham.playbypoint.com/programs?facility_id=1213&category=Adult+Clinics&search=&view=grid", /4-0|4-5|5-0|master-class/);

// ---------- Wilmette Park District (WebTrac) ----------
async function wilmette() {
  for (const kw of ["316015", "316018", "316019", "316020"]) {
    if (late()) break;
    await sleep(1500);
    await go(`https://ilwilmetteweb.myvscloud.com/webtrac/web/search.html?Action=Start&module=AR&display=Detail&keyword=${kw}`);
    await sleep(2500);
    const sn = page.getByText("Search Now", { exact: true });
    if (await sn.count()) await sn.first().click().catch(() => {});
    await page.locator("table").first().waitFor({ state: "attached", timeout: 15000 }).catch(() => {});
    await diag("wilmette");
    if (await blocked()) { log("wilmette blocked for", kw); continue; }
    const rows = await page.$$eval("table tr", (trs) => trs.map((r) => [...r.cells].map((c) => c.textContent.replace(/\s+/g, " ").trim())));
    for (const c of rows) {
      if (c.length < 4) continue;
      const av = c[1].replace("Availability", "").trim(), id = c[2].replace("Activity #", "").trim();
      if (!/^\d{6}-\d{2}$/.test(id)) continue;
      out.sec[id] = /wait/i.test(av) ? "wl" : /full|closed/i.test(av) ? "fu" : /avail/i.test(av) ? "op" : "";
    }
  }
  out.ok.wilmette = Object.keys(out.sec).length > 0;
}

// From GitHub's machines, PlayByPoint (Tennis Prime, Centercourt) shows a Cloudflare bot check and CourtReserve (Maywood)
// answers 403 on class pages (Dec 12). We don't try to get around those checks: by default this job reads only Wilmette,
// and the daily refresh (run in a normal browser) writes the other clubs into status.json, which this job keeps.
const CLUBS = (process.env.CLUBS || "wilmette").split(",");
for (const [name, fn, min] of [["wilmette", wilmette, 3], ["tprime", tprime, 3], ["centercourt", centercourt, 4], ["maywood", maywood, 7]].filter((x) => CLUBS.includes(x[0]))) {
  budget(min); log("start", name);
  try { await fn(); } catch (e) { out.ok[name] = false; log(name, "failed:", String(e).slice(0, 200)); }
  log("done", name, out.ok[name]);
}
await browser.close();

// Keep last good data for a source that failed this time, so one bad run doesn't wipe the marks.
if (existsSync(OUT)) {
  try {
    const prev = JSON.parse(readFileSync(OUT, "utf8"));
    for (const p of ["maywood", "tprime", "centercourt"]) if (!out.ok[p]) out.cls.push(...(prev.cls || []).filter((x) => x.p === p));
    out.sec = out.ok.wilmette ? { ...(prev.sec || {}), ...out.sec } : prev.sec || {}; // a blocked search keeps its old marks
    out.prev = { ...(prev.prev || {}) };
    for (const p of ["maywood", "tprime", "centercourt", "wilmette"]) {
      out.prev[p] = out.ok[p] ? out.ck : (prev.prev || {})[p] || null;
      if (!CLUBS.includes(p)) out.ok[p] = !!(prev.ok || {})[p]; // not read here: keep what the daily refresh wrote
    }
  } catch { /* first run */ }
} else out.prev = Object.fromEntries(["maywood", "tprime", "centercourt", "wilmette"].map((p) => [p, out.ok[p] ? out.ck : null]));

out.cls.sort((a, b) => (a.p + a.date + a.t).localeCompare(b.p + b.date + b.t));
writeFileSync(OUT, JSON.stringify(out, null, 1) + "\n");
console.log(`maywood ${out.ok.maywood} tprime ${out.ok.tprime} centercourt ${out.ok.centercourt} wilmette ${out.ok.wilmette}; ${out.cls.length} dated classes, ${Object.keys(out.sec).length} sections`);
