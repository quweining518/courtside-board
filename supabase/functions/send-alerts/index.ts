// Sends due booking-open alerts and "a spot opened" alerts (phone push + optional email). Called every 5 minutes by pg_cron
// (see supabase/alerts-cron.sql). Secrets: VAPID_PRIVATE_KEY (Edge Function secret). Optional: BREVO_API_KEY, ALERT_FROM_EMAIL.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase. Never logs email addresses or keys.
// Public on purpose (called by pg_cron without a token): it returns no data and only sends alerts that are already due.
import { sendPush, vapidKey } from "./push.ts";

const VPUB = "BGcCsLAFQ07KiUkj5ZHNXZG4jwvf8dqZTcyfQqHTBXPXRG7DdS4iegXOGq4UPzNmMOKsgdH7XNlt7E-mUSdQeUA";
const SITE = "https://courtsideboard.github.io/";
const pick = (v?: string) => { const m = String(v || "").match(/[A-Za-z0-9_-]{40,}/g); return m ? m[m.length - 1] : ""; };
const esc = (s: string) => String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

Deno.serve(async () => {
  const URL_ = Deno.env.get("SUPABASE_URL")!, KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const VPRIV = pick(Deno.env.get("VAPID_PRIVATE_KEY")), BREVO = Deno.env.get("BREVO_API_KEY"), FROM = Deno.env.get("ALERT_FROM_EMAIL");
  let vk = null; if (VPRIV) try { vk = await vapidKey(VPUB, VPRIV); } catch { console.log("VAPID_PRIVATE_KEY is not a valid key."); }
  const mailOn = !!(BREVO && FROM);
  const out = (o: unknown) => new Response(JSON.stringify(o), { headers: { "Content-Type": "application/json" } });
  if (!vk && !mailOn) return out({ ok: false, why: "No alert channel set up; alerts stay queued." });

  const H = { apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json" };
  const rest = async (path: string, opt: RequestInit = {}) => {
    const r = await fetch(URL_ + "/rest/v1/" + path, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
    if (!r.ok) throw new Error(path.split("?")[0] + " " + r.status);
    return r.status === 204 ? null : r.json();
  };
  const now = new Date(), until = new Date(now.getTime() + 2 * 60e3).toISOString(), since = new Date(now.getTime() - 6 * 3600e3).toISOString();
  let due;
  // Claim due alerts in one step (sets sent_at), so two runs can't send the same alert twice.
  // Spot alerts (key sp|...) are not time-based: their fire_at is when the class starts, so they're left out here.
  try { due = await rest(`reminders?sent_at=is.null&key=not.like.sp%7C*&fire_at=lte.${until}&fire_at=gte.${since}`,
    { method: "PATCH", body: JSON.stringify({ sent_at: now.toISOString() }), headers: { Prefer: "return=representation" } }); }
  catch (e) { console.log(String(e)); return out({ ok: false, why: String(e) }); }
  let spots = 0;
  try { const sp = await spotOpen(rest, now); spots = sp.length; due.push(...sp); } catch (e) { console.log("spot check failed", String(e).slice(0, 160)); }
  if (!due.length) return out({ ok: true, due: 0, mailOn });

  const users = [...new Set(due.map((r: any) => r.user_id))];
  const subs = vk ? await rest(`push_subs?select=*&user_id=in.(${users.join(",")})`) : [];
  const emails: Record<string, string> = {};
  if (mailOn) for (const u of users) { try { const r = await fetch(URL_ + "/auth/v1/admin/users/" + u, { headers: H }); if (r.ok) emails[u as string] = (await r.json()).email; } catch { /* skip */ } }
  let pushed = 0, mailed = 0, gone = 0, mailErr = "";
  for (const r of due) {
    for (const s of subs.filter((x: any) => x.user_id === r.user_id)) {
      try {
        const st = await sendPush(s, { title: r.title, body: r.body, url: r.url || SITE, tag: r.key }, vk, SITE);
        if (st >= 200 && st < 300) pushed++;
        else if (st === 404 || st === 410) { await rest(`push_subs?id=eq.${s.id}`, { method: "DELETE" }).catch(() => {}); gone++; }
        else console.log("push service answered", st);
      } catch (e) { console.log("push failed", String(e).slice(0, 120)); }
    }
    if (r.email_ok && mailOn && emails[r.user_id]) {
      const link = r.url || SITE;
      const res = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": BREVO!, "Content-Type": "application/json" },
        body: JSON.stringify({ sender: { name: "Courtside Board", email: FROM }, to: [{ email: emails[r.user_id] }], subject: r.title,
          htmlContent: `<p>${esc(r.body)}</p><p><a href="${esc(link)}">Book now</a></p><p style="color:#777;font-size:12px">You asked Courtside Board to alert you. Turn alerts off in the app (tap the class in This week) or untick "Also email me booking alerts" in Account. <a href="${SITE}">Open the app</a></p>` }) }).catch(() => null);
      if (res && res.ok) mailed++;
      else { const t = res ? (await res.text().catch(() => "")).replace(/[^\s"]+@[^\s"]+/g, "[email]").slice(0, 200) : "no response"; mailErr = (res ? res.status + " " : "") + t; console.log("Brevo refused the email:", mailErr); }
    } else if (r.email_ok && mailOn && !emails[r.user_id]) { mailErr = "could not look up the user's email"; console.log(mailErr); }
  }
  console.log(`Sent ${pushed} push, ${mailed} email, removed ${gone} expired device(s).`);
  return out({ ok: true, due: due.length, spots, pushed, mailed, gone, mailOn, ...(mailErr ? { mailErr } : {}) });
});

// "A spot opened" alerts. Keys: sp|<club>|<yyyy-mm-dd>|<HH:MM>[|<NTRP range>|<f/m>] (Maywood), sp|centercourt|...|<program slug>,
// sp|tprime|<date>|<time>, sp|wilmette|sec|<section>. status.json is written by the spots job several times a day.
// Fires only when every matching class in fresh data is bookable (di = drop-in open, op = spots open).
async function spotOpen(rest: (p: string, o?: RequestInit) => Promise<any>, now: Date) {
  const want = await rest(`reminders?select=id,key&sent_at=is.null&key=like.sp%7C*&fire_at=gt.${now.toISOString()}`);
  if (!want.length) return [];
  const r = await fetch(SITE + "status.json?t=" + now.getTime(), { headers: { "Cache-Control": "no-cache" } });
  if (!r.ok) return [];
  const J = await r.json(), fresh = (p: string) => J.ok?.[p] && J.prev?.[p] && now.getTime() - Date.parse(J.prev[p]) < 12 * 3600e3;
  const open = (st: string) => st === "di" || st === "op";
  const ids: string[] = [];
  for (const w of want) {
    const [, p, a, b, c, d] = String(w.key).split("|");
    if (!fresh(p)) continue;
    if (p === "wilmette") { if (a === "sec" && open(J.sec?.[b])) ids.push(w.id); continue; }
    let C = (J.cls || []).filter((x: any) => x.p === p && x.date === a && x.t === b);
    if (p === "maywood") { C = C.filter((x: any) => x.r === (c || "")); if (C.length > 1 && d) C = C.filter((x: any) => x.g === d); }
    if (p === "centercourt" && c) C = C.filter((x: any) => String(x.u || "").endsWith("/" + c));
    if (C.length && C.every((x: any) => open(x.st))) ids.push(w.id);
  }
  if (!ids.length) return [];
  return await rest(`reminders?id=in.(${ids.join(",")})&sent_at=is.null`,
    { method: "PATCH", body: JSON.stringify({ sent_at: now.toISOString() }), headers: { Prefer: "return=representation" } });
}
