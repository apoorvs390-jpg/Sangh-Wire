// Sangh Wire — news function
// Free & unlimited: Google News RSS on every Refresh (no API key needed)
// + daily SerpAPI results saved by GitHub Actions in data/serp.json (no quota used by clicks)
// Last 7 days by default (page can choose 15 or 30). Works on Vercel (/api/news) and Netlify (netlify/functions/news.mjs).

import { webcrypto } from "node:crypto";
if (!globalThis.crypto) globalThis.crypto = webcrypto;
import { PEOPLE, DIRECT_SITES, parseDate } from "../lib/shared.js";
import { isAuthed } from "../lib/auth.js";

const CACHE_TTL = 5 * 60 * 1000;   // 5 min saved copy, avoids hammering Google News
globalThis.__SW_CACHE = globalThis.__SW_CACHE || {};

async function handler(req) {
  const NOW = Date.now();
  // time window chosen on the page: 7, 15 or 30 days (default 7)
  const DAYS = [7, 15, 30].includes(+new URL(req.url).searchParams.get("days")) ? +new URL(req.url).searchParams.get("days") : 7;
  const MAX_AGE_MS = DAYS * 24 * 60 * 60 * 1000;
  const json = (obj) => new Response(JSON.stringify(obj), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });

  // password check (also done by middleware / edge function; this guards direct function URLs)
  if (!(await isAuthed(req))) {
    return new Response(JSON.stringify({ error: "Login required", login: true }), {
      status: 401, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
    });
  }

  const url = new URL(req.url);
  const pk = url.searchParams.get("person");
  const fresh = url.searchParams.get("fresh") === "1";
  const cacheKey = (pk || "all") + ":" + DAYS;
  const hit = globalThis.__SW_CACHE[cacheKey];
  if (hit && !fresh && NOW - hit.ts < CACHE_TTL) {
    return json({ ...hit.payload, cached: true });
  }

  const ageDays = (d) => { const t = parseDate(d, NOW); return t === null ? null : (NOW - t) / 86400000; };
  const isRecent = (d) => { const t = parseDate(d, NOW); return t !== null && NOW - t <= MAX_AGE_MS && t - NOW < 86400000; };

  // ---------- Google News RSS (free) ----------
  const decode = (s) => String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, "&");
  const tag = (block, name) => {
    const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
    return m ? decode(m[1]).trim() : null;
  };

  // Google answers 429 when asked too fast: wait a little and try again
  async function fetchRetry(url, headers) {
    let r;
    for (let attempt = 0; attempt < 3; attempt++) {
      r = await fetch(url, { signal: AbortSignal.timeout(8000), headers });
      if (r.status !== 429 && r.status !== 503) return r;
      await new Promise((res) => setTimeout(res, 1200 * (attempt + 1)));
    }
    return r;
  }

  // ---------- Bing News RSS (second engine) ----------
  async function searchBing(q, hl, errors, trust = false) {
    const params = new URLSearchParams({ q, format: "rss", setmkt: hl === "hi" ? "hi-IN" : "en-IN", qft: DAYS <= 7 ? 'interval="8"' : 'interval="9"' });
    try {
      const r = await fetchRetry(`https://www.bing.com/news/search?${params}`, { "User-Agent": "Mozilla/5.0 (compatible; SanghWire/1.0)" });
      if (!r.ok) { errors.push(`Bing HTTP ${r.status}`); return []; }
      const xml = await r.text();
      const out = [];
      for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const b = m[1];
        const title = (tag(b, "title") || "").trim();
        const pubDate = tag(b, "pubDate");
        if (!title || !isRecent(pubDate)) continue;
        let link = tag(b, "link") || "#";
        try { const u = new URL(link).searchParams.get("url"); if (u) link = u; } catch {}
        const desc = (tag(b, "description") || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
        out.push({ title, link, pubDate, source: tag(b, "News:Source") || null, ageDays: ageDays(pubDate),
          snippet: desc.slice(0, 300) || null, trusted: trust, _text: `${title} ${desc}` });
      }
      return out;
    } catch (e) { errors.push(`Bing: ${String(e.message || e).slice(0, 80)}`); return []; }
  }

  async function searchRss(q, hl, errors, trust = false) {
    const lang = hl === "hi"
      ? { hl: "hi", gl: "IN", ceid: "IN:hi" }
      : { hl: "en-IN", gl: "IN", ceid: "IN:en" };
    const params = new URLSearchParams({ q: q.replace(/when:7d/g, `when:${DAYS}d`), ...lang });
    try {
      const r = await fetchRetry(`https://news.google.com/rss/search?${params}`, { "User-Agent": "Mozilla/5.0 (compatible; SanghWire/1.0)" });
      if (!r.ok) { errors.push(`Google News HTTP ${r.status}`); return []; }
      const xml = await r.text();
      const out = [];
      for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const b = m[1];
        const source = tag(b, "source");
        let title = tag(b, "title") || "";
        if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3));
        const pubDate = tag(b, "pubDate");
        if (!title || !isRecent(pubDate)) continue;
        let snippet = (tag(b, "description") || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
        if (snippet.includes(title.slice(0, 40))) snippet = ""; // Google just repeats the headline here
        out.push({
          title: title.trim(), link: tag(b, "link") || "#", pubDate, source,
          ageDays: ageDays(pubDate), snippet: snippet || null, trusted: trust,
        });
      }
      return out;
    } catch (e) {
      errors.push(String(e.message || e).slice(0, 120));
      return [];
    }
  }

  // ---------- Direct site search feeds (sites Google News does not index) ----------
  // Each site's own WordPress search feed: https://site/?s=term&feed=rss2
  async function searchSite(base, term, errors) {
    const host = new URL(base).hostname.replace(/^www\./, "");
    try {
      const r = await fetch(`${base}/?${new URLSearchParams({ s: term, feed: "rss2" })}`, {
        signal: AbortSignal.timeout(7000), redirect: "follow",
        headers: { "User-Agent": "Mozilla/5.0 (compatible; SanghWire/1.0)", "Accept": "application/rss+xml, application/xml, text/xml, */*" },
      });
      if (!r.ok) { errors.push(`${host} HTTP ${r.status}`); return []; }
      const xml = await r.text();
      if (!/<item[\s>]/i.test(xml)) return [];
      const strip = (h) => String(h || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const out = [];
      for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const b = m[1];
        const title = (tag(b, "title") || "").trim();
        const pubDate = tag(b, "pubDate");
        if (!title || !isRecent(pubDate)) continue;
        const desc = strip(tag(b, "description"));
        const full = strip(tag(b, "content:encoded"));
        out.push({
          title, link: tag(b, "link") || "#", pubDate, source: host,
          ageDays: ageDays(pubDate), snippet: desc.slice(0, 300) || null,
          _text: `${title} ${desc} ${full.slice(0, 800)}`, // name must appear in the headline or opening of the article
        });
      }
      return out;
    } catch (e) {
      errors.push(`${host}: ${String(e.message || e).slice(0, 80)}`);
      return [];
    }
  }

  // Run searches in small batches (Google throttles big bursts) inside a time budget.
  // Vercel allows 30s for this function (see vercel.json); Netlify's default is 10s, so keep it short there.
  const BUDGET_MS = process.env.VERCEL ? 22000 : 8500;
  const POOL = 5;
  async function runQueries(queries, errors, siteTerms = [], prog = {}, bingQueries = []) {
    const collected = [];
    const tasks = [];
    // priority sources (ANI, IANS, UNI, PTI, Samvad, BBC Hindi, Caravan) go first so the time budget never cuts them off
    const prioFirst = (arr) => [...arr.filter((x) => x.prio), ...arr.filter((x) => !x.prio)];
    const pq = prioFirst(queries), pb = prioFirst(bingQueries);
    for (const { q, hl, trust, prio } of pq.filter((x) => x.prio))
      tasks.push(() => searchRss(q, hl, errors, !!trust).then((r) => { collected.push(...r); }));
    for (const { q, hl, trust } of pb.filter((x) => x.prio))
      tasks.push(() => searchBing(q, hl, errors, !!trust).then((r) => { collected.push(...r); }));
    for (const { q, hl, trust } of pq.filter((x) => !x.prio))
      tasks.push(() => searchRss(q, hl, errors, !!trust).then((r) => { collected.push(...r); }));
    for (const { q, hl, trust } of pb.filter((x) => !x.prio))
      tasks.push(() => searchBing(q, hl, errors, !!trust).then((r) => { collected.push(...r); }));
    for (const base of DIRECT_SITES) for (const term of siteTerms)
      tasks.push(() => searchSite(base, term, errors).then((r) => { collected.push(...r); }));
    prog.total = tasks.length; prog.done = 0;
    const deadline = Date.now() + BUDGET_MS;
    let next = 0;
    const worker = async () => {
      while (next < tasks.length && Date.now() < deadline) { const t = tasks[next++]; await t(); prog.done++; }
    };
    let timer;
    await Promise.race([
      Promise.allSettled(Array.from({ length: POOL }, worker)),
      new Promise((res) => { timer = setTimeout(res, BUDGET_MS); }),
    ]);
    clearTimeout(timer);
    if (prog.done < prog.total) errors.push(`${prog.total - prog.done} searches did not finish in time`);
    return collected.slice();
  }

  // ---------- daily SerpAPI results (saved file, no quota used here) ----------
  let serp = null;
  try {
    const r = await fetch(new URL(`/data/serp.json?t=${Math.floor(NOW / 600000)}`, url), {
      signal: AbortSignal.timeout(4000),
      headers: { cookie: req.headers.get("cookie") || "" }, // pass the login through the password gate
    });
    if (r.ok) serp = await r.json();
  } catch { /* file missing or unreachable — RSS alone still works */ }

  // ---------- classification ----------
  const SPEECH_KW = ["speech","address","says","said","statement","warns","urges","calls","remarks","lecture","hails","flags","tells","stresses","emphasi","asserts","appeals","advocates","highlights","underscores","message","advice","pitches","reiterates","slams","bats for","भाषण","संबोधन","बोले","कहा","बयान","संदेश","आह्वान","अपील","बताया","मंत्र","साक्षात्कार"];
  const PROGRAM_KW = ["visit","tour","program","programme","schedule","scheduled","upcoming","inaugurat","attend","arrives","reaches","to address","to visit","कार्यक्रम","दौरा","पहुंचे","पहुंचेंगे","आगामी","आगमन","प्रवास","शिविर","समारोह"];
  const INTERVIEW_KW = ["interview","podcast","exclusive","in conversation","speaks to","talks to","साक्षात्कार","बातचीत","पॉडकास्ट"];
  const ORG_KW = ["rss","sangh","meeting","nagpur","pratinidhi","anniversary","vijayadashami","shakha","swayamsevak","karyakari","baithak","seva","शताब्दी","बैठक","संघ","स्वयंसेवक","विजयादशमी","शाखा","आरएसएस"];
  const has = (lo, list) => list.some((k) => lo.includes(k));

  function matchesPerson(it, p) {
    let lo = (it._text || (it.title + " " + (it.snippet || ""))).toLowerCase();
    // "Sah-Sarkaryavah" / joint general secretary is a different office-bearer, not the Sarkaryavah
    lo = lo.replace(/sah[\s-]*sar[ak]*ary?a?w?ah|sah[\s-]*sarkaryavah|सह[\s-]*सरकार्यवाह|joint general secretary|joint gen\.? sec\w*/g, " ");
    if (p.key === "hosabale" && /sarkarya(v|w)ah|सरकार्यवाह/.test(lo)) return true;
    // NOTE: no "trusted" bypass any more. Every item (Google, Bing, direct site, SerpAPI) must actually
    // contain the person's name in its headline / snippet / opening text, otherwise it is dropped.
    if (has(lo, p.strong)) return true;
    return p.weak.length > 0 && has(lo, p.weak) && has(lo, p.weakNeeds);
  }
  function isSpeech(it, p) {
    const lo = it.title.toLowerCase();
    if (has(lo, SPEECH_KW)) return true;
    return has(lo, p.strong) && /[:“‘"]/.test(it.title);
  }

  // ---------- de-duplication ----------
  const STOP = new Set(["a","an","the","in","on","at","to","of","for","and","or","is","are","was","were","by","with","be","been","has","have","had","will","says","said","rss","news","india",
    "mohan","bhagwat","bhagvat","dattatreya","dattatrey","hosabale","hosbale","sarsanghchalak","sarkaryavah","chief","ji","dr","मोहन","भागवत","दत्तात्रेय","होसबाले","होसबोले","सरसंघचालक","सरकार्यवाह","संघ","प्रमुख"]);
  const slug = (t) => t.toLowerCase().replace(/[^\w\sऀ-ॿ]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));
  function sim(a, b) {
    const sa = new Set(slug(a)), sb = new Set(slug(b));
    if (!sa.size || !sb.size) return 0;
    let c = 0; for (const w of sa) if (sb.has(w)) c++;
    return c >= 3 ? c / Math.min(sa.size, sb.size) : 0; // need 3+ shared story words, so different stories are not merged
  }
  function dedupe(items) {
    const groups = [];
    for (const item of items) {
      let hit = false;
      for (const g of groups) {
        if (sim(item.title, g.rep.title) >= 0.6) {
          g.sources.push({ name: item.source, link: item.link });
          if ((item.ageDays ?? 999) < (g.rep.ageDays ?? 999)) g.rep = item;
          hit = true; break;
        }
      }
      if (!hit) groups.push({ rep: item, sources: [{ name: item.source, link: item.link }] });
    }
    return groups.map((g) => ({
      ...g.rep,
      allSources: [...new Map(g.sources.filter((s) => s.name).map((s) => [s.name, s])).values()].slice(0, 5),
      sourceCount: g.sources.length,
    }));
  }
  const urlDedupe = (arr) => { const seen = new Set(); return arr.filter((i) => { const k = (i.link || "").split("?")[0]; return seen.has(k) ? false : (seen.add(k), true); }); };

  // ---------- run ----------
  const targets = pk && PEOPLE[pk] ? { [pk]: { ...PEOPLE[pk], key: pk } } : Object.fromEntries(Object.entries(PEOPLE).map(([k, v]) => [k, { ...v, key: k }]));
  const result = {};

  await Promise.all(Object.entries(targets).map(async ([key, p]) => {
    const errors = [];
    const prog = {};
    const rss = await runQueries(p.rssQueries, errors, p.feedTerms || [], prog, p.bingQueries || []);
    const daily = ((serp && serp.people && serp.people[key]) || [])
      .filter((i) => i && i.title && isRecent(i.pubDate))
      .map((i) => ({ ...i, ageDays: ageDays(i.pubDate) }));
    const raw = [...rss, ...daily];
    const matched = raw.filter((i) => matchesPerson(i, p)).map(({ _text, trusted, ...rest }) => rest);
    const unique = urlDedupe(matched).sort((a, b) => (a.ageDays ?? 999) - (b.ageDays ?? 999));
    const pick = (fn, n) => unique.filter(fn).slice(0, n);   // no merging: every article from every source is shown

    result[key] = {
      label: p.label, role: p.role,
      allNews:    unique.slice(0, 400),
      bySource:   Object.entries(unique.reduce((o, i) => { const k = i.source || "Other"; (o[k] = o[k] || []).push(i); return o; }, {}))
                    .sort((a, b) => b[1].length - a[1].length).map(([name, items]) => ({ name, items: items.slice(0, 40) })),
      speeches:   pick((i) => isSpeech(i, p), 100),
      programs:   pick((i) => has(i.title.toLowerCase(), PROGRAM_KW), 100),
      interviews: pick((i) => has(i.title.toLowerCase(), INTERVIEW_KW), 100),
      hindiNews:  pick((i) => /[ऀ-ॿ]/.test(i.title), 100),
      orgEvents:  pick((i) => has(i.title.toLowerCase(), ORG_KW), 100),
      notice: errors.length > 0
        ? `${errors.length} of ${p.rssQueries.length + DIRECT_SITES.length * (p.feedTerms || []).length} searches failed: ${[...new Set(errors)].slice(0, 3).join(" | ")}` : null,
      stats: {
        finished: prog.done, totalSearches: prog.total, rssQueries: p.rssQueries.length, directSiteSearches: DIRECT_SITES.length * (p.feedTerms || []).length, bingQueries: (p.bingQueries || []).length,
        rssItems: rss.length, dailyItems: daily.length, afterNameFilter: matched.length, uniqueItems: unique.length,
        // open /api/news?person=bhagwat&fresh=1 and look here to see WHY something is missing
        sourcesSeen: Object.entries(raw.reduce((o, i) => { const k = i.source || "?"; o[k] = (o[k] || 0) + 1; return o; }, {})).sort((a, b) => b[1] - a[1]).slice(0, 25),
        errors: [...new Set(errors)].slice(0, 10),
      },
    };
  }));

  const payload = { days: DAYS, generatedAt: new Date().toISOString(), dailyUpdatedAt: (serp && serp.updatedAt) || null, people: result };
  const total = Object.values(result).reduce((n, r) => n + r.allNews.length, 0);
  if (total > 0) globalThis.__SW_CACHE[cacheKey] = { ts: NOW, payload };
  return json(payload);
}

// Vercel Node.js function (Web Request/Response signature)
export function GET(request) {
  return handler(request);
}
