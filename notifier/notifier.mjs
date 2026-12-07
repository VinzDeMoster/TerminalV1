// Server notifikasi: cek berita & harga lalu kirim push (FCM). Termux adalah worker otomatis utama;
// GitHub Actions hanya tersedia untuk pemanggilan manual. Loop: node notifier.mjs --loop (INTERVAL=60 detik).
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
const gn = q => `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en&gl=US&ceid=US:en`;
const FEEDS = [
  ["Federal Reserve", "resmi", "https://www.federalreserve.gov/feeds/press_all.xml"],
  ["ECB", "resmi", "https://www.ecb.europa.eu/rss/press.html"],
  ["SEC", "resmi", "https://www.sec.gov/news/pressreleases.rss"],
  ["Pasar global", "media", gn("global stock bond currency commodity crypto markets central banks interest rates when:2h")],
  ["Ekonomi dunia", "media", gn("global economy inflation GDP employment recession sovereign debt banking when:2h")],
  ["Perang & geopolitik", "media", gn("war conflict ceasefire sanctions geopolitical risk shipping routes oil markets when:2h")],
  ["Energi & komoditas", "media", gn("oil gas OPEC LNG gold copper metals agriculture commodity markets when:2h")],
  ["Teknologi", "media", gn("AI semiconductors chips cybersecurity technology industry markets when:2h")],
  ["Perdagangan dunia", "media", gn("international trade tariffs export controls supply chains logistics when:2h")],
  ["Peristiwa dunia", "media", gn("major world events diplomacy elections government policy climate when:2h")]
];
function parse(body, src, kind) {
  const j = xml.parse(body), ch = j.rss?.channel, items = ch ? arr(ch.item) : arr(j.feed?.entry);
  return items.slice(0, 20).map(i => {
    const link = typeof i.link === "object" ? (arr(i.link)[0]?.["@_href"] || "") : txt(i.link);
    const t = Date.parse(txt(i.pubDate ?? i.published ?? i.updated));
    let title = txt(i.title), s = src;
    if (kind === "media") { const k = title.lastIndexOf(" - "); if (k > 15) { s = txt(i.source) || title.slice(k + 3); title = title.slice(0, k); } }
    const image = txt(i.enclosure?.url || i["media:content"]?.["@_url"] || i["media:thumbnail"]?.["@_url"] || i.image?.url || "");
    return { id: link || title, title, link, image, t: isNaN(t) ? Date.now() : t, src: s, kind };
  }).filter(x => x.title && /^https?:\/\//.test(x.link));
}
async function push(tokens, title, body, link, image = "") {
  tokens = [...new Set((tokens || []).filter(t => typeof t === "string" && t.trim()))];
  if (!tokens.length) return { success: 0, failure: 0 };
  let success = 0, failure = 0;
  for (let i = 0; i < tokens.length; i += 500) {
    const chunk = tokens.slice(i, i + 500);
    const r = await fcm.sendEachForMulticast({
      tokens: chunk,
      notification: { title, body: String(body || "").slice(0, 180), ...(image && /^https:\/\//i.test(image) ? { image } : {}) },
      webpush: { fcmOptions: { link: String(link || APP_URL).startsWith("https://") ? String(link || APP_URL) : APP_URL } }
    });
    success += r.successCount || 0; failure += r.failureCount || 0;
    r.responses.forEach((x, j) => { if (!x.success && /not-registered|invalid-registration/.test(x.error?.code || "")) dead.add(chunk[j]); });
  }
  console.log(`[FCM] ${JSON.stringify(title)}: delivered=${success}, failed=${failure}`);
  return { success, failure };
}
async function sendMany(list, tokens) {
  if (!list.length || !tokens.length) return;
  if (list.length > 3) return push(tokens, `${list.length} berita pasar baru`, list.slice(0, 3).map(x => x.title).join(" • "), APP_URL);
  for (const x of list) await push(tokens, (x.kind === "resmi" ? "✔ " : "") + x.src, x.title, x.link, x.image || "");
}
async function news() {
  const ref = db.doc("meta/news"), snap = await ref.get(), old = snap.exists ? snap.data() : null;
  const results = await Promise.allSettled(FEEDS.map(async ([name, kind, url]) => {
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(18000) });
    if (!r.ok) throw new Error(`${name} HTTP ${r.status}`);
    return parse(await r.text(), name, kind);
  }));
  const failed = results.filter(x => x.status === "rejected");
  failed.forEach(x => console.warn("[NEWS FEED]", x.reason?.message || x.reason));
  const got = results.filter(x => x.status === "fulfilled").flatMap(x => x.value);
  const have = new Map((old?.items || []).map(x => [x.id, x]));
  const fresh = got.filter(x => !have.has(x.id) && Date.now() - x.t < 3 * 36e5).sort((a, b) => b.t - a.t);
  got.forEach(x => have.set(x.id, x));
  const hour = new Date().toISOString().slice(0, 13); let used = old?.hour === hour ? old.n || 0 : 0;
  let mediaSent = 0, officialSent = 0, tokenCount = 0;
  if (old && fresh.length) {
    const users = (await db.collection("users").where("token", "!=", null).get()).docs.map(d => d.data()).filter(u => u.token && u.scope !== "mati");
    const officialTokens = users.filter(u => ["resmi", "semua", undefined, null].includes(u.scope)).map(u => u.token);
    const mediaTokens = users.filter(u => (u.scope || "semua") === "semua").map(u => u.token);
    tokenCount = users.length;
    const media = fresh.filter(x => x.kind === "media").slice(0, Math.max(0, 12 - used));
    const official = fresh.filter(x => x.kind === "resmi");
    await sendMany(official, officialTokens);
    await sendMany(media, mediaTokens);
    officialSent = official.length; mediaSent = media.length; used += media.length;
  }
  await ref.set({ items: [...have.values()].sort((a, b) => b.t - a.t).slice(0, 180), updated: Date.now(), hour, n: used });
  console.log(`[NEWS] feeds=${FEEDS.length - failed.length}/${FEEDS.length} articles=${got.length} new=${fresh.length} official=${officialSent} media=${mediaSent} usersWithToken=${tokenCount}${old ? "" : " baseline-created; no first-run push"}`);
}

// ---------- Berita yang diterbitkan admin melalui Firestore ----------
async function adminNews(){
  const ref=db.doc("meta/adminNews"),state=await ref.get(),sent=state.exists?state.data().sent||{}:{};
  const snap=await db.collection("newsAdmin").where("active","==",true).get();
  const users=(await db.collection("users").where("token","!=",null).get()).docs.map(d=>d.data()).filter(u=>u.token&&(u.scope||"resmi")!=="mati");
  const fresh=snap.docs.map(d=>({key:d.id,...d.data()})).filter(x=>x.notify===true&&!sent[x.key]);
  if(!fresh.length){console.log("[ADMIN NEWS] no unpublished push-enabled item");return;}
  if(!users.length){console.log(`[ADMIN NEWS] ${fresh.length} article(s) waiting; no registered push tokens`);return;}
  for(const x of fresh){
    const idUsers=users.filter(u=>u.lang!=="en"),enUsers=users.filter(u=>u.lang==="en");
    const titleID=x.title_id||x.title_en||"Berita TerminalV1",titleEN=x.title_en||x.title_id||"TerminalV1 News";
    const bodyID=x.description_id||x.description_en||titleID,bodyEN=x.description_en||x.description_id||titleEN;
    if(idUsers.length)await push(idUsers.map(u=>u.token),titleID,bodyID,x.link||APP_URL,x.imageUrl||"");
    if(enUsers.length)await push(enUsers.map(u=>u.token),titleEN,bodyEN,x.link||APP_URL,x.imageUrl||"");
    sent[x.key]=Date.now();
  }
  await ref.set({sent:Object.fromEntries(Object.entries(sent).slice(-500)),updated:Date.now()},{merge:true});
  console.log(`[ADMIN NEWS] sent=${fresh.length} userTokens=${users.length}`);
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
// @eval-begin
const EPS = 1e-9;
function evalAlert(a, x, today) {   // murni (tanpa Firebase): hasilnya {hit, patch, c, daily}
  const p = x.p, daily = x.prev ? (p / x.prev - 1) * 100 : null, patch = {};
  let hit = false, c = null;
  if (a.type === "above" || a.type === "below") {
    const beyond = a.type === "above" ? p >= a.val : p <= a.val;
    if (beyond && !a.latched) { hit = true; patch.latched = true; }
    else if (!beyond && a.latched) patch.latched = false;       // aktif lagi otomatis setelah harga kembali melewati target
  } else if (a.type === "up_pct" || a.type === "dn_pct") {
    const beyond = daily != null && (a.type === "up_pct" ? daily >= a.val - EPS : daily <= -a.val + EPS);
    if (beyond && a.lastDay !== today) { hit = true; patch.lastDay = today; }   // maksimal sekali sehari, besok aktif lagi
  } else {   // from_up | from_dn | from_both: persen dari harga acuan (tidak per hari)
    if (!(a.ref > 0)) { patch.ref = p; patch.refAuto = true; }  // acuan otomatis = harga saat ini
    else {
      c = (p / a.ref - 1) * 100;
      hit = a.type === "from_up" ? c >= a.val - EPS : a.type === "from_dn" ? c <= -a.val + EPS : Math.abs(c) >= a.val - EPS;
      if (hit) { patch.ref = p; patch.refAuto = true; }         // acuan pindah ke harga sekarang; alert tetap aktif
    }
  }
  return { hit, patch, c, daily };
}
// @eval-end
function alertText(a, x, r, en) {
  const p = x.p, dir = v => en ? (v >= 0 ? "rose" : "fell") : (v >= 0 ? "naik" : "turun");
  if (a.type === "above" || a.type === "below")
    return en ? `${a.sym} ${a.type === "above" ? "rose to" : "fell to"} ${fmt(p)} (target ${a.type === "above" ? "≥" : "≤"} ${a.val})`
              : `${a.sym} ${a.type === "above" ? "naik ke" : "turun ke"} ${fmt(p)} (target ${a.type === "above" ? "≥" : "≤"} ${a.val})`;
  if (a.type === "up_pct" || a.type === "dn_pct")
    return en ? `${a.sym} ${dir(r.daily)} ${Math.abs(r.daily).toFixed(2)}% today (price ${fmt(p)})` : `${a.sym} ${dir(r.daily)} ${Math.abs(r.daily).toFixed(2)}% hari ini (harga ${fmt(p)})`;
  return en ? `${a.sym} ${dir(r.c)} ${Math.abs(r.c).toFixed(2)}% from reference ${fmt(a.ref)}. Price ${fmt(p)}; new reference ${fmt(p)}.`
            : `${a.sym} ${dir(r.c)} ${Math.abs(r.c).toFixed(2)}% dari acuan ${fmt(a.ref)}. Harga ${fmt(p)}; acuan baru ${fmt(p)}.`;
}
async function alerts() {
  const snap = await db.collection("alerts").where("active", "==", true).get(); if (snap.empty) return;
  const list = snap.docs.map(d => ({ ...d.data(), firestoreDoc: d.ref })), q = {}, users = {}, now = Date.now(), today = new Date().toISOString().slice(0, 10);
  await Promise.all([...new Set(list.map(a => yh(a.sym)))].map(async s => { q[s] = await quote(s).catch(() => null); }));
  for (const a of list) {
    const x = q[yh(a.sym)]; if (!x) continue;
    const r = evalAlert(a, x, today), patch = { ...r.patch };
    if (r.hit) {
      const u = users[a.uid] ??= (await db.doc("users/" + a.uid).get()).data() || {};
      if (!u.token) { delete patch.ref; delete patch.refAuto; delete patch.lastDay; delete patch.latched; }   // belum ada push aktif: tetap siaga
      else {
        await push([u.token], u.lang === "en" ? "Price alert" : "Alert harga", alertText(a, x, r, u.lang === "en"), APP_URL);
        Object.assign(patch, { firedAt: now, count: (a.count || 0) + 1, last: x.p, lastAt: now });   // alert TETAP aktif
      }
    } else if (!a.lastAt || now - a.lastAt > 30 * 6e4) Object.assign(patch, { last: x.p, lastAt: now });
    if (Object.keys(patch).length) await a.firestoreDoc.update(patch);
  }
}

// ---------- Notifikasi jam bursa ----------
// @pure-begin
// [kode, bendera, nama ID, nama EN, bursa, zona waktu, sesi, sesi Jumat, hari libur pekanan (0=Min..6=Sab), simbol indeks Yahoo, nama indeks]
const MK = [
 ["id","🇮🇩","Indonesia","Indonesia","IDX","Asia/Jakarta","09:00-12:00,13:30-15:49","09:00-11:30,14:00-15:49","","^JKSE","IHSG"],
 ["us","🇺🇸","Amerika Serikat","United States","NYSE/Nasdaq","America/New_York","09:30-16:00","","","^GSPC","S&P 500"],
 ["ca","🇨🇦","Kanada","Canada","TSX","America/Toronto","09:30-16:00","","","^GSPTSE","S&P/TSX"],
 ["mx","🇲🇽","Meksiko","Mexico","BMV","America/Mexico_City","08:30-15:00","","","^MXX","IPC"],
 ["br","🇧🇷","Brasil","Brazil","B3","America/Sao_Paulo","10:00-17:00","","","^BVSP","Ibovespa"],
 ["uk","🇬🇧","Inggris","United Kingdom","LSE","Europe/London","08:00-16:30","","","^FTSE","FTSE 100"],
 ["de","🇩🇪","Jerman","Germany","Xetra","Europe/Berlin","09:00-17:30","","","^GDAXI","DAX"],
 ["fr","🇫🇷","Prancis","France","Euronext Paris","Europe/Paris","09:00-17:30","","","^FCHI","CAC 40"],
 ["it","🇮🇹","Italia","Italy","Borsa Italiana","Europe/Rome","09:00-17:30","","","FTSEMIB.MI","FTSE MIB"],
 ["es","🇪🇸","Spanyol","Spain","BME","Europe/Madrid","09:00-17:30","","","^IBEX","IBEX 35"],
 ["ch","🇨🇭","Swiss","Switzerland","SIX","Europe/Zurich","09:00-17:30","","","^SSMI","SMI"],
 ["se","🇸🇪","Swedia","Sweden","Nasdaq Stockholm","Europe/Stockholm","09:00-17:30","","","^OMX","OMXS30"],
 ["tr","🇹🇷","Turki","Turkey","Borsa Istanbul","Europe/Istanbul","10:00-18:00","","","XU100.IS","BIST 100"],
 ["sa","🇸🇦","Arab Saudi","Saudi Arabia","Tadawul","Asia/Riyadh","10:00-15:00","","56","^TASI.SR","TASI"],
 ["ae","🇦🇪","Uni Emirat Arab","United Arab Emirates","DFM","Asia/Dubai","10:00-15:00","","",null,""],
 ["za","🇿🇦","Afrika Selatan","South Africa","JSE","Africa/Johannesburg","09:00-17:00","","",null,""],
 ["in","🇮🇳","India","India","NSE","Asia/Kolkata","09:15-15:30","","","^NSEI","Nifty 50"],
 ["cn","🇨🇳","China","China","SSE/SZSE","Asia/Shanghai","09:30-11:30,13:00-15:00","","","000001.SS","Shanghai Comp."],
 ["hk","🇭🇰","Hong Kong","Hong Kong","HKEX","Asia/Hong_Kong","09:30-12:00,13:00-16:00","","","^HSI","Hang Seng"],
 ["tw","🇹🇼","Taiwan","Taiwan","TWSE","Asia/Taipei","09:00-13:30","","","^TWII","TAIEX"],
 ["jp","🇯🇵","Jepang","Japan","TSE","Asia/Tokyo","09:00-11:30,12:30-15:30","","","^N225","Nikkei 225"],
 ["kr","🇰🇷","Korea Selatan","South Korea","KRX","Asia/Seoul","09:00-15:30","","","^KS11","KOSPI"],
 ["sg","🇸🇬","Singapura","Singapore","SGX","Asia/Singapore","09:00-17:00","","","^STI","STI"],
 ["my","🇲🇾","Malaysia","Malaysia","Bursa Malaysia","Asia/Kuala_Lumpur","09:00-12:30,14:30-17:00","","","^KLSE","FBM KLCI"],
 ["th","🇹🇭","Thailand","Thailand","SET","Asia/Bangkok","10:00-12:30,14:30-16:30","","","^SET.BK","SET"],
 ["vn","🇻🇳","Vietnam","Vietnam","HOSE","Asia/Ho_Chi_Minh","09:00-11:30,13:00-15:00","","",null,""],
 ["au","🇦🇺","Australia","Australia","ASX","Australia/Sydney","10:00-16:00","","","^AXJO","ASX 200"],
 ["nz","🇳🇿","Selandia Baru","New Zealand","NZX","Pacific/Auckland","10:00-16:45","","","^NZ50","NZX 50"]
].map(([k, f, id, en, ex, tz, a, fri, we, ys, ixn]) => ({ k, f, id, en, ex, tz, a, fri, we: we || "06", ys, ixn }));
function offAt(tz, ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })
    .formatToParts(new Date(ms)).filter(x => x.type !== "literal").map(x => [x.type, +x.value]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
const at = (tz, y, mo, d, h, mi) => { const g = Date.UTC(y, mo, d, h, mi); let t = g - offAt(tz, g); t = g - offAt(tz, t); return t; };
const ses = x => x.split(",").map(r => r.split("-").map(t => t.split(":").map(Number)));
function mkEvents(m, now) {   // kejadian kemarin/hari ini/besok (waktu lokal bursa)
  const L = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: m.tz, year: "numeric", month: "numeric", day: "numeric" })
    .formatToParts(new Date(now)).filter(x => x.type !== "literal").map(x => [x.type, +x.value]));
  const out = [];
  for (let i = -1; i <= 1; i++) {
    const d = new Date(Date.UTC(L.year, L.month - 1, L.day + i)), wd = d.getUTCDay();
    if (m.we.includes(String(wd))) continue;
    const T = (h, mi) => at(m.tz, d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, mi);
    const sess = ses(wd === 5 && m.fri ? m.fri : m.a).map(([[h1, m1], [h2, m2]]) => ({ s: T(h1, m1), e: T(h2, m2) }));
    const from = sess[0].s, to = sess[sess.length - 1].e;
    out.push({ t: "pre", at: from - 15 * 6e4, from, to }, { t: "open", at: from, from, to });
    for (let j = 0; j < sess.length - 1; j++)
      out.push({ t: "break", sub: "pause", at: sess[j].e, ref: sess[j + 1].s, from, to }, { t: "break", sub: "resume", at: sess[j + 1].s, ref: sess[j + 1].e, from, to });
    out.push({ t: "close", at: to, from, to });
  }
  return out;
}
// @pure-end
const hhmm = (tz, ms) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(ms);
function mkMsg(m, ev, lang, ixTxt) {
  const en = lang === "en", n = en ? m.en : m.id, h = x => hhmm(m.tz, x), day = `${h(ev.from)}–${h(ev.to)}`;
  if (ev.t === "pre") return [`${m.f} ${n}: ${en ? "opens in 15 min" : "buka 15 menit lagi"}`,
    en ? `${m.ex} opens at ${h(ev.from)} local time. Today's hours: ${day}.` : `${m.ex} dibuka pukul ${h(ev.from)} waktu lokal. Jam hari ini: ${day}.`];
  if (ev.t === "open") return [`${m.f} ${n}: ${en ? "market OPEN" : "bursa BUKA"}`,
    en ? `${m.ex} is now trading. Today's hours: ${day} (local time).` : `${m.ex} mulai diperdagangkan. Jam hari ini: ${day} (waktu lokal).`];
  if (ev.t === "break") return ev.sub === "pause"
    ? [`${m.f} ${n}: ${en ? "session break" : "jeda sesi"}`, en ? `Trading resumes at ${h(ev.ref)} local time.` : `Perdagangan dilanjutkan pukul ${h(ev.ref)} waktu lokal.`]
    : [`${m.f} ${n}: ${en ? "trading resumed" : "sesi dilanjutkan"}`, en ? `This session runs until ${h(ev.ref)} local time.` : `Sesi ini berlangsung sampai pukul ${h(ev.ref)} waktu lokal.`];
  return [`${m.f} ${n}: ${en ? "market CLOSED" : "bursa TUTUP"}`, (en ? `${m.ex} has closed.` : `${m.ex} telah tutup.`) + (ixTxt ? ` ${m.ixn} ${ixTxt}` : "")];
}
async function markets() {
  const now = Date.now(), ref = db.doc("meta/mkt"), snap = await ref.get(), sent = snap.exists ? snap.data().sent || {} : {};
  const due = [];
  for (const m of MK) for (const ev of mkEvents(m, now)) {
    const key = `${m.k}:${ev.t}${ev.sub || ""}:${ev.at}`;
    if (ev.at <= now && ev.at > now - 12 * 6e4 && !sent[key]) due.push({ m, ev, key });   // jendela 12 menit (GitHub bisa telat)
  }
  for (const k of Object.keys(sent)) if (now - sent[k] > 2 * 864e5) delete sent[k];
  if (!due.length) return;
  const users = (await db.collection("users").where("token", "!=", null).get()).docs.map(d => d.data()).filter(u => Array.isArray(u.mkt));
  for (const { m, ev, key } of due) {
    sent[key] = now;
    const want = users.filter(u => u.mkt.includes(`${m.k}:${ev.t}`));
    if (!want.length) continue;
    let ix = "";
    if (ev.t === "close" && m.ys) {   // informasi tambahan: pergerakan indeks utama saat tutup
      const q = await quote(m.ys).catch(() => null);
      if (q?.prev) { const c = (q.p / q.prev - 1) * 100; ix = `${c >= 0 ? "+" : ""}${c.toFixed(2)}% (${fmt(q.p)})`; }
    }
    for (const lang of ["id", "en"]) {
      const tokens = want.filter(u => (u.lang === "en" ? "en" : "id") === lang).map(u => u.token);
      if (tokens.length) { const [title, body] = mkMsg(m, ev, lang, ix); await push(tokens, title, body, APP_URL); }
    }
  }
  await ref.set({ sent });
}

const WORKER_ID = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
async function run() {
  const lockRef = db.doc("meta/notifierLock"), now = Date.now();
  let acquired = false;
  try {
    acquired = await db.runTransaction(async tx => {
      const snap = await tx.get(lockRef), data = snap.exists ? snap.data() : {};
      if (Number(data.until || 0) > now && data.owner !== WORKER_ID) return false;
      tx.set(lockRef, { owner: WORKER_ID, until: now + 5 * 60 * 1000, updated: now }, { merge: true });
      return true;
    });
  } catch (e) { console.error("[LOCK] unable to acquire notifier lock:", e.message); return; }
  if (!acquired) { console.log("[LOCK] another notifier cycle is active; skipping this cycle"); return; }
  console.log(`[CYCLE] start ${new Date().toISOString()}`);
  try {
    try { await news(); } catch (e) { console.error("berita:", e.message); }
    try { await adminNews(); } catch (e) { console.error("admin news:", e.message); }
    try { await alerts(); } catch (e) { console.error("alert:", e.message); }
    try { await markets(); } catch (e) { console.error("bursa:", e.message); }
    for (const t of dead) for (const d of (await db.collection("users").where("token", "==", t).get()).docs) await d.ref.update({ token: null });
    if (dead.size) console.log(`[FCM] invalid tokens cleared=${dead.size}`);
    dead.clear();
  } finally {
    try {
      await db.runTransaction(async tx => {
        const snap = await tx.get(lockRef);
        if (snap.exists && snap.data().owner === WORKER_ID) tx.set(lockRef, { owner: null, until: 0, updated: Date.now() }, { merge: true });
      });
    } catch (e) { console.warn("[LOCK] release warning:", e.message); }
    console.log(`[CYCLE] complete ${new Date().toISOString()}`);
  }
}
if (process.argv.includes("--loop")) { for (;;) { await run(); await new Promise(r => setTimeout(r, (+process.env.INTERVAL || 60) * 1000)); } }
else { await run(); process.exit(0); }
