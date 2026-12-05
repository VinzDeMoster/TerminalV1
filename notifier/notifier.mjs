// Server notifikasi: cek berita & harga lalu kirim push (FCM). Jalan lewat GitHub Actions tiap 5 menit,
// atau terus-menerus di Termux/VPS:  node notifier.mjs --loop   (INTERVAL=60 detik)
import admin from "firebase-admin";
import { XMLParser } from "fast-xml-parser";

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore(), fcm = admin.messaging();
const APP_URL = process.env.APP_URL || "https://github.com";
const UA = { "User-Agent": process.env.UA || "Mozilla/5.0 (compatible; TerminalNotifier/1.0; contact: set-UA-env)" };
const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });
const arr = x => x == null ? [] : Array.isArray(x) ? x : [x];
const txt = x => (x !== null && typeof x === "object" ? (x["#text"] ?? "") : String(x ?? "")).trim();
const dead = new Set();

// ---------- Berita ----------
const TRUST = "(site:reuters.com OR site:apnews.com OR site:bbc.com OR site:ft.com OR site:cnbc.com OR site:theguardian.com OR site:aljazeera.com OR site:nikkei.com)";
const gn = q => `https://news.google.com/rss/search?q=${encodeURIComponent(q + " " + TRUST)}&hl=en&gl=US&ceid=US:en`;
const FEEDS = [
  ["Federal Reserve", "resmi", "https://www.federalreserve.gov/feeds/press_all.xml"],
  ["ECB", "resmi", "https://www.ecb.europa.eu/rss/press.html"],
  ["SEC", "resmi", "https://www.sec.gov/news/pressreleases.rss"],
  ["Pasar", "media", gn("stock markets economy central banks when:1h")],
  ["Dunia", "media", gn("breaking world news when:1h")]
];
function parse(body, src, kind) {
  const j = xml.parse(body), ch = j.rss?.channel, items = ch ? arr(ch.item) : arr(j.feed?.entry);
  return items.slice(0, 20).map(i => {
    const link = typeof i.link === "object" ? (arr(i.link)[0]?.["@_href"] || "") : txt(i.link);
    const t = Date.parse(txt(i.pubDate ?? i.published ?? i.updated));
    let title = txt(i.title), s = src;
    if (kind === "media") { const k = title.lastIndexOf(" - "); if (k > 15) { s = txt(i.source) || title.slice(k + 3); title = title.slice(0, k); } }
    return { id: link || title, title, link, t: isNaN(t) ? Date.now() : t, src: s, kind };
  }).filter(x => x.title && /^https?:\/\//.test(x.link));
}
async function push(tokens, title, body, link) {
  for (let i = 0; i < tokens.length; i += 500) {
    const chunk = tokens.slice(i, i + 500);
    const r = await fcm.sendEachForMulticast({ tokens: chunk, notification: { title, body: body.slice(0, 180) },
      webpush: { fcmOptions: { link: link.startsWith("https://") ? link : APP_URL } } });
    r.responses.forEach((x, j) => { if (!x.success && /not-registered|invalid-registration/.test(x.error?.code || "")) dead.add(chunk[j]); });
  }
}
async function sendMany(list, tokens) {
  if (!list.length || !tokens.length) return;
  if (list.length > 3) return push(tokens, `${list.length} berita pasar baru`, list.slice(0, 3).map(x => x.title).join(" • "), APP_URL);
  for (const x of list) await push(tokens, (x.kind === "resmi" ? "✔ " : "") + x.src, x.title, x.link);
}
async function news() {
  const ref = db.doc("meta/news"), snap = await ref.get(), old = snap.exists ? snap.data() : null;
  const got = (await Promise.allSettled(FEEDS.map(async ([n, k, u]) => {
    const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(n + " " + r.status);
    return parse(await r.text(), n, k);
  }))).flatMap(r => r.status === "fulfilled" ? r.value : []);
  const have = new Map((old?.items || []).map(x => [x.id, x]));
  const fresh = got.filter(x => !have.has(x.id) && Date.now() - x.t < 3 * 36e5).sort((a, b) => b.t - a.t);
  got.forEach(x => have.set(x.id, x));
  const hour = new Date().toISOString().slice(0, 13); let used = old?.hour === hour ? old.n || 0 : 0;
  if (old && fresh.length) {
    const users = (await db.collection("users").where("token", "!=", null).get()).docs.map(d => d.data());
    const tok = scopes => users.filter(u => scopes.includes(u.scope || "resmi")).map(u => u.token);
    const media = fresh.filter(x => x.kind === "media").slice(0, Math.max(0, 12 - used));   // batas 12 berita media per jam
    await sendMany(fresh.filter(x => x.kind === "resmi"), tok(["resmi", "semua"]));
    await sendMany(media, tok(["semua"]));
    used += media.length;
  }
  await ref.set({ items: [...have.values()].sort((a, b) => b.t - a.t).slice(0, 100), updated: Date.now(), hour, n: used });
}

// ---------- Alert harga ----------
const SUF = { NASDAQ:"", NYSE:"", AMEX:"", NYSEARCA:"", TSX:".TO", LSE:".L", XETR:".DE", EURONEXT:".PA", MIL:".MI", BME:".MC", SIX:".SW", OMXSTO:".ST", BIST:".IS",
  NSE:".NS", BSE:".BO", ASX:".AX", NZX:".NZ", TSE:".T", KRX:".KS", SSE:".SS", SZSE:".SZ", HKEX:".HK", TWSE:".TW", SGX:".SI", MYX:".KL", SET:".BK",
  HOSE:".VN", BMFBOVESPA:".SA", IDX:".JK", TADAWUL:".SR", JSE:".JO" };
const MAP = { "OANDA:XAUUSD":"GC=F", "OANDA:XAGUSD":"SI=F", "TVC:USOIL":"CL=F", "TVC:UKOIL":"BZ=F", "TVC:DXY":"DX-Y.NYB", "FOREXCOM:SPXUSD":"^GSPC",
  "FOREXCOM:NSXUSD":"^NDX", "FOREXCOM:DJI":"^DJI", "TVC:NI225":"^N225", "TVC:HSI":"^HSI", "IDX:COMPOSITE":"^JKSE", "FTSE:UKX":"^FTSE", "XETR:DAX":"^GDAXI",
  "TVC:CAC40":"^FCHI", "NSE:NIFTY":"^NSEI", "BSE:SENSEX":"^BSESN", "KRX:KOSPI":"^KS11", "ASX:XJO":"^AXJO", "SSE:000001":"000001.SS", "BMFBOVESPA:IBOV":"^BVSP", "TSX:TSX":"^GSPTSE" };
function yh(s) {   // simbol TradingView -> simbol Yahoo Finance
  s = s.trim().toUpperCase(); if (MAP[s]) return MAP[s]; if (!s.includes(":")) return s;
  const [e, t] = s.split(":");
  if (/^(BINANCE|COINBASE|BITSTAMP|BYBIT|KRAKEN)$/.test(e)) return t.replace(/(USDT|USDC|USD)$/, "") + "-USD";
  if (/^(FX|FX_IDC|OANDA|FOREXCOM|FXCM)$/.test(e)) return t + "=X";
  if (e === "HKEX") return t.padStart(4, "0") + ".HK";
  if (["NASDAQ", "NYSE", "AMEX", "NYSEARCA"].includes(e)) return t.replace(".", "-");
  return e in SUF ? t + SUF[e] : t;
}
async function quote(y) {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(y)}?range=1d&interval=1m`, { headers: UA, signal: AbortSignal.timeout(15000) });
  if (!r.ok) return null;
  const m = (await r.json()).chart?.result?.[0]?.meta;
  return m?.regularMarketPrice ? { p: m.regularMarketPrice, prev: m.chartPreviousClose ?? m.previousClose } : null;
}
const fmt = n => n >= 100 ? n.toFixed(2) : n.toPrecision(5).replace(/\.?0+$/, "");
async function alerts() {
  const snap = await db.collection("alerts").where("active", "==", true).get(); if (snap.empty) return;
  const list = snap.docs.map(d => ({ ref: d.ref, ...d.data() })), q = {}, tokens = {}, now = Date.now();
  await Promise.all([...new Set(list.map(a => yh(a.sym)))].map(async s => { q[s] = await quote(s).catch(() => null); }));
  for (const a of list) {
    const x = q[yh(a.sym)]; if (!x) continue;
    const pct = x.prev ? (x.p / x.prev - 1) * 100 : null;
    const hit = a.type === "above" ? x.p >= a.val : a.type === "below" ? x.p <= a.val
      : a.type === "up_pct" ? pct != null && pct >= a.val : pct != null && pct <= -a.val;
    if (!hit) { if (!a.lastAt || now - a.lastAt > 30 * 6e4) await a.ref.update({ last: x.p, lastAt: now }); continue; }
    if (!(a.uid in tokens)) tokens[a.uid] = (await db.doc("users/" + a.uid).get()).data()?.token || null;
    if (!tokens[a.uid]) continue;   // belum ada push aktif: biarkan alert tetap aktif
    const body = a.type === "above" ? `${a.sym} naik ke ${fmt(x.p)} (target ≥ ${a.val})` : a.type === "below" ? `${a.sym} turun ke ${fmt(x.p)} (target ≤ ${a.val})`
      : `${a.sym} ${pct >= 0 ? "naik" : "turun"} ${Math.abs(pct).toFixed(2)}% hari ini (harga ${fmt(x.p)})`;
    await push([tokens[a.uid]], "Alert harga", body, APP_URL);
    await a.ref.update({ active: false, firedAt: now, last: x.p, lastAt: now });
  }
}

async function run() {
  try { await news(); } catch (e) { console.error("berita:", e.message); }
  try { await alerts(); } catch (e) { console.error("alert:", e.message); }
  for (const t of dead) for (const d of (await db.collection("users").where("token", "==", t).get()).docs) await d.ref.update({ token: null });
  dead.clear();
}
if (process.argv.includes("--loop")) { for (;;) { await run(); await new Promise(r => setTimeout(r, (+process.env.INTERVAL || 60) * 1000)); } }
else { await run(); process.exit(0); }
