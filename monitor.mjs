// teachmore.lk notice monitor
// Checks the Department of Examinations (news, exam calendars/timetables, online applications, results),
// Ministry of Education and UGC.
// For each NEW notice it (1) sends a phone push via ntfy and (2) optionally creates a WordPress DRAFT.
// Seen notices are stored in state.json, so each notice is reported only once.
//
// Environment (GitHub Actions secrets):
//   NTFY_TOPIC         required – your private ntfy topic name (long random text)
//   WP_USER            optional – WordPress username (for drafts)
//   WP_APP_PASSWORD    optional – WordPress Application Password (for drafts)
//   DRY_RUN=1          optional – print what would happen, send nothing, save nothing
//   SEED=1             optional – record everything now on the sites as seen, send nothing
import { readFile, writeFile } from "node:fs/promises";

const STATE_FILE = new URL("./state.json", import.meta.url);
const UA = "Mozilla/5.0 (compatible; teachmore-monitor/1.0)";
const SITE = "https://1teachmore.lk";
const DRY = process.env.DRY_RUN === "1";
const SEED = process.env.SEED === "1";
const DAY = 24 * 3600 * 1000;
const MAX_AGE = 14 * DAY;      // a notice with a date is new only if it is at most this old
const FAIL_ALERT = 1 * DAY;    // warn once when a site could not be checked for this long
// Notices whose titles match this are ignored (procurement noise)
const SKIP = /procurement|tender|bid[s]?\b|quotation|refurbishment|supply of|purchase of|lease/i;

const clean = (s = "") =>
  String(s)
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&#8211;|&ndash;/g, "–").replace(/&#8217;|&rsquo;/g, "’")
    .replace(/&quot;/g, '"').replace(/&#039;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/\s+/g, " ").trim();

async function get(url, timeoutMs = 45000) {
  // ugc.ac.lk sends broken gzip data, so ask every site for uncompressed pages
  const res = await fetch(url, { headers: { "User-Agent": UA, "Accept-Encoding": "identity" }, signal: AbortSignal.timeout(timeoutMs) });
  // ugc.ac.lk also answers 500 but still sends the full page, so accept any body
  return res.text();
}

// ── Sources ────────────────────────────────────────────────────────────────
async function doeList(type, prefix, source) {
  const base = "https://www.doenets.lk";
  const json = JSON.parse(await get(`${base}/cms/api/resources?isEnabled=1&rowCount=15&type=${type}`));
  return json.resources.map((r) => {
    const links = [];
    for (const l of r.links || [])
      for (const [lang, path] of Object.entries(l.link || {}))
        if (path) links.push({ label: `PDF (${({ en: "English", si: "Sinhala", ta: "Tamil" })[lang] || lang})`, url: encodeURI(path.startsWith("http") ? path : base + path) });
    // Many titles are only "Special Notice"; the description says which exam it is
    const full = (lang) => [clean(r.title?.[lang]), clean(r.description?.[lang]).slice(0, 250)].filter(Boolean).join(" – ");
    return {
      id: `${prefix}-${r.id}`,
      source,
      title: full("en") || full("si") || full("ta"),
      titleSi: full("si"),
      titleTa: full("ta"),
      url: links[0]?.url || base,
      date: r.created_date,
      links,
    };
  });
}
const doe = () => doeList("NEWS", "doe", "Department of Examinations");
const exc = () => doeList("EXCA", "exc", "Exam Calendar / Timetable (DoE)");

// WordPress JSON gives a reliable ID for every post. (The RSS feed has no ID for many posts.)
async function moe() {
  const text = await get("https://moe.gov.lk/en/wp-json/wp/v2/posts?per_page=15&_fields=id,date_gmt,link,title");
  let posts;
  try {
    posts = JSON.parse(text);
  } catch {
    throw new Error(`no JSON from moe.gov.lk, got: ${clean(text).slice(0, 120) || "empty page"}`);
  }
  if (!Array.isArray(posts)) throw new Error(`moe.gov.lk refused: ${posts?.message || "unknown"}`);
  return posts.map((p) => ({
    id: `moe-${p.id}`,
    source: "Ministry of Education",
    title: clean(p.title?.rendered),
    url: p.link,
    date: p.date_gmt + "Z",
    links: [{ label: "Notice page", url: p.link }],
  }));
}

async function ugc() {
  const base = "https://www.ugc.ac.lk";
  const html = await get(`${base}/`);
  const seen = new Map();
  for (const m of html.matchAll(/<a[^>]+href="(\/index\.php\?option=com_content&amp;view=article&amp;id=(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const [, href, id, text] = m;
    const title = clean(text);
    if (!title || seen.has(id)) continue;
    const url = base + href.replace(/&amp;/g, "&");
    seen.set(id, { id: `ugc-${id}`, source: "University Grants Commission", title, url, date: "", links: [{ label: "Notice page", url }] });
  }
  return [...seen.values()];
}

// Online exam applications (onlineexams.gov.lk) – each open application is a "job" with an increasing number
async function oex() {
  const html = await get("https://onlineexams.gov.lk/index.php/welcome");
  const seen = new Map();
  for (const [, id, text] of html.matchAll(/href="https:\/\/onlineexams\.gov\.lk\/index\.php\/welcome\/job\/(\d+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const title = clean(text);
    if (!title || seen.has(id)) continue;
    const url = `https://onlineexams.gov.lk/index.php/welcome/job/${id}`;
    seen.set(id, { id: `oex-${id}`, source: "Online Exam Applications (DoE)", title, url, date: "", links: [{ label: "Apply / details", url }] });
  }
  return [...seen.values()];
}

// Results publishing (results.exams.gov.lk) – each published exam has an increasing examSessionId
async function res() {
  const html = await get("http://www.results.exams.gov.lk/home.htm");
  const seen = new Map();
  for (const [form] of html.matchAll(/<form[^>]+viewresultsforexam[\s\S]*?<\/form>/g)) {
    const id = (form.match(/name="examSessionId" value="(\d+)"/) || [])[1];
    const title = clean((form.match(/name="typeTitle" value="([^"]*)"/) || [])[1]);
    if (!id || !title || seen.has(id)) continue;
    const url = "http://www.results.exams.gov.lk/home.htm";
    seen.set(id, { id: `res-${id}`, source: "Exam Results Released (DoE)", title: `Results: ${title}`, url, date: "", links: [{ label: "Check results", url }] });
  }
  return [...seen.values()];
}

// ── Actions ────────────────────────────────────────────────────────────────
async function notify(n) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) throw new Error("NTFY_TOPIC is not set");
  const body = {
    topic,
    title: `🆕 ${n.source}`,
    message: [n.title, n.titleTa, n.titleSi].filter(Boolean).join("\n"),
    click: n.url,
    tags: ["mega"],
    priority: 4,
    actions: n.draftUrl ? [{ action: "view", label: "Open draft", url: n.draftUrl }] : undefined,
  };
  if (DRY) return console.log("  [dry] ntfy:", body.title, "|", n.title), true;
  const res = await fetch("https://ntfy.sh/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) console.warn("  ntfy failed:", res.status, await res.text());
  return res.ok;
}

async function draft(n) {
  const { WP_USER, WP_APP_PASSWORD } = process.env;
  if (!WP_USER || !WP_APP_PASSWORD) return null;
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const content = [
    `<p><strong>⚠️ AUTO-DRAFT – not for publishing as is.</strong> Source notice found by the teachmore.lk monitor. Send the PDF/notice to Claude to write the full article, then replace this text.</p>`,
    `<ul><li><strong>Source:</strong> ${esc(n.source)}</li>${n.date ? `<li><strong>Published:</strong> ${esc(n.date)}</li>` : ""}`,
    `<li><strong>English:</strong> ${esc(n.title)}</li>${n.titleSi ? `<li><strong>Sinhala:</strong> ${esc(n.titleSi)}</li>` : ""}${n.titleTa ? `<li><strong>Tamil:</strong> ${esc(n.titleTa)}</li>` : ""}</ul>`,
    `<p>${n.links.map((l) => `<a href="${esc(l.url)}">${esc(l.label)}</a>`).join(" · ")}</p>`,
  ].join("\n");
  if (DRY) return console.log("  [dry] wp draft:", n.title), null;
  const res = await fetch(`${SITE}/wp-json/wp/v2/posts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": UA,
      Authorization: "Basic " + Buffer.from(`${WP_USER}:${WP_APP_PASSWORD}`).toString("base64"),
    },
    body: JSON.stringify({ title: `[DRAFT] ${n.title}`, content, status: "draft" }),
  });
  if (!res.ok) {
    console.warn("  wp draft failed:", res.status, (await res.text()).slice(0, 200));
    return null;
  }
  const post = await res.json();
  return `${SITE}/wp-admin/post.php?post=${post.id}&action=edit`;
}

// ── Main ───────────────────────────────────────────────────────────────────
const state = JSON.parse(await readFile(STATE_FILE, "utf8").catch(() => '{"seen":{}}'));
const firstRun = Object.keys(state.seen).length === 0;
let newCount = 0;

// What counts as new:
//  - notices with a date (DoE, MoE): not seen before and at most 14 days old. Their IDs are given when
//    the draft is made, so a notice published later can have a LOWER number than one already seen.
//  - notices without a date (UGC, applications, results): only an ID ABOVE the highest one already seen.
//    This stops false alarms when the UGC homepage shows a rotating set of OLD notices.
const num = (id) => Number(String(id).split("-")[1]) || 0;
state.max ??= {};
state.failing ??= {};
const HOME = { doe: "https://www.doenets.lk/news", exc: "https://www.doenets.lk/examcalendar", moe: "https://moe.gov.lk/en/", ugc: "https://www.ugc.ac.lk/", oex: "https://onlineexams.gov.lk/", res: "http://www.results.exams.gov.lk/home.htm" };
for (const id of Object.keys(state.seen)) {
  const src = id.split("-")[0];
  state.max[src] = Math.max(state.max[src] || 0, num(id));
}

for (const [name, fn] of [["DoE", doe], ["EXC", exc], ["MoE", moe], ["UGC", ugc], ["OEX", oex], ["RES", res]]) {
  const src = name.toLowerCase();
  let items = [];
  try {
    items = await fn();
    console.log(`${name}: ${items.length} items`);
    // an empty list is normal only for online applications; elsewhere the page was blocked or has changed
    if (!items.length && src !== "oex") throw new Error("page opened but no notices were found");
    delete state.failing[src];
  } catch (e) {
    console.warn(`${name}: check failed – ${e.message}`);
    const f = (state.failing[src] ??= { since: new Date().toISOString() });
    if (!f.alerted && !SEED && Date.now() - Date.parse(f.since) >= FAIL_ALERT) {
      const ok = await notify({ source: `⚠️ Monitor: ${name} not checked`, title: `The monitor could not read ${name} since ${f.since.slice(0, 10)}. Check that site by hand. Reason: ${e.message}`, url: HOME[src] })
        .catch((err) => (console.warn("  notify error:", err.message), false));
      if (ok) f.alerted = true;
    }
    continue; // one site down must not stop the others
  }
  const newSource = !(src in state.max); // a source added later: record silently on its first check
  const highWater = state.max[src] || 0;
  for (const n of items) {
    if (!n.title || state.seen[n.id]) continue;
    state.seen[n.id] = new Date().toISOString();
    state.max[src] = Math.max(state.max[src] || 0, num(n.id));
    if (SEED || firstRun || newSource || SKIP.test(n.title)) continue; // first check only records what already exists
    const published = Date.parse(n.date || "");
    if (published ? Date.now() - published > MAX_AGE : num(n.id) <= highWater) continue; // an older notice – not new
    newCount++;
    console.log(`NEW ${n.id}: ${n.title}`);
    n.draftUrl = await draft(n).catch((e) => (console.warn("  draft error:", e.message), null));
    const sent = await notify(n).catch((e) => (console.warn("  notify error:", e.message), false));
    if (!sent && !n.draftUrl) { // not delivered: forget it, so the next run tries again
      delete state.seen[n.id];
      state.max[src] = highWater;
    }
  }
}

// ── Dated reminders (reminders.json) ──────────────────────────────────────
// Each reminder is sent once, on or after its date (Sri Lanka time).
const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const reminders = JSON.parse(await readFile(new URL("./reminders.json", import.meta.url), "utf8").catch(() => "[]"));
state.reminded ??= {};
for (const r of reminders) {
  if (SEED || !r.id || !r.date || r.date > today || state.reminded[r.id]) continue;
  console.log(`REMINDER ${r.id}: ${r.title}`);
  try {
    if (DRY) console.log("  [dry] ntfy reminder:", r.title);
    else {
      const topic = process.env.NTFY_TOPIC;
      const res = await fetch("https://ntfy.sh/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic, title: r.title, message: r.message, click: r.url, tags: ["alarm_clock"], priority: 4 }),
      });
      if (!res.ok) throw new Error(`ntfy ${res.status}`);
    }
    state.reminded[r.id] = new Date().toISOString();
  } catch (e) {
    console.warn("  reminder failed:", e.message); // not marked as sent, so it retries next run
  }
}

if (!DRY) await writeFile(STATE_FILE, JSON.stringify(state, null, 1) + "\n");
console.log(firstRun ? "First run: existing notices recorded, no alerts sent." : `Done – ${newCount} new notice(s).`);
