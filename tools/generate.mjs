#!/usr/bin/env node
// anyplans SEO: static public pages for Google (design/sito-landing/plan-seo.md).
// Node 20, no dependencies. Reads Supabase with the anon key and writes into --out:
//   /<citta>/<slug>/index.html            one page per event slug (all dates of a multi-day festa)
//   /<citta>/gruppi/index.html            public list of groups (Bergamo only, for now)
//   /<citta>/gruppi/<slug>/index.html     one page per group
//   /<citta>/<tipo>/ and /<citta>/<paese>/ flat indexes (>= MIN_INDEX events)
//   /<citta>/cosa-fare/index.html         hub, plus oggi / domani / weekend / months
//   /en/<citta>/...                       the same pages in English (things-to-do, festivals, running-clubs, groups, events)
//   /sitemap-<citta>.xml, /llms-<citta>.txt
// and, with --indice: /sitemap.xml (indice), /robots.txt, /llms.txt, /citta/, /en/cities/
// Usage: node generate.mjs --out <dir>                  tutte le citta, poi l'indice (quello che fa il workflow)
//        node generate.mjs --out <dir> --citta milano   una citta sola
//        node generate.mjs --out <dir> --indice         solo sitemap.xml, robots.txt, llms.txt, /citta/
//        [--fixture <rows.json>] [--groups <groups.json>] per le prove
// Env: SUPABASE_URL, SUPABASE_ANON_KEY.
// UNA citta per run (le citta stanno in citta.json); il workflow le fa in fila e poi lancia --indice.
// Every subdirectory of <out>/<citta>/ and the whole <out>/en/<citta>/ are removed and regenerated: they must contain only generated pages.

import { mkdir, writeFile, readFile, readdir, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { readFileSync as fsReadSync } from "node:fs";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = "https://anyplans.in";
// ── le città del sito ─────────────────────────────────────────────────────────
// Dal 15/09/2026 il database ha eventi in tutta Italia e il sito fa le pagine di 29 città (citta.json:
// centro, raggio e sigla della provincia). Ogni run del generatore fa UNA città.
// Un evento appartiene alla città PIÙ VICINA fra queste: così lo stesso evento non finisce sia in
// /milano/ sia in /bergamo/ (pagine doppie = Google ne indicizza una sola e le conta come copie).
// Gli eventi senza coordinate (visibilità "request") restano alla città del run.
const CITTA = JSON.parse(await readFile(path.join(HERE, "citta.json"), "utf8"));
const HOME_CITY = "bergamo";       // l'unica città con l'app web (mappa, iscrizioni) sotto /bergamo/*.html
const argvCity = (() => { const i = process.argv.indexOf("--citta"); return i > 0 ? process.argv[i + 1] : HOME_CITY; })();
const C = CITTA.find(c => c.slug === argvCity);
if (!C) { console.error(`città sconosciuta: ${argvCity} (in citta.json: ${CITTA.map(c => c.slug).join(", ")})`); process.exit(2); }
const INDICE = process.argv.includes("--indice");   // niente pagine: scrive sitemap, robots, llms e /citta/
const CITY = C.slug;
// Le pagine evento in inglese solo dove c'è chi le cerca (en_eventi in citta.json: le città grandi e
// turistiche). Il 4/10/2026 Search Console aveva 20.113 pagine "scoperte, non ancora indicizzate" e
// metà degli url del sito erano le versioni inglesi degli eventi: la sagra di un paese in inglese non la
// cerca nessuno, ma Google ci spendeva la scansione. Nelle altre città l'inglese resta per hub, indici e
// locali; le pagine evento inglesi già indicizzate rimandano a quella italiana (vedi lapidi).
const EN_EVENTI = !!C.en_eventi;
// il nome della città nella lingua della pagina: chi cerca in inglese scrive "things to do in Naples",
// non "in Napoli" (18/09/2026). L'indirizzo resta quello italiano: /en/napoli/ è già indicizzato.
const CITY_NAME_IT = C.nome;
const CITY_NAME_EN = C.nome_en || C.nome;
let CITY_NAME = CITY_NAME_IT;
const PROV = C.prov;
const CITY_CENTER = { lat: C.lat, lng: C.lng };
const CITY_KM = C.km;
const MIN_CITY = 40;              // sotto questa soglia una città (che non sia Bergamo) non ha pagine sue
// multi-city sources (Milano is 45 km away, Monza 35): for them only the province core, 30 km
const MULTI_CITY_SOURCES = [/^https:\/\/(www\.)?comehome\.fun\//, /^https:\/\/(www\.)?weroad\.(it|com)\/wemeet\//, /^https:\/\/(www\.)?meeters\.org\//, /^https:\/\/(www\.)?tabloapp\.com\//, /^https:\/\/(www\.)?(lu\.ma|luma\.com)\//, /^https:\/\/share\.nomadtable\.app\//, /^https:\/\/(www\.)?panesalamina\.com\//, /^https:\/\/(www\.)?play2match\.it\//, /^https:\/\/(www\.)?2d2web\.com\//];
const MULTI_CITY_KM = 30;
const DEFAULT_TZ = "Europe/Rome";
const PAST_DAYS = 400;          // pages live ~13 months after the last date
const INDEX_WINDOW_DAYS = 365;  // indexes count future + past within 12 months
const MIN_INDEX = 3;            // minimum events for an index page
const OG_DEFAULT = SITE + "/og.png";
const NOW = new Date();

// ── args & env ────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const arg = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const OUT = arg("--out");
if (!OUT) { console.error("uso: node generate.mjs --out <cartella> [--fixture rows.json] [--groups groups.json]"); process.exit(2); }
const FIXTURE = arg("--fixture");
const GROUPS_FIXTURE = arg("--groups");
// ── senza --citta: le fa tutte, una per volta, e poi l'indice ─────────────────
// Ogni città è un processo suo perché mezzo generatore (rows, pages, indici) è costruito una volta
// sola, all'avvio, sulla città del run. Un processo per città costa qualche secondo e non rompe niente.
if (!process.argv.includes("--citta") && !INDICE && !FIXTURE) {
  const { spawnSync } = await import("node:child_process");
  const self = fileURLToPath(import.meta.url);
  // deno serve per provarlo qui sul mac (node non c'è); in GitHub Actions gira node
  // Tetto alla memoria di ogni città (14/10/2026): dal 07/10 ogni corsa moriva con "the runner has received a
  // shutdown signal" a metà di Milano, senza una riga di log. Con il tetto, se una città sfora muore solo lei
  // (e si riprova alla fine), invece di far spegnere la macchina di GitHub con tutte le altre.
  const base = globalThis.Deno ? [Deno.execPath(), "run", "-A", "--v8-flags=--max-old-space-size=4096", self] : [process.execPath, "--max-old-space-size=4096", self];
  const os = await import("node:os"), { statfsSync } = await import("node:fs"), T0 = Date.now();
  const risorse = () => { let disco = "?"; try { const f = statfsSync(OUT); disco = (f.bavail * f.bsize / 1e9).toFixed(1) + " GB"; } catch {}
    return `memoria libera ${(os.freemem() / 1e9).toFixed(1)}/${(os.totalmem() / 1e9).toFixed(1)} GB, disco libero ${disco}, ${Math.round((Date.now() - T0) / 1000)} s`; };
  // Una città che fallisce non ferma le altre (4/10/2026: un timeout del database su Prato ha buttato
  // la corsa di tutte e 52). Il processo di una città muore prima di toccare la sua cartella, quindi le
  // sue pagine restano quelle di ieri; si riprova una volta alla fine, quando il database è più scarico.
  // Si fallisce solo se le città saltate sono troppe (il problema non è un momento storto) o se salta l'indice.
  const corri = (passo) => { console.log(`generate: ${passo.join(" ")} — ${risorse()}`);
    const r = spawnSync(base[0], [...base.slice(1), "--out", OUT, ...passo], { stdio: "inherit" });
    if (r.status !== 0) console.error(`generate: ${passo.join(" ")} uscita ${r.status} ${r.signal || ""}`);
    return r.status === 0; };
  let saltate = [];
  for (const c of CITTA) if (!corri(["--citta", c.slug])) { console.error(`generate: ${c.slug} è fallita, la riprovo alla fine`); saltate.push(c.slug); }
  if (saltate.length) {
    await new Promise(r => setTimeout(r, 30000));
    saltate = saltate.filter(sl => !corri(["--citta", sl]));
  }
  if (saltate.length) console.error(`generate: città rimaste a ieri: ${saltate.join(", ")}`);
  if (saltate.length > Math.max(3, CITTA.length / 5)) { console.error(`generate: ${saltate.length} città saltate, mi fermo`); process.exit(1); }
  // i viaggi di gruppo (07/10/2026): un generatore a parte (generate-travel.mjs, tabelle trip del 0091) perché questo
  // file è costruito attorno a una città. Se fallisce, la pagina resta quella di ieri e la notte delle città continua.
  // ATTENZIONE: questo blocco va conservato a ogni push di tools/generate.mjs (il 07/10 un altro deploy l'ha cancellato).
  const travel = spawnSync(base[0], [...base.slice(1, -1), path.join(HERE, "generate-travel.mjs"), "--out", OUT], { stdio: "inherit" });
  if (travel.status !== 0) console.error("generate: viaggi di gruppo falliti, la pagina resta a ieri");
  if (!corri(["--indice"])) { console.error(`generate: l'indice è fallito, mi fermo`); process.exit(1); }
  process.exit(0);
}

const SB_URL = process.env.SUPABASE_URL;
const SB_ANON = process.env.SUPABASE_ANON_KEY;

const TESTI = JSON.parse(await readFile(path.join(HERE, "testi.json"), "utf8"));
const TIPI = TESTI.tipi;
const RESERVED = new Set((await readFile(path.join(HERE, "riservati.txt"), "utf8"))
  .split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#")));

// ── locales: the Italian pages are the original; the English ones (for visitors and tourists) live under /en/ ──
// per sport: [slug under /en/bergamo/, label, phrase for the index page]
const EN_TYPES = {
  running: ["running", "Running", "Group runs and road races in the city and the province: you sign up and run with others, at your own pace."],
  trail: ["trail-running", "Trail running", "Trail races on the paths of the Bergamo valleys, from the Orobie to the hills."],
  hyrox: ["hyrox", "Hyrox", "Hyrox training sessions and races in the gym, to prepare as a group."],
  walking: ["walking", "Walking", "Group walks in the city and on the hills: the easiest way to get out of the house."],
  cycling: ["road-cycling", "Road cycling", "Group rides on the road, from the plain to the mountain passes."],
  mtb: ["mountain-biking", "Mountain biking", "Mountain bike rides on the trails around Bergamo."],
  moto: ["motorbike", "Motorbike rides", "Motorbike rides in group through the valleys and the lakes."],
  hiking: ["hiking", "Hiking", "Hikes in the Orobie Alps and on the hills, in group."],
  climbing: ["climbing", "Climbing", "Climbing sessions on the wall and on the rock, with others."],
  skitouring: ["ski-touring", "Ski touring", "Ski touring outings in the Orobie Alps."],
  gym: ["gym", "Gym", "Training sessions in the gym, in group."],
  yoga: ["yoga", "Yoga & pilates", "Yoga and pilates classes and sessions in the park."],
  football: ["football", "Football", "Five-a-side matches and pick-up games."],
  basketball: ["basketball", "Basketball", "Pick-up basketball games."],
  volleyball: ["volleyball", "Volleyball", "Volleyball and beach volley games."],
  tennis: ["tennis", "Tennis", "Tennis matches and lessons."],
  padel: ["padel", "Padel", "Open padel matches, tournaments and lessons in the clubs around Bergamo."],
  swimming: ["swimming", "Swimming", "Swimming sessions and open water."],
  surf: ["surf", "Surf & SUP", "Surf and stand-up paddle outings."],
  paddling: ["canoe-kayak", "Canoe & kayak", "Canoe and kayak outings on the lakes and rivers."],
  skiing: ["skiing", "Skiing", "Ski days in group."],
  snowboard: ["snowboard", "Snowboarding", "Snowboard days in group."],
  skating: ["skating", "Skating", "Skating sessions."],
  golf: ["golf", "Golf", "Golf rounds and lessons."],
  bowling: ["bowling", "Bowling", "Bowling nights."],
  ceramics: ["pottery", "Pottery", "Pottery classes, also for beginners."],
  cooking: ["cooking", "Cooking classes", "Cooking classes and dinners cooked together."],
  dinner: ["dinners", "Dinners & aperitivo", "Dinners and aperitivo with people you don't know yet."],
  aperitivo: ["aperitivo", "Aperitivo", "Aperitivo with a group: a spritz at a table with whoever shows up."],
  lunch: ["lunches", "Lunches", "Lunches and brunches at an open table."],
  wine: ["wine-tasting", "Wine tasting", "Wine tastings in cellars and wine bars, with someone telling the story of each glass."],
  painting: ["painting", "Painting & art", "Painting and art workshops."],
  gardening: ["volunteering", "Gardening & volunteering", "Community gardens and volunteering mornings."],
  festival: ["festivals", "Town festivals & fairs", "The parish festivals (feste dell'oratorio), food fairs (sagre) and village events of the Bergamo area, with the dates of every evening."],
  estivo: ["summer-venues", "Summer venues", "The open-air summer venues (estivi) of Bergamo and the province, evening by evening until they close: bars in the parks, food, DJ sets and parties."],
  concert: ["concerts", "Concerts & live music", "Concerts and live music nights in Bergamo and the province: bands, tribute acts and singer-songwriters, from village festivals to theatres."],
  show: ["shows", "Shows & theatre", "Theatre, dialect comedies, cabaret and musicals in Bergamo and the province, with the dates of every performance."],
  market: ["markets", "Markets", "The markets of Bergamo and the province: antiques, crafts, vintage and second-hand, weekend by weekend."],
  karaoke: ["karaoke", "Karaoke", "Karaoke nights in the bars of Bergamo and the province: open mic, you sing with whoever is there."],
  tour: ["guided-tours", "Guided tours", "Guided tours of churches, towers, museums and parks around Bergamo: you go with a guide and with others."],
  culture: ["talks-and-culture", "Talks & culture", "Book presentations, talks and exhibitions in Bergamo and the province."],
  fair: ["fairs", "Fairs", "The fairs of the Bergamo area: patron saint fairs, livestock and farming shows, model-making, with the dates of every day."],
  // 15/09/2026 (migrazione 0087): le categorie nate con gli eventi di tutta Italia
  dancing: ["dancing", "Dancing", "Tango, salsa and swing nights, plus dance classes you can try out on your own."],
  nightlife: ["nights-out", "Nights out", "Club nights, dj sets and theme nights, evening by evening."],
  match: ["live-sport", "Live sport", "Home matches of the local teams: date, ground and how to get a ticket."],
  cinema: ["cinema", "Cinema", "Screenings, festivals and open-air cinema, with every date."],
  games: ["board-games", "Board games", "Board game nights, quizzes and chess: you sit at a table with whoever is there."],
  exhibition: ["exhibitions", "Exhibitions", "The exhibitions open right now: paintings, photography, archaeology and installations, with opening days."],
  singles: ["singles", "Singles nights", "Speed dates and singles nights, by age group: going alone is the point."],
};
const LOCALES = {
  it: { code: "it", tag: "it-IT", og: "it_IT", intl: "it-IT", prefix: "", hub: "cosa-fare", groups: "gruppi", running: "running-club",
        when: { oggi: "cosa-fare-oggi", stasera: "cosa-fare-stasera", domani: "cosa-fare-domani", weekend: "cosa-fare-nel-weekend" },
        monthSlug: (label) => "eventi-" + slugify(label),
        days: ["Lunedì", "Martedì", "Mercoledì", "Giovedì", "Venerdì", "Sabato", "Domenica"], daySlug: ["lunedi", "martedi", "mercoledi", "giovedi", "venerdi", "sabato", "domenica"],
        and: " e ", free: "Gratis", privacy: "/privacy-it.html", terms: "/terms-it.html", home: "/", citta: "citta", locali: "locali" },
  en: { code: "en", tag: "en", og: "en_GB", intl: "en-GB", prefix: "/en", hub: "things-to-do", groups: "groups", running: "running-clubs",
        when: { oggi: "what-to-do-today", stasera: "what-to-do-tonight", domani: "what-to-do-tomorrow", weekend: "what-to-do-this-weekend" },
        monthSlug: (label) => "events-" + slugify(label),
        days: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"], daySlug: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"],
        and: " and ", free: "Free", privacy: "/privacy.html", terms: "/terms.html", home: "/en/", citta: "cities", locali: "venues" },
};
let L = LOCALES.it;           // the locale of the page being built (the write loop at the bottom switches it)
const setLocale = (code) => { L = LOCALES[code]; CITY_NAME = code === "en" ? CITY_NAME_EN : CITY_NAME_IT; };
const en = () => L.code === "en";
// run fn with another locale active (to compute the hreflang alternate of the page being built)
function inLocale(code, fn) { const prev = L.code; setLocale(code); try { return fn(); } finally { setLocale(prev); } }

// ── helpers ───────────────────────────────────────────────────────────────────
const esc = (t) => String(t ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Le descrizioni delle fonti aggregate (AllEvents in testa) arrivano dal database con dentro l'HTML del
// sito di partenza: "<br /><b>About this Event</b>". Passate a esc() diventano tag scritti a lettere sulla
// pagina, che il lettore legge e Google conta come contenuto copiato male. Qui i tag tornano a essere righe
// e le entity tornano caratteri, una volta sola: se nel testo c'è una "&" scritta apposta, resta una "&".
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–",
  rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", euro: "€", deg: "°", middot: "·", bull: "•" };
const decodeEntities = (s) => String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === "#") {
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  }
  const c = ENTITIES[e.toLowerCase()];
  return c === undefined ? m : c;
});
function plainText(s) {
  let t = String(s ?? "");
  if (!/[<&]/.test(t)) return t.trim();
  t = t.replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
       .replace(/<\s*li[^>]*>/gi, "\n· ")
       .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/table)[^>]*>/gi, "\n")
       .replace(/<[^>]*>/g, "");
  // la fonte taglia la descrizione a N caratteri e la coda resta un tag monco: "...booking.</stro"
  const cutTag = /<[^>]*$/.test(t);
  t = decodeEntities(t.replace(/<[^>]*$/, ""));
  t = t.replace(/[ \t ]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  // un testo lungo che finisce senza punteggiatura l'ha tagliato la fonte a tot caratteri ("...si incontrano"):
  // i puntini dicono a chi legge che il pezzo continua, e il link alla fonte e' gia' in fondo alla pagina
  const troncato = cutTag || (t.length > 200 && !/[.!?…:;)»"'\]]$/.test(t));
  return troncato && t && !/[.!?…:;)»"'\]]$/.test(t) ? t + "…" : t;
}
// same as slugify() in bergamo/app.js: shared links /bergamo/<slug> must match
// Il titolo di un evento cambia mentre si riempie ("14 posti liberi" → "8 posti", "mancano 3
// giocatori" → "manca 1 giocatore") e lo slug lo seguiva: la pagina che Google aveva imparato spariva e
// ne nasceva una nuova da zero. Il 4/10/2026 la seconda pagina del sito per click (201 in 28 giorni,
// "mito sushi curno") era un 404 da due settimane. Qui si toglie dal titolo la parte che cambia.
function stabile(t) {
  const n = String(t ?? "")
    .replace(/\(?\s*\d+\s*posti?(\s+(liberi|disponibili|rimasti))?\s*\)?/gi, " ")
    .replace(/\bmanc(a|ano)\s+\d+\s+giocat\w*/gi, " ")
    .replace(/\b\d+\s*\/\s*\d+\s*(giocatori|posti|iscritti)?/gi, " ")
    .replace(/\b(sold ?out|ultimi posti|posti esauriti|esaurito|quasi pieno|last call|ultimi \d+ posti)\b/gi, " ")
    .replace(/\s{2,}/g, " ").trim();
  return n.length >= 6 ? n : String(t ?? "");
}
function slugify(t) {
  return String(t ?? "").toLowerCase()
    .replace(/[àáâä]/g, "a").replace(/[èéêë]/g, "e").replace(/[ìíîï]/g, "i")
    .replace(/[òóôö]/g, "o").replace(/[ùúûü]/g, "u").replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 60);
}
const norm = (t) => String(t ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
const cap = (s) => s ? s[0].toUpperCase() + s.slice(1) : s;
const cut = (s, n) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…"; };
// Un formattatore Intl costa memoria nativa (ICU) che il garbage collector non vede: crearne uno nuovo per ogni
// data portava Milano a 15 GB e GitHub spegneva la macchina (14-20/10/2026, sito fermo). Uno per combinazione, riusato.
const _intl = new Map();
const DTF = (loc, o) => { const k = "d" + loc + JSON.stringify(o); let f = _intl.get(k); if (!f) _intl.set(k, f = new Intl.DateTimeFormat(loc, o)); return f; };
const NF = (loc, o) => { const k = "n" + loc + JSON.stringify(o || {}); let f = _intl.get(k); if (!f) _intl.set(k, f = new Intl.NumberFormat(loc, o)); return f; };
const dateKey = (d, tz) => DTF("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d); // YYYY-MM-DD
const fmtLong = (d, tz) => cap(DTF(L.intl, { timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(d));
const fmtShort = (d, tz) => DTF(L.intl, { timeZone: tz, day: "numeric", month: "long" }).format(d);
const fmtDay = (d, tz) => cap(DTF(L.intl, { timeZone: tz, weekday: "long", day: "numeric", month: "long" }).format(d));
const fmtTime = (d, tz) => DTF("it-IT", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
const fmtMonthShort = (d, tz) => cap(DTF(L.intl, { timeZone: tz, month: "short" }).format(d).replace(".", ""));
const fmtDayNum = (d, tz) => DTF(L.intl, { timeZone: tz, day: "numeric" }).format(d);
function isoLocal(d, tz) {
  const p = Object.fromEntries(DTF("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "longOffset" }).formatToParts(d).map(x => [x.type, x.value]));
  const off = p.timeZoneName === "GMT" ? "+00:00" : p.timeZoneName.slice(3);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${off}`;
}
function fmtPrice(c) {
  if (c == null || c <= 0) return L.free;
  const e = Math.floor(c / 100), r = c % 100;
  if (en()) return "€" + (r ? e + "." + String(r).padStart(2, "0") : e);
  return (r ? e + "," + String(r).padStart(2, "0") : e) + "\u00a0€";
}
function photoSrc(url) {
  if (!url) return null;
  // Supabase image transformation (checked: available on this project), 800px wide
  const m = String(url).match(/^(https:\/\/[^/]+)\/storage\/v1\/object\/public\/(.+)$/);
  return m ? `${m[1]}/storage/v1/render/image/public/${m[2]}?width=800` : url;
}
function mapsUrl(lat, lng, label) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(lat + "," + lng)}`;
}
const tipo = (sport) => ({ sport, ...(TIPI[sport] || { key: slugify(sport), e: "📍", label: cap(sport || "Evento"), c: "altro", frase: "" }) });
// label / slug / phrase of a type in the active language
const tLabel = (t) => en() ? (EN_TYPES[t.sport]?.[1] || t.label_en || t.label) : t.label;
const tSlug = (t) => en() ? (EN_TYPES[t.sport]?.[0] || t.key_en || t.key) : t.key;
// le frasi di testi.json e di EN_TYPES parlano di Bergamo ("le valli orobiche", "le sagre bergamasche"):
// nelle altre citta sarebbero false, quindi li' l'indice vive di lead + lista + domande, senza frase
const tPhrase = (t) => CITY !== HOME_CITY ? GENERIC_PHRASE() : en() ? (EN_TYPES[t.sport]?.[2] || "") : t.frase;
const GENERIC_PHRASE = () => en()
  ? "Each one has the date, the time, the place and the price; you sign up and go with other people."
  : "In ogni pagina ci sono data, ora, posto e prezzo, e ci vai insieme ad altre persone.";
const catLabel = (c) => en() ? ({ sport: "Sports", cucina: "Food", creatività: "Creativity", giardinaggio: "Gardening", cultura: "Culture", benessere: "Wellbeing", altro: "Other" }[c] || cap(c)) : cap(c);
// visite delle pagine statiche (16/09/2026): stesso evento page_view dell'app, stesso rpc, chiave anon gia' pubblica in app.js.
// Senza, le 13.990 pagine erano invisibili: non si sapeva se Google o i motori di risposta le mandassero qualcuno.
// I crawler che eseguono js (Googlebot in primis) non contano: appena online, il 16/09, i primi page_view erano loro.
// Prima sorgente (07/10/2026): stesso evento `campaign` e stessa chiave `anyplans_src` di bergamo/app.js. Prima mancava qui, e chi
// entrava dal link in bio su /bergamo/ arrivava poi all'app con referrer interno: nessun `campaign`, il 69% degli iscritti senza sorgente.
const TRACK = `<script>(function(){try{if(location.protocol==="file:")return;if(navigator.webdriver||/bot|crawl|spider|slurp|headless|lighthouse|gptbot|claudebot|perplexity/i.test(navigator.userAgent))return;var r="",sh=false;try{r=document.referrer?new URL(document.referrer).hostname:""}catch(e){}if(r===location.hostname){r="";sh=true}var v=null;try{v=localStorage.getItem("anyplans_visitor");if(!v){v=Math.random().toString(36).slice(2,12)+Date.now().toString(36);localStorage.setItem("anyplans_visitor",v)}}catch(e){}var send=function(n,p){fetch("${SB_URL}/rest/v1/rpc/log_site_event",{method:"POST",keepalive:true,headers:{"apikey":"${SB_ANON}","Content-Type":"application/json"},body:JSON.stringify({p_name:n,p_path:p,p_ref:r||null,p_city:"${CITY}",p_visitor:v})}).catch(function(){})};window.apTrack=send;send("page_view",location.pathname);var s=null;try{if(!sh&&!localStorage.getItem("anyplans_src")){var q=new URLSearchParams(location.search);var u=["utm_source","utm_medium","utm_campaign","utm_content"].map(function(k){return (q.get(k)||"").replace(/[^A-Za-z0-9._-]/g,"").slice(0,40)});s=u.some(Boolean)?u.join("/"):(r||"diretto");localStorage.setItem("anyplans_src",s)}}catch(e){}if(s)send("campaign",s)}catch(e){}})();</script>
<script src="/bergamo/iab.js" defer></script>
`;
const jsonld = (o) => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, "\\u003c")}</script>`;
const INSTAGRAM = "https://instagram.com/anyplans_bergamo";
// the same Organization node as the home page (branding/legal/index.html): keep the two identical
const ORG = { "@type": "Organization", "@id": SITE + "/#org", name: "anyplans", url: SITE + "/", email: "hello@anyplans.in",
  logo: { "@type": "ImageObject", url: SITE + "/favicon-192.png", width: 192, height: 192 },
  // anyplans e' una sola: la sua descrizione e' nazionale e finiva in ogni pagina di ogni citta dicendo "Bergamo"
  description: `La mappa degli eventi veri d'Italia: feste di paese, teatro, concerti, mercati, incontri, visite guidate, camminate, corsi, volontariato, sport e cene in ${CITTA.length} città. Ne scegli uno e ci vai insieme ad altri. Solo maggiorenni.`,
  foundingLocation: { "@type": "City", name: "Bergamo" }, areaServed: { "@type": "Country", name: "Italia" }, sameAs: [INSTAGRAM],
  founder: { "@type": "Person", name: "Filippo Terzi", image: SITE + "/founder.jpg", jobTitle: "Fondatore" } };
const fmtDate = (d) => DTF(L.intl, { timeZone: DEFAULT_TZ, day: "numeric", month: "long", year: "numeric" }).format(d);
// answer engines (ChatGPT, Perplexity, AI Overviews) lift question + short answer: every page gets a visible FAQ and its FAQPage schema
// domande chiuse (details): si aprono al tocco, il testo resta nella pagina per Google (FAQPage in JSON-LD)
const faqHtml = (faq) => `<div class="box" id="domande"><h2>${en() ? "Frequently asked questions" : "Domande frequenti"}</h2>${faq.map(f => `<details><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join("")}</div>`;
const faqLd = (faq) => jsonld({ "@context": "https://schema.org", "@type": "FAQPage", mainEntity: faq.map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })) });
const nf = (n) => NF(L.intl).format(n);   // 6.267, non 6267
const joinIt = (a) => a.length <= 1 ? a.join("") : a.slice(0, -1).join(", ") + L.and + a[a.length - 1];

// ── data ──────────────────────────────────────────────────────────────────────
async function rpc(name, body) {
  if (!SB_URL || !SB_ANON) throw new Error("mancano SUPABASE_URL / SUPABASE_ANON_KEY");
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { apikey: SB_ANON, Authorization: "Bearer " + SB_ANON, "Content-Type": "application/json" },
    body: JSON.stringify(body || {})
  });
  if (!r.ok) throw new Error(`rpc ${name}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
// il 18/09/2026 la corsa notturna è morta su Milano con "canceling statement due to statement
// timeout": il database ci mette più del limite a rispondere quando la città è grossa e c'è carico.
// Un errore così non è definitivo, è un momento storto: si riprova. Senza, salta la rigenerazione
// di tutte e 29 le città e il sito resta fermo al giorno prima.
async function rpcRetry(name, body, tentativi = 6) {
  let ultimo;
  for (let i = 0; i < tentativi; i++) {
    try { return await rpc(name, body); }
    catch (e) {
      ultimo = e;
      const riprovabile = /HTTP (5\d\d|408|429)|timeout|fetch failed|ECONNRESET|socket/i.test(String(e && e.message));
      if (!riprovabile || i === tentativi - 1) throw e;
      const attesa = Math.min(30000, 2000 * Math.pow(2, i));   // 2, 4, 8, 16, 30 secondi
      console.error(`rpc ${name}: ${String(e.message).slice(0, 90)} — riprovo fra ${attesa / 1000}s`);
      await new Promise(r => setTimeout(r, attesa));
    }
  }
  throw ultimo;
}
// PostgREST restituisce al massimo 1000 righe per chiamata (db-max-rows) e per le FUNZIONI ignora l'header
// Range: si pagina con il parametro p_offset (migrazione 0086). Senza, il sito vedeva solo le prime 1000
// righe della finestra — cioè quasi solo passato — e perdeva tutte le date oltre pochi giorni.
// 06/11/2026: il tetto era 20.000 righe. Intorno a Bergamo (50 km) la finestra di 13 mesi ne aveva 27.154, e
// siccome escono dalla più vecchia alla più nuova, le ultime 7.000 — tutti gli eventi futuri — non arrivavano
// mai: i futuri di Bergamo sono scesi da 698 (28/10) a 35 (6/11), e 2.115 pagine sono diventate lapidi
// "evento non più in programma". Il tetto resta solo contro un ciclo infinito, e se si tocca lo dice.
async function rpcPaged(name, body, page = 500, max = 200000) {
  const out = [];
  for (let off = 0; off < max; off += page) {
    if (off + page > max) console.error(`rpc ${name}: raggiunto il tetto di ${max} righe, le più recenti mancano: alzare max in rpcPaged`);
    const rows = await rpcRetry(name, { ...body, p_limit: page, p_offset: off });
    if (!Array.isArray(rows)) throw new Error(`rpc ${name}: risposta inattesa`);
    out.push(...rows);
    // Non ci si ferma alla prima pagina corta: con l'offset su dati vivi una pagina può tornare
    // incompleta anche a metà (righe inserite o nascoste mentre si pagina), e lì si perdeva tutto
    // il resto. Il 29/09/2026 la corsa notturna ha letto 4.396 righe su 5.164 per Bergamo — mancavano
    // le 774 camminate dei gruppi ATS, il 15% della città, e la pagina /camminata/ ne mostrava 2.
    // Si va avanti finché una pagina torna VUOTA, che è l'unico segnale sicuro di fine.
    if (rows.length === 0) break;
  }
  // l'offset che scorre su dati che cambiano può restituire due volte la stessa riga
  const visti = new Set();
  return out.filter(r => { const k = r && r.id; if (!k) return true; if (visti.has(k)) return false; visti.add(k); return true; });
}
// the RPC (migration 0061) takes no parameters and returns future + recent past rows: the 13-month window is applied here
// dal 15/09/2026 (migrazione 0086) la RPC accetta centro e raggio: il sito fa le pagine di UNA città, e senza
// filtro il limite di righe verrebbe mangiato dalle fonti nazionali (Tablo, comehome, Playtomic su tutta Italia)
const rawRows = INDICE ? [] : FIXTURE ? JSON.parse(await readFile(FIXTURE, "utf8"))
  : await rpcPaged("public_activities_for_seo", { p_lat: CITY_CENTER.lat, p_lng: CITY_CENTER.lng, p_radius_km: CITY_KM });
const rawGroups = INDICE ? [] : GROUPS_FIXTURE ? JSON.parse(await readFile(GROUPS_FIXTURE, "utf8")) : await rpcRetry("list_communities", { p_city: CITY });
// ritrovi fissi dei gruppi (migrazione 0070): "ogni mercoledì alle 18:45 al parco della Trucca"
const SCHEDULES_FIXTURE = arg("--schedules");
const rawSchedules = INDICE ? [] : SCHEDULES_FIXTURE ? JSON.parse(await readFile(SCHEDULES_FIXTURE, "utf8")) : await rpcRetry("list_community_schedules", { p_city: CITY }).catch(() => []);
const schedules = Array.isArray(rawSchedules) ? rawSchedules : [];
// i siti dei circoli (migrazione 0088 club_sites): servono al link dell'organizzatore nei dati
// strutturati — Search Console segnala "Missing field url (in organizer)" su 4 eventi su 5.
// Difensivo di proposito: se la funzione non c'è ancora sul database, le pagine si generano lo
// stesso, solo senza quel link. Così il generatore può andare online prima della migrazione.
const clubSites = await (async () => {
  if (INDICE) return new Map();
  let righe = [];
  try { righe = await rpc("club_sites", {}); } catch { return new Map(); }
  if (!Array.isArray(righe)) return new Map();
  // un indirizzo che appartiene a tre circoli diversi non è il sito di nessuno dei tre: è la
  // piattaforma dove si prenota (playtomic.io). Come url dell'organizzatore sarebbe una bugia.
  // due circoli diversi non possono avere la stessa identica pagina: quando succede quella pagina non
  // è di nessuno dei due, è la piattaforma dove si prenota (playtomic.io). Si confronta l'indirizzo
  // intero, non il dominio: instagram.com/kz_padel è la pagina di quel circolo e va tenuta.
  const chiave = (u) => { try { const x = new URL(u); return x.hostname.replace(/^www\./, "").toLowerCase() + x.pathname.replace(/\/+$/, "").toLowerCase(); } catch { return ""; } };
  const quanti = new Map();
  for (const r of righe) { const k = chiave(r.website_url); if (k) quanti.set(k, (quanti.get(k) || 0) + 1); }
  const m = new Map();
  for (const r of righe) {
    if (!r.name || !r.website_url) continue;
    const u = String(r.website_url).trim();
    const k = chiave(u);
    if (!k || quanti.get(k) >= 2 || !/^https?:\/\//i.test(u)) continue;
    m.set(norm(r.name), u);
  }
  return m;
})();
const siteDelClub = (nome) => clubSites.get(norm(nome)) || null;
if (!INDICE && (!Array.isArray(rawRows) || rawRows.length === 0)) { console.error("nessun evento dalla RPC: non tocco niente"); process.exit(1); }

// normalize rows; only the public columns of the contract are used
const rows = rawRows.map(r => {
  const tz = r.timezone || DEFAULT_TZ;
  const start = new Date(r.start_at);
  const end = r.end_at ? new Date(r.end_at) : null;
  const isFest = r.sport === "festival";
  const t = tipo(r.sport);
  return {
    // il titolo si mostra ripulito, ma lo slug resta quello del titolo grezzo: e' lo stesso slugify(title)
    // che fa l'app (bergamo/app.js) sui link che la gente ha gia' condiviso, e deve continuare a combaciare
    id: r.id, title: plainText(r.title), rawTitle: String(r.title || "").trim(), description: plainText(r.description),
    sport: r.sport, emoji: r.emoji || t.e, tipo: t, tz, start, end,
    // an event is "upcoming" until it ends (end, or 3 hours after start)
    future: (end || new Date(start.getTime() + 3 * 3600e3)) >= NOW,
    meeting: r.visibility === "request" ? null : (r.meeting_point_text || null),
    lat: r.visibility === "request" ? null : r.lat, lng: r.visibility === "request" ? null : r.lng,
    price_cents: r.price_cents, price_note: r.price_note, photo: r.photo_url || null, going: r.going_count || 0,
    club: r.club_name || null, town: isFest && r.club_name ? String(r.club_name).trim() : null,
    community_slug: r.community_slug || null, community_name: r.community_name || null,
    community_avatar: r.community_avatar_url || null,
    co: Array.isArray(r.co_communities) ? r.co_communities : [],
    // 0082: chi organizza con il nome (host + collaboratori) e posti massimi
    host_name: r.host_name ? String(r.host_name).trim() : null,
    admins: Array.isArray(r.organizer_names) ? r.organizer_names.filter(Boolean) : [],
    max: Number(r.max_participants) || 0,
    source_url: r.source_url || null, source: r.source, visibility: r.visibility,
    updated: r.updated_at ? new Date(r.updated_at) : start
  };
}).filter(r => r.title && !isNaN(r.start) && r.visibility !== "private"
             && r.start >= new Date(NOW.getTime() - PAST_DAYS * 86400e3)
             && (r.lat == null || r.lng == null
                 || (distKm(CITY_CENTER, r) <= (MULTI_CITY_SOURCES.some(rx => rx.test(r.source_url || "")) ? MULTI_CITY_KM : CITY_KM)
                     && cittaPiuVicina(r) === CITY)));

// la città del sito più vicina all'evento (null se nessuna lo copre): decide di chi è la pagina
function cittaPiuVicina(r) {
  let best = null, bd = Infinity;
  for (const c of CITTA) {
    const d = distKm({ lat: c.lat, lng: c.lng }, r);
    if (d <= c.km && d < bd) { bd = d; best = c.slug; }
  }
  return best;
}

function distKm(a, b) { // haversine, enough to keep or drop an event
  const R = 6371, toRad = d => d * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const groups = (Array.isArray(rawGroups) ? rawGroups : []).filter(g => g.slug && g.name);

// ── group rows into pages: one page per slug (same title + same club = same event, all dates) ─
const bySlug = new Map();
for (const r of rows) {
  const s = slugify(stabile(r.rawTitle));
  if (!s) continue; // the app links these with ?id=: no static page
  const key = norm(r.title) + "|" + norm(r.club);
  if (!bySlug.has(s)) bySlug.set(s, new Map());
  const sub = bySlug.get(s);
  if (!sub.has(key)) sub.set(key, []);
  sub.get(key).push(r);
}
function makePage(rowsOfEvent) {
  const dates = rowsOfEvent.slice().sort((a, b) => a.start - b.start);
  const up = dates.filter(d => d.future), past = dates.filter(d => !d.future);
  const main = up[0] || dates[dates.length - 1];   // nearest upcoming, else the most recent past
  return { ...main, dates, up, past, isPast: up.length === 0,
           anchor: up[0] ? up[0].start : dates[dates.length - 1].start,
           updated: new Date(Math.max(...dates.map(d => d.updated))) };
}
let pages = [];
for (const [s, sub] of bySlug) {
  // nearest event keeps the base slug (upcoming first, then the most recent past), the others get the date suffix
  const list = [...sub.values()].map(makePage).sort((a, b) =>
    a.isPast !== b.isPast ? (a.isPast ? 1 : -1) : a.isPast ? b.anchor - a.anchor : a.anchor - b.anchor);
  list.forEach((p, i) => { p.slug = i === 0 ? s : s + "-" + dateKey(p.anchor, p.tz); });
  pages.push(...list);
}
// poor past UGC pages are not worth a page
pages = pages.filter(p => !(p.isPast && p.source === "ugc" && !p.photo && p.description.length < 80));

// ── indexes (types and towns), threshold on distinct events in the 12-month window ─
const windowStart = new Date(NOW.getTime() - INDEX_WINDOW_DAYS * 86400e3);
const inWindow = (p) => p.dates.some(d => d.start >= windowStart);
const typeIdx = new Map();  // sport -> pages
// i paesi che il database dichiara davvero (p.town): servono a riconoscere il paese anche quando il
// campo manca. "Mercato di Ponte Nossa" diceva a Google di essere a Bergamo, perché il ritrovo è
// "Via G. Frua" e da lì non si ricava niente: il paese però sta nel titolo, e Ponte Nossa è un paese
// che conosciamo da altri eventi. Senza, il mercato non compariva nemmeno nella pagina del suo paese
// (18/09/2026).
const PAESI_NOTI = (() => {
  const m = new Map();
  for (const p of pages) if (p.town && p.town !== "Bergamo Città") m.set(norm(p.town), p.town);
  return [...m.entries()].sort((a, b) => b[0].length - a[0].length);   // prima i nomi lunghi: "Bonate Sotto" batte "Bonate"
})();
const paeseDalTitolo = (p) => {
  const t = norm(p.title);
  for (const [k, nome] of PAESI_NOTI) if (k.length >= 4 && new RegExp(`(^|[^a-z])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z]|$)`).test(t)) return nome;
  return "";
};
// un paese non è la città stessa scritta in un altro modo ("Milan" per Milano) e non è un locale
// ("Artevox Teatro"): quelli hanno la loro pagina sotto /locali/.
// le piattaforme da cui arrivano gli eventi non sono paesi: capita che finiscano nel campo del club
const PIATTAFORME = new Set(["nomadtable", "tablo", "luma", "lu.ma", "eventbrite", "allevents", "meeters",
  "weroad", "wemeet", "playtomic", "comehome", "panesalamina", "sivola", "zest", "feverup", "fever", "play2match", "2d2web"]);
const paeseValido = (nome) => {
  const n = norm(nome), c = norm(CITY_NAME);
  if (n.length < 3 || n === c || c.startsWith(n) || n.startsWith(c)) return false;
  if (PIATTAFORME.has(n)) return false;
  return !/\b(teatro|cinema|club|circolo|museo|stadio|arena|auditorium|palazzetto|hotel|ristorante|pizzeria|birreria|discoteca|osteria|taverna)\b/.test(n);
};
// il paese dell'evento: quello dichiarato, poi quello dell'indirizzo, poi quello scritto nel titolo
const paeseDi = (p) => {
  if (p.town) {
    const t = p.town === "Bergamo Città" ? CITY_NAME : p.town;
    return norm(t) === norm(CITY_NAME) || paeseValido(t) ? t : "";
  }
  const parts = String(p.meeting || "").split(",").map(x => x.trim()).filter(Boolean);
  const last = parts.length > 1 ? parts[parts.length - 1] : "";
  const dallIndirizzo = last && !/\d/.test(last) && last.length <= 40 ? last.replace(/\s*\(.*\)\s*$/, "") : "";
  const nome = dallIndirizzo || paeseDalTitolo(p);
  return nome && paeseValido(nome) ? nome : "";
};
const townIdx = new Map();  // nome normalizzato -> { nomi, pagine }: "EUR" e "Eur" sono lo stesso paese
                            // e lo stesso indirizzo, e due indici con lo stesso indirizzo fermavano la corsa
for (const p of pages) {
  if (!inWindow(p)) continue;
  if (!typeIdx.has(p.sport)) typeIdx.set(p.sport, []);
  typeIdx.get(p.sport).push(p);
  const paese = paeseDi(p);
  if (paese && norm(paese) !== norm(CITY_NAME)) {
    const k = norm(paese);
    if (!townIdx.has(k)) townIdx.set(k, { nomi: new Map(), list: [] });
    const t = townIdx.get(k);
    t.nomi.set(paese, (t.nomi.get(paese) || 0) + 1);
    t.list.push(p);
  }
}
const types = [...typeIdx].filter(([, l]) => l.length >= MIN_INDEX)
  .map(([sport, list]) => ({ kind: "tipo", sport, t: tipo(sport), slug: tipo(sport).key, list }));
// ── le raccolte: pagine trasversali alle categorie, definite da parole nel titolo ─────────────
// Google Trends e Search Console (29/09/2026) dicono che la gente cerca per occasione e per
// pubblico — "halloween bergamo", "cosa fare con i bambini", "aperitivo bergamo alta", "mercatini
// di natale 2026" già a fine settembre — e nessuna categoria del database corrisponde: una festa
// di Halloween è "festival", un laboratorio per bambini è "culture". La raccolta pesca in tutte le
// categorie con un'espressione sul titolo (testi.json "raccolte") e si comporta come un tipo:
// stessa pagina, stesso gemello "oggi", stessi link fra città. Niente da cambiare nel database.
for (const r of (TESTI.raccolte || [])) {
  // "gratis": niente espressione, si prende chi non fa pagare (price_cents a zero o assente: è quello che fmtPrice scrive "gratis")
  const rx = r.regex ? new RegExp(r.regex, "i") : null;
  // "dove": l'espressione guarda anche il luogo. Un incontro in biblioteca si chiama "Burraco" o
  // "Letture ad alta voce", la biblioteca sta nel ritrovo.
  const testo = r.dove ? (p => `${p.title} ${p.meeting || ""} ${p.club || ""}`) : (p => p.title);
  // "tipi": categorie che entrano in blocco (le sagre sono tutte le feste di paese, più chi ha "sagra" nel nome)
  const tipi = new Set(r.tipi || []);
  // "solo": la raccolta resta dentro queste categorie; "ricorrenti": solo chi si ripete (i run club, almeno 3 date);
  // "singole": solo eventi di una data (le gare, i tornei). Servono a Run club e Competizioni (07/10/2026).
  const solo = r.solo ? new Set(r.solo) : null, nDate = (p) => (p.dates || []).length;
  const list = pages.filter(p => (tipi.has(p.sport) || ((r.gratis ? (p.price_cents == null || Number(p.price_cents) <= 0) : true) && (rx ? rx.test(testo(p)) : true)))
    && (!solo || solo.has(p.sport)) && (!r.ricorrenti || nDate(p) >= 3) && (!r.singole || nDate(p) <= 1));
  // 16/12/2026: la categoria "aperitivo" (app, build 20) ha lo stesso indirizzo della raccolta "aperitivi" e la
  // corsa di Bergamo si fermava su "tipo duplicato". Se una categoria ha già l'indirizzo della raccolta, la
  // raccolta la assorbe: una pagina sola, con gli eventi di tutte e due.
  const gemello = types.findIndex(x => !x.raccolta && x.slug === r.key);
  if (gemello >= 0) { for (const p of types[gemello].list) if (!list.includes(p)) list.push(p); }
  if (list.filter(p => !p.isPast).length < MIN_INDEX) continue;
  if (gemello >= 0) types.splice(gemello, 1);
  const sport = "raccolta:" + r.key;
  types.push({ kind: "tipo", sport, raccolta: true, slug: r.key, list,
               t: { sport, key: r.key, key_en: r.key_en, e: r.e, label: r.label, label_en: r.label_en,
                    titolo: r.titolo, conta: r.conta, frase: r.frase, noun_en: r.noun_en, c: "cultura" } });
}
let towns = [...townIdx.values()].filter(t => t.list.length >= MIN_INDEX)
  .map(t => { const town = [...t.nomi.entries()].sort((a, b) => b[1] - a[1])[0][0]; return { kind: "paese", town, slug: slugify(town), list: t.list }; });

// ── i locali ─────────────────────────────────────────────────────────────────
// La gente cerca il posto per nome: "circolino astino", "vog summer club", "zero club bergamo",
// "27 bistrot", "bar8 pontida". In Search Console sono oltre cento impressioni al mese solo a
// Bergamo, tutte intorno alla decima posizione, perché rispondiamo con la pagina di un singolo
// evento invece che con la pagina del locale. Qui nasce quella pagina (17/09/2026).
const MIN_LOCALE = 2;             // sotto due eventi in programma la pagina del locale direbbe quello che dice gia la pagina dell'evento
// i nomi dei paesi visti in questa città: un paese non è un locale ("Dalmine", "Zogno", "Seriate")
const PAESI = new Set(pages.flatMap(p => [p.town, localityOf(p)]).filter(Boolean).map(norm)
  .concat(CITTA.map(c => norm(c.nome))));
// nomi che non identificano un posto: ce n'è uno per paese e tutti si chiamano così
const GENERICI = new Set(["sala polivalente", "sala civica", "pista di atletica", "rocca", "centro sportivo",
  "palazzetto dello sport", "area feste", "oratorio", "campo sportivo", "palazzetto", "palestra comunale",
  "centro anziani", "sala consiliare", "auditorium", "biblioteca comunale", "teatro comunale", "cinema teatro",
  "piazza del mercato", "centro civico", "casa della comunita", "parco comunale", "campo sportivo comunale"]);
// un organizzatore non è un locale: "Gruppo di cammino di Albino" o "Pro Loco Zogno" dicono chi
// organizza, e "Tablo" è la piattaforma da cui arriva l'evento. Il posto, per loro, sta nel ritrovo.
const ORGANIZZATORI = /^(gruppo|gruppi|associazione|ass\.|a\.?s\.?d\.?|asd\b|pro ?loco|comune di|citt[aà] di|polisportiva|parrocchia|comitato|oratorio|us\b|u\.s\.|gs\b|g\.s\.|team|amici d|cooperativa|coop\b|consorzio|comunit[aà]|banda|coro\b|collettivo|onlus|aps\b|ets\b|federazione|lega\b|club alpino|cai\b|avis\b|aido\b|auser|anteas|caritas|croce|protezione civile|alpini|ana\b|carabinieri|running club|run club|walking)/i;
// il nome di un locale come lo scrive la fonte: "🍥 MITO SUSHI RESTAURANT - CURNO 🍥" (Tablo) diventa
// "Mito Sushi Restaurant": via le emoji, via il paese dopo il trattino, e il TUTTO MAIUSCOLO torna normale
const pulisciNome = (t) => {
  let n = String(t || "").replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, "").trim();
  // si spezza sulla virgola, non sul trattino: "Bergamo - Biblioteca Tiraboschi" e "Teatro Nuovo Treviglio - TNT"
  // sono già online con quell'indirizzo e Google li conosce così
  n = n.split(/\s*[,–|]\s*/)[0].trim();
  if (n.length > 3 && n === n.toUpperCase() && /[A-Z]/.test(n)) n = n.toLowerCase().replace(/(^|[\s'’-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  return n;
};
const ORGANIZZATORE_DENTRO = /\b(run club|running club|gruppo di cammino|gruppi di cammino|walking group|training)\b/i;
const eOrganizzatore = (n) => PIATTAFORME.has(norm(n)) || ORGANIZZATORI.test(n) || ORGANIZZATORE_DENTRO.test(n);
const nomeLocale = (p) => {
  const club = pulisciNome(p.club);
  const raw = club && !eOrganizzatore(club) ? club : pulisciNome(p.meeting);
  if (raw.length < 4 || raw.length > 60 || eOrganizzatore(raw)) return "";
  // un indirizzo non è un locale, e nemmeno il nome del paese o un nome che hanno tutti i paesi
  if (/^(via|viale|v\.le|piazza|p\.zza|piazzale|p\.le|corso|c\.so|largo|vicolo|strada|contrada|localit|lungo|parcheggio|oratorio di|centro sportivo di|davanti|di fronte|ritrovo|partenza|ingresso|presso|c\/o|frazione|fraz\.)\b/i.test(raw)) return "";
  if (PAESI.has(norm(raw)) || GENERICI.has(norm(raw))) return "";
  return raw;
};
const venueIdx = new Map();
for (const p of pages) {
  const nome = nomeLocale(p);
  if (!nome) continue;
  const k = slugify(nome);
  if (!k || RESERVED.has(k)) continue;
  if (!venueIdx.has(k)) venueIdx.set(k, { kind: "locale", slug: k, nomi: new Map(), list: [] });
  const v = venueIdx.get(k);
  v.nomi.set(nome, (v.nomi.get(nome) || 0) + 1);
  v.list.push(p);
}
const venues = [...venueIdx.values()]
  .map(v => ({ ...v, nome: [...v.nomi.entries()].sort((a, b) => b[1] - a[1])[0][0] }))
  // Un locale merita la pagina se ha qualcosa in programma E una storia: due eventi futuri, oppure
  // uno solo ma almeno tre in tutto contando i passati. Il Circolino Astino vale 629 impressioni al
  // mese su Google (Search Console, 22/09/2026) e con la vecchia regola — due futuri — restava senza
  // pagina, perché d'estate fa una rassegna sola per volta. Senza un evento in programma invece la
  // pagina non si fa: direbbe solo che non c'è niente.
  // e i locali fermi ma con una storia vera (cinque eventi passati) la pagina ce l'hanno lo stesso:
  // il Circolino Astino d'estate fa una rassegna e d'inverno chiude, ma "circolino astino" vale 629
  // impressioni al mese su Google e chi lo cerca vuole sapere se c'è qualcosa, anche quando non c'è.
  // f conta le date in programma, non le pagine: "mito sushi curno" fa 1.965 impressioni al mese
  // (Search Console, 29/09/2026) e rispondiamo con la pagina di un evento, perché al Mito Sushi c'è
  // un solo evento ricorrente (i tavoli di Tablo) con dieci date. Dieci serate sono un locale vivo.
  .filter(v => { const f = v.list.filter(p => !p.isPast).reduce((n, p) => n + Math.max(1, (p.up || []).length), 0);
                 return (f >= 1 && (f >= MIN_LOCALE || v.list.length >= 3)) || (f === 0 && v.list.length >= 5); })
  .sort((a, b) => b.list.length - a.list.length);
// dal locale alla sua pagina: serve alla pagina evento per linkarla (prima nessun evento la linkava,
// e Google la trovava solo dalla lista dei locali: un link su duemila pagine invece di uno ogni evento)
const venueDi = new Map(venues.map(v => [v.slug, v]));
const localeDi = (p) => { const n = nomeLocale(p); return n ? venueDi.get(slugify(n)) || null : null; };

// ── le domande (08/10/2026): pagine che rispondono a quello che la gente chiede a Google e a ChatGPT ─
// "Cosa fare a Capodanno a Bergamo?", "…a Halloween", "…a Natale", "…al ponte dell'Immacolata", e una pagina
// per città con le domande di tutti i giorni ("cosa fare stasera?", "eventi gratis?", "dove conoscere
// gente?") e le risposte fatte coi dati della notte. ChatGPT cita chi risponde in modo diretto e con i
// numeri: queste pagine sono scritte così. I viaggi di gruppo delle occasioni arrivano da
// tools/stato/viaggi-occasioni.json (lo scrive generate-travel.mjs, la notte prima).
const AEROPORTI = { bergamo: ["Bergamo", "Milano", "Orio"], milano: ["Milano", "Bergamo"], monza: ["Milano", "Bergamo"], como: ["Milano"], lecco: ["Milano", "Bergamo"],
  varese: ["Milano", "Malpensa"], lodi: ["Milano"], pavia: ["Milano"], cremona: ["Milano", "Bergamo"], novara: ["Milano", "Malpensa"], brescia: ["Brescia", "Bergamo", "Verona", "Milano"],
  mantova: ["Verona", "Bologna"], torino: ["Torino"], alessandria: ["Torino", "Milano", "Genova"], genova: ["Genova"], venezia: ["Venezia", "Treviso"], treviso: ["Treviso", "Venezia"],
  padova: ["Venezia", "Treviso"], vicenza: ["Venezia", "Verona"], verona: ["Verona"], trento: ["Verona"], bolzano: ["Bolzano", "Verona"], trieste: ["Trieste", "Venezia"],
  udine: ["Trieste", "Venezia"], pordenone: ["Venezia", "Treviso", "Trieste"], bologna: ["Bologna"], modena: ["Bologna"], "reggio-emilia": ["Bologna", "Parma"], parma: ["Parma", "Bologna"],
  ferrara: ["Bologna"], ravenna: ["Bologna", "Rimini"], rimini: ["Rimini", "Bologna"], ancona: ["Ancona"], pescara: ["Pescara"], firenze: ["Firenze", "Pisa"], prato: ["Firenze", "Pisa"],
  pistoia: ["Firenze", "Pisa"], pisa: ["Pisa", "Firenze"], lucca: ["Pisa", "Firenze"], perugia: ["Perugia", "Roma"], roma: ["Roma"], latina: ["Roma"], napoli: ["Napoli"], salerno: ["Napoli"],
  bari: ["Bari"], taranto: ["Bari", "Brindisi"], lecce: ["Brindisi", "Bari"], "reggio-calabria": ["Reggio", "Lamezia", "Catania"], messina: ["Catania"], palermo: ["Palermo"], catania: ["Catania"], cagliari: ["Cagliari"] };
const viaggiOccasioni = await (async () => { try { return JSON.parse(await readFile(path.join(OUT, "tools", "stato", "viaggi-occasioni.json"), "utf8")); } catch { return null; } })();
const annoDi = (mmdd) => { const y = +dateKey(NOW, DEFAULT_TZ).slice(0, 4); return dateKey(NOW, DEFAULT_TZ).slice(5) > mmdd ? y + 1 : y; };
const OCCASIONI = (() => {
  const yC = annoDi("01-01") , yH = annoDi("11-01"), yN = annoDi("12-26"), yI = annoDi("12-08");
  // Capodanno: la notte del 31 dicembre dell'anno in corso (a gennaio vale già il prossimo)
  const yCap = dateKey(NOW, DEFAULT_TZ).slice(5) > "12-31" ? yC : +dateKey(NOW, DEFAULT_TZ).slice(0, 4);
  return [
    { key: "capodanno", slug: "cosa-fare-a-capodanno", nome: "Capodanno", quando: `a Capodanno ${yCap + 1}`, da: `${yCap}-12-31`, a: `${yCap + 1}-01-01`, raccolta: "raccolta:capodanno", emoji: "🎆",
      periodo: "la notte del 31 dicembre e il 1° gennaio", esce: "I programmi di Capodanno escono di solito tra novembre e dicembre: questa pagina si aggiorna ogni notte." },
    { key: "halloween", slug: "cosa-fare-a-halloween", nome: "Halloween", quando: `ad Halloween ${yH}`, da: `${yH}-10-30`, a: `${yH}-11-01`, raccolta: "raccolta:halloween", emoji: "🎃",
      periodo: "tra il 30 ottobre e il 1° novembre", esce: "Le feste di Halloween si annunciano nelle ultime settimane di ottobre: questa pagina si aggiorna ogni notte." },
    { key: "natale", slug: "cosa-fare-a-natale", nome: "Natale", quando: `a Natale ${yN}`, da: `${yN}-12-01`, a: `${yN}-12-26`, raccolta: "raccolta:natale", emoji: "🎄",
      periodo: "a dicembre, fino a Santo Stefano", esce: "Mercatini, presepi e concerti di Natale si annunciano tra novembre e dicembre: questa pagina si aggiorna ogni notte." },
    { key: "immacolata", slug: "ponte-dell-immacolata", nome: "ponte dell'Immacolata", quando: `al ponte dell'Immacolata ${yI}`, da: `${yI}-12-05`, a: `${yI}-12-08`, raccolta: null, emoji: "🎄",
      periodo: "tra il 5 e l'8 dicembre", esce: "Gli eventi del ponte si annunciano tra novembre e dicembre: questa pagina si aggiorna ogni notte." },
    // temi di stagione (08/10/2026, Filippo: "anche eventi castagne robe così"): solo gli eventi a tema, niente viaggi
    { key: "castagne", slug: "castagnate", nome: "castagnate e feste d'autunno", quando: "quest'autunno", tema: true, raccolta: "raccolta:castagne-e-autunno", emoji: "🌰",
      domanda: (c) => `Castagnate a ${c}: dove mangiare le castagne quest'autunno?`, titolo: (c, n) => `Castagnate a ${c}${n ? `: ${n} feste d'autunno` : ""}`,
      periodo: "tra ottobre e novembre", esce: "Le castagnate si annunciano settimana per settimana, soprattutto per i weekend di ottobre: questa pagina si aggiorna ogni notte." },
    { key: "birra", slug: "feste-della-birra", nome: "feste della birra e serate nei birrifici", quando: "quest'autunno", tema: true, raccolta: "raccolta:birra", emoji: "🍺",
      domanda: (c) => `Feste della birra e Oktoberfest a ${c}: dove e quando?`, titolo: (c, n) => `Feste della birra e Oktoberfest a ${c}${n ? `: ${n} date` : ""}`,
      periodo: "nelle prossime settimane", esce: "Le feste della birra e le serate nei birrifici si aggiungono man mano: questa pagina si aggiorna ogni notte." },
    { key: "vino", slug: "vino-e-degustazioni-dove", nome: "degustazioni di vino", quando: "nelle prossime settimane", tema: true, raccolta: "raccolta:vino-e-degustazioni", emoji: "🍷",
      domanda: (c) => `Dove fare una degustazione di vino a ${c}?`, titolo: (c, n) => `Degustazioni e feste del vino a ${c}${n ? `: ${n} date` : ""}`,
      periodo: "nelle prossime settimane", esce: "Cantine aperte, degustazioni e calici in piazza si aggiungono man mano: questa pagina si aggiorna ogni notte." },
  ];
})();
const occasioneUrl = (o) => `${SITE}/${CITY}/${o.slug}/`;
const domandeUrl = () => `${SITE}/${CITY}/domande/`;
// "a tema" sono gli eventi della raccolta (Capodanno, Halloween, Natale: le parole nel titolo); "in quei giorni"
// gli altri eventi del periodo, ma solo quelli da serata o da festa: una tombola del giovedì che cade il 31
// dicembre non risponde a "cosa fare a Capodanno"
const SPORT_FESTA = new Set(["festival", "concert", "nightlife", "dinner", "aperitivo", "wine", "show", "market", "fair", "tour", "exhibition", "dancing", "karaoke", "cinema"]);
function eventiOccasioneDiviso(o) {
  const ix = o.raccolta ? types.find(x => x.sport === o.raccolta) : null;
  const tema = (ix ? ix.list.filter(p => !p.isPast) : []).sort(byDate);
  const inTema = new Set(tema);
  const altri = o.tema ? [] : pages.filter(p => !p.isPast && !inTema.has(p) && SPORT_FESTA.has(p.sport) && (p.up || []).some(d => { const k = dateKey(d.start, d.tz); return k >= o.da && k <= o.a; })).sort(byDate);
  return { tema, altri };
}
function eventiOccasione(o) { const { tema, altri } = eventiOccasioneDiviso(o); return [...tema, ...altri]; }
function viaggiDaQui(o) {
  const list = (viaggiOccasioni && viaggiOccasioni[o.key]) || [];
  const aer = (AEROPORTI[CITY] || [CITY_NAME]).map(x => x.toLowerCase());
  const daQui = list.filter(t => t.flight && t.air && aer.some(a => t.air.toLowerCase().includes(a)));
  const senzaVolo = list.filter(t => !t.flight);
  return { daQui, senzaVolo, tutti: viaggiOccasioni?.totali?.[o.key] ?? list.length, pagina: viaggiOccasioni?.pagine?.[o.key] || null };
}
// un'occasione merita la pagina in una città se ci sono eventi, oppure se è una città grande (dove la domanda si fa comunque)
const occasioneUtile = (o) => o.tema ? eventiOccasioneDiviso(o).tema.length >= 2 : (eventiOccasione(o).length >= 2 || (CITY_CFG_EN_EVENTI() && viaggiDaQui(o).tutti > 0));
function CITY_CFG_EN_EVENTI() { return EN_EVENTI; }
const schedaViaggio = (t) => `<a class="card" href="${esc(t.url)}" rel="noopener nofollow"><span class="em">✈️</span><span><span class="t">${esc(t.title)}</span><br><span class="m">${esc(t.op)} · ${t.days} giorni · parte il ${esc(fmtShort(new Date(t.s + "T12:00:00Z"), DEFAULT_TZ))}${t.from != null ? ` · da ${Math.round(t.from)} €` : ""}${t.flight ? ` · volo da ${esc(t.air)}` : " · volo escluso"}</span></span></a>`;
function occasionePage(o) {
  const url = occasioneUrl(o);
  const { tema, altri } = eventiOccasioneDiviso(o), ev = [...tema, ...altri], v = viaggiDaQui(o);
  const gratis = ev.filter(p => !(p.price_cents > 0)).length;
  const aer = (AEROPORTI[CITY] || []).slice(0, 2);
  const h1 = o.domanda ? o.domanda(CITY_NAME) : `Cosa fare ${o.quando} a ${CITY_NAME}?`;
  const risposta = o.tema
    ? `A ${CITY_NAME} e provincia ci sono ${tema.length} ${o.nome} in programma ${o.periodo}${gratis ? ` (${gratis} gratis)` : ""}: ${joinIt(tema.slice(0, 4).map(p => p.title))}${tema.length > 4 ? " e altre" : ""}. ${o.esce}`
    : ev.length
    ? `${o.quando[0].toUpperCase() + o.quando.slice(1)} a ${CITY_NAME} e provincia ci sono, per ora, ${ev.length} ${ev.length === 1 ? "evento" : "eventi"} in calendario${gratis ? ` (${gratis} gratis)` : ""}${tema.length ? `, ${tema.length} a tema: ${joinIt(tema.slice(0, 3).map(p => p.title))}${tema.length > 3 ? " e altri" : ""}` : `: ${joinIt(altri.slice(0, 3).map(p => p.title))}${altri.length > 3 ? " e altri" : ""}`}. ${o.esce}`
    : `Per ${o.periodo} a ${CITY_NAME} non è ancora uscito niente in calendario. ${o.esce}`;
  const partire = v.tutti ? ` Se invece vuoi partire, ci sono ${v.tutti} viaggi di gruppo per quei giorni${v.daQui.length ? `, ${v.daQui.length} con il volo da ${joinIt(aer)}` : ""}: si va con un gruppo e un coordinatore, anche da soli.` : "";
  const lead = risposta + partire;
  const faq = o.tema ? [
    { q: h1, a: lead },
    { q: `Le ${o.nome} a ${CITY_NAME} sono gratis?`, a: `${gratis} su ${tema.length} sono gratis; quando c'è un biglietto o un costo per il piatto, è scritto nella pagina dell'evento.` },
    { q: `Ci posso andare da solo?`, a: `Sì: su anyplans vedi chi altro ci va e ti unisci. Alle feste di paese si mangia alle tavolate, insieme a chi c'è.` },
  ] : [
    { q: h1, a: lead },
    { q: `Ci sono eventi gratis ${o.quando} a ${CITY_NAME}?`, a: ev.length ? `${gratis} ${gratis === 1 ? "evento è" : "eventi sono"} gratis su ${ev.length}. Quando c'è un biglietto il prezzo è nella pagina dell'evento.` : `Il calendario non è ancora uscito: gli eventi gratis compaiono in questa pagina appena vengono annunciati.` },
    { q: `Cosa fare ${o.quando} a ${CITY_NAME} da soli?`, a: `Su anyplans vedi chi altro va a ogni evento e ti unisci: è pensato per chi esce da solo.${v.tutti ? ` Se vuoi partire, i viaggi di gruppo sono fatti apposta per chi viaggia da solo.` : ""}` },
    ...(v.tutti ? [{ q: `Dove andare ${o.quando} partendo da ${CITY_NAME}?`, a: `Ci sono ${v.tutti} viaggi di gruppo per quei giorni${v.daQui.length ? `; ${v.daQui.length} hanno il volo da ${joinIt(aer)} incluso nel prezzo` : ""}. Le mete e i prezzi sono qui sotto e nella pagina dei viaggi.` }] : []),
  ];
  const altre = OCCASIONI.filter(x => x.key !== o.key);
  const body = `
${crumbs([["anyplans", L.home], [CITY_NAME, rel(hubUrl())], ["Domande", rel(domandeUrl())], [cap(o.nome), null]])}
<h1>${o.emoji} ${esc(h1)}</h1>
<p class="lead">${esc(lead)}</p>
${o.tema ? "" : ricorrenzaBox(o, url)}
<div class="cta"><a class="btn" href="${MAP_URL}">Vedi la mappa</a><a class="btn ghost" href="${rel(hubUrl())}">Tutti gli eventi a ${esc(CITY_NAME)}</a></div>
${tema.length ? `<h2>${o.emoji} A tema: ${esc(o.nome)} a ${esc(CITY_NAME)}</h2>${listHtml(tema.slice(0, 40))}` : ""}
${altri.length ? `<h2>Gli altri eventi di quei giorni</h2><p class="subl">Feste, concerti, serate, spettacoli e mercati ${esc(o.periodo)}.</p>${listHtml(altri.slice(0, 30))}` : ""}
${!ev.length ? `<div class="box"><h2>Il calendario non è ancora uscito</h2><p>${esc(o.esce)}</p></div>` : ""}
${v.tutti ? `<h2>Oppure parti: viaggi di gruppo ${esc(o.quando)}</h2>
<p class="subl">${v.daQui.length ? `Con il volo da ${esc(joinIt(aer))} incluso, e altri dove il volo lo compri a parte.` : "Il volo si compra a parte: si raggiunge il gruppo a destinazione."}</p>
<div class="list">${[...v.daQui.slice(0, 8), ...v.senzaVolo.slice(0, v.daQui.length ? 4 : 10)].map(schedaViaggio).join("\n")}</div>
${v.pagina ? `<p class="m"><a class="lnk" href="${SITE}${v.pagina}">Tutti i ${v.tutti} viaggi di gruppo ${esc(o.quando)} →</a></p>` : ""}` : ""}
${faqHtml(faq)}
<h2>Le altre domande</h2><div class="tags"><a href="${rel(domandeUrl())}">❓ Cosa fare a ${esc(CITY_NAME)}: tutte le domande</a>${altre.filter(occasioneUtile).map(x => `<a href="${rel(occasioneUrl(x))}">${x.emoji} ${esc(x.domanda ? cap(x.nome) : `Cosa fare ${x.quando}`)}</a>`).join("")}</div>
`;
  const ld = [jsonld({ "@context": "https://schema.org", "@type": "Article", headline: h1, description: cut(lead, 158), url, inLanguage: "it-IT", dateModified: dateKey(NOW, DEFAULT_TZ), author: { "@type": "Organization", name: "anyplans", url: SITE } }),
    ev.length ? jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: h1, url, itemListElement: ev.slice(0, 30).map((p, i) => ({ "@type": "ListItem", position: i + 1, url: eventUrl(p), name: p.title })) }) : "",
    faqLd(faq)].filter(Boolean).join("\n");
  return { html: layout({ title: `${cut(o.titolo ? o.titolo(CITY_NAME, tema.length) : `Cosa fare ${o.quando} a ${CITY_NAME}${ev.length ? `: ${ev.length} eventi` : ""}`, 60)} | anyplans`, description: cut(lead, 160), url, image: OG_DEFAULT, jsonLd: ld, body, alt: null }), lastmod: NOW };
}
function domandePage() {
  const url = domandeUrl();
  const tipoIx = (sp) => types.find(x => x.sport === sp) || null;
  const fut = (ix) => ix ? ix.list.filter(p => !p.isPast) : [];
  const nomi = (l, n = 3) => joinIt(l.slice(0, n).map(p => p.title));
  const D = [];
  const add = (q, a, link) => { if (a) D.push({ q, a, link }); };
  const W = (k) => WHEN[k] && WHEN[k].list.length >= MIN_WHEN ? WHEN[k].list.slice().sort(byDate) : [];
  const oggi = W("oggi"), stasera = W("stasera"), weekend = W("weekend");
  add(`Cosa fare oggi a ${CITY_NAME}?`, oggi.length ? `Oggi a ${CITY_NAME} e provincia ci sono ${oggi.length} eventi: ${nomi(oggi)} e altri, divisi tra mattina, pomeriggio e sera.` : "", oggi.length ? rel(whenUrl("oggi")) : null);
  add(`Cosa fare stasera a ${CITY_NAME}?`, stasera.length ? `Stasera, dalle 18 in poi, ci sono ${stasera.length} eventi: ${nomi(stasera)} e altri.` : "", stasera.length ? rel(whenUrl("stasera")) : null);
  add(`Cosa fare a ${CITY_NAME} questo weekend?`, weekend.length ? `Nel weekend ci sono ${weekend.length} eventi tra ${CITY_NAME} e provincia: ${nomi(weekend)} e altri.` : "", weekend.length ? rel(whenUrl("weekend")) : null);
  const gr = fut(tipoIx("raccolta:gratis")); add(`Ci sono eventi gratis a ${CITY_NAME}?`, gr.length ? `Sì: ${gr.length} eventi in programma sono gratis, tra feste, mercati, camminate, incontri e mostre.` : "", gr.length ? rel(indexUrl(tipoIx("raccolta:gratis"))) : null);
  const bb = fut(tipoIx("raccolta:bambini")); add(`Cosa fare a ${CITY_NAME} con i bambini?`, bb.length ? `Ci sono ${bb.length} eventi per bambini e famiglie: laboratori, letture, spettacoli e feste, come ${nomi(bb, 2)}.` : "", bb.length ? rel(indexUrl(tipoIx("raccolta:bambini"))) : null);
  const conc = fut(tipoIx("concert")); add(`Che concerti ci sono a ${CITY_NAME}?`, conc.length ? `${conc.length} concerti e serate di musica dal vivo in programma, come ${nomi(conc, 2)}.` : "", conc.length ? rel(indexUrl(tipoIx("concert"))) : null);
  const teatro = fut(tipoIx("show")); add(`Cosa c'è a teatro a ${CITY_NAME}?`, teatro.length ? `${teatro.length} spettacoli in programma tra teatro, cabaret e musical, come ${nomi(teatro, 2)}.` : "", teatro.length ? rel(indexUrl(tipoIx("show"))) : null);
  const mostre = fut(tipoIx("exhibition")); add(`Che mostre ci sono a ${CITY_NAME}?`, mostre.length ? `${mostre.length} mostre aperte o in arrivo, come ${nomi(mostre, 2)}.` : "", mostre.length ? rel(indexUrl(tipoIx("exhibition"))) : null);
  const sere = fut(tipoIx("nightlife")); add(`Dove andare a ballare a ${CITY_NAME}?`, sere.length ? `${sere.length} serate in discoteca e nei locali in programma, con prezzo e orario nella pagina di ognuna.` : "", sere.length ? rel(indexUrl(tipoIx("nightlife"))) : null);
  const sagre = fut(tipoIx("raccolta:sagre")); add(`Che sagre ci sono a ${CITY_NAME} e provincia?`, sagre.length ? `${sagre.length} sagre e feste di paese in programma, come ${nomi(sagre, 2)}.` : "", sagre.length ? rel(indexUrl(tipoIx("raccolta:sagre"))) : null);
  const cene = fut(tipoIx("dinner"));
  add(`Come conoscere gente a ${CITY_NAME}?`, (cene.length || runClubs.length || groups.length) ? `Unendosi a qualcosa che esiste già: ${[cene.length ? `${cene.length} cene e aperitivi aperti` : "", runClubs.length ? `${runClubs.length} run club che escono ogni settimana` : "", groups.length ? `${groups.length} gruppi e associazioni` : ""].filter(Boolean).join(", ")}. Su anyplans vedi chi altro ci va.` : "", runClubs.length ? rel(runningUrl()) : rel(hubUrl()));
  add(`Dove correre in gruppo a ${CITY_NAME}?`, runClubs.length >= 3 ? `Con uno dei ${runClubs.length} run club della città, quasi tutti gratis: c'è un ritrovo quasi ogni sera della settimana.` : "", runClubs.length >= 3 ? rel(runningUrl()) : null);
  const coperti = [...new Set(["exhibition", "show", "cinema", "culture"].flatMap(sp => fut(tipoIx(sp))))];
  add(`Cosa fare a ${CITY_NAME} quando piove?`, coperti.length ? `Al chiuso ci sono ${coperti.length} eventi tra mostre, teatro, cinema e incontri.` : "", null);
  if (venues.length) add(`Quali sono i locali con più eventi a ${CITY_NAME}?`, `${joinIt(venues.slice(0, 5).map(v => v.nome))}: ognuno ha la sua pagina con le prossime date.`, rel(venuesUrl()));
  for (const o of OCCASIONI) if (occasioneUtile(o)) { const n = eventiOccasione(o).length; add(o.domanda ? o.domanda(CITY_NAME) : `Cosa fare ${o.quando} a ${CITY_NAME}?`, n ? (o.tema ? `${n} in programma ${o.periodo}, con data, ora e luogo di ognuna.` : `Per ora ci sono ${n} eventi in calendario; la pagina si aggiorna ogni notte e ha anche i viaggi di gruppo per quei giorni.`) : `Il calendario non è ancora uscito; intanto ci sono i viaggi di gruppo per quei giorni.`, rel(occasioneUrl(o))); }
  const h1 = `Cosa fare a ${CITY_NAME}: le domande, con le risposte di oggi`;
  const lead = `Le domande che si fanno su ${CITY_NAME}, a Google e agli assistenti, con le risposte fatte sui dati di stanotte: ${upcomingPages.length} eventi in programma a ${CITY_NAME} e provincia.`;
  const body = `
${crumbs([["anyplans", L.home], [CITY_NAME, rel(hubUrl())], ["Domande", null]])}
<h1>${esc(h1)}</h1>
<p class="lead">${esc(lead)}</p>
${D.map(d => `<section class="box"><h2>${esc(d.q)}</h2><p>${esc(d.a)}</p>${d.link ? `<p class="m"><a class="lnk" href="${esc(d.link)}">Vedi →</a></p>` : ""}</section>`).join("\n")}
<div class="cta"><a class="btn" href="${MAP_URL}">Vedi la mappa</a><a class="btn ghost" href="${rel(hubUrl())}">Tutti gli eventi</a></div>
`;
  const ld = [jsonld({ "@context": "https://schema.org", "@type": "Article", headline: h1, description: cut(lead, 158), url, inLanguage: "it-IT", dateModified: dateKey(NOW, DEFAULT_TZ), author: { "@type": "Organization", name: "anyplans", url: SITE } }),
    faqLd(D.map(d => ({ q: d.q, a: d.a })))].join("\n");
  return { html: layout({ title: `Cosa fare a ${CITY_NAME}: ${D.length} domande e le risposte di oggi | anyplans`, description: cut(lead, 160), url, image: OG_DEFAULT, jsonLd: ld, body, alt: null }), lastmod: NOW };
}

// ── le ricorrenze nelle pagine vicine (26/10/2026) ───────────────────────────
// A cinque giorni da Halloween le tre pagine sulla ricorrenza (la lista /bergamo/halloween/, la domanda
// /bergamo/cosa-fare-a-halloween/ e la guida) non si linkavano fra loro, la lista si chiamava «Halloween: feste ed
// eventi a Bergamo: 50 eventi» e la pagina del weekend del 31 ottobre non nominava Halloween. Vale anche per
// Immacolata, Natale e Capodanno.
const GIORNO_CLOU = { halloween: "10-31", natale: "12-25", capodanno: "12-31", immacolata: "12-08" };
function giornoClou(o) { const g = GIORNO_CLOU[o.key]; if (!g || !o.da) return null; return `${g >= o.da.slice(5) ? o.da.slice(0, 4) : o.a.slice(0, 4)}-${g}`; }
const ricorrenze = () => OCCASIONI.filter(o => !o.tema && o.da && o.a);
const finestra = (o) => (Date.parse(o.a) - Date.parse(o.da)) / 86400e3;
// la ricorrenza che cade in uno di questi giorni; a parità la più corta (il weekend del 5 dicembre è l'Immacolata, non Natale)
function ricorrenzaDi(keys, soloBrevi) {
  return ricorrenze().filter(o => (!soloBrevi || finestra(o) <= 4) && keys.some(k => k >= o.da && k <= o.a))
    .sort((a, b) => finestra(a) - finestra(b))[0] || null;
}
const annoRic = (o) => (giornoClou(o) || o.da).slice(0, 4);
const giornoRic = (o) => { const g = giornoClou(o); if (!g) return ""; const [y, m, d] = g.split("-"); return fmtDay(new Date(Date.UTC(+y, +m - 1, +d, 12)), DEFAULT_TZ).toLowerCase(); };
function ricorrenzaBox(o, qui) {
  if (en() || !o) return "";
  const links = [];
  const ix = o.raccolta ? types.find(x => x.sport === o.raccolta) : null;
  const n = ix ? ix.list.filter(p => !p.isPast).length : 0;
  if (ix && n) links.push([indexUrl(ix), `Le ${n} feste ed eventi di ${o.nome}`]);
  if (occasioneUtile(o)) links.push([occasioneUrl(o), `Cosa fare ${o.quando}: tutti gli eventi di quei giorni`]);
  for (const g of GUIDE.filter(g => g.eventi && g.eventi.tipo === o.raccolta).slice(0, 2)) links.push([guideUrl(g), g.titolo]);
  const altri = links.filter(([u]) => u !== qui);
  if (!altri.length) return "";
  return `<div class="box"><h2>${o.emoji} ${esc(cap(o.nome))} ${annoRic(o)} a ${esc(CITY_NAME)}</h2><div class="tags">${altri.map(([u, t]) => `<a href="${esc(rel(u))}">${esc(t)}</a>`).join("")}</div></div>`;
}

// ── le guide: il blog che non si vede (PRODUCT.md "Le guide", UI.md §3.12, 04/10/2026) ───────
// Pagine editoriali da branding/seo/guide/<citta>/*.json: il ritratto di un posto ("gelato contadino"),
// la lista dei migliori ("miglior gelateria bergamo"), l'articolo (le regole dei funghi). Fuori dal
// menu: ci si arriva da Google, dai motori di risposta e dal link nei post Instagram. Solo in italiano.
const GUIDE = INDICE ? [] : await (async () => {
  const dir = path.join(HERE, "guide", CITY);
  let files = [];
  try { files = (await readdir(dir)).filter(f => f.endsWith(".json")).sort(); } catch { return []; }
  const out = [];
  for (const f of files) {
    try { const g = JSON.parse(await readFile(path.join(dir, f), "utf8")); if (g.slug && g.titolo) out.push(g); }
    catch (e) { console.error(`guida ${f} non leggibile: ${e.message}`); }
  }
  return out.sort((a, b) => String(b.data).localeCompare(String(a.data)));
})();
const guideUrl = (g) => `${SITE}/${CITY}/guide/${g.slug}/`;
const guideIndexUrl = () => `${SITE}/${CITY}/guide/`;
const mapsQuery = (q) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
// anyplans è faceless (04/11/2026): le guide le firma anyplans, non una persona
const AUTORE = { "@type": "Organization", name: "anyplans", url: "https://www.instagram.com/anyplans_bergamo/" };
function postoHtml(p, guida) {
  if (!p) return "";
  const dove = [p.indirizzo || "", !p.indirizzo && p.paese ? p.paese : ""].filter(Boolean).join("");
  const v = venueDi.get(slugify(p.nome));
  const righe = [
    p.ancora ? `<span class="chip">🏅 ${esc(p.ancora)}</span>` : "",
    dove ? `<div>📍 <a class="lnk" href="${esc(mapsQuery(p.indirizzo ? p.indirizzo : `${p.nome}, ${p.paese}`))}" rel="noopener">${esc(dove)}</a></div>` : "",
    p.orari ? `<div>🕒 ${esc(p.orari)}</div>` : "",
    p.prezzo ? `<div>💶 ${esc(p.prezzo)}</div>` : "",
    [p.instagram ? `<a class="lnk" href="${esc(p.instagram)}" rel="noopener">Instagram</a>` : "",
     p.sito ? `<a class="lnk" href="${esc(p.sito)}" rel="noopener">Sito</a>` : "",
     v ? `<a class="lnk" href="${esc(venueUrl(v))}">Gli eventi qui su anyplans</a>` : "",
     p.guida && GUIDE.find(x => x.slug === p.guida) && (!guida || guida.slug !== p.guida) ? `<a class="lnk" href="${esc(guideUrl(GUIDE.find(x => x.slug === p.guida)))}">La pagina di ${esc(p.nome)}</a>` : ""].filter(Boolean).join(" · "),
  ].filter(Boolean);
  return righe.length ? `<div class="m posto">${righe.join("")}</div>` : "";
}
function placeLd(p) {
  return { "@type": "Place", name: p.nome,
    address: { "@type": "PostalAddress", ...(p.indirizzo ? { streetAddress: p.indirizzo } : {}), addressLocality: p.paese || CITY_NAME, addressCountry: "IT" },
    ...(p.instagram || p.sito ? { sameAs: [p.instagram, p.sito].filter(Boolean) } : {}) };
}
// un post Instagram del posto, col codice ufficiale di Instagram (blockquote + embed.js): la foto resta
// loro, con il nome dell'account e il link al profilo. È il modo di mostrare la foto vera di un locale
// senza copiarla (regole delle foto in marketing/foto-bergamo/LEGGIMI.md, UI.md §3.12).
// dal 17/12/2026 il post si carica solo se lo chiede chi legge: prima ogni visita alla guida contattava Meta
const igEmbed = (e) => !e ? "" : `<div class="ig-box" data-ig="${esc(e.url)}" style="background:#fff;border:1.5px solid rgba(25,25,25,.12);border-radius:12px;margin:16px 0;padding:18px;max-width:540px"><p style="margin:0 0 12px"><a class="lnk" href="${esc(e.url)}" rel="noopener">${esc(e.testo || `Un post di @${e.account} su Instagram`)}</a></p><button type="button" class="btn" style="border:0;cursor:pointer">Mostra il post qui</button><p style="font-size:13px;margin:10px 0 0;color:var(--grey)">Se lo mostri, Instagram (Meta) riceve dati come il tuo indirizzo IP e può usare cookie.</p></div>`;
const IG_CLICK = `<script>document.querySelectorAll(".ig-box button").forEach(function(b){b.addEventListener("click",function(){var d=b.closest(".ig-box"),q=document.createElement("blockquote");q.className="instagram-media";q.setAttribute("data-instgrm-permalink",d.dataset.ig);q.setAttribute("data-instgrm-version","14");q.style.cssText="background:#fff;border:0;border-radius:12px;margin:16px 0;max-width:540px;min-width:280px;width:100%";d.replaceWith(q);if(window.instgrm)window.instgrm.Embeds.process();else if(!document.getElementById("ig-js")){var s=document.createElement("script");s.id="ig-js";s.async=true;s.src="https://www.instagram.com/embed.js";document.body.appendChild(s)}})})</script>`;
// "eventi": la guida mostra gli eventi veri in programma di un tipo o di una raccolta (le sagre, le
// visite guidate, le castagnate), presi dal database a ogni corsa: il testo resta, la lista non invecchia
// i run club della città giorno per giorno, dal database (gruppi e ritrovi fissi), come nella pagina
// dei run club: la guida li racconta, questa lista resta sempre vera
function runClubGuida() {
  if (!runClubs.length) return "";
  const byDay = WEEKDAYS.map((d, i) => ({ d, rows: schedules.filter(s => s.weekday === i && runClubs.some(g => g.slug === s.community_slug)) })).filter(x => x.rows.length);
  const conGiorno = new Set(schedules.map(s => s.community_slug));
  const senza = runClubs.filter(g => !conGiorno.has(g.slug));
  return `<h2>Tutti i run club, giorno per giorno</h2>
${byDay.map(x => `<div class="rc-day"><h2>${esc(x.d)}</h2><span class="n">${x.rows.length} ${x.rows.length === 1 ? "ritrovo" : "ritrovi"}</span></div>
<div class="rc-grid">${x.rows.map(r => rcCard(runClubs.find(g => g.slug === r.community_slug), r)).join("\n")}</div>`).join("\n")}
${senza.length ? `<div class="rc-day"><h2>Senza giorno fisso</h2><span class="n">${senza.length}</span></div><div class="rc-grid">${senza.map(g => rcCard(g, null)).join("\n")}</div>` : ""}
<p class="m"><a class="lnk" href="${esc(runningUrl())}">La pagina dei run club di ${esc(CITY_NAME)}</a></p>`;
}
function eventiGuida(g) {
  const e = g.eventi; if (!e) return "";
  // un tipo solo ("tipo") o più tipi insieme ("tipi": mostre + spettacoli + cinema per "quando piove")
  const ixs = (e.tipi || [e.tipo]).map(t => types.find(x => x.sport === t)).filter(Boolean);
  const ix = ixs[0] || null;
  const up = [...new Set(ixs.flatMap(x => x.list))].filter(p => !p.isPast).sort(byDate).slice(0, e.max || 8);
  if (!up.length) return "";
  return `<h2>${esc(e.titolo || "In programma")}</h2>${listHtml(up)}${ixs.length ? `<p class="m">${ixs.map(x => `<a class="lnk" href="${esc(indexUrl(x))}">${esc(ixs.length === 1 ? (e.tutti || "Vedi tutti") : tLabel(x.t))} (${x.list.filter(p => !p.isPast).length})</a>`).join(" · ")}</p>` : ""}`;
}
// "cta" nel json della guida ({titolo, testo, link, url}): la fascia blu con il bottone, ripetuta dopo ogni sezione che ha "cta": true (16/12/2026)
const ctaGuida = (c) => `<div class="gd-cta"><h3>${esc(c.titolo || "")}</h3><p>${esc(c.testo)}</p><a class="gd-btn" href="${esc(c.url)}" rel="noopener">${esc(c.link)}</a></div>`;
// Design da rivista delle guide (16/12/2026, Filippo: «questo deve essere la nostra base per far tutto»; prova in
// design/sito-landing/guida-redesign). Vale per tutte le guide; i campi nuovi del json sono facoltativi:
//   breve: [{k, v}]            il riquadro «In breve» sotto l'attacco
//   sezioni[].kicker           la riga piccola sopra il titolo della sezione («Gratis», «A tavola»)
//   sezioni[].foto, foto_alt, didascalia
//   sezioni[].posti: [{nome, dove, prezzo, gratis, cosa}]   una riga per posto, prezzo in pillola
//   sezioni[].fasce: [{titolo, voci: [{nome, dove, prezzo}]}] i riquadri per fascia di prezzo
// Senza quei campi la guida esce con lo stesso stile, solo con i paragrafi.
const GUIDE_CSS = `<style>
.gd{display:flex;flex-direction:column;gap:0;font-family:Georgia,"Iowan Old Style","Times New Roman",serif;font-size:18px;line-height:1.65}
.gd .sans,.gd-breve,.gd-posto .dove,.gd-indice,.gd-cta p,.gd-meta,.gd-fascia li,.gd details p,.gd .m{font-family:var(--round)}
.gd-hero{position:relative;width:100vw;margin:-16px calc(50% - 50vw) 0;height:72vh;min-height:460px;max-height:720px;overflow:hidden;color:#fff}
.gd-hero img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.gd-hero:after{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.05) 30%,rgba(5,10,30,.85))}
.gd-hero .in{position:absolute;left:0;right:0;bottom:0;z-index:2;max-width:720px;margin:0 auto;padding:0 22px 36px}
.gd-hero h1{color:#fff;font-size:clamp(38px,8vw,72px);margin:0}
.gd-top h1{font-size:clamp(36px,7vw,60px);margin:18px 0 0}
.gd-kicker{display:inline-block;font:700 12px/1 var(--round);letter-spacing:.12em;text-transform:uppercase;background:#F2B705;color:#111;padding:7px 10px;border-radius:4px;margin-bottom:14px}
.gd-meta{margin-top:14px;font-size:14.5px;line-height:1.4}
.gd-top .gd-meta{color:var(--mut,#6b6f78)}
.gd-col{max-width:680px;width:100%;margin:0 auto}
.gd .lead{font-family:Georgia,serif;font-size:21px;line-height:1.5;margin:34px 0 26px;color:var(--ink)}
.gd-breve{background:#fff;border:1px solid #e7e2d8;border-radius:16px;padding:20px 20px 6px;margin-bottom:24px}
.gd-breve h3{font:700 12.5px/1 var(--round);letter-spacing:.1em;text-transform:uppercase;color:var(--blue,#1B4FD8);margin:0 0 12px}
.gd-breve li{list-style:none;display:flex;gap:12px;padding:10px 0;border-top:1px solid #e7e2d8;font-size:16px;line-height:1.45}
.gd-breve li:first-child{border-top:0}.gd-breve ul{margin:0;padding:0}
.gd-breve b{min-width:96px;font-family:var(--display);font-weight:800}
.gd-indice{display:flex;gap:8px;overflow-x:auto;padding:2px 0 8px;scrollbar-width:none}
.gd-indice a{flex:none;font:600 14px/1 var(--round);text-decoration:none;color:var(--ink);background:#fff;border:1px solid #e7e2d8;border-radius:999px;padding:10px 14px}
.gd section{margin:44px 0 0;scroll-margin-top:80px}
.gd-num{font:700 12.5px/1 var(--round);letter-spacing:.12em;color:var(--blue,#1B4FD8);text-transform:uppercase}
.gd section h2,.gd-col>h2{font-size:clamp(28px,5vw,38px);margin:8px 0 14px}
.gd-foto{width:100%;height:auto;aspect-ratio:16/10;object-fit:cover;border-radius:14px;margin:4px 0 6px;display:block}
.gd-did{font:13px/1.4 var(--round);color:#6b6f78;margin-bottom:16px}
.gd p{margin:0 0 16px}
.gd-posto{display:grid;grid-template-columns:1fr auto;gap:3px 14px;padding:15px 0;border-top:1px solid #e7e2d8}
.gd-posto:last-of-type{border-bottom:1px solid #e7e2d8}
.gd-posto .nome{font:800 19px/1.25 var(--display);letter-spacing:-.01em}
.gd-posto .dove{grid-column:1;font-size:14px;line-height:1.4;color:#6b6f78}
.gd-posto .cosa{grid-column:1/3;font-size:16.5px;line-height:1.5;margin-top:4px}
.gd-prezzo{grid-row:1/3;grid-column:2;align-self:start;font:800 14.5px/1 var(--round);background:#EEF2FD;color:var(--blue,#1B4FD8);padding:8px 10px;border-radius:8px;white-space:nowrap}
.gd-prezzo.free{background:#E6F6EC;color:#11823b}
.gd-fasce{display:grid;gap:12px;margin-top:6px}
.gd-fascia{background:#fff;border:1px solid #e7e2d8;border-radius:16px;padding:16px 18px}
.gd-fascia h4{font:800 21px/1.1 var(--display);margin:0 0 8px}.gd-fascia h4 span{font:600 13px/1 var(--round);color:#6b6f78;margin-left:6px}
.gd-fascia ul{margin:0;padding:0}
.gd-fascia li{list-style:none;display:flex;justify-content:space-between;gap:12px;padding:9px 0;border-top:1px dashed #e7e2d8;font-size:15.5px;line-height:1.4}
.gd-fascia li:first-child{border-top:0}.gd-fascia li em{font-style:normal;color:#6b6f78;font-size:13.5px;display:block}.gd-fascia li b{white-space:nowrap}
.gd-cta{background:var(--blue,#1B4FD8);color:#fff;border-radius:20px;padding:28px 24px;margin:40px 0 0}
.gd-cta h3{font:800 26px/1.1 var(--display);margin:0 0 10px;color:#fff}.gd-cta p{font-size:17px;line-height:1.5;opacity:.92;margin:0 0 14px}
.gd-btn{display:inline-block;background:#fff;color:var(--blue,#1B4FD8)!important;text-decoration:none;border-radius:999px;padding:12px 20px;font:700 15px/1 var(--round)}
.gd .box{margin-top:40px}
.gd details{border-top:1px solid #e7e2d8;padding:14px 0}
.gd summary{cursor:pointer;font:800 18px/1.3 var(--display);list-style:none;display:flex;justify-content:space-between;gap:16px}
.gd summary::-webkit-details-marker{display:none}.gd summary:after{content:"+";color:var(--blue,#1B4FD8)}.gd details[open] summary:after{content:"–"}
.gd details p{font-size:16px;line-height:1.55;margin:10px 0 0}
.gd .tags{margin-bottom:8px}
.gd-corr{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:14px}
.gd-card{display:flex;flex-direction:column;gap:8px;background:#fff;border:1px solid #e7e2d8;border-radius:16px;overflow:hidden;text-decoration:none;color:var(--ink);padding-bottom:14px}
.gd-card img,.gd-card .gd-ph{width:100%;height:auto;aspect-ratio:16/10;object-fit:cover;display:block}
.gd-card .gd-ph{display:grid;place-items:center;background:#EEF2FD;font-size:40px}
.gd-card b{font:800 17px/1.25 var(--display);padding:0 14px;letter-spacing:-.01em}
.gd-card span:last-child{font:700 14px/1 var(--round);color:var(--blue,#1B4FD8);padding:0 14px}
.gd-link{grid-column:1/3;display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:6px;font:600 14px/1.3 var(--round)}
.gd-link a{color:var(--blue,#1B4FD8);text-decoration:none}
.gd-fascia .gd-link{margin-top:4px;font-size:13px}
</style>`;
const idSez = (h) => slugify(h).slice(0, 40);
// i link di ogni posto (16/12/2026, Filippo: «i link su come prenotare e i link anyplans»):
//   link: la pagina ufficiale per prenotare o comprare il biglietto (link_testo per cambiare la scritta)
//   anyplans: l'id (o l'inizio dell'id) dell'evento nel database → la sua pagina su anyplans; senza, se il
//   posto ha una pagina locale su anyplans (venueDi), si mette quella
const linkPosto = (p) => {
  const ev = p.anyplans ? pages.find(x => String(x.id || "").startsWith(p.anyplans) && !x.isPast) : null;
  const v = !ev ? venueDi.get(slugify(p.nome)) : null;
  const a = [p.link ? `<a href="${esc(p.link)}" rel="noopener" target="_blank">${esc(p.link_testo || (p.gratis ? "Prenota il posto" : "Come prenotare"))} ↗</a>` : "",
             ev ? `<a href="${esc(eventUrl(ev))}">Chi ci va su anyplans</a>` : v ? `<a href="${esc(venueUrl(v))}">Su anyplans</a>` : ""].filter(Boolean);
  return a.length ? `<div class="gd-link">${a.join("")}</div>` : "";
};
const postiHtml = (ps) => (ps || []).map(p => `<div class="gd-posto"><div class="nome">${esc(p.nome)}</div>${p.prezzo || p.gratis ? `<div class="gd-prezzo${p.gratis ? " free" : ""}">${esc(p.prezzo || "Gratis")}</div>` : ""}${p.dove ? `<div class="dove">${esc(p.dove)}</div>` : ""}${p.cosa ? `<div class="cosa">${esc(p.cosa)}</div>` : ""}${linkPosto(p)}</div>`).join("");
const fasceHtml = (fs) => !fs || !fs.length ? "" : `<div class="gd-fasce">${fs.map(f => `<div class="gd-fascia"><h4>${esc(f.titolo)}<span>${(f.voci || []).length} posti</span></h4><ul>${(f.voci || []).map(v => `<li><span>${esc(v.nome)}${v.dove ? `<em>${esc(v.dove)}</em>` : ""}${linkPosto(v)}</span><b>${esc(v.prezzo || "")}</b></li>`).join("")}</ul></div>`).join("")}</div>`;
function guidePage(g) {
  const url = guideUrl(g);
  const image = g.copertina ? `${SITE}${g.copertina}` : OG_DEFAULT;
  const sezioni = g.sezioni || [];
  const posti = [g.posto, ...sezioni.map(x => x.posto)].filter(Boolean);
  const faq = g.faq || [];
  const correlate = (g.correlate || []).map(sl => GUIDE.find(x => x.slug === sl)).filter(Boolean);
  // «Articoli correlati» a schede con la foto, come i blog fatti bene (16/12/2026): prima quelle scelte nel json,
  // poi le guide più recenti, sempre tre
  const corr = [...correlate, ...GUIDE.filter(x => x.slug !== g.slug && !correlate.includes(x))].slice(0, 3);
  const data = new Date(g.data || NOW), agg = new Date(g.aggiornato || g.data || NOW);
  const parole = JSON.stringify(sezioni).split(/\s+/).length + String(g.lead || "").split(/\s+/).length;
  const meta = `${+agg !== +data ? `Aggiornata il ${esc(fmtShort(agg, DEFAULT_TZ))}` : esc(fmtLong(data, DEFAULT_TZ))} · ${Math.max(2, Math.round(parole / 200))} minuti di lettura${g.instagram ? ` · <a class="lnk" href="${esc(g.instagram)}" rel="noopener" style="color:inherit">il post su Instagram</a>` : ""}`;
  const kicker = `<span class="gd-kicker">Guida · ${esc(CITY_NAME)}</span>`;
  const testa = g.copertina
    ? `<header class="gd-hero"><img src="${esc(g.copertina)}" alt="${esc(g.copertina_alt || g.titolo)}" width="1400" height="875" loading="eager" decoding="async"><div class="in">${kicker}<h1>${esc(g.h1 || g.titolo)}</h1><div class="gd-meta">${meta}</div></div></header>`
    : `<header class="gd-col gd-top">${kicker}<h1>${esc(g.h1 || g.titolo)}</h1><div class="gd-meta">${meta}</div></header>`;
  const conId = sezioni.filter(x => x.h2);
  const body = `
<div class="gd">
${testa}
<div class="gd-col">
${crumbs([["anyplans", "/"], [CITY_NAME, rel(hubUrl())], ["Guide", rel(guideIndexUrl())], [g.titolo, null]])}
<p class="lead">${esc(g.lead || g.descrizione)}</p>
${(g.breve || []).length ? `<div class="gd-breve"><h3>In breve</h3><ul>${g.breve.map(b => `<li><b>${esc(b.k)}</b><span>${esc(b.v)}</span></li>`).join("")}</ul></div>` : ""}
${conId.length >= 3 ? `<nav class="gd-indice">${conId.map(x => `<a href="#${idSez(x.h2)}">${esc(x.corto || x.h2)}</a>`).join("")}${faq.length ? `<a href="#domande">Domande</a>` : ""}</nav>` : ""}
${g.eventi ? ricorrenzaBox(ricorrenze().find(o => o.raccolta === g.eventi.tipo), url) : ""}
${g.copertina_credito ? `<div class="gd-did">${esc(g.copertina_credito)}</div>` : ""}
${g.posto ? postoHtml(g.posto, g) : ""}
${igEmbed(g.embed)}
${sezioni.map((x, i) => `<section id="${idSez(x.h2 || "s" + i)}"><div class="gd-num">${String(i + 1).padStart(2, "0")}${x.kicker ? ` · ${esc(x.kicker)}` : ""}</div><h2>${esc(x.h2)}</h2>${x.foto ? `<img class="gd-foto" src="${esc(x.foto)}" alt="${esc(x.foto_alt || x.h2)}" width="1400" height="875" loading="lazy" decoding="async">${x.didascalia ? `<div class="gd-did">${esc(x.didascalia)}</div>` : ""}` : ""}${postoHtml(x.posto, g)}${(x.testo || []).map(t => `<p>${esc(t)}</p>`).join("")}${postiHtml(x.posti)}${fasceHtml(x.fasce)}${igEmbed(x.embed)}</section>${x.cta && g.cta ? ctaGuida(g.cta) : ""}`).join("\n")}
${g.runclub ? runClubGuida() : ""}
${eventiGuida(g)}
${faq.length ? `<section id="domande"><div class="gd-num">Domande</div><h2>Le cose che ci chiedono</h2>${faq.map((f, i) => `<details${i === 0 ? " open" : ""}><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join("")}</section>` : ""}
${corr.length ? `<section><div class="gd-num">Da leggere</div><h2>Articoli correlati</h2><div class="gd-corr">${corr.map(c => `<a class="gd-card" href="${esc(guideUrl(c))}">${c.copertina ? `<img src="${esc(c.copertina)}" alt="" width="600" height="375" loading="lazy" decoding="async">` : `<span class="gd-ph">${c.tipo === "lista" ? "🏅" : "📖"}</span>`}<b>${esc(c.h1 || c.titolo.split(":")[0])}</b><span>Leggi →</span></a>`).join("")}</div></section>` : ""}
<div class="box"><h2>Cosa c'è oggi a ${esc(CITY_NAME)}</h2><p>${esc(`Su anyplans ci sono ${upcomingPages.length} eventi in programma a ${CITY_NAME} e provincia, con ora, luogo e chi ci va.`)}</p><div class="cta"><a class="btn" href="${rel(hubUrl())}">Cosa fare a ${esc(CITY_NAME)}</a><a class="btn ghost" href="${MAP_URL}">Vedi la mappa</a></div></div>
${g.nota ? `<p class="m" style="margin-top:28px">${esc(g.nota)}</p>` : ""}
</div>
</div>
`;
  const article = { "@context": "https://schema.org", "@type": "Article", headline: g.titolo, description: g.descrizione, image: [image],
    datePublished: data.toISOString().slice(0, 10), dateModified: agg.toISOString().slice(0, 10), author: AUTORE,
    publisher: { "@type": "Organization", name: "anyplans", url: SITE }, mainEntityOfPage: url, inLanguage: "it-IT",
    ...(posti.length === 1 ? { about: placeLd(posti[0]) } : {}) };
  const lista = g.tipo === "lista" && posti.length ? jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: g.titolo, url,
    itemListElement: posti.map((p, i) => ({ "@type": "ListItem", position: i + 1, item: placeLd(p) })) }) : "";
  const conEmbed = g.embed || sezioni.some(x => x.embed);
  return { html: layout({ title: cut(g.titolo, 60) + " | anyplans", description: cut(g.descrizione, 160), url, image, ogType: "article", modified: agg,
    head: GUIDE_CSS,
    jsonLd: [jsonld(article), lista, faq.length ? faqLd(faq) : ""].filter(Boolean).join("\n"),
    body: body + (conEmbed ? IG_CLICK : ""), alt: null, google: !!g.google }), lastmod: agg };
}
function guideIndex() {
  const url = guideIndexUrl();
  const title = `Le guide di ${CITY_NAME}: posti, prezzi e regole | anyplans`;
  const descr = cut(`${GUIDE.length} guide su ${CITY_NAME}: ${joinIt(GUIDE.slice(0, 4).map(g => g.titolo.split(":")[0]))}. Fatti verificati, fonti in fondo, e i link agli eventi nei posti.`, 160);
  const body = `
${crumbs([["anyplans", "/"], [CITY_NAME, rel(hubUrl())], ["Guide", null]])}
<h1>Le guide di ${esc(CITY_NAME)}</h1>
<p class="lead">I posti di ${esc(CITY_NAME)} raccontati con i fatti: premi delle guide nazionali, prezzi visti, indirizzi, regole. Niente classifiche inventate, le fonti sono in fondo a ogni pagina.</p>
<div class="list">${GUIDE.map(g => `<a class="card" href="${esc(guideUrl(g))}"><span class="em">${g.tipo === "lista" ? "🏅" : g.tipo === "articolo" ? "📖" : "📍"}</span><span><span class="t">${esc(g.titolo)}</span><br><span class="m">${esc(cut(g.descrizione, 110))}</span></span></a>`).join("\n")}</div>
<div class="cta"><a class="btn" href="${rel(hubUrl())}">Cosa fare a ${esc(CITY_NAME)}</a></div>
`;
  const ld = jsonld({ "@context": "https://schema.org", "@type": "CollectionPage", name: title, url,
    hasPart: GUIDE.map(g => ({ "@type": "Article", headline: g.titolo, url: guideUrl(g) })) });
  return { html: layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld, body, alt: null }), lastmod: NOW };
}

// i gemelli "oggi" degli indici di tipo: solo dove oggi c'è abbastanza (MIN_WHEN)
const MIN_WHEN = 3;   // spostata qui sopra: serve anche ai gemelli "oggi" degli indici
const OGGI_KEY = dateKey(NOW, DEFAULT_TZ);
const typesOggi = types.map(ix => ({ ...ix, oggi: true, list: ix.list.filter(p => !p.isPast && (p.up || p.dates.filter(d => d.start >= NOW)).some(d => dateKey(d.start, d.tz) === OGGI_KEY)) }))
  .filter(ix => ix.list.length >= MIN_WHEN);
const oggiDi = new Map(typesOggi.map(ix => [ix.sport, ix]));
const indexSlugs = new Set();
for (const ix of [...types, ...typesOggi]) {
  if (RESERVED.has(ix.slug)) { console.error(`indice "${ix.slug}" collide con un nome riservato: mi fermo`); process.exit(1); }
  const sl = ix.oggi ? ix.slug + "-oggi" : ix.slug;
  if (indexSlugs.has(sl)) { console.error(`tipo "${sl}" duplicato: mi fermo`); process.exit(1); }
  indexSlugs.add(sl);
}
// un paese che finirebbe sullo stesso indirizzo di un tipo (o di un altro paese) si toglie e basta:
// i tipi sono gli stessi in tutte le città, i paesi no, e una corsa non deve fermarsi per questo.
const townsScartati = [];
towns = towns.filter(ix => {
  if (RESERVED.has(ix.slug) || indexSlugs.has(ix.slug)) { townsScartati.push(ix.slug); return false; }
  indexSlugs.add(ix.slug);
  return true;
});
if (townsScartati.length) console.error(`paesi saltati, l'indirizzo era già preso: ${townsScartati.join(", ")}`);
// events colliding with a reserved name or an index get the date suffix
// gli slug delle pagine "quando" sono riservati prima che gli eventi scelgano il loro (in entrambe le lingue:
// lo slug dell'evento è lo stesso per /bergamo/ e /en/bergamo/). I mesi si riservano per un anno avanti.
for (const code of ["it", "en"]) inLocale(code, () => {
  for (const k of Object.keys(L.when)) indexSlugs.add(L.when[k]);
  for (const ix of typesOggi) indexSlugs.add(tSlug(ix.t) + (en() ? "-today" : "-oggi"));
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() + i, 15));
    const t = DTF(L.intl, { timeZone: DEFAULT_TZ, month: "long", year: "numeric" }).format(d);
    indexSlugs.add(L.monthSlug(en() ? cap(t) : t.toLowerCase()));
  }
});
const taken = new Set([...RESERVED, ...indexSlugs]);
// la data si attacca una volta sola: chi l'ha gia' presa sopra (stesso titolo, giorni diversi) qui
// prenderebbe la seconda, e veniva fuori /padel-manca-1-giocatore-2026-09-15-2026-09-15-2/
const hasDate = (s) => /-\d{4}-\d{2}-\d{2}$/.test(s);
for (const p of pages) {
  if (taken.has(p.slug) && !hasDate(p.slug)) p.slug += "-" + dateKey(p.anchor, p.tz);
  if (taken.has(p.slug)) {
    const stem = p.slug;
    for (let n = 2; taken.has(p.slug); n++) p.slug = `${stem}-${n}`;
  }
  taken.add(p.slug);
}
// Le partite aperte di Playtomic si chiamano tutte uguale: a Milano ci sono dodici pagine "Padel: mancano
// 2 giocatori (competitiva)". Sono partite vere e diverse — cambia il circolo — ma con lo stesso titolo si
// prendono anche lo stesso <title>, e in un risultato di ricerca diventano dodici righe identiche che si
// fanno concorrenza fra loro. Chi ha un titolo che si ripete si porta il posto nel titolo della pagina.
const titoliRipetuti = new Set();
{
  const visti = new Map();
  for (const p of pages) {
    const k = norm(p.title);
    visti.set(k, (visti.get(k) || 0) + 1);
    if (visti.get(k) > 1) titoliRipetuti.add(k);
  }
}
// 16/09/2026: il conteggio qui sopra guardava il titolo INTERO, ma nel <title> ci finiva la parte
// prima della virgola ("Visita guidata, Museo della Valle" → "Visita guidata"): titoli diversi
// collassavano nello stesso e il controllo non scattava mai. Su Bergamo erano 41 pagine con lo
// stesso <title> di un'altra, e Google ne sceglie una sola. Ora il titolo si costruisce in un
// posto solo (titoloEvento) e il conteggio si fa su quello che esce davvero, per lingua.
// Il posto nel titolo serve anche a rispondere alle ricerche che già ci portano gente:
// "festa oratorio alzano sopra", "festa conca fiorita bergamo" (Search Console, 16/09/2026).
// "🍥 MITO SUSHI RESTAURANT - CURNO 🍥" → "Mito Sushi Restaurant - Curno": via le emoji, e un titolo tutto
// maiuscolo torna con le iniziali (241 pagine su Bergamo, 29/09/2026). Vale solo per <title> e descrizione.
function titoloPulito(t) {
  let n = String(t || "").replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{2B50}\u{2B06}\u{2194}-\u{21AA}]/gu, "").replace(/\s{2,}/g, " ").trim();
  // parola per parola: "ANNULLATA Camminata" → "Annullata Camminata", "ALESSANDRA SELMI" → "Alessandra Selmi";
  // le sigle corte restano (TNT, CUS, MRC, DJ)
  n = n.replace(/\p{Lu}[\p{Lu}'’]{3,}/gu, w => w[0] + w.slice(1).toLowerCase());
  // e le paroline in mezzo ("Gruppo Ottoni DEL Conservatorio") tornano minuscole
  n = n.replace(/(?<=\S\s)\b(DEL|DELLA|DELLE|DEGLI|DEI|DELLO|DI|DA|DAL|DALLA|LA|IL|LE|LO|GLI|ED|AL|ALLA|ALLE|IN|CON|PER|SU|SUL|TRA|FRA|UN|UNA|THE|OF|AND)\b/g, w => w.toLowerCase());
  // in testa: "LA Reginetta" → "La Reginetta" (ma "DJ set" resta DJ: dopo non c'è una parola con l'iniziale)
  n = n.replace(/^(LA|IL|LE|LO|GLI|UN|UNA|THE)(?=\s\p{Lu}\p{Ll})/u, w => w[0] + w.slice(1).toLowerCase());
  // i tavoli di Tablo si chiamano "Mito Sushi Restaurant - Curno da Mito Sushi Restaurant": il locale
  // due volte. Resta la prima, col paese.
  n = n.replace(/^(.{5,60}?)(\s*[-–]\s*[^-–]{2,30})?\s+da\s+\1\b.*$/i, "$1$2").trim();
  return n || String(t || "");
}
function titoloEvento(p, conData) {
  // nel <title> il nome dell'evento arriva pulito: senza emoji e senza TUTTO MAIUSCOLO. Nella pagina
  // resta come l'ha scritto chi organizza; qui è il nostro campo, e Google lo mostra in blu.
  const p_title = titoloPulito(p.title);
  const where = placeShort(p);
  const tz = p.tz;
  const first = p.up[0] || p.dates[p.dates.length - 1];
  const intero = `${p_title} ${en() ? "in" : "a"} ${where}, ${fmtShort(first.start, tz)}`;
  if (intero.length <= 49 && !conData) return intero;
  // "Festa X, Oratorio Y – Paese" → "Festa X" quando quella parte sta in piedi da sola
  const head = p_title.split(/ – |, /)[0];
  const base = head.length >= 12 && head.length <= 49 ? head : p_title;
  // il posto da mettere nel titolo è il paese; se manca, il nome del ritrovo — ma non un indirizzo
  // ("Via G. Frua", "Piazza Dante"): la via non distingue niente e ruba spazio al titolo.
  // solo chi comincia come una via è un indirizzo: "27 Padel" e "MERATE A 4" sono nomi di circoli.
  const rit = String(where || "").split(/\s*[,–]\s*/)[0].trim();
  const indirizzo = /^(via|viale|v\.le|piazza|p\.zza|piazzale|p\.le|corso|c\.so|largo|vicolo|strada|contrada|localit|lungo)\b/i.test(rit);
  const luogo = p.town || (rit && !indirizzo ? rit : "");
  const nuovo = (l) => l && !norm(base).includes(norm(l)) && !norm(l).includes(norm(base)) ? l : null;
  const giaDetto = luogo && !nuovo(luogo);      // "Mercato di Ponte Nossa": il posto è già nel titolo
  // il ripiego è il comune vero (localityOf lo ricava dall'indirizzo quando il campo manca), non il
  // capoluogo: un mercato a Rovetta non si intitola "– Bergamo", e se il paese è già nel titolo
  // ("Mercato di Rovetta") non si aggiunge niente.
  const v = nuovo(luogo), c = nuovo(localityOf(p));
  // in ordine: il posto se ci sta senza tagliare, poi la città (è quella che la gente cerca,
  // "candlelight milano"). Quando non ci sta nei 60 caratteri il comune si aggiunge lo stesso, in coda
  // a un titolo intero: la coda la taglia Google nel risultato, ma nell'html il titolo resta diverso
  // da quello delle altre città, ed è quello che conta per non farsi scartare come doppione. Gli eventi che
  // girano per l'Italia (Candlelight, WeRoad, le passeggiate fotografiche) avevano lo stesso titolo
  // in dodici città: senza la città Google ne sceglie una e ignora le altre (16/09/2026).
  const t = giaDetto ? cut(base, 57)
    : v && base.length + 3 + v.length <= 60 ? `${base} – ${v}`
    : c && base.length + 3 + c.length <= 60 ? `${base} – ${c}`
    : c ? `${cut(base, 75)} – ${c}`
    : cut(base, 57);
  if (!conData) return t;
  // ultima spiaggia per due pagine che finirebbero uguali: il posto anche stretto, poi la data
  const stretto = v && !t.includes(v) ? `${cut(base, Math.max(24, 57 - v.length))} – ${v}` : t;
  return `${stretto}, ${fmtShort(first.start, tz)}`;
}
// quante pagine finirebbero con lo stesso <title>: si conta per lingua, il titolo cambia ("a" / "in")
const finaliPerLingua = new Map();
function titoloRipetuto(t) {
  let m = finaliPerLingua.get(L.code);
  if (!m) {
    m = new Map();
    for (const q of pages) { const k = norm(titoloEvento(q, false)); m.set(k, (m.get(k) || 0) + 1); }
    finaliPerLingua.set(L.code, m);
  }
  return (m.get(norm(t)) || 0) > 1;
}

// every public url depends on the active locale: /bergamo/gruppi/x/ vs /en/bergamo/groups/x/
const base = () => `${SITE}${L.prefix}/${CITY}`;
// L'app web (mappa, iscrizioni, login) sta solo sotto /bergamo/: e' una sola app, non una per citta.
// Dalle pagine delle altre citta si arriva alla stessa mappa gia centrata li: ?luogo=Milano&lat=&lng=&km=
const APP = `/${HOME_CITY}`;
// 17/09/2026: da ogni pagina di una citta si entra dalla home, gia' su quella citta: "dove"
// compilato, mappa e lista li'. Prima si finiva su /bergamo/eventi.html?luogo=..., che e' un'altra
// pagina e un altro design.
const MAP_URL = `/?citta=${CITY}`;
const eventUrl = (p) => (en() && !EN_EVENTI) ? `${SITE}/${CITY}/${p.slug}/` : `${base()}/${p.slug}/`;
const groupUrl = (g) => `${base()}/${L.groups}/${g.slug}/`;
// A Bergamo /bergamo/ e' la home dell'app web, quindi l'hub sta in /bergamo/cosa-fare/; nelle altre
// citta l'indirizzo e' libero e l'hub sta li', che e' anche l'indirizzo che la gente prova a mano.
const cittaUrl = () => `${SITE}${L.prefix}/${L.citta}/`;   // l'elenco delle città del sito
// 17/09/2026: in italiano /milano/ apre la home (mappa + ricerca, gia' su Milano) come /bergamo/,
// quindi l'elenco di link vive sotto /milano/cosa-fare/. In inglese resta dov'era.
const hubUrl = () => (!en() || CITY === HOME_CITY) ? `${base()}/${L.hub}/` : `${base()}/`;
const groupsUrl = () => `${base()}/${L.groups}/`;
const venuesUrl = () => `${base()}/${L.locali}/`;
const venueUrl = (v) => `${base()}/${L.locali}/${v.slug}/`;
const runningUrl = () => `${base()}/${L.running}/`;
const dayUrl = (i) => `${runningUrl()}${L.daySlug[i]}/`;
// "cosa fare a Bergamo oggi / domani / nel weekend" e "eventi a Bergamo a ottobre": le ricerche più frequenti
const whenUrl = (k) => `${base()}/${L.when[k]}/`;
const monthUrl = (m) => `${base()}/${L.monthSlug(monthLabel(m))}/`;
// "sagre oggi a bergamo e provincia" +300% in una settimana (Google Trends, 29/09/2026): la gente
// cerca la categoria E il giorno insieme. Ogni indice di tipo con abbastanza eventi oggi ha un gemello
// /<citta>/<tipo>-oggi/ (in inglese -today) con solo quelli di oggi.
const ixSlug = (ix) => (ix.kind === "tipo" ? tSlug(ix.t) : ix.slug) + (ix.oggi ? (en() ? "-today" : "-oggi") : "");
const indexUrl = (ix) => `${base()}/${ixSlug(ix)}/`;
const rel = (u) => u.slice(SITE.length);
const groupBySlug = new Map(groups.map(g => [g.slug, g]));
const byDate = (a, b) => a.anchor - b.anchor;
const upcomingPages = pages.filter(p => !p.isPast).sort(byDate);

// ── quando: oggi, domani, weekend, e i prossimi mesi ──────────────────────────
// Una pagina per ognuno, solo con almeno MIN_WHEN eventi (niente pagine vuote su Google).
const MONTHS_AHEAD = 3;
const dowEn = (d) => DTF("en-US", { timeZone: DEFAULT_TZ, weekday: "short" }).format(d);
const dayAfter = (n) => new Date(NOW.getTime() + n * 86400e3);
const datesOf = (p) => p.up || p.dates.filter(d => d.start >= NOW);
const onDay = (p, key) => datesOf(p).some(d => dateKey(d.start, d.tz) === key);
const TODAY_KEY = dateKey(NOW, DEFAULT_TZ);
const TOMORROW_KEY = dateKey(dayAfter(1), DEFAULT_TZ);
// il weekend "prossimo": sabato e domenica che stanno entro 7 giorni (se oggi è sabato, questo weekend)
const weekendKeys = [...Array(8).keys()].map(dayAfter).filter(d => ["Sat", "Sun"].includes(dowEn(d))).slice(0, 2).map(d => dateKey(d, DEFAULT_TZ));
const WHEN = {
  oggi: { keys: [TODAY_KEY], list: upcomingPages.filter(p => onDay(p, TODAY_KEY)) },
  // "cosa fare stasera a bergamo" +70% in una settimana (Google Trends, 29/09/2026): la sera è una
  // domanda a sé, non un pezzo di "oggi". Stasera = oggi, dalle 18 in avanti (ora locale dell'evento).
  stasera: { keys: [TODAY_KEY], list: upcomingPages.filter(p => datesOf(p).some(d => dateKey(d.start, d.tz) === TODAY_KEY && +fmtTime(d.start, d.tz).slice(0, 2) >= 18)) },
  domani: { keys: [TOMORROW_KEY], list: upcomingPages.filter(p => onDay(p, TOMORROW_KEY)) },
  weekend: { keys: weekendKeys, list: upcomingPages.filter(p => weekendKeys.some(k => onDay(p, k))) },
};
const monthKey = (d) => DTF("en-CA", { timeZone: DEFAULT_TZ, year: "numeric", month: "2-digit" }).format(d).slice(0, 7);
const monthLabel = (m) => { const [y, mm] = m.split("-"); const t = DTF(L.intl, { timeZone: DEFAULT_TZ, month: "long", year: "numeric" }).format(new Date(Date.UTC(+y, +mm - 1, 15))); return en() ? cap(t) : t.toLowerCase(); };
const monthsWanted = [...Array(MONTHS_AHEAD).keys()].map(i => monthKey(new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() + i, 15))));
const monthIdx = new Map(monthsWanted.map(m => [m, upcomingPages.filter(p => datesOf(p).some(d => monthKey(d.start) === m))]));
const months = monthsWanted.filter(m => (monthIdx.get(m) || []).length >= MIN_WHEN);

// ── shared layout ─────────────────────────────────────────────────────────────
const CSS = `
@font-face{font-family:"Bricolage Grotesque";src:url("/bricolage-grotesque-latin-800-normal.woff2") format("woff2");font-weight:800;font-style:normal;font-display:swap}
:root{--blue:#1B4FD8;--blue-lo:#1440AF;--tint:#E9EEFB;--ink:#191919;--grey:#66666B;--bg:#FBF9F5;--round:ui-rounded,"SF Pro Rounded",system-ui,-apple-system,"Segoe UI",sans-serif;--display:"Bricolage Grotesque",var(--round)}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:var(--round);color:var(--ink);background:var(--bg);line-height:1.5;-webkit-font-smoothing:antialiased}
a{color:inherit;text-decoration:none}
h1,h2,.brand{font-family:var(--display);font-weight:800;letter-spacing:-.045em;line-height:1.05}
h1{font-size:36px;overflow-wrap:anywhere}h2{font-size:20px}
header{padding:0 22px}
.nav{display:flex;align-items:center;justify-content:space-between;height:64px;max-width:860px;margin:0 auto}
.brand{display:flex;align-items:center;gap:9px;font-size:20px}.brand img{width:28px;height:28px}.q{font-size:.92em}
.btn{display:inline-block;background:var(--blue);color:#fff;font-weight:700;padding:12px 24px;border-radius:999px;font-size:15.5px;text-align:center}
.btn:hover{background:var(--blue-lo)}
.btn.ghost{background:transparent;color:var(--blue);box-shadow:inset 0 0 0 2px var(--blue)}.btn.ghost:hover{background:var(--tint)}
.btn.sm{padding:9px 16px;font-size:13.5px}
.lnk{font-weight:700;color:var(--blue)}
main{max-width:860px;margin:0 auto;padding:16px 22px 70px;display:flex;flex-direction:column;gap:18px}
.crumbs{font-size:13px;color:var(--grey);display:flex;gap:6px;flex-wrap:wrap}.crumbs a:hover{color:var(--ink)}
.cover{width:100%;height:230px;background:var(--tint);border-radius:22px;display:flex;align-items:center;justify-content:center;font-size:96px;overflow:hidden}
.cover img{width:100%;height:100%;object-fit:cover;display:block}
.chips{display:flex;gap:8px;flex-wrap:wrap}
.chip{background:var(--tint);color:var(--blue);font-weight:700;font-size:13px;padding:6px 12px;border-radius:999px}
.chip.solo{font-weight:600;font-size:12px;padding:0 8px;line-height:22px;white-space:nowrap}.chip.solo.pick{background:var(--blue);color:#fff}
.solowhy{display:flex;align-items:flex-start;gap:8px;font-size:13.5px;color:var(--ink);line-height:1.35}
.nearby{display:flex;flex-direction:column;gap:8px}.nearby h2{font-family:var(--display);font-weight:800;font-size:20px;letter-spacing:-.045em;line-height:1}
.nearby ul{list-style:none;background:#fff;border:1.5px solid rgba(25,25,25,.12);border-radius:16px;overflow:hidden}
.nearby li+li{border-top:1px solid rgba(25,25,25,.08)}.nearby li a{display:grid;grid-template-columns:44px minmax(0,1fr) 16px;gap:12px;align-items:center;padding:10px 12px;min-height:64px;color:inherit;text-decoration:none}
.nearby .em{width:44px;height:44px;border-radius:12px;background:var(--tint);display:grid;place-items:center;font-size:22px}
.nearby .c{display:flex;flex-direction:column;gap:2px;min-width:0}.nearby .t{font-weight:700;font-size:15px;line-height:1.25;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.nearby .m{font-size:13px;color:var(--grey)}.nearby .m .soon{color:#9E4707}.nearby .m .now{color:#137333}
.nearby .m3{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;margin-top:2px}.nearby .g{font-size:13px;font-weight:700;color:#137333}
.nearby .ar{color:var(--grey);font-size:16px}.nearby .lnk{display:inline-block;padding:12px 0;font-weight:700}
@media (max-width:599px){.nearby li:nth-child(n+4){display:none}}
.chip.w{background:#fff;border:1.5px solid rgba(25,25,25,.12);color:var(--ink)}
.chip.past{background:#fff;border:1.5px solid rgba(25,25,25,.12);color:var(--grey)}
.box{background:#fff;border:1.5px solid rgba(25,25,25,.12);border-radius:18px;padding:20px 22px;display:flex;flex-direction:column;gap:12px}
.box.in{background:var(--tint);border:2px solid var(--blue)}
.box .m{font-size:14px;color:var(--grey)}
.when{display:flex;align-items:center;gap:14px}
.datebox{width:48px;border:1.5px solid rgba(25,25,25,.12);border-radius:10px;overflow:hidden;text-align:center;background:#fff;flex-shrink:0}
.datebox .mo{background:var(--blue);color:#fff;font-size:10px;font-weight:700;padding:2px 0}
.datebox .d{font-weight:800;font-size:18px;padding:3px 0}
.when.old .datebox .mo{background:var(--grey)}
.when .t{font-weight:700;font-size:15px}.when .t b{color:var(--blue)}.when .s{font-size:13.5px;color:var(--grey)}
.desc{font-size:15px;line-height:1.6;white-space:pre-line;overflow-wrap:anywhere}
.row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.avatar{width:40px;height:40px;border-radius:999px;background:var(--blue);color:#fff;font-weight:800;font-size:16px;display:flex;align-items:center;justify-content:center;flex-shrink:0;overflow:hidden}
.avatar img{width:100%;height:100%;object-fit:cover;display:block}
.n{font-weight:700;font-size:14.5px}.s{font-size:12.5px;color:var(--grey)}
.list{display:flex;flex-direction:column;gap:10px}
.card{display:flex;align-items:center;gap:12px;background:#fff;border:1.5px solid rgba(25,25,25,.12);border-radius:16px;padding:12px 14px}
.rc-days{position:sticky;top:0;z-index:5;display:flex;gap:8px;overflow-x:auto;scrollbar-width:none;background:var(--bg);padding:10px 0;margin:-4px 0 4px;border-bottom:1px solid rgba(25,25,25,.08)}
.rc-days::-webkit-scrollbar{display:none}
.rc-days a{flex-shrink:0;height:40px;padding:0 14px;border-radius:999px;background:#fff;border:1.5px solid rgba(25,25,25,.14);font-weight:600;font-size:13.5px;color:var(--ink);display:inline-flex;align-items:center;white-space:nowrap;text-decoration:none}
.rc-days a:hover{border-color:var(--blue);color:var(--blue)}
.rc-day{display:flex;align-items:baseline;gap:10px;margin-top:18px;scroll-margin-top:64px}
.rc-day h2{margin:0}
.rc-day .n{font-size:13.5px;font-weight:600;color:var(--grey)}
.rc-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:10px}
.rc{display:grid;grid-template-columns:56px minmax(0,1fr) auto;grid-template-areas:"logo body go" "logo foot go";gap:6px 14px;align-items:center;background:#fff;border:1.5px solid rgba(25,25,25,.10);border-radius:16px;padding:14px 16px;min-width:0}
.rc .logo{grid-area:logo;width:56px;height:56px;border-radius:14px;background:var(--tint) center/cover no-repeat;display:flex;align-items:center;justify-content:center;overflow:hidden;flex-shrink:0}
.rc .logo img{width:100%;height:100%;object-fit:cover}
.rc .body{grid-area:body;min-width:0;display:flex;flex-direction:column;gap:3px}
.rc .name{font-weight:700;font-size:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rc .when{display:block;font-size:13.5px;font-weight:600}
.rc .when b{color:var(--blue)}
.rc .when.unknown{color:var(--grey);font-weight:500}
.rc .foot{grid-area:foot;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.rc .go{grid-area:go;height:40px;min-width:132px;padding:0 16px;border-radius:999px;border:1.5px solid var(--blue);background:#fff;color:var(--blue);font-weight:700;font-size:14px;display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;text-decoration:none}
.ini{font-weight:800;letter-spacing:-.045em;line-height:1;color:var(--blue);font-size:28px}
.cost{display:inline-flex;align-items:center;height:26px;padding:0 10px;border-radius:999px;font-size:12.5px;font-weight:700;background:var(--tint);color:var(--blue);white-space:nowrap}
.ig{display:inline-flex;align-items:center;gap:5px;font-size:13px;font-weight:700;color:var(--blue);text-decoration:none}
.ig svg{width:15px;height:15px}
.ig.wa{color:#137333}
.btn.ico{display:inline-flex;align-items:center;gap:7px}
.btn.ico svg{width:16px;height:16px}
.btn.ico.wa{color:#137333;border-color:#137333}
.meet{display:flex;align-items:flex-start;gap:8px;font-size:15px;font-weight:600;margin:6px 0}
.meet .n{color:var(--grey);font-weight:500}
@media (max-width:700px){.rc-grid{grid-template-columns:1fr}.rc{grid-template-columns:56px minmax(0,1fr);grid-template-areas:"logo body" "foot foot" "go go"}.rc .go{justify-self:start}}
.card:hover{border-color:var(--blue)}
.card .em{font-size:28px;width:36px;text-align:center;flex-shrink:0}
.card>span:last-child{min-width:0}.row>div{min-width:0}
.card .t{font-weight:700;font-size:14.5px;overflow-wrap:anywhere}.card .m{font-size:12.5px;color:var(--grey)}
.card.old{opacity:.7}
.tags{display:flex;gap:8px;flex-wrap:wrap}
.tags a{background:#fff;border:1.5px solid rgba(25,25,25,.12);border-radius:999px;padding:7px 14px;font-weight:700;font-size:13.5px}
.tags a:hover{border-color:var(--blue);color:var(--blue)}
.tags.citta a{display:inline-flex;align-items:center;gap:8px}
.tags.citta .n{background:var(--sand,#F1ECE3);border-radius:999px;padding:1px 8px;font-size:12px;color:#555}
.lead{font-size:16px;color:var(--grey);line-height:1.55}
.box h3{font-size:15.5px;font-weight:700;margin-top:6px}.box p{font-size:15px;line-height:1.6}
.upd{font-size:12.5px;color:var(--grey)}
.cta{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.cover #map{display:block;width:100%;height:100%;cursor:pointer}
.hero-when{align-items:flex-start}.hero-when .place{color:var(--blue);font-weight:700;display:block;margin-top:2px}.hero-when .t b.rel{color:#9E4707;margin-left:6px}.hero-when .t b.rel.now{color:#137333}
#domande details{border-top:1px solid rgba(25,25,25,.08);padding:10px 0}#domande details:first-of-type{border-top:0}#domande summary{cursor:pointer;font-weight:700;font-size:15px;list-style:none;display:flex;justify-content:space-between;gap:10px}#domande summary::-webkit-details-marker{display:none}#domande summary::after{content:"+";color:var(--blue);font-weight:800}#domande details[open] summary::after{content:"–"}#domande details p{margin:8px 0 0;color:var(--grey);font-size:14.5px}
footer{border-top:1px solid rgba(0,0,0,.06);padding:32px 22px 44px;color:var(--grey);font-size:13.5px}
footer .wrap{max-width:860px;margin:0 auto;display:flex;flex-wrap:wrap;gap:8px 22px;align-items:center}
footer a:hover{color:var(--ink)}
@media (max-width:600px){h1{font-size:28px}.cover{height:180px;font-size:72px}
.nav{height:auto;flex-wrap:wrap;gap:8px 12px;padding:10px 0}.nav>.row{width:100%;justify-content:space-between}}
`.trim();

let lastCrumbs = null; // set by crumbs() while the body is built, read by layout() right after (pages are built one at a time)
// la città come entità (non come parola): dice a Google e ai motori di risposta DI DOVE parla la pagina,
// con coordinate e provincia. Le pagine che non parlano di una città sola passano about: ITALIA.
const CITY_LD = { "@type": "City", name: CITY_NAME,
  address: { "@type": "PostalAddress", addressLocality: CITY_NAME, addressRegion: PROV, addressCountry: "IT" },
  geo: { "@type": "GeoCoordinates", latitude: C.lat, longitude: C.lng } };
const ITALIA = { "@type": "Country", name: "Italia" };
// Azzeramento Google (16/12/2026, deciso da Filippo dopo 7 settimane senza ripresa dal crollo del 26/10):
// tutte le pagine generate dicono noindex SOLO a Google (meta googlebot). Restano online e indicizzabili
// per Bing/ChatGPT e per le persone; la home statica resta indicizzata. Per annullare: togliere GOOGLE_NOINDEX.
// Una guida approvata da Filippo torna su Google con "google": true nel suo json (16/12/2026: si riapre una pagina alla volta).
const GOOGLE_NOINDEX = '<meta name="googlebot" content="noindex, follow">';
function layout({ title, description, url, image, jsonLd, body, ogType = "website", modified = NOW, head = "", alt = null, about = CITY_LD, vecchio = false, google = false }) {
  // alt: the same page in the other language (hreflang); Italian is the default for everyone else
  const itUrl = en() ? alt : url, enUrl = en() ? url : alt;
  const crumbLd = lastCrumbs ? jsonld({ "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: lastCrumbs.map(([l, h], i) =>
    ({ "@type": "ListItem", position: i + 1, name: l, ...(h ? { item: h.startsWith("http") ? h : SITE + h } : { item: url }) })) }) : "";
  lastCrumbs = null;
  // WebPage with dateModified: freshness signal for answer engines (Event/Organization have no modified date of their own)
  const pageLd = jsonld({ "@context": "https://schema.org", "@type": "WebPage", "@id": url, url, name: title, description, inLanguage: L.tag,
    dateModified: modified.toISOString(), primaryImageOfPage: image, about,
    // speakable: le due righe che rispondono alla domanda (titolo e primo paragrafo), quelle che un
    // assistente vocale legge ad alta voce e che i motori di risposta citano per prime
    speakable: { "@type": "SpeakableSpecification", cssSelector: ["h1", ".lead"] },
    isPartOf: { "@type": "WebSite", "@id": SITE + "/#website", name: "anyplans", url: SITE + "/",
                // la ricerca del sito: da qui Google può mostrare la casella di ricerca di anyplans nei risultati
                potentialAction: { "@type": "SearchAction", target: { "@type": "EntryPoint", urlTemplate: `${SITE}/${HOME_CITY}/eventi.html?q={search_term_string}` }, "query-input": "required name=search_term_string" } },
    publisher: ORG });
  return `<!DOCTYPE html>
<html lang="${L.code}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(url)}">
${itUrl && enUrl ? `<link rel="alternate" hreflang="it" href="${esc(itUrl)}">
<link rel="alternate" hreflang="en" href="${esc(enUrl)}">
<link rel="alternate" hreflang="x-default" href="${esc(itUrl)}">` : ""}
${vecchio ? '<meta name="robots" content="noindex, follow">'
  : '<meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1">'}
${google && !vecchio ? "" : GOOGLE_NOINDEX}
<link rel="icon" type="image/png" sizes="192x192" href="/favicon-192.png">
<link rel="icon" type="image/png" sizes="48x48" href="/favicon-48.png">
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<link rel="preload" as="font" type="font/woff2" href="/bricolage-grotesque-latin-800-normal.woff2" crossorigin>
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${esc(image)}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:type" content="${ogType}">
<meta property="og:site_name" content="anyplans">
<meta property="og:locale" content="${L.og}">
<meta name="twitter:card" content="summary_large_image">
${pageLd}
${crumbLd}
${jsonLd || ""}
<style>${CSS}</style>
${head}
</head>
<body>
<header><div class="nav">
  <a class="brand" href="${L.home}"><img src="/logo.png" alt="" width="28" height="28"><span>anyplans<span class="q">?</span></span></a>
  <span class="row" style="gap:10px">${alt ? `<a class="lnk" href="${esc(alt)}" hreflang="${en() ? "it" : "en"}" style="font-size:13.5px">${en() ? "Italiano" : "English"}</a>` : ""}<a class="btn sm" href="${MAP_URL}">${en() ? "See all events" : "Vedi tutti gli eventi"}</a></span>
</div></header>
<main>
${body}
</main>
<footer><div class="wrap">
  <span>© 2026 Filippo Terzi · anyplans</span>
  <span class="upd">${en() ? "Page updated on" : "Pagina aggiornata il"} ${esc(fmtDate(modified))}</span>
  <a href="${rel(hubUrl())}">${en() ? `Things to do in ${CITY_NAME}` : `Cosa fare a ${CITY_NAME}`}</a>
  ${groups.length ? `<a href="${rel(groupsUrl())}">${en() ? "Groups" : "Gruppi"}</a>` : ""}
  ${runClubs.length >= 3 ? `<a href="${rel(runningUrl())}">${en() ? "Running clubs" : "Running club"}</a>` : ""}
  <a href="${rel(cittaUrl())}">${en() ? "All the cities" : "Tutte le città"}</a>
  <a href="${MAP_URL}">anyplans ${en() ? "in" : "a"} ${CITY_NAME}</a>
  <a href="/guidelines.html">${en() ? "Community guidelines" : "Le regole di anyplans"}</a>
  <a href="${L.privacy}">Privacy</a>
  <a href="${L.terms}">${en() ? "Terms of use" : "Condizioni d'uso"}</a>
  ${alt ? `<a href="${esc(alt)}" hreflang="${en() ? "it" : "en"}">${en() ? "Questa pagina in italiano" : "This page in English"}</a>` : ""}
  <a href="https://instagram.com/anyplans_bergamo" rel="noopener">Instagram</a>
</div></footer>
${TRACK}</body>
</html>
`;
}
const crumbs = (items) => (lastCrumbs = items, `<nav class="crumbs" aria-label="${en() ? "Breadcrumb" : "Percorso"}">${items.map(([l, h], i) =>
  (h ? `<a href="${esc(h)}">${esc(l)}</a>` : `<span>${esc(l)}</span>`) + (i < items.length - 1 ? "<span>›</span>" : "")).join("")}</nav>`);

// date range of a page, for lists: "Sabato 5 settembre" or "Dal 5 al 10 settembre"
function whenLabel(p) {
  const d = p.up.length ? p.up : p.dates;
  if (en()) {
    if (d.length === 1) return fmtDay(d[0].start, p.tz) + " at " + fmtTime(d[0].start, p.tz);
    return "From " + fmtShort(d[0].start, p.tz) + " to " + fmtShort(d[d.length - 1].start, p.tz) + ", " + d.length + " dates";
  }
  if (d.length === 1) return fmtDay(d[0].start, p.tz) + " alle " + fmtTime(d[0].start, p.tz);
  return "Dal " + fmtShort(d[0].start, p.tz) + " al " + fmtShort(d[d.length - 1].start, p.tz) + ", " + d.length + " date";
}
const placeShort = (p) => p.town || p.meeting || CITY_NAME;
function cardHtml(p) {
  return `<a class="card${p.isPast ? " old" : ""}" href="${esc(eventUrl(p))}"><span class="em">${p.emoji}</span><span><span class="t">${esc(p.title)}</span><br><span class="m">${esc(whenLabel(p))} · ${esc(placeShort(p))}</span></span></a>`;
}
const listHtml = (list) => `<div class="list">${list.map(cardHtml).join("\n")}</div>`;

// ── "Ci puoi andare da solo" (UI.md §3.14). COPIA della regola di branding/legal/bergamo/app.js (soloLevel): se cambia lì, cambia qui ─
const SOLO_GROUPS = { corsa: ["running", "trail", "walking", "hiking"], lab: ["ceramics", "painting", "cooking"], corso: ["culture", "yoga", "dancing"],
  gioco: ["games"], squadra: ["padel", "tennis", "volleyball", "football"], tavolo: ["dinner", "aperitivo", "lunch", "wine"] };
const SOLO_WHY = {
  corsa: "Si parte tutti insieme dal ritrovo: non serve conoscere nessuno.",
  lab: "Ognuno ha il suo posto al tavolo da lavoro: si viene anche senza compagnia.",
  corso: "Si va per imparare o per ascoltare: arrivare con qualcuno non serve.",
  gioco: "Squadre e coppie si formano lì: chi organizza cerca proprio chi manca.",
  squadra: "Squadre e coppie si formano lì: chi organizza cerca proprio chi manca.",
  tavolo: "Il tavolo è aperto apposta: ci si siede con chi c'è.",
  pick: "Ritrovo fisso, ogni settimana: si parte insieme e chi arriva da solo si accoda al gruppo.",
};
const SOLO_WHY_EN = {
  corsa: "Everyone sets off together from the meeting point: you don't need to know anyone.",
  lab: "Everyone has their own spot at the work table: you can come on your own.",
  corso: "You go to learn or to listen: bringing someone along isn't needed.",
  gioco: "Teams and pairs are formed there: the organiser is looking for exactly who's missing.",
  squadra: "Teams and pairs are formed there: the organiser is looking for exactly who's missing.",
  tavolo: "The table is open on purpose: you sit with whoever is there.",
  pick: "Fixed weekly meet-up: everyone sets off together and whoever comes alone joins the group.",
};
const soloGroup = (p) => Object.keys(SOLO_GROUPS).find(g => SOLO_GROUPS[g].includes(p.sport)) || null;
const isMultiDay = (p) => !!(p.end && p.start && p.end - p.start > 12 * 3600e3);
function soloLevel(p) {
  if (!p || p.sport === "singles" || isMultiDay(p)) return null;
  const g = soloGroup(p); if (!g) return null;
  const u = p.source_url || "";
  if (g === "squadra" && !/play2match\.it/.test(u)) return null;
  if (g === "tavolo" && !/tabloapp\.com/.test(u)) return null;
  if (g === "corsa" && p.community_name && ["running", "trail"].includes(p.sport)) return "pick";
  return "auto";
}
const soloWhy = (p) => { const l = soloLevel(p); return !l ? "" : (en() ? SOLO_WHY_EN : SOLO_WHY)[l === "pick" ? "pick" : soloGroup(p)]; };
const SOLO_TXT = () => en() ? "You can go alone" : "Ci puoi andare da solo";
const soloChip = (p) => { const l = soloLevel(p); return l ? `<span class="chip solo${l === "pick" ? " pick" : ""}">${SOLO_TXT()}</span>` : ""; };
// conteggio (UI.md §3.15): solo il numero; "da anyplans" sulle importate, perché il nostro numero non è il totale della sagra
function goingPhrase(n, p, long) {
  n = Number(n) || 0; const ext = !!(p.source && p.source !== "ugc");
  if (en()) { if (!n) return ""; return ext ? `${n} from anyplans ${n === 1 ? "is" : "are"} going` : `${n} ${n === 1 ? "person is" : "people are"} going`; }
  if (!n) return "";
  if (ext) return n === 1 ? (long ? "1 persona da anyplans ci va" : "1 da anyplans ci va") : `${n}${long ? " persone" : ""} da anyplans ci vanno`;
  return n === 1 ? "1 persona ci va" : `${n} persone ci vanno`;
}

// ── "Altre cose vicino, stasera" (UI.md §3.17): candidati scritti nella pagina alla generazione, filtrati alla visita senza rete ─
const NEARBY_KM = 10, NEARBY_MAX = 12;
// Gli eventi di oggi e di domani si calcolano UNA volta per fuso orario, non per ogni pagina (08/10/2026):
// prima per ogni pagina si scorrevano tutti gli eventi futuri chiamando dateKey (Intl, lento) su ogni data,
// decine di milioni di chiamate a Milano, e la corsa notturna veniva fermata da GitHub dopo un'ora.
const _nearbyPool = new Map();
function nearbyPool(tz) {
  if (_nearbyPool.has(tz)) return _nearbyPool.get(tz);
  const d0 = dateKey(NOW, tz), d1 = dateKey(new Date(NOW.getTime() + 86400e3), tz);
  const pool = [];
  for (const q of upcomingPages) {
    if (q.lat == null || q.lng == null) continue;
    if (["market", "exhibition", "singles"].includes(q.sport)) continue;
    if (q.max && q.going >= q.max) continue;
    for (const d of q.up) {
      const dk = dateKey(d.start, q.tz); if (dk !== d0 && dk !== d1) continue;
      if (d.end && d.end - d.start > 12 * 3600e3) continue;
      pool.push({ q, d }); break;   // una data per evento
    }
  }
  _nearbyPool.set(tz, pool);
  return pool;
}
function nearbyCandidates(p) {
  if (p.lat == null || p.lng == null) return [];
  const out = [];
  for (const { q, d } of nearbyPool(p.tz)) {
    if (q.slug === p.slug || q.id === p.id) continue;
    {
      const km = distKm(p, q); if (km > NEARBY_KM) continue;
      out.push({ u: rel(eventUrl(q)), t: cut(q.title, 70), e: q.emoji, s: d.start.toISOString(), en: d.end ? d.end.toISOString() : null,
                 w: cut(String(q.meeting || q.town || "").split(",").slice(0, 2).join(","), 60), km: Math.round(km), g: q.going, x: q.source !== "ugc" ? 1 : 0, solo: soloLevel(q) });
    }
  }
  out.sort((a, b) => a.s.localeCompare(b.s) || a.km - b.km);
  const seen = new Set(); return out.filter(c => !seen.has(c.u) && seen.add(c.u)).slice(0, NEARBY_MAX);
}
function nearbyHtml(p) {
  const c = nearbyCandidates(p); if (!c.length) return "";
  const E = en(), d0 = dateKey(NOW, p.tz);
  const tonight = c.filter(x => dateKey(new Date(x.s), p.tz) === d0 && new Date(x.s).getUTCHours() >= 0 && Number(fmtTime(new Date(x.s), p.tz).slice(0, 2)) >= 18).slice(0, 4);
  const rows = (tonight.length ? tonight : c.slice(0, 4));
  const row = (x) => `<li><a href="${esc(x.u)}" aria-label="${esc(x.t)}, ${esc(fmtTime(new Date(x.s), p.tz))}${x.w ? ", " + esc(x.w) : ""}${x.km >= 1 ? `, ${x.km} km` : ""}"><span class="em" aria-hidden="true">${x.e}</span><span class="c"><span class="t">${esc(x.t)}</span><span class="m">${esc(fmtTime(new Date(x.s), p.tz))}${x.w ? ` · ${esc(x.w)}` : ""}${x.km >= 1 ? ` · ${x.km} km` : ""}</span>${x.g > 0 || x.solo ? `<span class="m3">${x.g > 0 ? `<span class="g">${esc(goingPhrase(x.g, { source: x.x ? "scraper" : "ugc" }))}</span>` : ""}${x.solo ? `<span class="chip solo${x.solo === "pick" ? " pick" : ""}">${SOLO_TXT()}</span>` : ""}</span>` : ""}</span><span class="ar" aria-hidden="true">›</span></a></li>`;
  const place = p.town || paeseDi(p) || "";
  const title = p.isPast ? (E ? "It's over, but tonight there's more nearby" : "È già passato, ma stasera qui vicino c'è altro") : (E ? "More things nearby" : "Altre cose da fare qui vicino");
  return `<section class="nearby" id="vicino" data-past="${p.isPast ? 1 : 0}" data-place="${esc(place)}">
<h2 id="vicino-h">${title}</h2>
<p class="m" id="vicino-sub">${place ? (E ? `Within 10 km of ${esc(place)}.` : `A meno di 10 km da ${esc(place)}.`) : (E ? "Within 10 km of here." : "A meno di 10 km da qui.")}</p>
<ul id="vicino-list">${rows.map(row).join("")}</ul>
<a class="lnk" id="vicino-map" href="${MAP_URL}&quando=sera">${E ? "All tonight's events on the map →" : "Tutti gli eventi di stasera sulla mappa →"}</a>
<script type="application/json" id="vicino-data">${JSON.stringify(c).replace(/</g, "\\u003c")}</script>
</section>`;
}
const NEARBY_SCRIPT = (E, citySlug) => `<script>
(function(){ var sec = document.getElementById("vicino"), raw = document.getElementById("vicino-data"); if (!sec || !raw) return;
  var C; try { C = JSON.parse(raw.textContent); } catch (_) { return; }
  var T = ${JSON.stringify(E ? { tonight: "More things nearby, tonight", tomorrow: "More things nearby, tomorrow evening", pastT: "It's over, but tonight there's more nearby", pastTm: "It's over, but tomorrow evening there's more nearby", mapT: "All tonight's events on the map →", mapTm: "All tomorrow's events on the map →", empty: "Nothing else nearby tonight.", next: "The next few days on the map →", inMin: "in ", min: " min", now: "happening now", solo: "You can go alone", g1: " is going", gN: " are going", from: " from anyplans" }
                                : { tonight: "Altre cose vicino, stasera", tomorrow: "Altre cose vicino, domani sera", pastT: "È già passato, ma stasera qui vicino c'è altro", pastTm: "È già passato, ma domani sera qui vicino c'è altro", mapT: "Tutti gli eventi di stasera sulla mappa →", mapTm: "Tutti gli eventi di domani sulla mappa →", empty: "Per stasera qui vicino non c'è altro.", next: "I prossimi giorni sulla mappa →", inMin: "tra ", min: " min", now: "in corso" })};
  var past = sec.dataset.past === "1", esc = function(t){ return String(t).replace(/[&<>"]/g, function(c){ return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
  var fmt = new Intl.DateTimeFormat("it-IT", { timeZone: "Europe/Rome", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  var dk = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit" });
  function gp(x){ if (!x.g) return ""; return ${E ? `x.g + (x.x ? T.from : "") + (x.g === 1 ? T.g1 : T.gN)` : `x.x ? (x.g === 1 ? "1 da anyplans ci va" : x.g + " da anyplans ci vanno") : (x.g === 1 ? "1 persona ci va" : x.g + " persone ci vanno")}`}; }
  function build(){
    var now = new Date(), today = dk.format(now), tom = dk.format(new Date(now.getTime() + 864e5));
    var live = C.filter(function(x){ var s = new Date(x.s), e = x.en ? new Date(x.en) : new Date(s.getTime() + 3 * 36e5); return e > now && s.getTime() >= now.getTime() - 30 * 6e4; });
    var hour = function(x){ return +fmt.format(new Date(x.s)).slice(0, 2); };
    var ton = live.filter(function(x){ return dk.format(new Date(x.s)) === today && hour(x) >= 18; }), day = "sera", rows = ton;
    if (ton.length < 2) { var tm = live.filter(function(x){ return dk.format(new Date(x.s)) === tom; }), tme = tm.filter(function(x){ return hour(x) >= 18; }); rows = tme.length >= 2 ? tme : tme.concat(tm.filter(function(x){ return hour(x) < 18; })); day = "domani"; if (!rows.length && ton.length) { rows = ton; day = "sera"; } }
    var h = document.getElementById("vicino-h"), sub = document.getElementById("vicino-sub"), ul = document.getElementById("vicino-list"), mp = document.getElementById("vicino-map");
    if (!rows.length) { h.textContent = past ? T.pastT : T.tonight; ul.innerHTML = ""; sub.textContent = T.empty; mp.textContent = T.next; mp.href = "/?citta=${citySlug}"; return; }
    h.textContent = past ? (day === "sera" ? T.pastT : T.pastTm) : (day === "sera" ? T.tonight : T.tomorrow);
    mp.textContent = day === "sera" ? T.mapT : T.mapTm; mp.href = "/?citta=${citySlug}&quando=" + day;
    ul.innerHTML = rows.slice(0, 4).map(function(x, i){ var s = new Date(x.s), min = Math.round((s - now) / 6e4), rel = min < 0 ? '<b class="now">' + T.now + '</b>' : min <= 90 ? '<b class="soon">' + T.inMin + min + T.min + '</b>' : "";
      return '<li><a href="' + esc(x.u) + '" data-pos="' + (i + 1) + '"><span class="em" aria-hidden="true">' + x.e + '</span><span class="c"><span class="t">' + esc(x.t) + '</span><span class="m">' + fmt.format(s) + (rel ? " · " + rel : "") + (x.w ? " · " + esc(x.w) : "") + (x.km >= 1 ? " · " + x.km + " km" : "") + '</span>' + (x.g > 0 || x.solo ? '<span class="m3">' + (x.g > 0 ? '<span class="g">' + gp(x) + '</span>' : '') + (x.solo ? '<span class="chip solo' + (x.solo === "pick" ? " pick" : "") + '">' + T.solo + '</span>' : '') + '</span>' : '') + '</span><span class="ar" aria-hidden="true">›</span></a></li>'; }).join("");
    ul.querySelectorAll("a").forEach(function(a){ a.addEventListener("click", function(){ if (window.apTrack) apTrack("seo_vicino_tap", a.getAttribute("href") + "?pos=" + a.dataset.pos); }); });
    mp.onclick = function(){ if (window.apTrack) apTrack("seo_vicino_mappa", location.pathname + "?d=" + day); };
    if (!build.seen && "IntersectionObserver" in window) { build.seen = true; new IntersectionObserver(function(en, o){ if (en.some(function(x){ return x.isIntersecting; })) { o.disconnect(); if (window.apTrack) apTrack("seo_vicino_view", location.pathname + "?n=" + Math.min(rows.length, 4) + "&d=" + day); } }, { threshold: .5 }).observe(sec); }
  }
  build(); setInterval(build, 60e3);
})();
</script>`;

// ── event page ────────────────────────────────────────────────────────────────
function organizer(p) {
  if (p.community_slug && p.community_name) {
    const g = groupBySlug.get(p.community_slug);
    return { name: p.community_name, url: groupUrl({ slug: p.community_slug }), kind: "gruppo", instagram: g?.instagram_handle ? `https://instagram.com/${String(g.instagram_handle).replace(/^@/, "")}` : null };   // slug del gruppo, non dell'evento
  }
  if (p.club) return { name: p.club, url: siteDelClub(p.club), kind: "club" };
  if (p.host_name) return { name: p.host_name, url: null, kind: "utente" };
  return { name: en() ? "An anyplans member" : "Un utente di anyplans", url: null, kind: "utente" };
}
// "Piazzale della Chiesa, Carvico" -> Carvico; a last segment with digits or the city name itself is not a locality
function localityOf(p) { return paeseDi(p) || CITY_NAME; }
function eventJsonLd(p, url) {
  // Google wants Event markup only for events still to come: past dates get no Event node at all
  const dates = p.dates.filter(d => d.future);
  if (!dates.length) return "";
  const org = organizer(p);
  const image = p.photo ? photoSrc(p.photo) : OG_DEFAULT;
  const location = { "@type": "Place", name: p.meeting || (p.town ? p.town : CITY_NAME + " e dintorni"),
    address: { "@type": "PostalAddress", addressLocality: localityOf(p), addressRegion: PROV, addressCountry: "IT",
               ...(p.meeting ? { streetAddress: p.meeting } : {}) } };
  // organizer (Search Console 08/09/2026: "missing field organizer/performer"): a group on anyplans (with its page), a named association,
  // the town's Comune for the feste it publishes on its own portal (eventi.bergamo.it / app.bergamo.it), never anyplans itself.
  // Events opened by a single user (no group) carry no organizer: the RPC exposes no host name (privacy, SCHEMA §5) and we don't invent one.
  const organizerNode = org.kind === "gruppo" ? { "@type": "Organization", name: org.name, url: org.url, ...(org.instagram ? { sameAs: [org.instagram] } : {}) }
    : org.kind === "club" ? { "@type": "Organization", name: p.town ? `Comune di ${localityOf(p)}` : org.name,
        ...(!p.town && org.url ? { url: org.url } : {}) } : null; // the Comune keeps its Italian name in both languages
  if (p.visibility === "open" && p.lat != null && p.lng != null) location.geo = { "@type": "GeoCoordinates", latitude: p.lat, longitude: p.lng };
  // validFrom: since when one can join = when the event was published (updated_at is the closest date the public RPC exposes)
  const validFrom = isoLocal(p.updated instanceof Date && !isNaN(p.updated) ? p.updated : NOW, p.tz || "Europe/Rome");
  const offers = { "@type": "Offer", price: p.price_cents ? (p.price_cents / 100).toFixed(2) : "0", priceCurrency: "EUR", url, availability: "https://schema.org/InStock", validFrom };
  const events = dates.map(d => ({
    "@context": "https://schema.org", "@type": "Event",
    // Google wants endDate: without an end time we use the same rule as the "upcoming" logic above (3 hours after the start)
    name: p.title, startDate: isoLocal(d.start, d.tz), endDate: isoLocal(d.end || new Date(d.start.getTime() + 3 * 3600e3), d.tz),
    eventStatus: "https://schema.org/EventScheduled",
    eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
    location, image: [image], description: cut(p.description, 500) || `${tLabel(p.tipo)} ${en() ? "in" : "a"} ${placeShort(p)}`,
    offers, isAccessibleForFree: !(p.price_cents > 0),
    // performer: who runs the evening = the organizer (a sagra or a run club has no separate act); Google recommends it and otherwise warns
    ...(organizerNode ? { organizer: organizerNode, performer: organizerNode } : {}), url
  }));
  return jsonld(events.length === 1 ? events[0] : events);
}
function whenRow(d, tz, old) {
  const endTxt = d.end ? (en() ? " to " : " alle ") + fmtTime(d.end, tz) : "";
  return `<div class="when${old ? " old" : ""}"><div class="datebox"><div class="mo">${esc(fmtMonthShort(d.start, tz))}</div><div class="d">${esc(fmtDayNum(d.start, tz))}</div></div>
    <div><div class="t">${esc(fmtLong(d.start, tz))}</div><div class="s">${en() ? "From" : "Dalle"} <b>${esc(fmtTime(d.start, tz))}</b>${esc(endTxt)}</div></div></div>`;
}
function similar(p, n = 4) {
  const sameType = upcomingPages.filter(x => x.slug !== p.slug && x.sport === p.sport);
  const paeseQui = paeseDi(p);
  const sameTown = paeseQui ? upcomingPages.filter(x => x.slug !== p.slug && norm(paeseDi(x)) === norm(paeseQui) && x.sport !== p.sport) : [];
  const seen = new Set(); const out = [];
  for (const x of [...sameType, ...sameTown, ...upcomingPages]) { if (x.slug !== p.slug && !seen.has(x.slug)) { seen.add(x.slug); out.push(x); } if (out.length >= n) break; }
  return out;
}
// one sentence that answers "what, where, when, how much" before anything else: what answer engines quote
function eventSummary(p, org, first) { return en() ? eventSummaryEn(p, org, first) : eventSummaryIt(p, org, first); }
function eventSummaryEn(p, org, first) {
  const tz = p.tz, where = placeShort(p), last = p.up[p.up.length - 1];
  const orgTxt = org.kind === "gruppo" ? ` Organised by ${org.name}.` : "";
  const kind = p.sport === "festival" ? "Town festival" : tLabel(p.tipo);
  if (p.isPast) return `${kind} in ${where}: it already took place, the last date was ${fmtLong(first.start, tz)}.${orgTxt}`;
  const when = `${fmtDay(first.start, tz)} at ${fmtTime(first.start, tz)}${p.up.length > 1 ? ` (${p.up.length} dates, until ${fmtShort(last.start, tz)})` : ""}`;
  const going = p.going > 0 ? ` ${p.going} ${p.going === 1 ? "person has" : "people have"} already said they're going.` : "";
  return `${kind} in ${where}, ${when}. ${fmtPrice(p.price_cents)}${p.price_note ? ` (${p.price_note})` : ""}.${orgTxt}${going}`;
}
function eventSummaryIt(p, org, first) {
  const tz = p.tz, where = placeShort(p), last = p.up[p.up.length - 1];
  const orgTxt = org.kind === "gruppo" ? ` Lo organizza ${org.name}.` : "";
  const kind = p.sport === "festival" ? "Festa di paese" : p.tipo.label; // the catalogue label is plural ("Feste, sagre ed eventi di paese")
  if (p.isPast) return `${kind} a ${where}: si è già svolto, l'ultima data è stata ${fmtLong(first.start, tz).toLowerCase()}.${orgTxt}`;
  const when = `${fmtDay(first.start, tz).toLowerCase()} alle ${fmtTime(first.start, tz)}${p.up.length > 1 ? ` (${p.up.length} date, fino al ${fmtShort(last.start, tz)})` : ""}`;
  const going = p.going > 0 ? ` ${p.going} ${p.going === 1 ? "persona ha già detto che ci va" : "persone hanno già detto che ci vanno"}.` : "";
  return `${kind} a ${where}, ${when}. ${fmtPrice(p.price_cents)}${p.price_note ? ` (${p.price_note})` : ""}.${orgTxt}${going}`;
}
// questions people actually type ("quando è la festa di X", "quanto costa"), answered from the data only
function eventFaq(p, org) { return en() ? eventFaqEn(p, org) : eventFaqIt(p, org); }
function eventFaqEn(p, org) {
  const tz = p.tz, where = placeShort(p);
  const endOk = (d) => d.end && fmtTime(d.end, tz) !== "23:59";
  const dayAt = (d) => `${fmtDay(d.start, tz)} at ${fmtTime(d.start, tz)}${endOk(d) ? ` (until ${fmtTime(d.end, tz)})` : ""}`;
  const when = p.isPast
    ? `${p.title} already took place: the last date was ${fmtLong(p.dates[p.dates.length - 1].start, tz)}. If it comes back, the new dates appear on this anyplans page.`
    : p.up.length === 1
      ? `${p.title} takes place on ${dayAt(p.up[0])}, in ${where}.`
      : `${p.title} has ${p.up.length} dates, from ${fmtShort(p.up[0].start, tz)} to ${fmtShort(p.up[p.up.length - 1].start, tz)}: ${joinIt(p.up.slice(0, 6).map(dayAt))}${p.up.length > 6 ? " and more" : ""}.`;
  const place = p.meeting
    ? `The meeting point is ${p.meeting}${p.town && !norm(p.meeting).includes(norm(p.town)) ? `, ${p.town}` : ""}${p.lat != null && p.lng != null ? `, in the province of ${CITY_NAME}; the page has a link to the map` : ""}.`
    : p.town ? `In ${p.town}, in the province of ${CITY_NAME}. The organiser shares the exact place after you sign up.`
    : `In the ${CITY_NAME} area: the organiser shares the exact place after you sign up on anyplans.`;
  const price = p.price_cents > 0
    ? `${p.title} costs ${fmtPrice(p.price_cents)}${p.price_note ? ` (${p.price_note})` : ""}.`
    : `${p.title} is free: no ticket needed${p.price_note ? ` (${p.price_note})` : ""}.`;
  const who = org.kind === "gruppo" ? `It is organised by ${org.name}, a group that publishes its events on anyplans: on its page you find the other dates and the contacts.`
    : org.kind === "club" ? (p.town ? `It is a village event in ${p.town}: anyplans collects it from the programme published by the town council, the parish or the association, and shows you who else is going.` : `It is organised by ${org.name}. anyplans collects the event and shows you who else is going.`)
    : p.host_name ? `It is organised by ${org.name}, a member of anyplans${p.admins.length ? `, together with ${p.admins.join(", ")}` : ""}.`
    : `It is organised by a member of anyplans.`;
  return [
    { q: `When ${p.isPast ? "was" : "is"} ${p.title}?`, a: when },
    { q: `Where is ${p.title}?`, a: place },
    { q: `How much does ${p.title} cost?`, a: price },
    { q: `Who organises ${p.title}?`, a: who },
    { q: `How do I join ${p.title}?`, a: `Sign up on anyplans with your email, open the event and say you're going: you see who organises it and who else is coming, so you don't go alone. You must be 18 or older.` },
  ];
}
function eventFaqIt(p, org) {
  const tz = p.tz, where = placeShort(p);
  const endOk = (d) => d.end && fmtTime(d.end, tz) !== "23:59";
  const dayAt = (d) => `${fmtDay(d.start, tz).toLowerCase()} alle ${fmtTime(d.start, tz)}${endOk(d) ? ` (fino alle ${fmtTime(d.end, tz)})` : ""}`;
  const dal = (d) => (/^(8|11)\b/.test(fmtShort(d.start, tz)) ? "dall'" : "dal ") + fmtShort(d.start, tz);
  const when = p.isPast
    ? `${p.title} si è già svolto: l'ultima data è stata ${fmtLong(p.dates[p.dates.length - 1].start, tz).toLowerCase()}. Se torna, le date nuove compaiono su questa pagina di anyplans.`
    : p.up.length === 1
      ? `${p.title} si tiene ${dayAt(p.up[0])}, a ${where}.`
      : `${p.title} ha ${p.up.length} date, ${dal(p.up[0])} al ${fmtShort(p.up[p.up.length - 1].start, tz)}: ${joinIt(p.up.slice(0, 6).map(dayAt))}${p.up.length > 6 ? " e altre" : ""}.`;
  const place = p.meeting
    ? `Il ritrovo è a ${p.meeting}${p.town && !norm(p.meeting).includes(norm(p.town)) ? `, ${p.town}` : ""}${p.lat != null && p.lng != null ? `, in provincia di ${CITY_NAME}; nella pagina c'è il collegamento alle mappe` : ""}.`
    : p.town ? `A ${p.town}, in provincia di ${CITY_NAME}. Il luogo esatto lo comunica chi organizza dopo che ti sei iscritto.`
    : `Nella zona di ${CITY_NAME}: il luogo esatto lo comunica chi organizza dopo che ti sei iscritto su anyplans.`;
  const price = p.price_cents > 0
    ? `${p.title} costa ${fmtPrice(p.price_cents)}${p.price_note ? ` (${p.price_note})` : ""}.`
    : `${p.title} è gratis: non serve biglietto${p.price_note ? ` (${p.price_note})` : ""}.`;
  const who = org.kind === "gruppo" ? `Lo organizza ${org.name}, un gruppo che pubblica i suoi eventi su anyplans: nella sua pagina trovi le altre date e i contatti.`
    : org.kind === "club" ? (p.town ? `È un evento di paese a ${p.town}: anyplans lo raccoglie dal programma pubblicato dal comune, dall'oratorio o dall'associazione, e ti fa vedere chi altro ci va.` : `Lo organizza ${org.name}. anyplans raccoglie l'evento e ti fa vedere chi altro ci va.`)
    : p.host_name ? `Lo organizza ${org.name}, una persona registrata su anyplans${p.admins.length ? `, insieme a ${p.admins.join(", ")}` : ""}.`
    : `Lo organizza una persona registrata su anyplans.`;
  return [
    { q: `Quando si tiene ${p.title}?`, a: when },
    { q: `Dove si trova ${p.title}?`, a: place },
    { q: `Quanto costa ${p.title}?`, a: price },
    { q: `Chi organizza ${p.title}?`, a: who },
    { q: `Come faccio a partecipare a ${p.title}?`, a: `Ti registri su anyplans con la tua email, apri l'evento e dici che ci vai: così vedi chi organizza e chi altro viene, e non ci vai da solo. Serve avere almeno 18 anni.` },
  ];
}
// Un evento finito da più di 45 giorni non serve a chi cerca: la pagina resta (chi ci arriva da un
// link vecchio la trova, e i suoi link continuano a valere) ma non si chiede più a Google di
// indicizzarla, e sparisce dalla sitemap. Search Console il 18/09/2026: 3.394 pagine "scansionate,
// attualmente non indicizzate" — 1.319 sono eventi già passati, e chiedere l'indicizzazione di roba
// che non si può più fare consuma la scansione che serve alle altre. I primi 45 giorni restano
// indicizzabili perché dopo una festa la gente la cerca ancora ("conca fiorita in festa", 12 impressioni).
// 31/10/2026: da 45 a 7 giorni (Filippo). Dal 26/10 Google mostra il sito quasi solo per "anyplans": migliaia di
// pagine di eventi finiti da settimane sono il profilo delle "pagine generate in massa" che il filtro anti-spam colpisce.
const GIORNI_VECCHIO = 7;
const vecchioDi = (p) => {
  if (!p.isPast) return false;
  const ultima = p.dates.length ? p.dates[p.dates.length - 1].start : null;
  return !!ultima && (NOW - ultima) > GIORNI_VECCHIO * 86400e3;
};
function eventPage(p) {
  const url = eventUrl(p);
  const tz = p.tz, t = p.tipo, org = organizer(p);
  const hasMap = p.visibility === "open" && p.lat != null && p.lng != null && !p.isPast;
  const where = placeShort(p);
  const faq = eventFaq(p, org);
  const first = p.up[0] || p.dates[p.dates.length - 1];
  // un titolo solo, costruito in titoloEvento; se un'altra pagina finirebbe uguale si aggiunge la data
  const t0 = titoloEvento(p, false);
  const title = (titoloRipetuto(t0) ? titoloEvento(p, true) : t0) + " | anyplans";
  // nella descrizione il ritrovo va col nome corto ("Bridge Brew Bar", non "Bridge Brew Bar -
  // Birreria, Cocktails & Sport Bar, Napoli"): l'indirizzo intero si mangiava i 160 caratteri e
  // quello che distingue l'evento non ci entrava più.
  const dove = titoloPulito(String(where || "").split(/\s*[,–]\s*/)[0].trim() || where);
  // la descrizione comincia dal nome dell'evento: prima non c'era, e sedici eventi diversi dello stesso
  // organizzatore nello stesso bar (i networking di Eventbrite, che dalla fonte arrivano tutti con la
  // stessa frase) finivano con la stessa identica descrizione. Sul sito erano 249 pagine (16/09/2026).
  const descr = en()
    ? (p.isPast
      ? cut(`${cut(titoloPulito(p.title), 60)}: ${tLabel(t).toLowerCase()} in ${dove}. Last date: ${fmtShort(first.start, tz)}. This event is over: on anyplans you find the next dates and similar events.`, 160)
      : cut(`${cut(titoloPulito(p.title), 60)}: ${tLabel(t).toLowerCase()} in ${dove}, ${fmtDay(first.start, tz)} at ${fmtTime(first.start, tz)}. ${cut(p.description, 70)} ${fmtPrice(p.price_cents)}. Go with others.`.replace(/\s+/g, " ").replace(/\.\s*\./g, "."), 160))
    : p.isPast
    ? cut(`${cut(titoloPulito(p.title), 60)}: ${t.label.toLowerCase()} a ${dove}. Ultima data: ${fmtShort(first.start, tz)}. Questo evento è passato: su anyplans trovi le prossime date e gli eventi simili.`, 160)
    : cut(`${cut(titoloPulito(p.title), 60)}: ${t.label.toLowerCase()} a ${dove} ${fmtDay(first.start, tz).toLowerCase()} alle ${fmtTime(first.start, tz)}. ${cut(p.description, 70)} ${fmtPrice(p.price_cents)}. Ci vai insieme ad altri.`.replace(/\s+/g, " ").replace(/\.\s*\./g, "."), 160);
  const image = p.photo ? photoSrc(p.photo) : OG_DEFAULT;
  const nearby = nearbyHtml(p);
  const nearbyUrls = new Set((nearby.match(/href="([^"]+)"/g) || []).map(h => h.slice(6, -1)));
  const sim = similar(p, 8).filter(q => !nearbyUrls.has(rel(eventUrl(q)))).slice(0, 4);   // niente doppioni con "Altre cose vicino"
  const typeIndex = types.find(x => x.sport === p.sport);
  const townIndex = towns.find(x => norm(x.town) === norm(paeseDi(p))) || null;
  const venue = localeDi(p);
  const crumbItems = [["anyplans", L.home], [CITY_NAME, rel(hubUrl())]];
  if (typeIndex) crumbItems.push([tLabel(t), rel(indexUrl(typeIndex))]);
  crumbItems.push([p.title, null]);
  const E = en();
  const S = E ? { maps: "Open in Maps", past: "Past event", going1: "1 person is going", goingN: `${p.going} are going`, full: "full",
      free1: "spot left", freeN: "spots left", first: `Organised by ${esc(org.name)}: be the first to join`, join: "I'm going", pastTitle: "This event is over",
      pastTxt: `The last date was ${esc(fmtLong(first.start, tz))}. If it comes back, the new dates appear here.`, now: "See what's on now", dates: "The dates", when: "When",
      pastDates: "Past dates", where: "Where", area: `Approximate area: ${esc(CITY_NAME)} and surroundings, exact place after approval.`, about: "What it is", price: "Price",
      who: "Who's going", of: "of", whoSee: "You see who's going once you sign up.", org: "Organiser", groupOn: "Group on anyplans", council: "Town council or association", organises: "Organises",
      collab: "Co-organiser", with: "Together with", allEvents: "See all events", official: "Details on the official website", similar: "Similar events", until: "until", openMaps: "open in maps →", zone: "Approximate area" }
    : { maps: "Apri in Mappe", past: "Evento passato", going1: "1 persona ci va", goingN: `${p.going} ci vanno`, full: "pieno",
      free1: "posto libero", freeN: "posti liberi", first: `Organizzato da ${esc(org.name)}: sei il primo ad aggiungerti`, join: "Ci vado", pastTitle: "Questo evento è passato",
      pastTxt: `L'ultima data è stata ${esc(fmtLong(first.start, tz).toLowerCase())}. Se torna, le date nuove compaiono qui.`, now: "Vedi cosa c'è adesso", dates: "Le date", when: "Quando",
      pastDates: "Date già passate", where: "Dove", area: `Zona indicativa: ${esc(CITY_NAME)} e dintorni, luogo esatto dopo l'approvazione.`, about: "Di cosa si tratta", price: "Prezzo",
      who: "Chi ci va", of: "su", whoSee: "Chi ci va lo vedi quando ti iscrivi.", org: "Chi organizza", groupOn: "Gruppo su anyplans", council: "Comune o associazione", organises: "Organizza",
      collab: "Collaboratore", with: "Insieme a", allEvents: "Vedi tutti gli eventi", official: "Dettagli sul sito ufficiale", similar: "Eventi simili", until: "fino alle", openMaps: "apri nelle mappe →", zone: "Zona indicativa" };
  // full (24/12/2026): never "Join 15 people". With approval the request queues and the host picks, so it is a waitlist;
  // for the others the live page says whether the waitlist is on
  const isFull = !!p.max && p.going >= p.max && !(p.source_url && p.source !== "ugc"), pick = p.visibility === "request";
  const joinTitle = isFull ? (pick ? (E ? "It's full, but there's a waitlist" : "È pieno, ma c'è la lista d'attesa") : (E ? "It's full" : "È pieno"))
    : E ? (p.going >= 2 ? `Join ${p.going} people` : p.going === 1 ? "Join 1 person" : org.kind === "gruppo" ? "Join: the event is already on" : "Are you in?")
    : (p.going >= 2 ? `Aggiungiti a ${p.going} persone` : p.going === 1 ? "Aggiungiti a 1 persona" : org.kind === "gruppo" ? "Aggiungiti: l'evento c'è già" : "Ci sei?");
  const spots = p.max ? ` · ${p.going >= p.max ? S.full : `${p.max - p.going} ${p.max - p.going === 1 ? S.free1 : S.freeN}`}` : "";
  // aggregated events (15/09/2026): "Ci vado" goes straight to the source site, where the sign-up is; logged-in visitors
  // are sent to the app page anyway (appScript below), where the same button also marks them as going here
  const external = !!(p.source_url && p.source !== "ugc");
  const joinBtn = external ? `<a class="btn" href="${esc(p.source_url)}" rel="noopener nofollow">${S.join}</a>`
    : isFull && !pick ? `<a class="btn" href="${APP}/evento.html?id=${esc(p.id)}">${E ? "Open the event" : "Apri l'evento"}</a>`
    : `<a class="btn" href="${APP}/evento.html?id=${esc(p.id)}&amp;join=1">${isFull ? (E ? "Join the waitlist" : "Mettimi in lista d'attesa") : S.join}</a>`;

  const body = `
${crumbs(crumbItems)}
<div class="cover">${hasMap ? `<a id="map" href="${esc(mapsUrl(p.lat, p.lng))}" rel="noopener" aria-label="${S.maps}"></a>` : p.photo ? `<img src="${esc(photoSrc(p.photo))}" alt="${esc(p.title)}" width="800" height="230" loading="lazy" decoding="async">` : p.emoji}</div>
<div class="chips"><span class="chip">${p.emoji} ${esc(tLabel(t))}</span><span class="chip w">${esc(fmtPrice(p.price_cents))}</span>${p.isPast ? `<span class="chip past">${S.past}</span>` : soloChip(p)}${townIndex ? `<a class="chip w" href="${rel(indexUrl(townIndex))}">${esc(p.town)}</a>` : ""}${venue ? `<a class="chip w" href="${rel(venueUrl(venue))}">📍 ${esc(venue.nome)}</a>` : ""}</div>
<h1>${esc(p.title)}</h1>
${p.isPast ? "" : `<div class="when hero-when"><div class="datebox"><div class="mo">${esc(fmtMonthShort(first.start, tz))}</div><div class="d">${esc(fmtDayNum(first.start, tz))}</div></div>
  <div><div class="t"><span class="rel-day" data-start="${first.start.toISOString()}"></span>${esc(fmtDay(first.start, tz))} · <b>${esc(fmtTime(first.start, tz))}</b>${first.end ? ` <span class="s">(${S.until} ${esc(fmtTime(first.end, tz))})</span>` : ""}<b class="rel" data-start="${first.start.toISOString()}"${first.end ? ` data-end="${first.end.toISOString()}"` : ""}></b></div>
  ${hasMap ? `<a class="s place" href="${esc(mapsUrl(p.lat, p.lng))}" rel="noopener">${esc(p.meeting || S.zone)} · ${S.openMaps}</a>` : p.meeting ? `<div class="s">${esc(p.meeting)}</div>` : ""}</div></div>
<div class="box">
  <h2>${joinTitle}</h2>
  <div class="cta">${joinBtn}<span class="m">${p.going > 0 ? `<b style="color:#137333">${esc(goingPhrase(p.going, p, true))}</b>${spots}` : S.first}</span></div>
  ${soloLevel(p) ? `<p class="solowhy">${soloChip(p)}<span>${esc(soloWhy(p))}</span></p>` : ""}
</div>`}
<p class="lead">${esc(eventSummary(p, org, first))}</p>
${p.isPast ? `<div class="box in"><h2>${S.pastTitle}</h2><div class="m">${S.pastTxt}</div><div class="cta"><a class="btn" href="${MAP_URL}">${S.now}</a></div></div>${nearby}` : ""}
${p.isPast || p.up.length > 1 || p.past.length ? `<div class="box">
  <h2>${p.up.length > 1 ? S.dates : S.when}</h2>
  ${p.up.map(d => whenRow(d, tz, false)).join("\n")}
  ${p.past.length ? (p.up.length ? `<div class="m">${S.pastDates}</div>` : "") + p.past.slice(-12).reverse().map(d => whenRow(d, tz, true)).join("\n") : ""}
</div>` : ""}
${hasMap ? "" : `<div class="box">
  <h2>${S.where}</h2>
  ${p.meeting ? `<div>${esc(p.meeting)}${p.town && !norm(p.meeting).includes(norm(p.town)) ? `, ${esc(p.town)}` : ""}</div>` : `<div>${S.area}</div>`}
  ${p.visibility === "open" && p.lat != null && p.lng != null ? `<div><a class="lnk" href="${esc(mapsUrl(p.lat, p.lng))}" rel="noopener">${S.maps}</a></div>` : ""}
</div>`}
${p.description ? `<div class="box"><h2>${S.about}</h2>${E ? `<div class="m">${/[a-z]/i.test(p.description) ? "Description as written by the organiser, in Italian." : ""}</div>` : ""}<div class="desc">${esc(p.description)}</div></div>` : ""}
<div class="box">
  <h2>${S.price}</h2>
  <div><b>${esc(fmtPrice(p.price_cents))}</b>${p.price_note ? ` <span class="m">${esc(p.price_note)}</span>` : ""}</div>
</div>
${p.going > 0 && !p.isPast ? `<div class="box">
  <h2>${S.who} <span class="s">(${p.going})</span></h2>
  <div><b style="color:#137333">${esc(goingPhrase(p.going, p, true))}</b>${p.max ? ` <span class="m">· ${p.going >= p.max ? S.full : `${p.max - p.going} ${p.max - p.going === 1 ? S.free1 : S.freeN} ${S.of} ${p.max}`}</span>` : ""}</div>
  ${p.max ? `<div style="height:8px;border-radius:999px;background:#E6F4EA;overflow:hidden"><i style="display:block;height:100%;width:${Math.min(100, Math.round(p.going / p.max * 100))}%;background:${p.going >= p.max ? "#B3261E" : "#137333"};border-radius:999px"></i></div>` : ""}
  <div class="m">${S.whoSee}</div>
</div>` : ""}
<div class="box">
  <h2>${S.org}</h2>
  <div class="row">${org.kind === "gruppo" ? `<div class="avatar">${p.community_avatar ? `<img src="${esc(p.community_avatar)}" alt="" width="40" height="40" loading="lazy">` : esc(org.name[0].toUpperCase())}</div><div><a class="n" href="${esc(org.url)}">${esc(org.name)}</a><div class="s">${S.groupOn}</div></div>`
    : org.kind === "club" ? `<div><div class="n">${esc(org.name)}</div><div class="s">${S.council}</div></div>`
    : `<div class="avatar">${esc(org.name[0].toUpperCase())}</div><div><div class="n">${esc(org.name)}</div><div class="s">${S.organises}</div></div>`}</div>
  ${p.admins.map(n => `<div class="row"><div class="avatar" style="background:var(--tint);color:var(--blue)">${esc(n[0].toUpperCase())}</div><div><div class="n">${esc(n)}</div><div class="s">${S.collab}</div></div></div>`).join("\n  ")}
${p.co.length ? `<div class="box"><h2>${S.with}</h2><div class="tags">${p.co.map(slug => { const c = groups.find(x => x.slug === slug); return c ? `<a href="${esc(groupUrl(c))}">${c.emoji || "👥"} ${esc(c.name)}</a>` : ""; }).join("")}</div></div>` : ""}
</div>
<div class="cta">
  ${p.isPast ? "" : joinBtn}
  <a class="btn ghost" href="${MAP_URL}">${S.allEvents}</a>
  ${external && p.isPast ? `<a class="lnk" href="${esc(p.source_url)}" rel="noopener nofollow">${S.official}</a>` : ""}
</div>
${p.isPast ? "" : nearby}
${faqHtml(faq)}
${venue ? `<p class="m"><a class="lnk" href="${rel(venueUrl(venue))}">${E ? `All events at ${esc(venue.nome)}` : `Tutti gli eventi al ${esc(venue.nome)}`} (${venue.list.filter(x => !x.isPast).length})</a></p>` : ""}
${sim.length ? `<h2>${S.similar}</h2>${listHtml(sim)}` : ""}
`;
  // Logged-in visitors (session in storage, same key as app.js) jump to the app page, which has join state, faces and
  // live counts; crawlers and visitors without an account have empty storage and stay on this static page.
  // A shared link carries ?id= of the exact date (app.js eventUrl, 16/12/2026): if it is another date with the same
  // title, everyone (logged or not) goes to that event's app page, never to this page's nearest date.
  const appScript = `<script>(function(){try{var q=(location.search.match(/[?&]id=([0-9a-f-]{36})(?:&|$)/)||[])[1];if(q&&q!=="${esc(p.id)}"){location.replace("${APP}/evento.html?id="+q);return;}${p.isPast ? "" : `var s=JSON.parse(localStorage.getItem("anyplans_session")||sessionStorage.getItem("anyplans_session")||"null");if(s&&s.access_token)location.replace("${APP}/evento.html?id=${esc(p.id)}");`}}catch(_){}})();</script>`;
  const mapHead = appScript + (hasMap ? `<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/maplibre-gl/4.7.1/maplibre-gl.min.css">` : "");
  const mapScript = hasMap ? `<script src="https://cdnjs.cloudflare.com/ajax/libs/maplibre-gl/4.7.1/maplibre-gl.min.js"></script>
<script>
  (function(){ var lat = ${Number(p.lat)}, lng = ${Number(p.lng)};
    var map = new maplibregl.Map({ container: "map", style: "https://tiles.openfreemap.org/styles/liberty", center: [lng, lat], zoom: 14.5, interactive: false, attributionControl: false });
    var el = document.createElement("div");
    el.style.cssText = "width:40px;height:40px;background:#1B4FD8;border-radius:999px;display:flex;align-items:center;justify-content:center;font-size:19px;box-shadow:0 1px 5px rgba(0,0,0,.2)";
    el.textContent = ${JSON.stringify(p.emoji || "📍")};
    new maplibregl.Marker({ element: el }).setLngLat([lng, lat]).addTo(map);
  })();
</script>` : "";
  const nearbyScript = nearby ? NEARBY_SCRIPT(E, CITY) : "";
  const relScript = p.isPast ? "" : `<script>
  (function(){ var el = document.querySelector(".rel"), day = document.querySelector(".rel-day"); if (!el) return;
    var s = new Date(el.dataset.start), e = el.dataset.end ? new Date(el.dataset.end) : new Date(s.getTime() + 3 * 3600e3), now = new Date();
    var d0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()), diffDays = Math.round((new Date(s.getFullYear(), s.getMonth(), s.getDate()) - d0) / 864e5);
    var T = ${JSON.stringify(E ? { today: "Today · ", tomorrow: "Tomorrow · ", now: "happening now", in: "in ", day: " day", days: " days" } : { today: "Oggi · ", tomorrow: "Domani · ", now: "in corso adesso", in: "tra ", day: " giorno", days: " giorni" })};
    if (day) day.textContent = diffDays === 0 ? T.today : diffDays === 1 ? T.tomorrow : "";
    var min = Math.round((s - now) / 60000), txt = "";
    if (now >= s && now <= e) { txt = T.now; el.classList.add("now"); }
    else if (min > 0 && min < 60) txt = T.in + min + " min";
    else if (min > 0 && min < 1440) { var h = Math.floor(min / 60), m = min % 60; txt = T.in + h + " h" + (m ? " " + m + " min" : ""); }
    else if (min > 0 && diffDays <= 7) txt = T.in + diffDays + (diffDays === 1 ? T.day : T.days);
    el.textContent = txt ? "· " + txt : "";
  })();
</script>`;
  return layout({ vecchio: vecchioDi(p), title, description: descr, url, image, jsonLd: [eventJsonLd(p, url), faqLd(faq)].filter(Boolean).join("\n"), body: body + mapScript + relScript + nearbyScript, ogType: "article", modified: p.updated, head: mapHead,
    alt: EN_EVENTI ? inLocale(E ? "it" : "en", () => eventUrl(p)) : null });
}

// ── run club (0070: community.sport = 'running' | 'walking', community_schedule) ────────────
const WEEKDAYS_IT = ["Lunedì", "Martedì", "Mercoledì", "Giovedì", "Venerdì", "Sabato", "Domenica"];
// day names in the active language. Il Proxy deve dire anche quali indici esistono (has): senza, .map e
// .filter su WEEKDAYS saltavano tutti e sette i giorni (il bersaglio è un array vuoto) e la pagina dei run
// club mostrava solo i club "senza giorno fisso": 11 su 26, gli altri spariti (trovato il 4/10/2026)
const WEEKDAYS = new Proxy([], { get: (_, k) => L.days[k], has: (_, k) => k in L.days });
const isRunClub = g => g.sport === "running" || g.sport === "walking";
const runClubs = groups.filter(isRunClub);
const hhmm = t => String(t || "").slice(0, 5);
const initial = g => `<span class="ini">${esc((g.name || "?").trim()[0].toUpperCase())}</span>`;
const logoHtml = g => g.avatar_url ? `<img src="${esc(g.avatar_url)}" alt="" width="56" height="56" loading="lazy">` : initial(g);
function costChip(g, sch) {
  const txt = ((sch || []).map(x => x.note || "").join(" ") + " " + (g.description || "")).toLowerCase();
  if (/tesseramento|€|euro|a pagamento|rimborso/.test(txt)) return `<span class="cost">${en() ? "Membership or fee" : "Tesseramento o quota"}</span>`;
  if (/gratis|gratuit/.test(txt)) return `<span class="cost">${L.free}</span>`;
  return "";
}
const IG_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.3" cy="6.7" r="1" fill="currentColor" stroke="none"/></svg>';
const WA_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20 L5.3 15.9 A8.5 8.5 0 1 1 8.4 18.9 Z"/><path d="M9 9.5 c0 3 2.5 5.5 5.5 5.5 l1.2-1.4 -1.8-1 -0.9 0.9 c-1.2-0.5-2-1.3-2.5-2.5 l0.9-0.9 -1-1.8 Z" fill="currentColor" stroke="none"/></svg>';
const igLink = g => g.instagram_handle ? `<a class="ig" href="https://instagram.com/${esc(String(g.instagram_handle).replace(/^@/, ""))}" rel="noopener" aria-label="${en() ? "Instagram of" : "Instagram di"} ${esc(g.name)}">${IG_SVG}@${esc(String(g.instagram_handle).replace(/^@/, ""))}</a>` : "";
const waLink = g => g.whatsapp_url ? `<a class="ig wa" href="${esc(g.whatsapp_url)}" rel="noopener" aria-label="${en() ? "WhatsApp group of" : "Gruppo WhatsApp di"} ${esc(g.name)}">${WA_SVG}WhatsApp</a>` : "";
function meetLine(x) { return `${WEEKDAYS[x.weekday]} · <b>${esc(hhmm(x.start_time))}</b>${x.meeting_point_text ? ` · ${esc(x.meeting_point_text)}` : ""}`; }
function rcCard(g, x) {
  const sch = schedules.filter(s => s.community_slug === g.slug);
  const when = x ? `<div class="when">${meetLine(x)}</div>`
                 : sch.length ? `<div class="when">${sch.slice(0, 2).map(meetLine).join("<br>")}</div>`
                 : `<div class="when unknown">${en() ? "Day and time: ask on Instagram" : "Giorno e orario: chiedi su Instagram"}</div>`;
  return `<div class="rc"><div class="logo">${logoHtml(g)}</div><div class="body"><div class="name">${esc(g.name)}</div>${when}</div><div class="foot">${costChip(g, sch)}${igLink(g)}${waLink(g)}</div><a class="go" href="${esc(groupUrl(g))}">${en() ? "See the group" : "Vedi il gruppo"}</a></div>`;
}
const FAQ = [
  { q: "Devo essere allenato per correre con un run club a Bergamo?", a: "No. Quasi tutti i run club di Bergamo sono aperti a chiunque: si corre a ritmo tranquillo e spesso ci sono più gruppi per passo. Basta presentarsi al ritrovo con scarpe da corsa. Se non hai mai corso, Fun Run a Calcinate è un vero corso per imparare, e Sabato alla Trucca è pensato anche per chi cammina." },
  { q: "Quanto costa entrare in un run club?", a: "Nella maggior parte dei casi niente: ci si presenta e si corre. Alcuni gruppi chiedono un tesseramento annuale (per esempio i Podisti Insonni, 35 euro) o una quota per l'assicurazione. Nella pagina di ogni club trovi scritto se è gratis." },
  { q: "Che giorno e a che ora si corre?", a: "Ogni club ha il suo giorno fisso: il lunedì PTRUNBG alle 18:15 al parco della Trucca e MRCBG alle 18:45 a Osio Sotto, il martedì Le Scalette del Martedì alle 19, il mercoledì Cor Run alle 18:45 alla Trucca, il sabato mattina Sabato alla Trucca. L'elenco completo per giorno è in cima a questa pagina." },
  { q: "Quanti chilometri si fanno?", a: "Di solito tra i 5 e i 10 chilometri, in un'ora circa. Le uscite in pista (giovedì ad Azzano, mercoledì a Mozzo) sono allenamenti più strutturati; le uscite del fine settimana possono essere più lunghe. Ogni club lo scrive nel ritrovo." },
  { q: "Devo iscrivermi prima?", a: "Quasi mai. Per sapere se il gruppo esce davvero quella settimana, il posto giusto è il gruppo WhatsApp o la pagina Instagram del club, che trovi nella sua pagina qui su anyplans. Se ti registri su anyplans puoi dire che ci vai e vedere chi altro viene." },
  { q: "Qual è il run club più grande di Bergamo?", a: "Dipende da cosa cerchi: Runners Bergamo è la società storica con più gruppi di allenamento e gare organizzate, Cor Run e WeRunBergamo sono i gruppi serali più frequentati in città, PTRUNBG e MRCBG i più regolari del lunedì. Tutti e ventiquattro sono in questa pagina." },
];
const FAQ_EN = [
  { q: "Do I need to be fit to run with a running club in Bergamo?", a: "No. Almost every run club in Bergamo is open to anyone: the pace is easy and there are often several groups by pace. Just show up at the meeting point with running shoes. If you have never run, Fun Run in Calcinate is a real beginners' course, and Sabato alla Trucca also welcomes walkers." },
  { q: "How much does it cost to join a run club?", a: "In most cases nothing: you show up and run. Some clubs ask for a yearly membership (for example Podisti Insonni, 35 euros) or a fee for the insurance. Each club's page says whether it is free." },
  { q: "Which day and what time do they run?", a: "Every club has its fixed day: on Monday PTRUNBG at 18:15 at Trucca park and MRCBG at 18:45 in Osio Sotto, on Tuesday Le Scalette del Martedì at 19:00, on Wednesday Cor Run at 18:45 at the Trucca, on Saturday morning Sabato alla Trucca. The full list by day is at the top of this page." },
  { q: "How many kilometres do they run?", a: "Usually between 5 and 10 kilometres, in about an hour. Track sessions (Thursday in Azzano, Wednesday in Mozzo) are more structured workouts; weekend runs can be longer. Each club writes it in its meeting point." },
  { q: "Do I need to register first?", a: "Almost never. To know whether the group really goes out that week, the right place is the club's WhatsApp group or Instagram page, which you find on its page here on anyplans. If you sign up on anyplans you can say you're going and see who else is coming." },
  { q: "I'm visiting Bergamo: can I join a run for one evening?", a: "Yes, that is exactly how these clubs work: nobody expects you to come back every week. Pick the day, show up at the meeting point a few minutes early, say hello. The run usually ends with a drink together." },
];
function runningHub() { return en() ? runningHubEn() : runningHubIt(); }
function runningHubEn() {
  const url = runningUrl();
  const title = `Run clubs in ${CITY_NAME}: ${runClubs.length} running groups, free | anyplans`;
  const lead = `Every run club and running group in ${CITY_NAME} and its province, with a group run almost every evening: pick the day, show up, run with others. Almost all of them are free, open to visitors, with no registration.`;
  const descr = cut(lead, 160);
  const byDay = L.days.map((d, i) => ({ d, i, rows: schedules.filter(s => s.weekday === i && runClubs.some(g => g.slug === s.community_slug)) }));
  const withDay = new Set(schedules.map(s => s.community_slug));
  const noDay = runClubs.filter(g => !withDay.has(g.slug));
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: `Running clubs in ${CITY_NAME}`, url,
    itemListElement: runClubs.map((g, i) => ({ "@type": "ListItem", position: i + 1, url: groupUrl(g), name: g.name })) });
  const body = `
${crumbs([["anyplans", L.home], [CITY_NAME, rel(hubUrl())], ["Groups", rel(groupsUrl())], ["Running clubs", null]])}
<h1>Running clubs in ${esc(CITY_NAME)}: run with a group, any day of the week</h1>
<p class="lead">${esc(lead)}</p>
<div class="rc-days">${byDay.map(x => `<a href="${x.rows.length ? rel(dayUrl(x.i)) : "#"}"${x.rows.length ? "" : ' aria-disabled="true"'}>${x.d}</a>`).join("")}${noDay.length ? `<a href="#others">No fixed day</a>` : ""}</div>
${byDay.filter(x => x.rows.length).map(x => `
<div class="rc-day" id="${x.d.toLowerCase()}"><h2><a href="${rel(dayUrl(x.i))}" style="color:inherit">${x.d}</a></h2><span class="n">${x.rows.length} ${x.rows.length === 1 ? "meeting point" : "meeting points"}</span></div>
<div class="rc-grid">${x.rows.map(r => rcCard(runClubs.find(g => g.slug === r.community_slug), r)).join("\n")}</div>`).join("\n")}
${noDay.length ? `
<div class="rc-day" id="others"><h2>No fixed day</h2><span class="n">${noDay.length}</span></div>
<p class="lead">They go out when they decide on the spot: the day is on their Instagram page.</p>
<div class="rc-grid">${noDay.map(g => rcCard(g, null)).join("\n")}</div>` : ""}
<div class="cta"><a class="btn" href="${MAP_URL}">See all events</a><a class="btn ghost" href="${APP}/login.html">Do you run a club? Create your group</a></div>
<div class="box"><h2>How a run club works</h2>
<p>A run club is a group of people who meet at a fixed time and place to run together, usually once a week. It is not a sports club: no races, no rankings, no compulsory membership (unless stated), and you don't need to be trained. The pace is easy, often in several groups by speed, and nobody is left behind. At the end, almost always, a drink together.</p>
<p>In ${esc(CITY_NAME)} and its province there are ${runClubs.length} run clubs: from Monday at Trucca park (PTRUNBG) and in Osio Sotto (MRCBG), to Tuesday on the steps of Città Alta, to Wednesday with Cor Run, up to Saturday morning. Above you find them by day; on each club's page there are the meeting point, the next runs and the Instagram and WhatsApp contacts. This page updates itself every night.</p></div>
${faqHtml(FAQ_EN)}
`;
  return { html: layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(FAQ_EN), body, alt: inLocale("it", runningUrl) }), lastmod: NOW };
}
function runningHubIt() {
  const url = runningUrl();
  const T = TESTI.running_club || {};
  const titolo = (T.titolo || "").replace("{citta}", CITY_NAME);
  const title = cut(titolo || `Run club a ${CITY_NAME}: ${runClubs.length} gruppi di corsa`, 49) + " | anyplans";
  const descr = cut(T.sotto || `${runClubs.length} run club a ${CITY_NAME} e provincia, uno quasi ogni sera: scegli il giorno, vai, corri insieme ad altri. Quasi tutti gratis.`, 160);
  const byDay = WEEKDAYS.map((d, i) => ({ d, i, rows: schedules.filter(s => s.weekday === i && runClubs.some(g => g.slug === s.community_slug)) }));
  const withDay = new Set(schedules.map(s => s.community_slug));
  const noDay = runClubs.filter(g => !withDay.has(g.slug));
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: `Running club a ${CITY_NAME}`, url,
    itemListElement: runClubs.map((g, i) => ({ "@type": "ListItem", position: i + 1, url: groupUrl(g), name: g.name })) });
  const body = `
${crumbs([["anyplans", "/"], [CITY_NAME, rel(hubUrl())], ["Gruppi", rel(groupsUrl())], ["Running club", null]])}
<h1>${esc(titolo || `Run club a ${CITY_NAME} e provincia`)}</h1>
<p class="lead">${esc(T.sotto || descr)}</p>
<div class="rc-days">${byDay.map(x => `<a href="${x.rows.length ? rel(dayUrl(x.i)) : "#"}"${x.rows.length ? "" : ' aria-disabled="true"'}>${x.d}</a>`).join("")}${noDay.length ? `<a href="#altri">Senza giorno fisso</a>` : ""}</div>
${byDay.filter(x => x.rows.length).map(x => `
<div class="rc-day" id="${x.d.toLowerCase()}"><h2><a href="${rel(dayUrl(x.i))}" style="color:inherit">${x.d}</a></h2><span class="n">${x.rows.length} ${x.rows.length === 1 ? "ritrovo" : "ritrovi"}</span></div>
<div class="rc-grid">${x.rows.map(r => rcCard(runClubs.find(g => g.slug === r.community_slug), r)).join("\n")}</div>`).join("\n")}
${noDay.length ? `
<div class="rc-day" id="altri"><h2>Senza giorno fisso</h2><span class="n">${noDay.length}</span></div>
<p class="lead">Escono quando decidono sul momento: il giorno lo trovi sulla loro pagina Instagram.</p>
<div class="rc-grid">${noDay.map(g => rcCard(g, null)).join("\n")}</div>` : ""}
<div class="cta"><a class="btn" href="${MAP_URL}">Vedi tutti gli eventi</a><a class="btn ghost" href="${APP}/login.html">Organizzi un run club? Crea il tuo gruppo</a></div>
<div class="box"><h2>Come funziona un run club</h2>
<p>Un run club è un gruppo di persone che si trova a un'ora e in un posto fissi per correre insieme, di solito una volta a settimana. Non è una società sportiva: non ci sono gare, classifiche o tesseramenti obbligatori (salvo dove indicato), e non serve essere allenati. Si corre a ritmo tranquillo, spesso in più gruppi per passo, e chi va piano non resta indietro. Alla fine, quasi sempre, si beve qualcosa insieme.</p>
<p>A ${esc(CITY_NAME)} e provincia i run club sono ${runClubs.length}: dal lunedì al parco della Trucca (PTRUNBG) e a Osio Sotto (MRCBG), al martedì sulle scalette di Città Alta, al mercoledì con Cor Run, fino al sabato mattina. Qui sopra li trovi per giorno; nella pagina di ogni club ci sono il ritrovo, le prossime uscite e i contatti Instagram e WhatsApp. Questa pagina si aggiorna da sola ogni notte.</p></div>
${faqHtml(FAQ)}
`;
  return { html: layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(FAQ), body, alt: inLocale("en", runningUrl) }), lastmod: NOW };
}

function runningDayPage(i) { return en() ? runningDayPageEn(i) : runningDayPageIt(i); }
function runningDayPageEn(i) {
  const d = L.days[i], rows = schedules.filter(x => x.weekday === i && runClubs.some(g => g.slug === x.community_slug));
  const url = dayUrl(i);
  const names = rows.map(r => r.community_name).join(", ");
  const title = `Run clubs in ${CITY_NAME} on ${d}: ${rows.length} ${rows.length === 1 ? "group" : "groups"} | anyplans`;
  const descr = cut(`Group runs in ${CITY_NAME} on ${d}: ${names}. Time, meeting point, Instagram and WhatsApp of every run club. Free, open to everyone, every week.`, 160);
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: `Run clubs in ${CITY_NAME} on ${d}`, url,
    itemListElement: rows.map((r, k) => ({ "@type": "ListItem", position: k + 1, url: groupUrl({ slug: r.community_slug }), name: r.community_name })) });
  const sorted = rows.slice().sort((a, b) => hhmm(a.start_time).localeCompare(hhmm(b.start_time)));
  const faq = [
    { q: `Which run clubs go out on ${d} in ${CITY_NAME}?`, a: `On ${d} in ${CITY_NAME} and its province ${rows.length === 1 ? "1 run club goes" : `${rows.length} run clubs go`} out: ${joinIt(sorted.map(r => `${r.community_name} at ${hhmm(r.start_time)}${r.meeting_point_text ? ` from ${r.meeting_point_text}` : ""}`))}.` },
    { q: `What time do they run on ${d} in ${CITY_NAME}?`, a: sorted.length === 1 ? `At ${hhmm(sorted[0].start_time)}, with ${sorted[0].community_name}.` : `The first meeting point is at ${hhmm(sorted[0].start_time)} (${sorted[0].community_name}), the last at ${hhmm(sorted[sorted.length - 1].start_time)} (${sorted[sorted.length - 1].community_name}). Each run lasts about an hour.` },
    { q: `Do I need to register or to be fit to run on ${d}?`, a: `No. Show up at the meeting point with running shoes: the pace is easy and nobody is left behind. To know whether the group really goes out that week, write on its WhatsApp group or on Instagram, which you find on the club's page on anyplans.` },
  ];
  const body = `
${crumbs([["anyplans", L.home], [CITY_NAME, rel(hubUrl())], ["Running clubs", rel(runningUrl())], [d, null]])}
<h1>Run clubs in ${esc(CITY_NAME)} on <span>${d}</span></h1>
<p class="lead">${rows.length} ${rows.length === 1 ? "group goes" : "groups go"} out to run together on ${d} in ${esc(CITY_NAME)} and its province. Pick the most convenient time and place, show up at the meeting point with running shoes: no registration, no training needed.</p>
<div class="rc-days">${L.days.map((x, k) => `<a href="${rel(dayUrl(k))}"${k === i ? ' class="on"' : ""}>${x}</a>`).join("")}</div>
<div class="rc-grid">${rows.map(r => rcCard(runClubs.find(g => g.slug === r.community_slug), r)).join("\n")}</div>
<div class="box"><h2>Running on ${d} in ${esc(CITY_NAME)}</h2>
<p>${rows.map(r => `<b>${esc(r.community_name)}</b> at ${esc(hhmm(r.start_time))}${r.meeting_point_text ? ` from ${esc(r.meeting_point_text)}` : ""}${r.note ? ` (${esc(r.note)})` : ""}`).join("; ")}. Each run lasts about an hour; the group sets the pace, and nobody is left behind. If it is your first time, write on the club's WhatsApp group or Instagram to know whether they go out that week.</p>
<p><a href="${rel(runningUrl())}">All the running clubs of ${esc(CITY_NAME)}, by day →</a></p></div>
${faqHtml(faq)}
`;
  return { html: layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body, alt: inLocale("it", () => dayUrl(i)) }), lastmod: NOW };
}
function runningDayPageIt(i) {
  const d = WEEKDAYS[i], rows = schedules.filter(x => x.weekday === i && runClubs.some(g => g.slug === x.community_slug));
  const url = dayUrl(i);
  const names = rows.map(r => r.community_name).join(", ");
  const title = `Run club a ${CITY_NAME} il ${d.toLowerCase()}: ${rows.length} ${rows.length === 1 ? "gruppo" : "gruppi"} | anyplans`;
  const descr = cut(`Correre in gruppo a ${CITY_NAME} il ${d.toLowerCase()}: ${names}. Orario, punto di ritrovo, Instagram e WhatsApp di ogni run club. Gratis, aperti a tutti, ogni settimana.`, 160);
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: `Run club a ${CITY_NAME} il ${d.toLowerCase()}`, url,
    itemListElement: rows.map((r, k) => ({ "@type": "ListItem", position: k + 1, url: groupUrl({ slug: r.community_slug }), name: r.community_name })) });
  const sorted = rows.slice().sort((a, b) => hhmm(a.start_time).localeCompare(hhmm(b.start_time)));
  const faq = [
    { q: `Quali run club escono il ${d.toLowerCase()} a ${CITY_NAME}?`, a: `Il ${d.toLowerCase()} a ${CITY_NAME} e provincia escono ${rows.length} run club: ${joinIt(sorted.map(r => `${r.community_name} alle ${hhmm(r.start_time)}${r.meeting_point_text ? ` a ${r.meeting_point_text}` : ""}`))}.` },
    { q: `A che ora si corre il ${d.toLowerCase()} a ${CITY_NAME}?`, a: sorted.length === 1 ? `Alle ${hhmm(sorted[0].start_time)}, con ${sorted[0].community_name}.` : `Il primo ritrovo è alle ${hhmm(sorted[0].start_time)} (${sorted[0].community_name}), l'ultimo alle ${hhmm(sorted[sorted.length - 1].start_time)} (${sorted[sorted.length - 1].community_name}). Ogni uscita dura circa un'ora.` },
    { q: `Devo iscrivermi o essere allenato per correre il ${d.toLowerCase()}?`, a: `No. Ti presenti al ritrovo con le scarpe da corsa: si corre a ritmo tranquillo e chi va piano non resta indietro. Per sapere se quella settimana il gruppo esce davvero, scrivi sul suo gruppo WhatsApp o su Instagram, che trovi nella pagina del club su anyplans.` },
  ];
  const body = `
${crumbs([["anyplans", "/"], [CITY_NAME, rel(hubUrl())], ["Running club", rel(runningUrl())], [d, null]])}
<h1>Run club a ${esc(CITY_NAME)} il <span>${d.toLowerCase()}</span></h1>
<p class="lead">${rows.length} ${rows.length === 1 ? "gruppo esce" : "gruppi escono"} a correre insieme il ${d.toLowerCase()} a ${esc(CITY_NAME)} e provincia. Scegli l'orario e il posto più comodo, presentati al ritrovo con le scarpe da corsa: non serve iscriversi né essere allenati.</p>
<div class="rc-days">${L.days.map((x, k) => `<a href="${rel(dayUrl(k))}"${k === i ? ' class="on"' : ""}>${x}</a>`).join("")}</div>
<div class="rc-grid">${rows.map(r => rcCard(runClubs.find(g => g.slug === r.community_slug), r)).join("\n")}</div>
<div class="box"><h2>Correre il ${d.toLowerCase()} a ${esc(CITY_NAME)}</h2>
<p>${rows.map(r => `<b>${esc(r.community_name)}</b> alle ${esc(hhmm(r.start_time))}${r.meeting_point_text ? ` a ${esc(r.meeting_point_text)}` : ""}${r.note ? ` (${esc(r.note.toLowerCase())})` : ""}`).join("; ")}. Ogni uscita dura circa un'ora; il ritmo lo fa il gruppo, e chi va piano non resta indietro. Se è la prima volta, scrivi sul gruppo WhatsApp o su Instagram del club per sapere se quella settimana si esce.</p>
<p><a href="${rel(runningUrl())}">Tutti i running club di ${esc(CITY_NAME)}, per giorno →</a></p></div>
${faqHtml(faq)}
`;
  return { html: layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body, alt: inLocale("en", () => dayUrl(i)) }), lastmod: NOW };
}

// ── group pages ───────────────────────────────────────────────────────────────
function groupPage(g) {
  const url = groupUrl(g);
  const evs = pages.filter(p => p.community_slug === g.slug || p.co.includes(g.slug)).sort(byDate);
  const up = evs.filter(p => !p.isPast), past = evs.filter(p => p.isPast).reverse().slice(0, 20);
  const t = tipo(g.category); // group category is a site category, not a sport: fall back to emoji from the group
  const emoji = g.emoji || "👥";
  const E = en(), city = cap(g.city || CITY_NAME);
  let title = cut(E ? `${g.name}: group in ${city}` : `${g.name}: gruppo a ${city}`, 49) + " | anyplans";
  let descr = cut(E ? `${g.name} is a group on anyplans in ${city}${up.length ? ` with ${up.length} upcoming ${up.length === 1 ? "event" : "events"}` : ""}. ${g.description || ""}`
    : `${g.name} è un gruppo su anyplans a ${city}${up.length ? ` con ${up.length} ${up.length === 1 ? "evento in programma" : "eventi in programma"}` : ""}. ${g.description || ""}`, 160);
  const image = g.avatar_url || OG_DEFAULT;
  const sch = schedules.filter(s => s.community_slug === g.slug);
  const faq = groupFaq(g, sch, up);
  // run club: titolo e descrizione con le parole che la gente cerca ("running club Bergamo", "run club Bergamo", "corsa di gruppo")
  if (isRunClub(g) && E) {
    const when = sch.length ? `every ${L.days[sch[0].weekday]} at ${hhmm(sch[0].start_time)}${sch[0].meeting_point_text ? " · " + sch[0].meeting_point_text : ""}` : "";
    const baseT = `${g.name}: ${g.sport === "walking" ? "walking group" : "running club"} in ${CITY_NAME}`, withDay = baseT + (when ? ", " + when.split(" · ")[0] : "");
    title = (withDay.length <= 49 ? withDay : cut(baseT, 49)) + " | anyplans";
    descr = cut(`${g.name}, ${g.sport === "walking" ? "walking group" : "run club"} in ${CITY_NAME} and its province${when ? ": they run " + when : ""}. ${g.description || "Group runs, nobody runs alone."} All the running clubs of Bergamo on anyplans.`, 160);
  } else if (isRunClub(g)) {
    const when = sch.length ? `ogni ${WEEKDAYS[sch[0].weekday].toLowerCase()} alle ${hhmm(sch[0].start_time)}${sch[0].meeting_point_text ? " · " + sch[0].meeting_point_text : ""}` : "";
    const baseT = `${g.name}: ${g.sport === "walking" ? "camminate di gruppo" : "running club"} a ${CITY_NAME}`, withDay = baseT + (when ? ", " + when.split(" · ")[0] : "");
    title = (withDay.length <= 49 ? withDay : cut(baseT, 49)) + " | anyplans";
    descr = cut(`${g.name}, ${g.sport === "walking" ? "gruppo di camminata" : "run club"} a ${CITY_NAME} e provincia${when ? ": si corre " + when : ""}. ${g.description || "Corsa di gruppo, nessuno corre da solo."} Tutti i running club di Bergamo su anyplans.`, 160);
  }
  const S = E ? { groups: "Groups", verified: "Verified group", outOf: "out of 5", rev1: "review", revN: "reviews", about: "About us", descNote: "As written by the group, in Italian.", follow: "Follow the group", wa: "WhatsApp group",
      all: "See all events", next: "Upcoming events", none: "No upcoming events", empty: "When the group publishes an event, it appears here.", past: "Past events", others: `Other run clubs in ${esc(CITY_NAME)}`, allRc: "All the running clubs" }
    : { groups: "Gruppi", verified: "Gruppo verificato", outOf: "su 5", rev1: "recensione", revN: "recensioni", about: "Chi siamo", descNote: "", follow: "Segui il gruppo", wa: "Gruppo WhatsApp",
      all: "Vedi tutti gli eventi", next: "Prossimi eventi", none: "Nessun evento in programma", empty: "Quando il gruppo pubblica un evento, compare qui.", past: "Eventi già passati", others: `Altri run club a ${esc(CITY_NAME)}`, allRc: "Tutti i running club" };
  const ld = jsonld({ "@context": "https://schema.org", "@type": isRunClub(g) ? "SportsOrganization" : "Organization", name: g.name, url,
    ...(isRunClub(g) ? { sport: g.sport === "walking" ? "Walking" : "Running" } : {}),
    ...(g.avatar_url ? { logo: g.avatar_url } : {}), ...(g.description ? { description: cut(g.description, 300) } : {}),
    ...(g.instagram_handle ? { sameAs: [`https://instagram.com/${String(g.instagram_handle).replace(/^@/, "")}`] } : {}),
    address: { "@type": "PostalAddress", addressLocality: cap(g.city || CITY_NAME), addressCountry: "IT" } });
  const body = `
${crumbs([["anyplans", L.home], [CITY_NAME, rel(hubUrl())], [S.groups, rel(groupsUrl())], [g.name, null]])}
<div class="row"><div class="avatar" style="width:64px;height:64px;font-size:26px${g.avatar_url ? "" : ";background:var(--tint)"}">${g.avatar_url ? `<img src="${esc(g.avatar_url)}" alt="" width="64" height="64">` : isRunClub(g) ? initial(g) : emoji}</div>
  <div><h1>${esc(g.name)}</h1><div class="s">${esc(city)}${g.is_verified ? ` · ${S.verified}` : ""}${g.review_count > 0 && g.review_avg != null ? ` · ${esc(E ? String(g.review_avg) : String(g.review_avg).replace(".", ","))} ${S.outOf} (${g.review_count} ${g.review_count === 1 ? S.rev1 : S.revN})` : ""}</div></div></div>
<p class="lead">${esc(groupSummary(g, sch, up))}</p>
${g.description ? `<div class="box"><h2>${S.about}</h2>${S.descNote ? `<div class="m">${S.descNote}</div>` : ""}<div class="desc">${esc(g.description)}</div></div>` : ""}
<div class="cta"><a class="btn" href="${APP}/community.html?slug=${esc(g.slug)}">${S.follow}</a>${g.instagram_handle ? `<a class="btn ghost ico" href="https://instagram.com/${esc(String(g.instagram_handle).replace(/^@/, ""))}" rel="noopener">${IG_SVG}Instagram</a>` : ""}${g.whatsapp_url ? `<a class="btn ghost ico wa" href="${esc(g.whatsapp_url)}" rel="noopener">${WA_SVG}${S.wa}</a>` : ""}<a class="btn ghost" href="${MAP_URL}">${S.all}</a></div>
<h2>${up.length ? S.next : S.none}</h2>
${up.length ? listHtml(up) : `<p class="lead">${S.empty}</p>`}
${past.length ? `<h2>${S.past}</h2>${listHtml(past)}` : ""}
${faq ? faqHtml(faq) : ""}
${isRunClub(g) && runClubs.length > 1 ? `<h2>${S.others}</h2><div class="rc-grid">${runClubs.filter(o => o.slug !== g.slug).slice(0, 4).map(o => rcCard(o, null)).join("\n")}</div><div class="cta"><a class="btn ghost" href="${rel(runningUrl())}">${S.allRc}</a></div>` : ""}
`;
  const lastmod = evs.length ? new Date(Math.max(...evs.map(p => p.updated))) : NOW;
  return { html: layout({ title, description: descr, url, image, jsonLd: ld + (faq ? "\n" + faqLd(faq) : ""), body, modified: lastmod, alt: inLocale(E ? "it" : "en", () => groupUrl(g)) }), lastmod };
}
function groupSummary(g, sch, up) { return en() ? groupSummaryEn(g, sch, up) : groupSummaryIt(g, sch, up); }
function groupSummaryEn(g, sch, up) {
  const city = cap(g.city || CITY_NAME);
  const followers = g.follower_count > 0 ? ` ${g.follower_count} ${g.follower_count === 1 ? "person follows" : "people follow"} it on anyplans.` : "";
  const stars = g.review_count > 0 && g.review_avg != null ? ` Rated ${g.review_avg} out of 5 (${g.review_count} ${g.review_count === 1 ? "review" : "reviews"}).` : "";
  if (isRunClub(g)) {
    const kind = g.sport === "walking" ? "walking group" : "run club";
    const when = sch.length ? ` that goes out ${joinIt(sch.map(x => `on ${L.days[x.weekday]} at ${hhmm(x.start_time)}${x.meeting_point_text ? ` from ${x.meeting_point_text}` : ""}`))}` : " with no fixed day: the outings are announced on its channels";
    return `${g.name} is a ${kind} in ${city}${when}. Open to everyone, ${g.sport === "walking" ? "walking" : "running"} at an easy pace.${followers}${stars}`;
  }
  return `${g.name} is a group in ${city} that publishes its events on anyplans${up.length ? `: ${up.length} upcoming, ${up.length === 1 ? "" : "the next one "}${lc1(whenLabel(up[0]))}` : ", with no upcoming events at the moment"}.${followers}${stars}`;
}
function groupSummaryIt(g, sch, up) {
  const city = cap(g.city || CITY_NAME);
  const followers = g.follower_count > 0 ? ` ${g.follower_count} ${g.follower_count === 1 ? "persona lo segue" : "persone lo seguono"} su anyplans.` : "";
  const stars = g.review_count > 0 && g.review_avg != null ? ` Voto ${String(g.review_avg).replace(".", ",")} su 5 (${g.review_count} ${g.review_count === 1 ? "recensione" : "recensioni"}).` : "";
  if (isRunClub(g)) {
    const kind = g.sport === "walking" ? "gruppo di camminata" : "run club";
    const when = sch.length ? ` che esce ${joinIt(sch.map(x => `il ${WEEKDAYS[x.weekday].toLowerCase()} alle ${hhmm(x.start_time)}${x.meeting_point_text ? ` da ${x.meeting_point_text}` : ""}`))}` : " senza un giorno fisso: le uscite le annuncia sui suoi canali";
    return `${g.name} è un ${kind} di ${city}${when}. Aperto a tutti, ${g.sport === "walking" ? "si cammina" : "si corre"} a ritmo tranquillo.${followers}${stars}`;
  }
  return `${g.name} è un gruppo di ${city} che pubblica i suoi eventi su anyplans${up.length ? `: ${up.length} ${up.length === 1 ? "in programma, " + whenLabel(up[0]).toLowerCase() : "in programma, il prossimo " + whenLabel(up[0]).toLowerCase()}` : ", al momento senza eventi in programma"}.${followers}${stars}`;
}
const meetTxt = (sch) => joinIt([...new Set(sch.filter(x => x.meeting_point_text).map(x => x.meeting_point_text))]);
// questions answered from community_schedule, the events and the group's own texts (nothing invented)
function groupFaq(g, sch, up) { return en() ? groupFaqEn(g, sch, up) : groupFaqIt(g, sch, up); }
function groupFaqEn(g, sch, up) {
  const ig = g.instagram_handle ? `on Instagram (@${String(g.instagram_handle).replace(/^@/, "")})` : "";
  if (!isRunClub(g)) {
    const contacts = joinIt([g.whatsapp_url ? "on its WhatsApp group" : "", ig].filter(Boolean));
    return [
      { q: `What is ${g.name}?`, a: `${g.name} is a group in ${cap(g.city || CITY_NAME)} that organises events open to everyone and publishes them on anyplans.${g.description ? " In its own words (in Italian): " + cut(g.description, 220) : ""}` },
      { q: `When is the next event of ${g.name}?`, a: up.length ? `${up[0].title}, ${lc1(whenLabel(up[0]))}${evTown(up[0]) ? `, in ${evTown(up[0]).replace(/, $/, "")}` : ""}${up.length > 1 ? `. ${up.length} upcoming events in total: they are in the list above` : ""}.` : `At the moment ${g.name} has no upcoming events: when it publishes one, it appears on this page.` },
      { q: `How do I follow ${g.name}?`, a: `Sign up on anyplans with your email, open this page and press "Follow the group": its events appear among those of the groups you follow.` },
      { q: `How do I contact ${g.name}?`, a: contacts ? `Directly ${contacts}: the links are on this page.` : `From the page of one of its events on anyplans: say you're going and you see who organises it.` },
    ];
  }
  const walk = g.sport === "walking", inf = walk ? "walk" : "run";
  const contacts = joinIt([g.whatsapp_url ? "on the WhatsApp group" : "", ig].filter(Boolean)) || "through the contacts on this page";
  const meets = sch.map(x => `on ${L.days[x.weekday]} at ${hhmm(x.start_time)}${x.meeting_point_text ? ` from ${x.meeting_point_text}` : ""}${x.note ? ` (${x.note})` : ""}`);
  const txt = (sch.map(x => x.note || "").join(" ") + " " + (g.description || "")).toLowerCase();
  const cost = /tesseramento|€|euro|a pagamento|rimborso/.test(txt) ? `${g.name} asks for a membership or a fee: the details are in the group's description above (in Italian).`
    : /gratis|gratuit/.test(txt) ? `Nothing: ${walk ? "walking" : "running"} with ${g.name} is free, you show up at the meeting point and go.`
    : `The group doesn't say: most groups in ${CITY_NAME} are free, but ask ${contacts} before your first outing.`;
  return [
    { q: `When does ${g.name} ${inf}?`, a: meets.length ? `${g.name} meets ${joinIt(meets)}, every week. If they skip a week, they write it ${contacts}.` : `${g.name} has no published fixed day: it goes out when it decides, and you find the day ${contacts}.` },
    { q: `Where is the meeting point of ${g.name}?`, a: sch.some(x => x.meeting_point_text) ? `${meetTxt(sch)}${norm(meetTxt(sch)).includes(norm(g.city || CITY_NAME)) ? "" : `, in ${cap(g.city || CITY_NAME)} or in the province`}.` : `The group shares the meeting point ${contacts}.` },
    { q: `How much does it cost to ${inf} with ${g.name}?`, a: cost },
    { q: `Do I need to register to ${inf} with ${g.name}? I'm only in Bergamo for a few days.`, a: `Usually not, and one-off visitors are welcome: show up at the meeting point with ${walk ? "comfortable shoes" : "running shoes"} and ${inf} with the others, at an easy pace. If it is your first time, let them know ${contacts}. On anyplans you can follow the group and see the next outings.` },
  ];
}
function groupFaqIt(g, sch, up) {
  if (!isRunClub(g)) {
    const contacts = joinIt([g.whatsapp_url ? "sul suo gruppo WhatsApp" : "", g.instagram_handle ? `su Instagram (@${String(g.instagram_handle).replace(/^@/, "")})` : ""].filter(Boolean));
    return [
      { q: `Cos'è ${g.name}?`, a: `${g.name} è un gruppo di ${cap(g.city || CITY_NAME)} che organizza eventi aperti a tutti e li pubblica su anyplans.${g.description ? " " + cut(g.description, 220) : ""}` },
      { q: `Quando è il prossimo evento di ${g.name}?`, a: up.length ? `${up[0].title}, ${whenLabel(up[0]).toLowerCase()}, a ${placeShort(up[0])}${up.length > 1 ? `. In tutto ${up.length} eventi in programma: sono nella lista qui sopra` : ""}.` : `Al momento ${g.name} non ha eventi in programma: quando ne pubblica uno compare in questa pagina.` },
      { q: `Come seguo ${g.name}?`, a: `Ti registri su anyplans con la tua email, apri questa pagina e premi "Segui il gruppo": i suoi eventi ti compaiono tra quelli dei gruppi che segui.` },
      { q: `Come contatto ${g.name}?`, a: contacts ? `Direttamente ${contacts}: i collegamenti sono in questa pagina.` : `Dalla pagina di un suo evento su anyplans: dici che ci vai e vedi chi organizza.` },
    ];
  }
  const verb = g.sport === "walking" ? "cammina" : "corre", inf = g.sport === "walking" ? "camminare" : "correre";
  const contacts = joinIt([g.whatsapp_url ? "sul gruppo WhatsApp" : "", g.instagram_handle ? `su Instagram (@${String(g.instagram_handle).replace(/^@/, "")})` : ""].filter(Boolean)) || "sui contatti che trovi in questa pagina";
  const meets = sch.map(x => `il ${WEEKDAYS[x.weekday].toLowerCase()} alle ${hhmm(x.start_time)}${x.meeting_point_text ? ` a ${x.meeting_point_text}` : ""}${x.note ? ` (${x.note})` : ""}`);
  const txt = (sch.map(x => x.note || "").join(" ") + " " + (g.description || "")).toLowerCase();
  const cost = /tesseramento|€|euro|a pagamento|rimborso/.test(txt) ? `${g.name} chiede un tesseramento o una quota: i dettagli sono scritti nella descrizione del gruppo qui sopra.`
    : /gratis|gratuit/.test(txt) ? `Niente: ${inf} con ${g.name} è gratis, ci si presenta al ritrovo e si parte.`
    : `Il gruppo non lo indica: nella maggior parte dei gruppi di ${CITY_NAME} è gratis, ma chiedi ${contacts} prima della prima uscita.`;
  return [
    { q: `Quando si ${verb} con ${g.name}?`, a: meets.length ? `${g.name} si trova ${joinIt(meets)}, ogni settimana. Se una settimana salta, lo scrivono ${contacts}.` : `${g.name} non ha un giorno fisso pubblicato: esce quando decide, e il giorno lo trovi ${contacts}.` },
    { q: `Dov'è il ritrovo di ${g.name}?`, a: sch.some(x => x.meeting_point_text) ? `${meetTxt(sch)}${norm(meetTxt(sch)).includes(norm(g.city || CITY_NAME)) ? "" : `, a ${cap(g.city || CITY_NAME)} o in provincia`}.` : `Il punto di ritrovo lo comunica il gruppo ${contacts}.` },
    { q: `Quanto costa ${inf} con ${g.name}?`, a: cost },
    { q: `Devo iscrivermi per ${inf} con ${g.name}?`, a: `Di solito no: ti presenti al ritrovo con ${verb === "cammina" ? "scarpe comode" : "le scarpe da corsa"} e ${verb === "cammina" ? "cammini" : "corri"} con gli altri, a ritmo tranquillo. Se è la prima volta, avvisa ${contacts}. Su anyplans puoi seguire il gruppo e vedere le prossime uscite.` },
  ];
}
function groupsIndex() { return en() ? groupsIndexEn() : groupsIndexIt(); }
function groupsIndexEn() {
  const url = groupsUrl();
  const title = `Meet people in ${CITY_NAME}: ${groups.length} groups and clubs to join | anyplans`;
  const descr = cut(`Where to meet people in ${CITY_NAME}: ${groups.length} run clubs, sports groups, associations and communities that organise events open to everyone, visitors and expats included. Follow them and see their next plans.`, 160);
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: `Groups in ${CITY_NAME}`, url,
    itemListElement: groups.map((g, i) => ({ "@type": "ListItem", position: i + 1, url: groupUrl(g), name: g.name })) });
  const active = groups.filter(g => g.upcoming_count > 0).length;
  const faq = [
    { q: `What is a group on anyplans?`, a: `A group is an association, a club, a run club, a pro loco or a parish that organises events open to everyone and publishes them on anyplans. In ${CITY_NAME} and its province there are ${groups.length} groups${runClubs.length ? `, ${runClubs.length} of them run clubs` : ""}${active ? `; ${active} ${active === 1 ? "has" : "have"} upcoming events right now` : ""}.` },
    { q: `How do I follow a group?`, a: `Sign up on anyplans with your email, open the group's page and press "Follow the group": from then on its events appear among those of the groups you follow, and you see right away when it publishes a new one.` },
    { q: `How do I meet people in ${CITY_NAME}?`, a: `Join something that already happens every week: a run club (there ${runClubs.length === 1 ? "is" : "are"} ${runClubs.length} in ${CITY_NAME} and its province), a walk, a dinner, a town festival. On anyplans you see who organises it and who else is going before you show up, so you never arrive alone. It works for people who have just moved here, students and expats as much as for locals.` },
    { q: `I'm visiting ${CITY_NAME}: can I join these groups?`, a: `Yes. Run clubs, walks, dinners and festivals are open to everyone, for one evening too. Pick an event, say you're going and show up: you see in advance who organises it and who else is coming.` },
    { q: `How do I create a group for my association?`, a: `Sign up, choose "Create your group" and enter name, description and contacts. Then publish the dates: whoever follows you sees them on the map and can say they're going. Every group also gets a public page on anyplans, like these.` },
  ];
  const body = `
${crumbs([["anyplans", L.home], [CITY_NAME, rel(hubUrl())], ["Groups", null]])}
<h1>Groups in ${esc(CITY_NAME)}: meet people and join a community</h1>
<p class="lead">${esc(descr)}</p>
${runClubs.length >= 3 ? `<div class="cta"><a class="btn" href="${rel(runningUrl())}">🏃 Running clubs in ${esc(CITY_NAME)}: ${runClubs.length} groups</a></div>` : ""}
<div class="list">${groups.map(g => `<a class="card" href="${esc(groupUrl(g))}"><span class="em">${g.emoji || "👥"}</span><span><span class="t">${esc(g.name)}</span><br><span class="m">${esc(cap(g.city || CITY_NAME))}${g.upcoming_count > 0 ? ` · ${g.upcoming_count} upcoming ${g.upcoming_count === 1 ? "event" : "events"}` : ""}</span></span></a>`).join("\n")}</div>
<div class="cta"><a class="btn ghost" href="${APP}/login.html">Do you organise events? Create your group</a></div>
${faqHtml(faq)}
`;
  return layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body, alt: inLocale("it", groupsUrl) });
}
function groupsIndexIt() {
  const url = groupsUrl();
  const title = `Gruppi a ${CITY_NAME}: ${groups.length} comunità a cui unirti | anyplans`;
  const descr = cut(`I gruppi di ${CITY_NAME} su anyplans: associazioni, club e comunità che organizzano eventi aperti a tutti. Li segui e vedi i loro prossimi eventi.`, 160);
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: `Gruppi a ${CITY_NAME}`, url,
    itemListElement: groups.map((g, i) => ({ "@type": "ListItem", position: i + 1, url: groupUrl(g), name: g.name })) });
  const active = groups.filter(g => g.upcoming_count > 0).length;
  const faq = [
    { q: `Cos'è un gruppo su anyplans?`, a: `Un gruppo è un'associazione, un club, un run club, una pro loco o un oratorio che organizza eventi aperti a tutti e li pubblica su anyplans. A ${CITY_NAME} e provincia ci sono ${groups.length} gruppi${runClubs.length ? `, di cui ${runClubs.length} run club` : ""}${active ? `; ${active} ${active === 1 ? "ha" : "hanno"} eventi in programma adesso` : ""}.` },
    { q: `Come seguo un gruppo?`, a: `Ti registri su anyplans con la tua email, apri la pagina del gruppo e premi "Segui il gruppo": da quel momento i suoi eventi ti compaiono tra quelli dei gruppi che segui, e vedi subito quando ne pubblica uno nuovo.` },
    { q: `Come creo un gruppo per la mia associazione?`, a: `Ti registri, scegli "Crea il tuo gruppo" e inserisci nome, descrizione e contatti. Poi pubblichi le date: chi ti segue le vede sulla mappa e può dire che ci va. Ogni gruppo ha anche una pagina pubblica su anyplans, come queste.` },
  ];
  const body = `
${crumbs([["anyplans", "/"], [CITY_NAME, rel(hubUrl())], ["Gruppi", null]])}
<h1>Gruppi a ${esc(CITY_NAME)}</h1>
<p class="lead">${esc(descr)}</p>
${runClubs.length >= 3 ? `<div class="cta"><a class="btn" href="${rel(runningUrl())}">🏃 Running club a ${esc(CITY_NAME)}: ${runClubs.length} gruppi</a></div>` : ""}
<div class="list">${groups.map(g => `<a class="card" href="${esc(groupUrl(g))}"><span class="em">${g.emoji || "👥"}</span><span><span class="t">${esc(g.name)}</span><br><span class="m">${esc(cap(g.city || CITY_NAME))}${g.upcoming_count > 0 ? ` · ${g.upcoming_count} ${g.upcoming_count === 1 ? "evento in programma" : "eventi in programma"}` : ""}</span></span></a>`).join("\n")}</div>
<div class="cta"><a class="btn ghost" href="${APP}/login.html">Organizzi eventi? Crea il tuo gruppo</a></div>
${faqHtml(faq)}
`;
  return layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body, alt: inLocale("en", groupsUrl) });
}

// ── le pagine dei locali ─────────────────────────────────────────────────────
// Una per locale, più l'elenco. Rispondono alla ricerca fatta col nome del posto ("circolino
// astino", "vog summer club"), che oggi ci trova solo con la pagina di un evento singolo.
const indirizzoLocale = (v) => {
  const p = v.list.find(x => x.meeting) || v.list[0];
  const m = String(p && p.meeting || "").trim();
  return m && norm(m) !== norm(v.nome) ? m : "";
};
const paeseLocale = (v) => {
  const c = new Map();
  for (const p of v.list) { const t = localityOf(p); if (t) c.set(t, (c.get(t) || 0) + 1); }
  return [...c.entries()].sort((a, b) => b[1] - a[1]).map(x => x[0])[0] || CITY_NAME;
};
function venuePage(v) {
  const url = venueUrl(v);
  const E = en();
  const nome = v.nome, paese = paeseLocale(v), indirizzo = indirizzoLocale(v);
  const list = v.list.slice().sort(byDate);
  const up = list.filter(p => !p.isPast), past = list.filter(p => p.isPast).reverse().slice(0, 20);
  const dove = norm(nome).includes(norm(paese)) ? "" : (E ? ` in ${paese}` : ` a ${paese}`);
  // "eventi e serate" solo dove le serate ci sono davvero: in un museo suonerebbe falso
  const notturno = up.some(x => ["nightlife", "concert", "karaoke", "dance", "dinner"].includes(x.sport));
  const h1 = `${nome}: ${E ? (notturno ? "events and nights out" : "what's on") : (notturno ? "eventi e serate" : (up.length ? "eventi in programma" : "eventi e date"))}${dove}`;
  const title = cut(h1, 57) + " | anyplans";
  const tipi = [...new Map(up.map(p => [p.sport, p.tipo])).values()].slice(0, 4).map(t => tLabel(t).toLowerCase());
  const free = up.filter(p => !(p.price_cents > 0)).length;
  // quando non c'è niente in programma la frase di prima diceva "0 eventi in programma. Di ognuno
  // data, ora e prezzo": una contraddizione. I locali fermi ma con una storia la pagina ce l'hanno
  // (il Circolino d'inverno chiude e la gente lo cerca lo stesso): la pagina lo dice e mostra
  // quello che c'è stato.
  const passati = list.filter(p => p.isPast).length;
  const lead = up.length
    ? (E ? `${nome}${dove}: ${up.length} upcoming ${up.length === 1 ? "event" : "events"}${tipi.length ? ` — ${joinIt(tipi)}` : ""}. Date, time, price and how to join, one page each. You go with other people.`
         : `${nome}${dove}: ${up.length} ${up.length === 1 ? "evento in programma" : "eventi in programma"}${tipi.length ? ` — ${joinIt(tipi)}` : ""}. Di ognuno data, ora, prezzo e come iscriversi. Ci vai insieme ad altri.`)
    : (E ? `${nome}${dove}: nothing on right now. Below are the last ${passati} events held here; new dates show up on this page as soon as they are announced.`
         : `${nome}${dove}: al momento non c'è niente in programma. Qui sotto gli ultimi ${passati} eventi che ci sono stati; le date nuove compaiono su questa pagina appena le pubblicano.`);
  const descr = cut(lead, 160);
  const riga = (p) => `${p.title} (${whenLabel(p).toLowerCase()})`;
  const faq = E ? [
    { q: `${nome}: what's on?`, a: up.length ? `${up.length} upcoming ${up.length === 1 ? "event" : "events"}: ${joinIt(up.slice(0, 6).map(riga))}${up.length > 6 ? ", and more in the list above" : ""}.` : `Nothing scheduled right now. Past events are listed below, and new dates appear here as soon as they are published.` },
    { q: `${nome}: where is it?`, a: indirizzo ? `${indirizzo}${norm(indirizzo).includes(norm(paese)) ? "" : ", " + paese}. Every event page has the meeting point and a link to the map.` : `In ${paese}. Every event page has the exact meeting point and a link to the map.` },
    { q: `${nome}: how much is it?`, a: up.length ? `${free === up.length ? "All the upcoming events are free" : free ? `${free} of the ${up.length} upcoming events are free` : "All the upcoming events have a ticket or a fee"}. The price is on each event page.` : `It depends on the event: the price is on each event page.` },
    { q: `${nome}: can I go alone?`, a: `Yes. On anyplans you see who else is going and you join them. Sign-up is free, you only need an email, and you must be 18 or older.` },
  ] : [
    { q: `${nome}: che eventi ci sono?`, a: up.length ? `${up.length === 1 ? "C'è 1 evento in programma" : `Ci sono ${up.length} eventi in programma`}: ${joinIt(up.slice(0, 6).map(riga))}${up.length > 6 ? ", e altri nella lista qui sopra" : ""}.` : `Al momento non c'è niente in programma. Qui sotto ci sono quelli già passati, e le date nuove compaiono qui appena vengono pubblicate.` },
    { q: `${nome}: dove si trova?`, a: indirizzo ? `${indirizzo}${norm(indirizzo).includes(norm(paese)) ? "" : ", " + paese}. In ogni pagina dell'evento c'è il punto di ritrovo e il link alla mappa.` : `A ${paese}. In ogni pagina dell'evento c'è il punto di ritrovo esatto e il link alla mappa.` },
    { q: `${nome}: si paga?`, a: up.length ? `${free === up.length ? "Gli eventi in programma sono tutti gratis" : free ? `${free} eventi su ${up.length} sono gratis` : "Gli eventi in programma hanno tutti un biglietto o una quota"}. Il prezzo è scritto nella pagina di ogni evento.` : `Dipende dall'evento: il prezzo è scritto nella pagina di ognuno.` },
    { q: `${nome}: ci posso andare da solo?`, a: `Sì. Su anyplans vedi chi altro ci va e ti unisci. Registrarsi è gratis, serve solo l'email, e bisogna avere almeno 18 anni.` },
  ];
  const conGeo = v.list.find(p => p.visibility === "open" && p.lat != null && p.lng != null);
  const place = { "@type": "Place", "@id": url + "#locale", name: nome,
    address: { "@type": "PostalAddress", ...(indirizzo ? { streetAddress: indirizzo } : {}), addressLocality: paese, addressRegion: PROV, addressCountry: "IT" },
    ...(conGeo ? { geo: { "@type": "GeoCoordinates", latitude: conGeo.lat, longitude: conGeo.lng } } : {}) };
  const ld = jsonld({ "@context": "https://schema.org", "@graph": [place,
    { "@type": "ItemList", name: h1, url, itemListElement: up.slice(0, 50).map((p, i) => ({ "@type": "ListItem", position: i + 1, url: eventUrl(p), name: p.title })) }] });
  const body = `
${crumbs([["anyplans", L.home], [CITY_NAME, rel(hubUrl())], [E ? "Venues" : "Locali", rel(venuesUrl())], [nome, null]])}
<h1>${esc(h1)}</h1>
<p class="lead">${esc(lead)}</p>
${indirizzo ? `<div class="chips"><span class="chip">📍 ${esc(indirizzo)}</span></div>` : ""}
<div class="cta"><a class="btn" href="${MAP_URL}">${E ? "See it on the map" : "Vedi sulla mappa"}</a><a class="btn ghost" href="${rel(venuesUrl())}">${E ? "All the venues" : "Tutti i locali"}</a></div>
${up.length ? `<h2>${E ? "Upcoming" : "Prossimi"}</h2>${listHtml(up)}` : ""}
${past.length ? `<h2>${E ? "Past" : "Già passati"}</h2>${listHtml(past)}` : ""}
${faqHtml(faq)}
`;
  const lastmod = new Date(Math.max(...list.map(p => p.updated)));
  return { html: layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body, modified: lastmod, alt: inLocale(E ? "it" : "en", () => venueUrl(v)) }), lastmod };
}
function venuesIndex() {
  const url = venuesUrl(), E = en();
  const title = `${E ? `Venues in ${CITY_NAME}` : `Locali a ${CITY_NAME}`}: ${venues.length} | anyplans`;
  const descr = cut(E
    ? `${venues.length} venues in ${CITY_NAME} and its province with something on: clubs, bars, sports centres, theatres and squares. One page each, with the upcoming dates.`
    : `${venues.length} locali a ${CITY_NAME} e provincia dove c'è qualcosa in programma: circoli, bar, centri sportivi, teatri e piazze. Ognuno ha la sua pagina con le prossime date.`, 160);
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: title, url,
    itemListElement: venues.map((v, i) => ({ "@type": "ListItem", position: i + 1, url: venueUrl(v), name: v.nome })) });
  const faq = E ? [
    { q: `Which venues are on anyplans in ${CITY_NAME}?`, a: `${venues.length}: ${joinIt(venues.slice(0, 8).map(v => v.nome))}${venues.length > 8 ? " and more" : ""}. Each has its own page with the upcoming dates.` },
    { q: `I run a venue: how do I get on here?`, a: `Publish your dates on anyplans: sign up, create your group and add the events. The page of your venue builds itself from the dates you publish.` },
  ] : [
    { q: `Quali locali ci sono su anyplans a ${CITY_NAME}?`, a: `${venues.length}: ${joinIt(venues.slice(0, 8).map(v => v.nome))}${venues.length > 8 ? " e altri" : ""}. Ognuno ha la sua pagina con le prossime date.` },
    { q: `Ho un locale: come ci finisco?`, a: `Pubblicando le tue date su anyplans: ti registri, crei il tuo gruppo e inserisci gli eventi. La pagina del locale si costruisce da sola con le date che pubblichi.` },
  ];
  const body = `
${crumbs([["anyplans", L.home], [CITY_NAME, rel(hubUrl())], [E ? "Venues" : "Locali", null]])}
<h1>${E ? `Venues in ${esc(CITY_NAME)}` : `Locali a ${esc(CITY_NAME)}`}</h1>
<p class="lead">${esc(descr)}</p>
<div class="list">${venues.map(v => { const n = v.list.filter(p => !p.isPast).length; return `<a class="card" href="${esc(venueUrl(v))}"><span class="em">📍</span><span><span class="t">${esc(v.nome)}</span><br><span class="m">${esc(paeseLocale(v))} · ${n} ${E ? (n === 1 ? "event" : "events") : (n === 1 ? "evento" : "eventi")}</span></span></a>`; }).join("")}</div>
${faqHtml(faq)}
`;
  return layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body, alt: inLocale(E ? "it" : "en", venuesUrl) });
}

// ── index pages (type / town) and hub ─────────────────────────────────────────
// le categorie come le pagine "quando" (UI.md §3.18, 07/10/2026): i prossimi 7 giorni con eventi in schede,
// sotto mattina/pomeriggio/sera, mappa e muro; quello che viene dopo la settimana resta in lista per Google
function tipoApp(ix, up) {
  // tutte le pagine indice: categorie, raccolte, paesi; i gemelli "-oggi" hanno oggi e domani (domani serve
  // quando il lavoro notturno parte tardi). "Da ora in poi tutti i link speciali così" (committente, 07/10/2026)
  const k7 = [...Array(ix.oggi ? 2 : 7).keys()].map(i => dateKey(dayAfter(i), DEFAULT_TZ));
  const pool = ix.oggi ? ((ixOf(ix.sport) || ix).list || []).filter(p => !p.isPast) : up;
  const inW = pool.filter(p => k7.some(k => onDay(p, k)));
  const keys = k7.filter(k => inW.some(p => onDay(p, k)));
  if (!inW.length) return null;
  return { html: whenAppHtml("tipo", { keys }, inW), later: up.filter(p => !inW.includes(p)) };
}
function indexPage(ix) { return en() ? indexPageEn(ix) : indexPageIt(ix); }
function indexPageEn(ix) {
  const url = indexUrl(ix);
  const list = ix.list.slice().sort(byDate);
  const up = list.filter(p => !p.isPast && (!ix.oggi || onDay(p, TODAY_KEY))),
        past = ix.oggi ? [] : list.filter(p => p.isPast).reverse().slice(0, Math.max(0, Math.min(20, 100 - up.length)));
  let h1, title, intro, emoji;
  const label = ix.kind === "tipo" ? tLabel(ix.t) : "";
  if (ix.kind === "tipo") {
    h1 = ix.sport === "festival" ? `Town festivals and sagre in ${CITY_NAME} and its province` : ix.sport === "estivo" ? `Summer venues in ${CITY_NAME}: open-air bars and evenings` : `${label} in ${CITY_NAME} and its province`; emoji = ix.t.e;
    title = cut(`${ix.sport === "festival" ? "Festivals & sagre near" : label + " in"} ${CITY_NAME}${ix.oggi ? " today" : ""}`, 44) + (up.length ? `: ${up.length} ${up.length === 1 ? "event" : "events"}` : "") + " | anyplans";
    if (ix.oggi) h1 = `${h1.replace(/ in .*$/, "")} in ${CITY_NAME} today, ${fmtDate(NOW)}`;
    const nounIntro = { festival: "town festivals and sagre", estivo: "summer venue evenings", dinner: "dinners and aperitivo", running: "group runs and races", padel: "padel matches and tournaments", walking: "group walks",
                        dancing: "dance nights and classes", nightlife: "club nights and dj sets", match: "matches to watch", cinema: "screenings", games: "board game nights", exhibition: "exhibitions", singles: "singles nights" }[ix.sport] || ix.t.noun_en || `${label.toLowerCase()} events`;
    intro = ix.oggi ? `Today, ${fmtDate(NOW)}, in ${CITY_NAME} and its province: ${up.length} ${nounIntro}. Each with time, place, price and how to join.` : `${up.length ? `In ${CITY_NAME} and its province there are ${up.length} ${nounIntro} in the coming months.` : `There are no ${nounIntro} scheduled right now: below, the past ones.`} ${tPhrase(ix.t)}`;
  } else {
    h1 = `Festivals and events in ${ix.town} (Bergamo)`; emoji = "🎉";
    title = cut(`Festivals and events in ${ix.town}, Bergamo${up.length ? ": " + up.length + " upcoming" : ""}`, 49) + " | anyplans";
    intro = `${up.length ? `In ${ix.town} there ${up.length === 1 ? "is 1 event" : "are " + up.length + " events"} in the coming months.` : `Nothing is scheduled in ${ix.town} right now: below, the past festivals, which often come back every year.`} On anyplans you find the festivals and events of ${ix.town} with dates, times and place. You sign up and go with others.`;
  }
  const descr = cut(intro, 160);
  const nounOf = { festival: "town festivals and sagre", estivo: "summer venue evenings", dinner: "dinners and aperitivo", running: "group runs and races", padel: "padel matches and tournaments", walking: "group walks" };
  const noun = ix.kind === "tipo" ? (nounOf[ix.sport] || `${label.toLowerCase()} events`) : "festivals and events";
  const nextNoun = { festival: "town festival or sagra", estivo: "summer venue evening", dinner: "dinner or aperitivo", running: "group run or race", padel: "padel match", walking: "group walk" }[ix.sport] || (ix.kind === "tipo" ? `${label.toLowerCase()} event` : "festival");
  const what = ix.kind === "tipo" ? `${noun} in ${CITY_NAME} and its province` : `${noun} in ${ix.town}`;
  const evLine = (p) => `${p.title} (${evTown(p)}${lc1(whenLabel(p))})`;
  const free = up.filter(p => !(p.price_cents > 0)).length;
  const faq = [
    { q: `Which ${what} are coming up?`, a: up.length ? `${up.length === 1 ? "There is 1 event" : `There are ${up.length} events`}: ${joinIt(up.slice(0, 6).map(evLine))}${up.length > 6 ? " and more, all in the list above" : ""}.` : `None right now. The last dates were ${joinIt(past.slice(0, 3).map(evLine))}: they often come back every year, and the new dates appear here.` },
    { q: `When is the next ${nextNoun}${ix.kind === "tipo" ? "" : " in " + ix.town}?`, a: up.length ? `${up[0].title}, ${lc1(whenLabel(up[0]))}${evTown(up[0]) ? `, in ${evTown(up[0]).replace(/, $/, "")}` : ""}. ${fmtPrice(up[0].price_cents)}.` : `No date has been published yet. Sign up on anyplans: when it comes out, you see it on the map.` },
    { q: `${cap(what)}: are they free?`, a: up.length ? `${free === up.length ? "Yes, all of them" : `${free} out of ${up.length}`}. When there is a ticket or a fee, the price is on the event's page.` : `Almost always yes: town festivals, food fairs and group outings are free; if there is a fee it is on the event's page.` },
  ];
  const app = tipoApp(ix, up);
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: h1, url,
    itemListElement: up.map((p, i) => ({ "@type": "ListItem", position: i + 1, url: eventUrl(p), name: p.title })) });
  const body = `
${crumbs([["anyplans", L.home], [CITY_NAME, rel(hubUrl())], [ix.kind === "tipo" ? label : ix.town, null]])}
<div class="chips"><span class="chip">${emoji} ${esc(ix.kind === "tipo" ? ix.t.c ? catLabel(ix.t.c) : "" : "Town")}</span></div>
<h1>${esc(h1)}</h1>
<p class="lead">${esc(intro)}</p>
${app ? "" : `<div class="cta"><a class="btn" href="${MAP_URL}">See all events</a></div>`}
${app ? app.html + (app.later.length ? `<h2>Later on</h2>${listHtml(app.later)}` : "") : up.length ? `<h2>Upcoming</h2>${listHtml(up)}` : ""}
${past.length ? `<h2>Past</h2>${listHtml(past)}` : ""}
${stessoTipoAltrove(ix)}
${faqHtml(faq)}
${app ? WHEN_JS : ""}
`;
  const lastmod = new Date(Math.max(...list.map(p => p.updated)));
  return { html: layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body, modified: lastmod, head: app ? `<style>${WHEN_CSS}</style>` : "", alt: inLocale("it", () => indexUrl(ix)) }), lastmod };
}
function indexPageIt(ix) {
  const url = indexUrl(ix);
  const list = ix.list.slice().sort(byDate);
  const up = list.filter(p => !p.isPast && (!ix.oggi || onDay(p, TODAY_KEY))),
        past = ix.oggi ? [] : list.filter(p => p.isPast).reverse().slice(0, Math.max(0, Math.min(20, 100 - up.length)));
  let h1, title, intro, emoji;
  if (ix.kind === "tipo") {
    // "mercatini" è come lo chiamiamo noi, "mercato di Rovetta" è come lo cerca la gente: il titolo
    // della categoria porta tutte e due le parole (testi.json "titolo").
    h1 = `${ix.t.titolo || ix.t.label}${ix.oggi ? " oggi" : ""} a ${CITY_NAME} e provincia`; emoji = ix.t.e;
    // 36 caratteri tagliavano i nomi nuovi ("Camminate e gruppi di cammino a…"): il conteggio in coda
    // vale meno del nome intero, che è quello che la gente cerca
    title = cut(`${ix.t.titolo || ix.t.label}${ix.oggi ? " oggi" : ""} a ${CITY_NAME}`, 46) + (up.length ? `: ${up.length} ${up.length === 1 ? "evento" : "eventi"}` : "") + " | anyplans";
    // "8 mostre", non "8 eventi di mostre": ogni tipo dice come si chiama quando lo si conta (testi.json "conta")
    const [sing, plur] = String(ix.t.conta || `evento di ${ix.t.label.toLowerCase()}|eventi di ${ix.t.label.toLowerCase()}`).split("|");
    const quanti = `${up.length} ${up.length === 1 ? sing : plur}`;
    intro = ix.oggi ? `Oggi, ${fmtDate(NOW)}, a ${CITY_NAME} e provincia: ${quanti}. Di ognuno ora, posto, prezzo e come iscriversi.` : `${up.length ? `A ${CITY_NAME} e provincia ci sono ${quanti} nei prossimi mesi.` : `Al momento non ci sono ${plur} in programma: qui sotto quelli già passati.`} ${tPhrase(ix.t)}`;
  } else {
    h1 = `Feste ed eventi a ${ix.town}`; emoji = "🎉";
    title = cut(`Feste ed eventi a ${ix.town}${up.length ? ": " + up.length + " in programma" : ""}`, 49) + " | anyplans";
    intro = `${up.length ? `A ${ix.town} ${up.length === 1 ? "c'è 1 evento" : "ci sono " + up.length + " eventi"} nei prossimi mesi.` : `A ${ix.town} non c'è niente in programma adesso: qui sotto le feste già passate, che spesso tornano ogni anno.`} ${TESTI.paese.frase.replace("{paese}", ix.town)}`;
  }
  const occ = ix.kind === "tipo" ? ricorrenze().find(o => o.raccolta === ix.sport) : null;
  if (occ && up.length) {
    const gg = giornoRic(occ);
    h1 = `${cap(occ.nome)} ${annoRic(occ)} a ${CITY_NAME} e provincia: feste ed eventi`;
    title = cut(`${cap(occ.nome)} ${annoRic(occ)} a ${CITY_NAME}: ${up.length} feste ed eventi${gg ? ` (${gg})` : ""}`, 70) + " | anyplans";
    intro = intro.replace(" nei prossimi mesi.", `, ${occ.periodo} ${annoRic(occ)}.`);
  }
  const descr = cut(intro, 160);
  // "Quali camminata ci sono" era sgrammaticato: si usa il plurale di testi.json ("camminate")
  const plurale = String(ix.kind === "tipo" ? (ix.t.conta || "") : "").split("|")[1] || (ix.kind === "tipo" ? ix.t.label.toLowerCase() : "");
  const what = ix.kind === "tipo" ? `${plurale} a ${CITY_NAME} e provincia` : `feste ed eventi a ${ix.town}`;
  const evLine = (p) => `${p.title} (${evTown(p)}${whenLabel(p).toLowerCase()})`;
  const free = up.filter(p => !(p.price_cents > 0)).length;
  const faq = [
    { q: `Quali ${what} ci sono in programma?`, a: up.length ? `${up.length === 1 ? "C'è 1 evento" : `Ci sono ${up.length} eventi`}: ${joinIt(up.slice(0, 6).map(evLine))}${up.length > 6 ? " e altri, tutti nella lista qui sopra" : ""}.` : `Adesso nessuno. Le ultime date sono state ${joinIt(past.slice(0, 3).map(evLine))}: spesso tornano ogni anno, e le date nuove compaiono qui.` },
    { q: `Quando è ${ix.kind === "tipo" ? "il prossimo evento di " + ix.t.label.toLowerCase() : "la prossima festa a " + ix.town}?`, a: up.length ? `${up[0].title}, ${whenLabel(up[0]).toLowerCase()}${evTown(up[0]) ? `, a ${evTown(up[0]).replace(/, $/, "")}` : ""}. ${fmtPrice(up[0].price_cents)}.` : `Non c'è ancora una data pubblicata. Registrati su anyplans: quando esce, la vedi sulla mappa.` },
    { q: `${cap(what)}: sono gratis?`, a: up.length ? `${free === up.length ? "Sì, tutti" : `${free} su ${up.length}`}. Quando c'è un biglietto o una quota, il prezzo è scritto nella pagina dell'evento.` : `Quasi sempre sì: feste di paese, sagre e uscite di gruppo sono gratis; se c'è una quota è scritta nella pagina dell'evento.` },
  ];
  const app = tipoApp(ix, up);
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: h1, url,
    itemListElement: up.map((p, i) => ({ "@type": "ListItem", position: i + 1, url: eventUrl(p), name: p.title })) });
  const body = `
${crumbs([["anyplans", "/"], [CITY_NAME, rel(hubUrl())], [ix.kind === "tipo" ? ix.t.label : ix.town, null]])}
<div class="chips"><span class="chip">${emoji} ${esc(ix.kind === "tipo" ? ix.t.c ? cap(ix.t.c) : "" : "Paese")}</span></div>
<h1>${esc(h1)}</h1>
<p class="lead">${esc(intro)}</p>
${occ && up.length ? ricorrenzaBox(occ, url) : ""}
${app ? "" : `<div class="cta"><a class="btn" href="${MAP_URL}">Vedi tutti gli eventi</a></div>`}
${app ? app.html + (app.later.length ? `<h2>Più avanti</h2>${listHtml(app.later)}` : "") : up.length ? `<h2>Prossimi</h2>${listHtml(up)}` : ""}
${past.length ? `<h2>Già passati</h2>${listHtml(past)}` : ""}
${stessoTipoAltrove(ix)}
${faqHtml(faq)}
${app ? WHEN_JS : ""}
`;
  const lastmod = new Date(Math.max(...list.map(p => p.updated)));
  return { html: layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body, modified: lastmod, head: app ? `<style>${WHEN_CSS}</style>` : "", alt: inLocale("en", () => indexUrl(ix)) }), lastmod };
}
function hubPage() { return en() ? hubPageEn() : hubPageIt(); }
// "Spritz & Burger (Clusone, 12 September)": the town only, and nothing when the town is already in the title
const lc1 = (t) => t && t.startsWith("From ") ? "from " + t.slice(5) : t; // "From 11 September" -> "from 11 September" mid-sentence; weekdays keep their capital
const evTown = (p) => { const t = localityOf(p); return t && !norm(p.title).includes(norm(t)) ? t + ", " : ""; };
// i tipi di evento più numerosi di QUESTA città: i testi dell'hub li elencavano a mano (quelli di
// Bergamo), e a Milano o a Bari erano falsi. Adesso li dice il database.
// le città del sito più vicine a questa: un lettore di Bergamo che non trova niente va a vedere
// Milano o Brescia, e Google arriva a tutte le città anche senza passare dalla sitemap
const vicine = (n = 5) => CITTA.filter(x => x.slug !== CITY)
  .map(x => ({ ...x, d: distKm({ lat: x.lat, lng: x.lng }, { lat: C.lat, lng: C.lng }) }))
  .sort((a, b) => a.d - b.d).slice(0, n);
const cityHref = (x) => `/${en() ? "en/" : ""}${x.slug}${en() ? (x.slug === HOME_CITY ? "/things-to-do" : "") : "/cosa-fare"}/`;
// ── le stesse categorie nelle altre città ────────────────────────────────────
// "feste a Bergamo" sta in posizione 85 su Google mentre "festa oratorio alzano sopra" sta in 6:
// le pagine dei nomi precisi reggono, quelle generiche no. L'unica leva che abbiamo in casa sono i
// link interni: ogni pagina di categoria adesso punta alla stessa categoria nelle città vicine, e
// le 29 pagine "feste" si tengono su a vicenda invece di stare ognuna per conto suo (17/09/2026).
// Le categorie delle altre città si leggono da tools/stato/<citta>.json, scritto dalla corsa
// precedente: si linka solo quello che in quella corsa esisteva davvero, mai un indirizzo inventato.
let _statoAltre = null;
function statoAltre() {
  if (_statoAltre) return _statoAltre;
  _statoAltre = new Map();
  for (const c of CITTA) {
    if (c.slug === CITY) continue;
    try {
      const j = JSON.parse(fsReadSync(path.join(OUT, "tools", "stato", c.slug + ".json"), "utf8"));
      if (j && j.tipi) _statoAltre.set(c.slug, j.tipi);
    } catch { /* città mai generata, o stato vecchio senza tipi */ }
  }
  return _statoAltre;
}
const stessoTipoAltrove = (ix) => {
  if (ix.kind !== "tipo") return "";
  const st = statoAltre();
  const righe = vicine(28).filter(x => (st.get(x.slug) || {})[ix.sport] >= MIN_INDEX).slice(0, 8);
  if (righe.length < 2) return "";
  const nome = tLabel(ix.t);
  return `<h2>${esc(nome)} ${en() ? "in other cities" : "nelle altre città"}</h2><div class="tags">${
    righe.map(x => `<a href="/${en() ? "en/" : ""}${x.slug}/${tSlug(ix.t)}/">${esc(nome)} ${en() ? "in" : "a"} ${esc(x.nome)}</a>`).join("")
  }<a href="${rel(cittaUrl())}">${en() ? "All the cities" : "Tutte le città"}</a></div>`;
};
const vicineHtml = () => `<h2>${en() ? "Nearby cities" : "Qui vicino"}</h2><div class="tags">${
  vicine().map(x => `<a href="${cityHref(x)}">${en() ? "Events in " : "Eventi a "}${esc(x.nome)}</a>`).join("")
}<a href="${rel(cittaUrl())}">${en() ? "All the cities" : "Tutte le città"}</a></div>`;
const topKinds = (n = 6) => [...types].sort((a, b) => b.list.length - a.list.length).slice(0, n).map(x => tLabel(x.t).toLowerCase());
const hubTitolo = () => String(TESTI.hub.titolo).replace("{citta}", CITY_NAME);
const hubSotto = () => CITY === HOME_CITY ? TESTI.hub.sotto
  : `${cap(joinIt(topKinds(5)))}: quello che succede a ${CITY_NAME} e dintorni, in un posto solo. Scegli un evento e ci vai insieme ad altre persone.`;
function hubPageEn() {
  const url = hubUrl();
  const next = upcomingPages.slice(0, 30);
  const title = `Things to do in ${CITY_NAME}: ${upcomingPages.length} events | anyplans`;
  const sotto = `What's on in ${CITY_NAME} and its province, today, tonight and this weekend: ${joinIt(topKinds(6))}. Pick one and go with other people.`;
  const descr = cut(`Things to do in ${CITY_NAME} today and this weekend: ${upcomingPages.length} events, ${types.length} kinds of activity, ${groups.length} groups. Town festivals, run clubs, classes, sports. You sign up and go with others.`, 160);
  const today = dateKey(NOW, DEFAULT_TZ);
  const dow = (d) => DTF("en-US", { timeZone: DEFAULT_TZ, weekday: "short" }).format(d);
  const todayList = upcomingPages.filter(p => p.up.some(d => dateKey(d.start, d.tz) === today));
  const wkEnd = new Date(NOW.getTime() + 7 * 86400e3);
  const isWk = (d) => d.start >= NOW && d.start <= wkEnd && ["Sat", "Sun"].includes(dow(d.start));
  const evName = (p) => `${p.title} (${evTown(p)}${fmtShort((p.up.find(isWk) || p.up[0]).start, p.tz)})`;
  const weekend = upcomingPages.filter(p => p.up.some(isWk));
  const free = upcomingPages.filter(p => !(p.price_cents > 0)).length;
  const faq = [
    { q: `What to do in ${CITY_NAME} this weekend?`, a: weekend.length ? `This weekend in ${CITY_NAME} and its province there are ${weekend.length} events on anyplans: ${joinIt(weekend.slice(0, 6).map(evName))}${weekend.length > 6 ? " and more" : ""}. The full dates are in the list above.` : `Nothing is published yet for this weekend on anyplans: the next events are ${joinIt(next.slice(0, 4).map(evName))}.` },
    { q: `What's on in ${CITY_NAME} today and tonight?`, a: todayList.length ? `Today, ${fmtDate(NOW)}, in ${CITY_NAME} and its province there ${todayList.length === 1 ? "is 1 event" : `are ${todayList.length} events`} on anyplans: ${joinIt(todayList.slice(0, 6).map(p => p.title + (evTown(p) ? " in " + evTown(p).replace(/, $/, "") : "")))}.` : `Today, ${fmtDate(NOW)}, there is no event published on anyplans in ${CITY_NAME}. The next ones: ${joinIt(next.slice(0, 4).map(evName))}.` },
    { q: `What kind of events are there in ${CITY_NAME} on anyplans?`, a: `${cap(joinIt(topKinds(8)))}. Right now ${upcomingPages.length} events are scheduled${groups.length ? `, published by ${groups.length} groups or` : ", "} collected every day from the organisers, the town councils and the platforms where they are announced.` },
    { q: `Are the events in ${CITY_NAME} on anyplans free?`, a: `${free} of the ${upcomingPages.length} upcoming events are free. When there is a ticket or a fee, the price is on the event's page. Signing up on anyplans is free and only needs your email; you must be 18 or older.` },
    { q: `I'm a tourist in ${CITY_NAME}: can I join?`, a: `Yes: run clubs, walks, festivals and dinners are open to everyone, for one evening too. Most descriptions are in Italian because the organisers write them, but times, places and prices are on every page in English, and you can see who else is going before you show up.` },
  ];
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: `Upcoming events in ${CITY_NAME}`, url,
    itemListElement: next.map((p, i) => ({ "@type": "ListItem", position: i + 1, url: eventUrl(p), name: p.title })) });
  const body = `
${crumbs([["anyplans", L.home], [CITY_NAME, null]])}
<h1>Things to do in ${esc(CITY_NAME)}, today and this weekend</h1>
<p class="lead">${esc(sotto)}</p>
<div class="cta"><a class="btn" href="${MAP_URL}">See all events</a>${groups.length ? `<a class="btn ghost" href="${rel(groupsUrl())}">The groups</a>` : `<a class="btn ghost" href="${rel(cittaUrl())}">Other cities</a>`}</div>
${whenLinksEn()}
${types.length ? `<h2>By kind</h2><div class="tags">${types.map(x => `<a href="${rel(indexUrl(x))}">${x.t.e} ${esc(tLabel(x.t))}</a>`).join("")}</div>` : ""}
${towns.length ? `<h2>By town</h2><div class="tags">${towns.slice().sort((a, b) => a.town.localeCompare(b.town, "it")).map(x => `<a href="${rel(indexUrl(x))}">${esc(x.town)}</a>`).join("")}</div>` : ""}
${runClubs.length >= 3 ? `<h2>Running with others</h2><div class="tags"><a href="${rel(runningUrl())}">🏃 Running clubs in ${esc(CITY_NAME)}</a></div>` : ""}
${groups.length ? `<h2>Groups</h2><div class="tags">${groups.map(g => `<a href="${esc(groupUrl(g))}">${g.emoji || "👥"} ${esc(g.name)}</a>`).join("")}</div>` : ""}
${venues.length ? `<h2>Venues</h2><p class="subl">The places where things happen: clubs, bars, sports centres, theatres and squares. Each with its own dates.</p><div class="tags">${venues.slice(0, 12).map(v => `<a href="${esc(venueUrl(v))}">📍 ${esc(v.nome)}</a>`).join("")}<a href="${rel(venuesUrl())}">All the venues</a></div>` : ""}
${vicineHtml()}
<h2>Upcoming events</h2>
${next.length ? listHtml(next) : `<p class="lead">Nothing scheduled right now.</p>`}
${faqHtml(faq)}
`;
  return { html: layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body, alt: inLocale("it", hubUrl) }), lastmod: pages.length ? new Date(Math.max(...pages.map(p => p.updated))) : NOW };
}
function hubPageIt() {
  const url = hubUrl();
  const next = upcomingPages.slice(0, 30);
  const title = `${hubTitolo()}: ${upcomingPages.length} eventi | anyplans`;
  const descr = cut(`${hubSotto()} ${upcomingPages.length} eventi in programma, ${types.length} tipi di attività${groups.length ? `, ${groups.length} gruppi` : ""}.`, 160);
  // "cosa fare a Bergamo oggi / questo weekend": the page is rebuilt every night, so "today" is right at 03:30
  const today = dateKey(NOW, DEFAULT_TZ);
  const dow = (d) => DTF("en-US", { timeZone: DEFAULT_TZ, weekday: "short" }).format(d);
  const todayList = upcomingPages.filter(p => p.up.some(d => dateKey(d.start, d.tz) === today));
  const wkEnd = new Date(NOW.getTime() + 7 * 86400e3);
  const isWk = (d) => d.start >= NOW && d.start <= wkEnd && ["Sat", "Sun"].includes(dow(d.start));
  const evName = (p) => `${p.title} (${evTown(p)}${fmtShort((p.up.find(isWk) || p.up[0]).start, p.tz)})`;
  const weekend = upcomingPages.filter(p => p.up.some(isWk));
  const free = upcomingPages.filter(p => !(p.price_cents > 0)).length;
  const faq = [
    { q: `Cosa fare a ${CITY_NAME} questo fine settimana?`, a: weekend.length ? `Questo fine settimana a ${CITY_NAME} e provincia ci sono ${weekend.length} eventi su anyplans: ${joinIt(weekend.slice(0, 6).map(evName))}${weekend.length > 6 ? " e altri" : ""}. Le date complete sono nella lista qui sopra.` : `Per questo fine settimana non c'è ancora niente pubblicato su anyplans: i prossimi eventi sono ${joinIt(next.slice(0, 4).map(evName))}.` },
    { q: `Cosa fare a ${CITY_NAME} oggi?`, a: todayList.length ? `Oggi, ${fmtDate(NOW)}, a ${CITY_NAME} e provincia ${todayList.length === 1 ? "c'è 1 evento" : `ci sono ${todayList.length} eventi`} su anyplans: ${joinIt(todayList.slice(0, 6).map(p => p.title + (evTown(p) ? " a " + evTown(p).replace(/, $/, "") : "")))}.` : `Oggi, ${fmtDate(NOW)}, non c'è nessun evento pubblicato su anyplans a ${CITY_NAME}. I prossimi: ${joinIt(next.slice(0, 4).map(evName))}.` },
    { q: `Che tipo di eventi ci sono a ${CITY_NAME} su anyplans?`, a: `${cap(joinIt(topKinds(8)))}. In questo momento sono in programma ${upcomingPages.length} eventi${groups.length ? `, pubblicati da ${groups.length} gruppi o` : ","} raccolti ogni giorno da chi li organizza, dai comuni e dalle piattaforme dove vengono annunciati.` },
    { q: `Gli eventi a ${CITY_NAME} su anyplans sono gratis?`, a: `${free} dei ${upcomingPages.length} eventi in programma sono gratis. Quando c'è un biglietto o una quota, il prezzo è scritto nella pagina dell'evento. Registrarsi su anyplans è gratis e serve solo la tua email; bisogna avere almeno 18 anni.` },
  ];
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: `Prossimi eventi a ${CITY_NAME}`, url,
    itemListElement: next.map((p, i) => ({ "@type": "ListItem", position: i + 1, url: eventUrl(p), name: p.title })) });
  const body = `
${crumbs([["anyplans", "/"], [CITY_NAME, null]])}
<h1>${esc(hubTitolo())}</h1>
<p class="lead">${esc(hubSotto())}</p>
<div class="cta"><a class="btn" href="${MAP_URL}">Vedi tutti gli eventi</a>${groups.length ? `<a class="btn ghost" href="${rel(groupsUrl())}">I gruppi</a>` : `<a class="btn ghost" href="${rel(cittaUrl())}">Le altre città</a>`}</div>
${whenLinksIt()}
${types.length ? `<h2>Per tipo</h2><div class="tags">${types.map(x => `<a href="${rel(indexUrl(x))}">${x.t.e} ${esc(x.t.label)}</a>`).join("")}</div>` : ""}
${towns.length ? `<h2>Per paese</h2><div class="tags">${towns.slice().sort((a, b) => a.town.localeCompare(b.town, "it")).map(x => `<a href="${rel(indexUrl(x))}">${esc(x.town)}</a>`).join("")}</div>` : ""}
${runClubs.length >= 3 ? `<h2>Correre in compagnia</h2><div class="tags"><a href="${rel(runningUrl())}">🏃 Running club a ${esc(CITY_NAME)}</a></div>` : ""}
${groups.length ? `<h2>Gruppi</h2><div class="tags">${groups.map(g => `<a href="${esc(groupUrl(g))}">${g.emoji || "👥"} ${esc(g.name)}</a>`).join("")}</div>` : ""}
${venues.length ? `<h2>I locali</h2><p class="subl">I posti dove succedono le cose: circoli, bar, centri sportivi, teatri e piazze. Ognuno con le sue prossime date.</p><div class="tags">${venues.slice(0, 12).map(v => `<a href="${esc(venueUrl(v))}">📍 ${esc(v.nome)}</a>`).join("")}<a href="${rel(venuesUrl())}">Tutti i locali</a></div>` : ""}
<p class="m"><a class="lnk" href="${rel(domandeUrl())}">Cosa fare a ${esc(CITY_NAME)}: le domande, con le risposte di oggi</a>${OCCASIONI.filter(occasioneUtile).map(o => ` · <a class="lnk" href="${rel(occasioneUrl(o))}">${esc(cap(o.quando))}</a>`).join("")}</p>
${GUIDE.length ? `<p class="m">Le guide di ${esc(CITY_NAME)}: ${GUIDE.slice(0, 3).map(g => `<a class="lnk" href="${esc(guideUrl(g))}">${esc(g.titolo.split(":")[0])}</a>`).join(" · ")} · <a class="lnk" href="${rel(guideIndexUrl())}">tutte</a></p>` : ""}
${vicineHtml()}
<h2>Prossimi eventi</h2>
${next.length ? listHtml(next) : `<p class="lead">Niente in programma adesso.</p>`}
${faqHtml(faq)}
`;
  return { html: layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body, alt: inLocale("en", hubUrl) }), lastmod: pages.length ? new Date(Math.max(...pages.map(p => p.updated))) : NOW };
}

// ── pagine "quando": oggi, domani, weekend, e i prossimi mesi ─────────────────
// Rispondono alle ricerche vere ("cosa fare a Bergamo stasera", "eventi Bergamo ottobre"): stessa lista
// del sito, ma con un testo che dice cosa c'è, dove e a che ora, e le domande frequenti con i numeri veri.
const ixOf = (sport) => [...types].find(x => x.sport === sport) || null;
function typeChips(list, soloOggi = false) {
  const byType = new Map();
  for (const p of list) byType.set(p.sport, (byType.get(p.sport) || 0) + 1);
  return [...byType].sort((a, b) => b[1] - a[1]).map(([sport, n]) => {
    const t = tipo(sport), ix = (soloOggi && oggiDi.get(sport)) || ixOf(sport);
    const label = `${t.e} ${esc(tLabel(t))} (${n})`;
    return ix ? `<a href="${rel(indexUrl(ix))}">${label}</a>` : `<span>${label}</span>`;
  }).join("");
}
function townLine(list) {
  const byTown = new Map();
  // "Bergamo Città" è come lo scrive eventi.bergamo.it: sulle nostre pagine è Bergamo (come townName)
  for (const p of list) { const t0 = localityOf(p), t = t0 === "Bergamo Città" ? CITY_NAME : t0; if (t) byTown.set(t, (byTown.get(t) || 0) + 1); }
  return [...byTown].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t, n]) => `${t} (${n})`);
}
const WHEN_KINDS = ["oggi", "stasera", "domani", "weekend"];
const whenOther = (kind) => WHEN_KINDS.filter(k => k !== kind && WHEN[k].list.length >= MIN_WHEN);
const whenName = (k) => en() ? ({ oggi: "today", stasera: "tonight", domani: "tomorrow", weekend: "this weekend" })[k]
                             : ({ oggi: "oggi", stasera: "stasera", domani: "domani", weekend: "nel weekend" })[k];
// le stesse quattro parole nelle forme che servono alle frasi della pagina
const W_EN = { weekend: "this weekend", oggi: "today", stasera: "tonight", domani: "tomorrow" };
const W_EN_CAP = { weekend: "This weekend", oggi: "Today", stasera: "Tonight", domani: "Tomorrow" };
const W_IT = { weekend: "nel weekend", oggi: "oggi", stasera: "stasera", domani: "domani" };
const W_IT_Q = { weekend: "questo weekend", oggi: "oggi", stasera: "stasera", domani: "domani" };

const whenLinksIt = () => { const l = WHEN_KINDS.filter(k => WHEN[k].list.length >= MIN_WHEN)
    .map(k => `<a href="${rel(whenUrl(k))}">Cosa fare ${whenName(k)} (${WHEN[k].list.length})</a>`)
    .concat(months.map(m => `<a href="${rel(monthUrl(m))}">Eventi a ${monthLabel(m)} (${monthIdx.get(m).length})</a>`));
  return l.length ? `<h2>Quando</h2><div class="tags">${l.join("")}</div>` : ""; };
const whenLinksEn = () => { const l = WHEN_KINDS.filter(k => WHEN[k].list.length >= MIN_WHEN)
    .map(k => `<a href="${rel(whenUrl(k))}">What to do ${whenName(k)} (${WHEN[k].list.length})</a>`)
    .concat(months.map(m => `<a href="${rel(monthUrl(m))}">Events in ${monthLabel(m)} (${monthIdx.get(m).length})</a>`));
  return l.length ? `<h2>When</h2><div class="tags">${l.join("")}</div>` : ""; };

// ── pagine "quando" come app: mappa in cima, fasce, lista con muro (UI.md §3.18, 07/10/2026) ──────────
// Mappa con i pin emoji, Mattina · Pomeriggio · Sera (o Sabato · Domenica), filtri in una riga, poi la lista:
// da non registrati se ne vedono 4 per fascia, il resto è sfocato sotto "Registrati, è gratis", e ogni tocco
// (evento, pin, mappa, ruota, mercati e camminate) porta alla registrazione e poi dritti dove si voleva andare.
// Tutti i link restano nell'HTML: Google legge la pagina intera, lo sfocato è solo un velo per chi non è registrato.
// La pagina di oggi porta con sé anche il giorno dopo: se il lavoro notturno parte tardi (GitHub lo fa partire
// anche alle 9:50), dopo mezzanotte la pagina mostra da sola il giorno vero.
const SOLO_SPORTS = new Set(["running", "trail", "walking", "hiking", "ceramics", "painting", "cooking", "culture", "yoga", "dancing", "games"]);
const isSolo = (p) => SOLO_SPORTS.has(p.sport) || (p.sport === "dinner" && /tablo/i.test(`${p.source || ""} ${p.source_url || ""}`));
const groupOf = (p) => p.sport === "market" ? "mercati" : (p.sport === "walking" && /^gruppo di cammino/i.test(p.title)) ? "cammino" : null;
// nelle pagine di categoria mercati e camminate non si raggruppano: lì sono loro la lista
// categorie dei filtri: poche e larghe, come le cerca la gente
const CHIP_OF = { running: "sport", trail: "sport", walking: "sport", hiking: "sport", cycling: "sport", mtb: "sport", padel: "sport", tennis: "sport", football: "sport",
  volleyball: "sport", basketball: "sport", gym: "sport", climbing: "sport", swimming: "sport", yoga: "sport", hyrox: "sport", skating: "sport",
  dinner: "tavola", aperitivo: "tavola", lunch: "tavola", wine: "tavola", cooking: "lab", ceramics: "lab", painting: "lab", gardening: "lab",
  concert: "serate", karaoke: "serate", nightlife: "serate", dancing: "serate", show: "serate", cinema: "serate", singles: "serate",
  culture: "cultura", tour: "cultura", exhibition: "cultura", games: "giochi", festival: "feste", fair: "feste", estivo: "feste", market: "mercati", match: "sport" };
const CHIP_LABEL = { it: { sport: "Sport", tavola: "A tavola", lab: "Laboratori", serate: "Serate", cultura: "Cultura", giochi: "Giochi", feste: "Feste", mercati: "Mercati", altro: "Altro" },
                     en: { sport: "Sports", tavola: "Food", lab: "Workshops", serate: "Nights out", cultura: "Culture", giochi: "Games", feste: "Festivals", mercati: "Markets", altro: "Other" } };
// "Ven 9": il giorno della settimana corto col numero, per le schede dei giorni nelle categorie
const dayShortLabel = (k) => { const [y, m, d] = k.split("-"); const dt = new Date(Date.UTC(+y, +m - 1, +d, 12));
  return cap(DTF(L.intl, { timeZone: DEFAULT_TZ, weekday: "short" }).format(dt).replace(".", "")) + " " + (+d); };
const fasciaOf = (hh) => hh < 12 ? "mat" : hh < 18 ? "pom" : "sera";

// una riga per evento in un dato giorno (l'ora è quella della prima data di quel giorno)
function whenRows(list, key, onlyEvening, noGroup) {
  return list.map(p => {
    const d = (p.dates || []).find(x => dateKey(x.start, x.tz) === key); if (!d) return null;
    const hm = fmtTime(d.start, d.tz), hh = +hm.slice(0, 2);
    if (onlyEvening && hh < 18) return null;
    return { p, hm, f: fasciaOf(hh), g: noGroup ? null : groupOf(p), c: CHIP_OF[p.sport] || "altro", s: isSolo(p), free: !(p.price_cents > 0),
             town: evTown(p).replace(/, $/, "") || placeShort(p), ts: d.start.getTime() };
  }).filter(Boolean).sort((a, b) => a.ts - b.ts);
}
function whenRowHtml(r) {
  const p = r.p, geo = p.visibility === "open" && p.lat != null && p.lng != null;
  return `<a class="wr" href="${esc(eventUrl(p))}" data-f="${r.f}" data-c="${r.c}"${r.s ? ' data-s="1"' : ""}${r.free ? ' data-free="1"' : ""} data-ts="${r.ts}" data-e="${esc(p.emoji)}"${geo ? ` data-ll="${(+p.lat).toFixed(5)},${(+p.lng).toFixed(5)}"` : ""}><time>${r.hm}</time><span class="tile">${p.emoji}</span><span class="wb"><span class="t">${esc(p.title)}</span><span class="m">${esc(r.town)}</span>${r.s ? `<span class="solo">${en() ? "You can go alone" : "Ci puoi andare da solo"}</span>` : ""}</span></a>`;
}
function whenDayHtml(rows, key, hidden) {
  const E = en(), F = E ? { mat: "Morning", pom: "Afternoon", sera: "Evening" } : { mat: "Mattina", pom: "Pomeriggio", sera: "Sera" };
  const out = [];
  for (const f of ["mat", "pom", "sera"]) {
    const rs = rows.filter(r => r.f === f); if (!rs.length) continue;
    const singles = rs.filter(r => !r.g), grp = {};
    rs.filter(r => r.g).forEach(r => (grp[r.g] = grp[r.g] || []).push(r));
    const grpHtml = Object.entries(grp).map(([g, arr]) => {
      const ix = ixOf(g === "mercati" ? "market" : "walking");
      const lab = g === "mercati" ? (E ? `${arr.length} town markets` : `${arr.length} mercati di paese`) : (E ? `${arr.length} walking groups` : `${arr.length} gruppi di cammino`);
      const sub = g === "mercati" ? (E ? "In the morning, all over the province" : "Al mattino, in tutta la provincia") : (E ? "An hour walking together, free. You can go alone" : "Si cammina insieme un'ora, gratis. Ci puoi andare da solo");
      return `<div class="wg" data-f="${f}" data-c="${g === "mercati" ? "mercati" : "sport"}"${g === "cammino" ? ' data-s="1"' : ""}><a class="wgh" href="${ix ? rel(indexUrl(ix)) : rel(hubUrl())}" data-gate="${g}"><time>${arr[0].hm}</time><span class="tile">${arr[0].p.emoji}</span><span class="wb"><span class="t">${lab}</span><span class="m">${sub}</span></span><span class="arr">${E ? "See" : "Vedi"}</span></a><div class="wgi">${arr.map(whenRowHtml).join("")}</div></div>`;
    }).join("");
    out.push(`<section class="wf" data-f="${f}"><h2>${F[f]} <span class="s">${rs.length}</span></h2>${singles.map(whenRowHtml).join("")}${grpHtml}</section>`);
  }
  return `<div class="wday" data-key="${key}"${hidden ? " hidden" : ""}>${out.join("") || `<p class="s">${E ? "Nothing on this day yet." : "Per ora qui non c'è niente."}</p>`}</div>`;
}
function whenAppHtml(kind, w, list) {
  const E = en();
  // i giorni della pagina; oggi e stasera portano anche domani, per quando il lavoro notturno parte tardi
  const multi = kind === "weekend" || kind === "tipo";
  const keys = multi ? w.keys : kind === "domani" ? [TOMORROW_KEY] : [TODAY_KEY, TOMORROW_KEY];
  const evening = kind === "stasera";
  const days = keys.map((k, i) => ({ k, rows: whenRows(i === 0 || multi ? list : upcomingPages.filter(p => onDay(p, k)), k, evening, kind === "tipo"), spare: !multi && i > 0 }));
  const dayName = (k) => { const [y, m, d] = k.split("-"); return fmtDay(new Date(Date.UTC(+y, +m - 1, +d, 12)), DEFAULT_TZ); };
  const T = E ? { regT: "Sign up, it's free", reg: "Sign up for free", more: "more events", only: "All you need is an email.", map: "Open the map", wheel: "Not sure? Spin the wheel", nuovo: "New",
                  wheelT: "Leave it to me", wheelS: "I'll pick something for you today or tomorrow, nearby. You just show up.", pick: "Pick for me", go: "Go here", another: "Another one · ", left: " left", none: "Nothing left for today: try tomorrow.", all: "All", solo: "Alone", f: { Gratis: "Free", Sport: "Sports", Serata: "Night out", Cena: "Dinner" }, ci: "I'm in", soloL: "You can go alone" }
              : { regT: "Registrati, è gratis", reg: "Registrati gratis", more: "altri eventi", only: "Ti basta l'email.", map: "Apri la mappa", wheel: "Se non lo sai, tira a sorte", nuovo: "Nuovo",
                  wheelT: "Ci penso io", wheelS: "Ti scelgo io una cosa di oggi o domani, qui vicino. Tu devi solo presentarti.", pick: "Scegli tu", go: "Vai qui", another: "Un'altra · ne restano ", left: "", none: "Per oggi non c'è più niente: prova domani.", all: "Tutto", solo: "Da solo", f: { Gratis: "Gratis", Sport: "Sport", Serata: "Serata", Cena: "Cena" }, ci: "Ci sono", soloL: "Ci puoi andare da solo" };
  const cfg = { kind, keys, tz: DEFAULT_TZ, city: [CITY_CENTER.lng, CITY_CENTER.lat], login: `${APP}/login.html`, map: MAP_URL, city_slug: CITY,
    citta: { slug: CITY, nome: C.nome, lat: CITY_CENTER.lat, lng: CITY_CENTER.lng },   // salvata al tap sul muro: profilo e tracking sulla città giusta (28/10/2026)
    h1: keys.map(k => E ? `What to do in ${CITY_NAME} ${W_EN[kind]}${kind === "weekend" ? "" : ", " + dayName(k)}` : `Cosa fare a ${CITY_NAME} ${W_IT[kind]}${kind === "weekend" ? "" : ", " + dayName(k).toLowerCase()}`),
    T, chips: CHIP_LABEL[E ? "en" : "it"], fasce: E ? { mat: "Morning", pom: "Afternoon", sera: "Evening" } : { mat: "Mattina", pom: "Pomeriggio", sera: "Sera" },
    when: E ? { mat: "this morning", pom: "this afternoon", sera: "tonight" } : { mat: "stamattina", pom: "oggi pomeriggio", sera: "stasera" },
    // sul weekend il nome intero (Sabato), nelle categorie il giorno corto col numero (Ven 9); "Oggi" e "Domani" li mette lo script
    dayLabels: keys.map(k => kind === "tipo" ? dayShortLabel(k) : dayName(k).split(" ")[0]), rel: kind === "tipo",
    words: E ? { oggi: "Today", domani: "Tomorrow", st: { mat: "this morning", pom: "this afternoon", sera: "tonight" } } : { oggi: "Oggi", domani: "Domani", st: { mat: "stamattina", pom: "oggi pomeriggio", sera: "stasera" } } };
  const total = list.length, solo = list.filter(isSolo).length;
  return `<p class="wsum"><b>${total} ${E ? "events" : "eventi"}</b> ${kind === "tipo" ? (E ? "in the next 7 days" : "nei prossimi 7 giorni") : E ? `in ${CITY_NAME} and its province` : `tra ${CITY_NAME} e provincia`}${solo ? ` · ${solo} ${E ? "you can go to alone" : "dove puoi andare da solo"}` : ""}</p>
<div class="wmap" id="wmap" aria-label="${E ? "Map of the events" : "Mappa degli eventi"}"><span class="wcount" id="wcount"></span><div class="wmapbar"><button class="wwheel" id="wwheel" type="button" data-gate="ruota">${T.wheel}</button><a class="wfull" href="${MAP_URL}" data-gate="mappa">${T.map}</a></div></div>
<div class="wbar"><div class="wseg" id="wseg"></div><div class="wseg wsub" id="wsub"></div><div class="wchips" id="wchips"></div></div>
<div id="wlist">${days.map((d, i) => whenDayHtml(d.rows, d.k, kind === "weekend" ? i > 0 : d.spare)).join("")}</div>
<div class="wlock" id="wlock" hidden><b>${T.regT}</b><span id="wlockn"></span><a class="btn" href="${APP}/login.html" data-gate="lista">${T.reg}</a></div>
<div class="wbg" id="wbg" hidden></div><div class="wsheet" id="wsheet" role="dialog" aria-modal="true" aria-labelledby="wsh" hidden><span class="wh"></span><button class="wx" id="wx" type="button" aria-label="${E ? "Close" : "Chiudi"}">×</button><h2 id="wsh">${T.wheelT}</h2><p class="s">${T.wheelS}</p><div class="wfil" id="wfil"></div><div class="wwrap"><div class="wptr"></div><div class="wdisc" id="wdisc"></div></div><div id="wres" hidden></div><button class="btn" id="wspin" type="button">${T.pick}</button><button class="btn ghost" id="wagain" type="button" hidden></button></div>
<script type="application/json" id="wcfg">${JSON.stringify(cfg).replace(/</g, "\\u003c")}</script>`;
}
const WHEN_CSS = `
[hidden]{display:none!important}
.wsum{font-size:15px;color:var(--grey)}.wsum b{color:var(--ink)}
.wmap{position:relative;margin:0 -22px;height:340px;background:#EDEAE3;overflow:hidden}
@media (min-width:700px){.wmap{margin:0;border-radius:22px;height:400px}}
.wmap .maplibregl-canvas{outline:none}
.wcount{position:absolute;z-index:2;top:12px;left:12px;background:#fff;border-radius:999px;padding:6px 12px;font-weight:800;font-size:14px;box-shadow:0 2px 8px rgba(25,25,25,.18)}
.wcount b{color:var(--blue)}
.wmapbar{position:absolute;z-index:2;left:12px;right:12px;bottom:12px;display:flex;justify-content:space-between;align-items:flex-end;gap:8px}
.wwheel{position:relative;border:1.5px solid var(--blue);background:#fff;color:var(--blue);border-radius:999px;padding:10px 14px;font:inherit;font-weight:800;font-size:14px;box-shadow:0 2px 10px rgba(25,25,25,.18);cursor:pointer}
.wwheel::after{content:attr(data-new);position:absolute;top:-9px;left:-6px;background:var(--blue);color:#fff;font-size:10px;font-weight:800;line-height:1;padding:4px 7px;border-radius:999px;box-shadow:0 0 0 2px #fff}
.wfull{background:var(--ink);color:#fff;border-radius:999px;padding:10px 14px;font-weight:800;font-size:14px;box-shadow:0 2px 10px rgba(25,25,25,.18);white-space:nowrap}
.wpin{display:block;width:34px;height:40px;cursor:pointer}
.wpin i{display:grid;place-items:center;width:34px;height:34px;border-radius:50% 50% 50% 4px;transform:rotate(-45deg);background:#fff;box-shadow:0 2px 8px rgba(25,25,25,.28)}
.wpin span{transform:rotate(45deg);font-size:17px;line-height:1;font-style:normal}
.wpin.wsolo i{background:var(--blue)}
.wbar{position:sticky;top:0;z-index:5;background:var(--bg);padding:10px 0;display:flex;flex-direction:column;gap:10px;border-bottom:1px solid rgba(25,25,25,.08)}
.wseg{display:flex;background:#fff;border:1.5px solid rgba(25,25,25,.10);border-radius:999px;padding:3px}
.wseg:empty{display:none}
.wseg button{flex:1;border:0;background:none;border-radius:999px;padding:8px 4px;font:inherit;font-weight:800;font-size:14.5px;color:var(--grey);display:flex;flex-direction:column;align-items:center;line-height:1.1;cursor:pointer}
.wseg button small{font-weight:600;font-size:11.5px}
.wseg button[aria-pressed="true"]{background:var(--ink);color:#fff}
.wsub{background:transparent;border:0;padding:0;gap:6px}
.wsub button{flex:1;border:1.5px solid rgba(25,25,25,.12);background:#fff;padding:6px 4px;font-size:13.5px}
.wsub button[aria-pressed="true"]{background:var(--blue);border-color:var(--blue);color:#fff}
.wchips{display:flex;gap:8px;overflow-x:auto;scrollbar-width:none;margin:0 -22px;padding:0 22px}
.wchips::-webkit-scrollbar{display:none}
.wchips button{flex:none;border:1.5px solid rgba(25,25,25,.12);background:#fff;border-radius:999px;padding:6px 12px;font:inherit;font-size:14px;font-weight:700;white-space:nowrap;cursor:pointer;color:var(--ink)}
.wchips button[aria-pressed="true"]{background:var(--blue);border-color:var(--blue);color:#fff}
.wf h2{margin:18px 0 2px;font-size:24px}.wf h2 .s{font-family:var(--round);font-size:14px;font-weight:600;letter-spacing:0}
.wr,.wgh{display:grid;grid-template-columns:50px 44px minmax(0,1fr);gap:10px;align-items:start;padding:13px 0;border-bottom:1px solid rgba(25,25,25,.08)}
.wgh{grid-template-columns:50px 44px minmax(0,1fr) auto;align-items:center}
.wr time,.wgh time{font-family:var(--display);font-weight:800;font-size:17px;letter-spacing:-.02em;font-variant-numeric:tabular-nums;padding-top:3px}
.tile{width:44px;height:44px;border-radius:12px;background:var(--tint);display:grid;place-items:center;font-size:22px}
.wb{min-width:0;display:flex;flex-direction:column}
.wb .t{font-weight:800;font-size:16px;line-height:1.25}
.wb .m{font-size:13.5px;color:var(--grey)}
.solo{align-self:flex-start;margin-top:6px;font-size:12px;font-weight:800;color:var(--blue);background:var(--tint);border-radius:6px;padding:3px 7px}
.wgh .arr{color:var(--blue);font-weight:800;font-size:14px}
.wgi{display:none}.wg.open .wgi{display:block}
.wcut{filter:blur(5px);opacity:.5;pointer-events:none;user-select:none}
.wlock{position:relative;margin:-8px auto 8px;width:min(100%,360px);background:#fff;border:1.5px solid var(--blue);border-radius:20px;padding:18px;display:flex;flex-direction:column;gap:8px;text-align:center;box-shadow:0 8px 30px rgba(25,25,25,.14);z-index:3}
.wlock b{font-family:var(--display);font-weight:800;font-size:22px;letter-spacing:-.04em}
.wlock span{font-size:14px;color:var(--grey)}
.wbg{position:fixed;inset:0;background:rgba(25,25,25,.42);z-index:90}
.wsheet{position:fixed;left:0;right:0;bottom:0;z-index:91;background:#fff;border-radius:24px 24px 0 0;box-shadow:0 -12px 40px rgba(25,25,25,.16);padding:10px 18px calc(18px + env(safe-area-inset-bottom,0px));max-width:560px;margin:0 auto;max-height:92vh;overflow-y:auto;display:flex;flex-direction:column;gap:12px}
.wsheet .wh{width:40px;height:5px;border-radius:3px;background:rgba(25,25,25,.14);margin:0 auto}
.wsheet .wx{position:absolute;right:10px;top:10px;width:44px;height:44px;border:0;border-radius:50%;background:transparent;font-size:22px;color:var(--grey);cursor:pointer}
.wsheet h2{font-size:24px}
.wwrap{position:relative;width:200px;height:200px;margin:4px auto 0;flex:none}
.wdisc{width:200px;height:200px;border-radius:50%;border:2px solid rgba(25,25,25,.12);position:relative;transition:transform 1000ms cubic-bezier(.2,.8,.2,1);background:conic-gradient(var(--tint) 0 60deg,#fff 60deg 120deg,var(--tint) 120deg 180deg,#fff 180deg 240deg,var(--tint) 240deg 300deg,#fff 300deg 360deg)}
.wdisc span{position:absolute;left:50%;top:50%;font-size:26px;line-height:1}
.wptr{position:absolute;left:50%;top:-9px;transform:translateX(-50%);width:0;height:0;border-left:11px solid transparent;border-right:11px solid transparent;border-top:18px solid var(--blue);z-index:1}
.wfil{display:flex;gap:8px;flex-wrap:wrap}
.wfil button{border:1.5px solid rgba(25,25,25,.12);background:#fff;border-radius:999px;padding:6px 12px;font:inherit;font-size:14px;font-weight:700;cursor:pointer}
.wfil button[aria-pressed="true"]{background:var(--blue);border-color:var(--blue);color:#fff}
#wres{display:flex;flex-direction:column;gap:10px}#wres[hidden]{display:none}
#wres .wr{border:0;padding:0}
.wsheet .btn{width:100%}
@media (prefers-reduced-motion: reduce){.wdisc{transition:none}}
`;
// il comportamento della pagina: niente backtick e niente ${} qui dentro, è testo che finisce così com'è nell'HTML
const WHEN_JS = String.raw`<script>
(function(){
  var cfg = JSON.parse(document.getElementById("wcfg").textContent), T = cfg.T;
  var $ = function(id){ return document.getElementById(id); };
  var logged = false;
  try { var s = JSON.parse(localStorage.getItem("anyplans_session") || sessionStorage.getItem("anyplans_session") || "null"); logged = !!(s && s.access_token); } catch (e) {}
  var track = function(n, p){ try { window.apTrack && window.apTrack(n, p); } catch (e) {} };
  function toLogin(why, next){
    try { sessionStorage.setItem("anyplans_next", next || location.pathname); } catch (e) {}
    try { localStorage.setItem("anyplans_city", JSON.stringify(cfg.citta)); } catch (e) {}
    track("wall_tap", location.pathname + "?" + why + "&quando");
    location.href = cfg.login;
  }
  // il giorno vero, a Bergamo: se la pagina è di ieri (il lavoro notturno è in ritardo) si passa al giorno dopo
  var today = new Intl.DateTimeFormat("en-CA", { timeZone: cfg.tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  var nowH = +new Intl.DateTimeFormat("it-IT", { timeZone: cfg.tz, hour: "2-digit", hourCycle: "h23" }).format(new Date());
  var days = [].slice.call(document.querySelectorAll(".wday"));
  var weekend = cfg.kind === "weekend" || cfg.kind === "tipo", di = 0;
  var tomorrow = (function(){ var p = today.split("-"); var d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] + 1)); return d.toISOString().slice(0, 10); })();
  // nelle categorie: "Oggi" e "Domani" secondo la data vera, i giorni già passati non si mostrano
  if (cfg.rel) cfg.dayLabels = cfg.keys.map(function(k, i){ return k === today ? cfg.words.oggi : k === tomorrow ? cfg.words.domani : cfg.dayLabels[i]; });
  function dayFascia(){ var l = cfg.dayLabels[di]; if (cfg.rel && cfg.keys[di] === today) return cfg.words.st[fascia]; return l.toLowerCase() + " " + cfg.fasce[fascia].toLowerCase(); }
  if (!weekend && cfg.keys.length > 1 && today === cfg.keys[1]) {
    di = 1; days[0].hidden = true; days[1].hidden = false;
    var h1 = document.querySelector("h1"); if (h1) h1.textContent = cfg.h1[1];
  }
  if (weekend) { var wi = cfg.keys.indexOf(today); if (wi > 0) di = wi; if (cfg.rel && cfg.keys[di] < today) { var nx = cfg.keys.findIndex(function(k){ return k >= today; }); if (nx >= 0) di = nx; } days.forEach(function(d, i){ d.hidden = i !== di; }); }
  var fascia = nowH < 12 ? "mat" : nowH < 18 ? "pom" : "sera", cat = "all";
  function curDay(){ return days[di]; }
  function present(f){ return curDay().querySelector('.wf[data-f="' + f + '"]'); }
  // sul weekend la fascia di partenza è quella dell'ora vera solo se oggi è uno dei due giorni, altrimenti la mattina
  if (weekend && cfg.keys[di] !== today) fascia = "mat";
  function fixFascia(){ if (!present(fascia)) fascia = ["mat", "pom", "sera"].filter(present)[0] || fascia; }
  fixFascia();
  function rowsOn(){ return [].slice.call(curDay().querySelectorAll(".wr, .wg")); }
  function visible(el){
    if (el.getAttribute("data-f") !== fascia) return false;
    if (cat === "solo") return el.getAttribute("data-s") === "1";
    return cat === "all" || el.getAttribute("data-c") === cat;
  }
  var map = null, markers = [];
  function render(){
    var seg = $("wseg"), html = "";
    var fh = "";
    if (cfg.kind !== "stasera") ["mat", "pom", "sera"].forEach(function(f){ var sec = present(f); if (!sec) return; var n = sec.querySelectorAll(".wr").length; fh += '<button type="button" data-fa="' + f + '" aria-pressed="' + (f === fascia) + '">' + cfg.fasce[f] + "<small>" + n + "</small></button>"; });
    // sul weekend due righe: Sabato · Domenica sopra, Mattina · Pomeriggio · Sera sotto (07/10/2026)
    if (weekend) { cfg.keys.forEach(function(k, i){ if (cfg.rel && k < today) return; var n = days[i].querySelectorAll(".wr").length; html += '<button type="button" data-day="' + i + '" aria-pressed="' + (i === di) + '">' + cfg.dayLabels[i] + "<small>" + n + "</small></button>"; }); seg.innerHTML = html; $("wsub").innerHTML = fh; }
    else { seg.innerHTML = fh; $("wsub").innerHTML = ""; }
    var counts = {}, solo = 0;
    rowsOn().forEach(function(el){ if (el.parentNode.classList.contains("wgi")) return; if (el.getAttribute("data-f") !== fascia) return; var c = el.getAttribute("data-c"); counts[c] = (counts[c] || 0) + 1; if (el.getAttribute("data-s") === "1") solo++; });
    var chips = '<button type="button" data-cat="all" aria-pressed="' + (cat === "all") + '">' + T.all + "</button>";
    if (solo) chips += '<button type="button" data-cat="solo" aria-pressed="' + (cat === "solo") + '">' + T.solo + "</button>";
    Object.keys(counts).sort(function(a, b){ return counts[b] - counts[a]; }).forEach(function(c){ chips += '<button type="button" data-cat="' + c + '" aria-pressed="' + (cat === c) + '">' + (cfg.chips[c] || c) + "</button>"; });
    $("wchips").innerHTML = chips;
    // sezioni e righe
    [].slice.call(curDay().querySelectorAll(".wf")).forEach(function(sec){ sec.hidden = sec.getAttribute("data-f") !== fascia; });
    var shown = 0, cut = 0, lockAfter = null;
    [].slice.call(curDay().querySelectorAll(".wf > .wr, .wf > .wg")).forEach(function(el){
      var ok = visible(el); el.hidden = !ok; el.classList.remove("wcut"); el.inert = false;
      if (!ok) return;
      shown++;
      if (!logged && shown > 4) { el.classList.add("wcut"); el.inert = true; cut += el.classList.contains("wg") ? el.querySelectorAll(".wr").length : 1; if (!lockAfter) lockAfter = el; }
    });
    var lock = $("wlock");
    if (lockAfter) { lockAfter.parentNode.insertBefore(lock, lockAfter); lock.hidden = false; $("wlockn").textContent = T.more === "altri eventi" ? "Ci sono altri " + cut + " eventi " + (weekend ? dayFascia() : cfg.when[fascia]) + ". " + T.only : cut + " " + T.more + ". " + T.only; }
    else lock.hidden = true;
    var n = rowsOn().filter(function(el){ return el.classList.contains("wr") && !(el.closest(".wgi")) && visible(el); }).length + [].slice.call(curDay().querySelectorAll(".wg")).filter(visible).reduce(function(a, g){ return a + g.querySelectorAll(".wr").length; }, 0);
    $("wcount").innerHTML = "<b>" + n + "</b> " + (weekend ? dayFascia() : cfg.kind === "stasera" ? cfg.when.sera : cfg.when[fascia]);
    drawPins();
  }
  function pinRows(){ return [].slice.call(curDay().querySelectorAll(".wr")).filter(function(r){ var box = r.closest(".wg") || r; return visible(box) && r.getAttribute("data-ll"); }); }
  function drawPins(){
    if (!map) return;
    markers.forEach(function(m){ m.remove(); }); markers = [];
    pinRows().slice(0, 200).forEach(function(r){
      var ll = r.getAttribute("data-ll").split(","), el = document.createElement("a");
      el.className = "wpin" + (r.getAttribute("data-s") === "1" ? " wsolo" : ""); el.href = r.getAttribute("href");
      el.setAttribute("aria-label", r.querySelector(".t").textContent);
      el.innerHTML = "<i><span>" + r.getAttribute("data-e") + "</span></i>";
      el.addEventListener("click", function(e){ if (!logged) { e.preventDefault(); toLogin("pin", r.getAttribute("href")); } });
      markers.push(new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat([+ll[1], +ll[0]]).addTo(map));
    });
  }
  function loadMap(){
    var css = document.createElement("link"); css.rel = "stylesheet"; css.href = "https://cdnjs.cloudflare.com/ajax/libs/maplibre-gl/4.7.1/maplibre-gl.min.css"; document.head.appendChild(css);
    var sc = document.createElement("script"); sc.src = "https://cdnjs.cloudflare.com/ajax/libs/maplibre-gl/4.7.1/maplibre-gl.min.js";
    sc.onload = function(){
      map = new maplibregl.Map({ container: "wmap", style: "https://tiles.openfreemap.org/styles/liberty", center: cfg.city, zoom: 10.6, interactive: logged, attributionControl: false });
      drawPins();   // i pin non aspettano lo stile e le mattonelle: su un telefono lento la mappa ci mette secondi
    };
    document.head.appendChild(sc);
  }
  loadMap();
  $("wwheel").setAttribute("data-new", T.nuovo);
  document.addEventListener("click", function(e){
    var t = e.target.closest("button, a"); if (!t) return;
    if (t.hasAttribute("data-fa")) { fascia = t.getAttribute("data-fa"); cat = "all"; render(); return; }
    if (t.hasAttribute("data-day")) { days[di].hidden = true; di = +t.getAttribute("data-day"); days[di].hidden = false; cat = "all"; fixFascia(); render(); return; }
    if (t.hasAttribute("data-cat")) { cat = t.getAttribute("data-cat"); render(); return; }
    if (t.classList.contains("wgh")) { e.preventDefault(); if (!logged) { toLogin(t.getAttribute("data-gate"), location.pathname); return; } t.parentNode.classList.toggle("open"); return; }
    if (t.id === "wwheel") { if (!logged) { toLogin("ruota", location.pathname + "#ruota"); return; } openWheel(); return; }
    if (!logged && (t.classList.contains("wr") || t.classList.contains("wfull") || t.hasAttribute("data-gate"))) { e.preventDefault(); toLogin(t.getAttribute("data-gate") || "evento", t.classList.contains("wr") ? t.getAttribute("href") : t.classList.contains("wfull") ? t.getAttribute("href") : location.pathname); }
  }, true);
  // la ruota, come nella home (UI.md §3.13): sei spicchi, pesca tra gli eventi di oggi e domani che iniziano fra almeno un'ora
  var SL = ["🏃", "🎨", "🍽️", "🎲", "🎤", "📚"], SLC = { sport: 0, lab: 1, tavola: 2, giochi: 3, serate: 4 };
  var disc = $("wdisc");
  SL.forEach(function(x, i){ var sp = document.createElement("span"), a = (i * 60 + 30) * Math.PI / 180; sp.textContent = x; sp.style.transform = "translate(" + (Math.sin(a) * 70) + "px," + (-Math.cos(a) * 70) + "px) translate(-50%,-50%)"; sp.setAttribute("aria-hidden", "true"); disc.appendChild(sp); });
  var rot = 0, left = 3, seen = [];
  function openWheel(){ left = 3; seen = []; $("wres").hidden = true; $("wagain").hidden = true; $("wspin").hidden = false;
    $("wfil").innerHTML = ["Gratis", "Sport", "Serata", "Cena"].map(function(f){ return '<button type="button" data-wf="' + f + '" aria-pressed="false">' + T.f[f] + "</button>"; }).join("");
    $("wbg").hidden = false; $("wsheet").hidden = false; track("ruota_open", location.pathname); }
  function closeWheel(){ $("wbg").hidden = true; $("wsheet").hidden = true; }
  $("wx").onclick = closeWheel; $("wbg").onclick = closeWheel;
  $("wfil").addEventListener("click", function(e){ var b = e.target.closest("button"); if (b) b.setAttribute("aria-pressed", b.getAttribute("aria-pressed") !== "true"); });
  function pool(){
    var on = [].slice.call($("wfil").querySelectorAll('[aria-pressed="true"]')).map(function(b){ return b.getAttribute("data-wf"); });
    var soon = Date.now() + 3600e3;
    return [].slice.call(document.querySelectorAll(".wday .wr")).filter(function(r){
      if (r.closest(".wg")) return false;
      if (+r.getAttribute("data-ts") < soon) return false;
      if (seen.indexOf(r.getAttribute("href")) >= 0) return false;
      var c = r.getAttribute("data-c"), h = +r.querySelector("time").textContent.slice(0, 2);
      if (c === "mercati") return false;
      if (on.indexOf("Gratis") >= 0 && r.getAttribute("data-free") !== "1") return false;
      if (on.indexOf("Sport") >= 0 && c !== "sport") return false;
      if (on.indexOf("Serata") >= 0 && h < 18) return false;
      if (on.indexOf("Cena") >= 0 && c !== "tavola") return false;
      return true;
    });
  }
  function spin(){
    var P = pool(), W = [];
    P.forEach(function(r){ W.push(r); if (r.getAttribute("data-s") === "1") W.push(r); });
    if (!W.length) { $("wres").innerHTML = '<p class="s">' + T.none + "</p>"; $("wres").hidden = false; $("wspin").hidden = true; return; }
    var r = W[Math.floor(Math.random() * W.length)], sl = SLC[r.getAttribute("data-c")]; if (sl == null) sl = 5;
    seen.push(r.getAttribute("href"));
    var target = 360 - (sl * 60 + 30); rot += 3 * 360 + ((target - (rot % 360)) + 360) % 360;
    disc.style.transform = "rotate(" + rot + "deg)"; $("wspin").hidden = true; $("wagain").hidden = true;
    track("ruota_gira", location.pathname + "?giro=" + (4 - left));
    setTimeout(function(){
      left--;
      var c = r.cloneNode(true); c.classList.remove("wcut"); c.inert = false; c.hidden = false;
      $("wres").innerHTML = '<span class="s">' + T.go + "</span>"; $("wres").appendChild(c);
      var ci = document.createElement("a"); ci.className = "btn"; ci.href = r.getAttribute("href"); ci.textContent = T.ci; ci.onclick = function(){ track("ruota_join", r.getAttribute("href")); }; $("wres").appendChild(ci);
      $("wres").hidden = false;
      if (left > 0) { $("wagain").hidden = false; $("wagain").textContent = T.another + left + T.left; }
    }, matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 1000);
  }
  $("wspin").onclick = spin; $("wagain").onclick = spin;
  render();
  if (logged && location.hash === "#ruota") openWheel();
})();
</script>`;

// «Oggi» e «weekend» nel design da rivista delle guide (16/12/2026, Filippo: «aggiornerei anche le altre pagine,
// tipo cosa fare a Bergamo oggi»): foto grande col titolo e il riquadro «In breve» calcolato dagli eventi del
// giorno; sotto restano la mappa e la lista di sempre. La foto c'è solo dove l'abbiamo (per ora Bergamo, in
// italiano): nelle altre città la testata è senza foto, mai una foto di Bergamo su un'altra città.
const RIVISTA_WHEN = new Set(["oggi", "weekend"]);
const FOTO_WHEN = { bergamo: { oggi: "/guide/bergamo/oggi-copertina.jpg", weekend: "/guide/bergamo/weekend-copertina.jpg" } };
function testaWhen(kind, h1, list) {
  if (!RIVISTA_WHEN.has(kind)) return `<h1>${esc(h1)}</h1>`;
  const E = en(), foto = !E && FOTO_WHEN[CITY] && FOTO_WHEN[CITY][kind];
  const kicker = `<span class="gd-kicker">${E ? (kind === "oggi" ? "Today" : "This weekend") : (kind === "oggi" ? "Oggi" : "Nel weekend")} · ${esc(CITY_NAME)}</span>`;
  const meta = `<div class="gd-meta">${E ? "Updated every night" : "Si aggiorna da sola ogni notte"} · ${list.length} ${E ? "events" : "eventi"}</div>`;
  const testa = foto
    ? `<header class="gd-hero"><img src="${esc(foto)}" alt="" width="1400" height="1050" loading="eager" decoding="async"><div class="in">${kicker}<h1>${esc(h1)}</h1>${meta}</div></header><div class="gd-did" style="padding:0 22px">Immagine di copertina creata con l'intelligenza artificiale</div>`
    : `<header class="gd-top">${kicker}<h1>${esc(h1)}</h1>${meta}</header>`;
  const free = list.filter(p => !(p.price_cents > 0)).length, solo = list.filter(isSolo).length;
  // «Stasera»: serate vere (concerti, spettacoli, cene, karaoke, discoteca) che cominciano dalle 19; mai piste o mercati aperti tutto il giorno
  const SERATA = new Set(["concert", "show", "karaoke", "nightlife", "dancing", "dinner", "aperitivo", "cinema", "singles", "games", "wine"]);
  const sera = list.filter(p => SERATA.has(p.sport) && (p.dates || []).some(d => d.start >= NOW && +fmtTime(d.start, d.tz).slice(0, 2) >= 19)).slice(0, 2);
  const towns = townLine(list).slice(0, 3).map(x => x.replace(/ \(\d+\)$/, ""));
  const righe = E ? [] : [
    { k: `${list.length} eventi`, v: `A ${CITY_NAME} e in provincia${towns.length ? `: ${joinIt(towns)} e altri paesi` : ""}` },
    free ? { k: "Gratis", v: `${free} eventi gratis o senza un prezzo indicato` } : null,
    solo ? { k: "Anche da soli", v: `${solo} eventi dove si arriva da soli: corse, camminate, laboratori` } : null,
    sera.length ? { k: kind === "oggi" ? "Stasera" : "La sera", v: joinIt(sera.map(p => `${p.title}${evTown(p) ? " a " + evTown(p).replace(/, $/, "") : ""}`)) } : null,
  ].filter(Boolean);
  return testa + (righe.length ? `<div class="gd-breve" style="margin-top:22px"><h3>In breve</h3><ul>${righe.map(b => `<li><b>${esc(b.k)}</b><span>${esc(cut(b.v, 140))}</span></li>`).join("")}</ul></div>` : "");
}
function whenPage(kind) {
  const w = WHEN[kind], url = whenUrl(kind), list = w.list.slice().sort(byDate);
  const days = w.keys.map(k => { const [y, m, d] = k.split("-"); return new Date(Date.UTC(+y, +m - 1, +d, 12)); });
  const dayNames = days.map(d => fmtDay(d, DEFAULT_TZ));
  const free = list.filter(p => !(p.price_cents > 0)).length;
  const towns = townLine(list);
  const when = kind === "weekend" ? (en() ? `this weekend (${joinIt(dayNames)})` : `nel weekend (${joinIt(dayNames)})`)
             : kind === "oggi" ? (en() ? `today, ${fmtDate(NOW)}` : `oggi, ${fmtDate(NOW)}`)
             : kind === "stasera" ? (en() ? `tonight, ${fmtDate(NOW)}, from 6 pm` : `stasera, ${fmtDate(NOW)}, dalle 18`)
             : (en() ? `tomorrow, ${fmtDate(dayAfter(1))}` : `domani, ${fmtDate(dayAfter(1))}`);
  // "oggi" e "domani" sono un articolo del giorno: la data sta nel titolo ("Cosa fare a Bergamo oggi,
  // sabato 4 ottobre") e la lista è divisa in mattina, pomeriggio e sera. È la pagina che la gente
  // cerca di più (Trends: "cosa fare oggi a bergamo" +180%, 29/09/2026) e deve leggersi come un giornale.
  const giornata = kind === "oggi" || kind === "domani";
  const dataBreve = giornata ? fmtDay(days[0], DEFAULT_TZ).toLowerCase() : "";
  const h1 = en() ? `What to do in ${CITY_NAME} ${W_EN[kind]}${giornata ? `, ${fmtDay(days[0], DEFAULT_TZ)}` : ""}`
                  : `Cosa fare a ${CITY_NAME} ${W_IT[kind]}${giornata ? `, ${dataBreve}` : ""}`;
  // Il titolo comincia con "Eventi oggi a …" e tiene "cosa fare" in coda (07/10/2026). Su ChatGPT la gente
  // scrive "eventi oggi a Bergamo" e ChatGPT cerca su Bing, che pesa le parole esatte del titolo più di Google:
  // per quella domanda citava L'Eco e VisitBergamo. L'h1 resta "Cosa fare a Bergamo oggi", la forma di Google.
  // nei giorni di Halloween, dell'Immacolata e di Capodanno la ricorrenza va nel titolo: è quello che la gente cerca
  const occ = en() ? null : ricorrenzaDi(w.keys, true);
  // e la data del weekend e della sera (26/10/2026): su Google si cerca "manifestazioni torino sabato 24 ottobre 2026"
  // (297 impressioni in una settimana, posizione 9) e i titoli non avevano la data.
  const dateWeekend = (() => { const f = days.map(d => fmtShort(d, DEFAULT_TZ)); const m = f.map(x => x.replace(/^\d+\s*/, ""));
    return m.every(x => x === m[0]) ? `${joinIt(f.map(x => x.split(" ")[0]))} ${m[0]}` : joinIt(f); })();
  const dataTitolo0 = kind === "weekend" ? dateWeekend : kind === "stasera" ? (en() ? fmtDay(days[0], DEFAULT_TZ) : fmtDay(days[0], DEFAULT_TZ).toLowerCase()) : "";
  // la data entra solo se il titolo resta intero (in inglese "31 October and 1 November" lo faceva tagliare)
  const dataTitolo = dataTitolo0 && (en() ? `Events ${W_EN[kind]} in ${CITY_NAME}, ${dataTitolo0}: what to do (${list.length})`
    : `Eventi ${W_IT[kind]} a ${CITY_NAME}, ${dataTitolo0}: cosa fare (${list.length})`).length <= 68 ? dataTitolo0 : "";
  const title = cut(en()
    ? `Events ${W_EN[kind]} in ${CITY_NAME}${giornata ? `, ${fmtDay(days[0], DEFAULT_TZ)}` : dataTitolo ? `, ${dataTitolo}` : ""}: what to do (${list.length})`
    : occ && kind === "weekend" ? `Eventi nel weekend ${occ.key === "immacolata" ? "del" : "di"} ${occ.nome} a ${CITY_NAME}: cosa fare (${list.length})`
    : occ ? `Eventi ${W_IT[kind]} a ${CITY_NAME}${giornata ? `, ${dataBreve}` : ""} (${cap(occ.nome)}): cosa fare (${list.length})`
    : `Eventi ${W_IT[kind]} a ${CITY_NAME}${giornata ? `, ${dataBreve}` : dataTitolo ? `, ${dataTitolo}` : ""}: cosa fare (${list.length})`, 68) + " | anyplans";
  const lead = en()
    ? `${list.length} events in ${CITY_NAME} and its province ${when}: ${joinIt(towns.slice(0, 4).map(t => t.replace(/ \(\d+\)$/, "")))} and more. Town festivals, markets, concerts, runs, dinners: pick one and go with other people. Updated every night.`
    : `${list.length} eventi a ${CITY_NAME} e provincia ${when}: ${joinIt(towns.slice(0, 4).map(t => t.replace(/ \(\d+\)$/, "")))} e altri. Feste di paese, mercati, concerti, uscite di corsa, cene: ne scegli uno e ci vai insieme ad altre persone. Aggiornato ogni notte.`;
  const descr = cut(lead, 160);
  const first = list.slice(0, 8).map(p => `${p.title}${evTown(p) ? (en() ? " in " : " a ") + evTown(p).replace(/, $/, "") : ""}`);
  const faq = en() ? [
    { q: `What is on in ${CITY_NAME} ${W_EN[kind]}?`,
      a: `${list.length} events ${when}: ${joinIt(first)}${list.length > 8 ? " and more, all in the list above" : ""}.` },
    { q: `Is there anything free ${W_EN[kind]} in ${CITY_NAME}?`,
      a: `${free} of the ${list.length} are free, mostly town festivals, markets and group walks. When there is a ticket or a fee, the price is on the event page.` },
    { q: `Where are they?`, a: `In ${CITY_NAME} and its province: ${joinIt(towns)}. Every page has the meeting point and a link to the map.` },
    { q: `Can I go alone?`, a: `Yes, that is the point: on anyplans you see who else is going and you join them. Sign-up is free, you only need an email, and you must be 18 or older.` },
  ] : [
    { q: `Cosa si fa a ${CITY_NAME} ${W_IT_Q[kind]}?`,
      a: `${list.length} eventi ${when}: ${joinIt(first)}${list.length > 8 ? " e altri, tutti nella lista qui sopra" : ""}.` },
    { q: `C'è qualcosa di gratis ${W_IT_Q[kind]} a ${CITY_NAME}?`,
      a: `${free} eventi su ${list.length} sono gratis: soprattutto feste di paese, mercati e camminate di gruppo. Quando c'è un biglietto o una quota, il prezzo è scritto nella pagina dell'evento.` },
    { q: `In che paesi?`, a: `A ${CITY_NAME} e in provincia: ${joinIt(towns)}. In ogni pagina c'è il punto di ritrovo e il link alla mappa.` },
    { q: `Ci posso andare da solo?`, a: `Sì, è il senso di anyplans: vedi chi altro ci va e ti unisci. Registrarsi è gratis, serve solo l'email, e bisogna avere almeno 18 anni.` },
  ];
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: h1, url,
    itemListElement: list.slice(0, 50).map((p, i) => ({ "@type": "ListItem", position: i + 1, url: eventUrl(p), name: p.title })) })
    + (giornata ? "\n" + jsonld({ "@context": "https://schema.org", "@type": "Article", headline: h1, description: descr, url, mainEntityOfPage: url,
        datePublished: NOW.toISOString().slice(0, 10), dateModified: NOW.toISOString().slice(0, 10), inLanguage: en() ? "en" : "it-IT",
        author: { "@type": "Organization", name: "anyplans", url: SITE }, publisher: { "@type": "Organization", name: "anyplans", url: SITE }, image: [OG_DEFAULT] }) : "");
  const others = whenOther(kind).map(k => `<a href="${rel(whenUrl(k))}">${en() ? "What to do " : "Cosa fare "}${whenName(k)}</a>`)
    .concat(months.map(m => `<a href="${rel(monthUrl(m))}">${en() ? "Events in " : "Eventi a "}${monthLabel(m)}</a>`)).join("");
  const body = `
${testaWhen(kind, h1, list)}
${crumbs([["anyplans", L.home], [CITY_NAME, rel(hubUrl())], [en() ? (W_EN_CAP[kind]) : cap(whenName(kind)), null]])}
${whenAppHtml(kind, w, list)}
<p class="lead">${esc(lead)}</p>
${ricorrenzaBox(en() ? null : ricorrenzaDi(w.keys, false), url)}
${list.length ? `<h2>${en() ? "By kind" : "Per tipo"}</h2><div class="tags">${typeChips(list, kind === "oggi")}</div>` : ""}
${others ? `<h2>${en() ? "Other days" : "Altri giorni"}</h2><div class="tags">${others}</div>` : ""}
${faqHtml(faq)}
${WHEN_JS}
`;
  const lastmod = list.length ? new Date(Math.max(...list.map(p => p.updated))) : NOW;
  return { html: layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body, modified: lastmod, head: `<style>${WHEN_CSS}</style>` + (RIVISTA_WHEN.has(kind) ? GUIDE_CSS : ""), alt: inLocale(en() ? "it" : "en", () => whenUrl(kind)) }), lastmod };
}

function monthPage(m) {
  const url = monthUrl(m), label = monthLabel(m);
  const list = (monthIdx.get(m) || []).slice().sort(byDate);
  const free = list.filter(p => !(p.price_cents > 0)).length;
  const towns = townLine(list);
  const h1 = en() ? `Events in ${CITY_NAME} in ${label}` : `Eventi a ${CITY_NAME} a ${label}`;
  const title = cut(h1, 44) + `: ${list.length} | anyplans`;
  const kinds = [...new Map(list.map(p => [p.sport, p.sport])).keys()].slice(0, 5).map(x => tLabel(tipo(x)).toLowerCase());
  const lead = en()
    ? `${list.length} events in ${CITY_NAME} and its province in ${label}: ${joinIt(kinds)}. Day by day, with times, place and price, in ${joinIt(towns.slice(0, 4).map(t => t.replace(/ \(\d+\)$/, "")))} and other towns. You sign up and go with other people.`
    : `${list.length} eventi a ${CITY_NAME} e provincia a ${label}: ${joinIt(kinds)}. Giorno per giorno, con orari, luogo e prezzo, a ${joinIt(towns.slice(0, 4).map(t => t.replace(/ \(\d+\)$/, "")))} e in altri paesi. Ti iscrivi e ci vai insieme ad altre persone.`;
  const descr = cut(lead, 160);
  const evLine = (p) => `${p.title} (${evTown(p)}${whenLabel(p).toLowerCase()})`;
  const faq = en() ? [
    { q: `What is on in ${CITY_NAME} in ${label}?`, a: `${list.length} events: ${joinIt(list.slice(0, 8).map(evLine))}${list.length > 8 ? " and more, all in the list above" : ""}.` },
    { q: `Which towns?`, a: `${joinIt(towns)}. Every page has the meeting point and a link to the map.` },
    { q: `How much do they cost?`, a: `${free} of the ${list.length} are free. When there is a ticket or a fee, the price is on the event page; you pay the organiser, not anyplans.` },
  ] : [
    { q: `Cosa c'è a ${CITY_NAME} a ${label}?`, a: `${list.length} eventi: ${joinIt(list.slice(0, 8).map(evLine))}${list.length > 8 ? " e altri, tutti nella lista qui sopra" : ""}.` },
    { q: `In che paesi?`, a: `${joinIt(towns)}. In ogni pagina c'è il punto di ritrovo e il link alla mappa.` },
    { q: `Quanto costano?`, a: `${free} su ${list.length} sono gratis. Quando c'è un biglietto o una quota il prezzo è nella pagina dell'evento: si paga a chi organizza, non ad anyplans.` },
  ];
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: h1, url,
    itemListElement: list.slice(0, 50).map((p, i) => ({ "@type": "ListItem", position: i + 1, url: eventUrl(p), name: p.title })) });
  const others = months.filter(x => x !== m).map(x => `<a href="${rel(monthUrl(x))}">${en() ? "Events in " : "Eventi a "}${monthLabel(x)}</a>`)
    .concat(whenOther(null).map(k => `<a href="${rel(whenUrl(k))}">${en() ? "What to do " : "Cosa fare "}${whenName(k)}</a>`)).join("");
  const body = `
${crumbs([["anyplans", L.home], [CITY_NAME, rel(hubUrl())], [label, null]])}
<h1>${esc(h1)}</h1>
<p class="lead">${esc(lead)}</p>
<div class="cta"><a class="btn" href="${MAP_URL}">${en() ? "See them on the map" : "Vedili sulla mappa"}</a><a class="btn ghost" href="${rel(hubUrl())}">${en() ? "All events" : "Tutti gli eventi"}</a></div>
<h2>${en() ? "By kind" : "Per tipo"}</h2><div class="tags">${typeChips(list)}</div>
<h2>${en() ? "The list" : "La lista"}</h2>
${listHtml(list.slice(0, 80))}
${others ? `<h2>${en() ? "Other periods" : "Altri periodi"}</h2><div class="tags">${others}</div>` : ""}
${faqHtml(faq)}
`;
  const lastmod = list.length ? new Date(Math.max(...list.map(p => p.updated))) : NOW;
  return { html: layout({ title, description: descr, url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body, modified: lastmod, alt: inLocale(en() ? "it" : "en", () => monthUrl(m)) }), lastmod };
}

// ── llms.txt: what the site is and where the answers are, for AI crawlers (llmstxt.org) ──
function llmsTxt() {
  const line = (name, href, note) => `- [${name}](${href})${note ? `: ${note}` : ""}`;
  // una sezione senza righe non si stampa: "## Gruppi" seguito dal vuoto e' rumore per chi legge il file
  const section = (title, lines) => lines.filter(Boolean).length ? `\n## ${title}\n\n${lines.filter(Boolean).join("\n")}\n` : "";
  // gli indirizzi veri delle pagine, non ricostruiti a mano: a Bergamo l'hub e' /bergamo/cosa-fare/ (in
  // /bergamo/ c'e' l'app), nelle altre citta e' /milano/. Scritti a mano, le 28 citta nuove mandavano
  // ChatGPT, Claude e Perplexity su tre 404 in cima al file.
  const itHub = inLocale("it", hubUrl), enHub = inLocale("en", hubUrl);
  const itRunning = inLocale("it", runningUrl), enRunning = inLocale("en", runningUrl);
  const itGroups = inLocale("it", groupsUrl), enGroups = inLocale("en", groupsUrl);
  const dayLines = [];
  for (let i = 0; i < 7; i++) {
    const rows = schedules.filter(x => x.weekday === i && runClubs.some(g => g.slug === x.community_slug));
    if (rows.length) dayLines.push(line(`Run club il ${WEEKDAYS_IT[i].toLowerCase()}`, `${itRunning}${LOCALES.it.daySlug[i]}/`, rows.map(r => `${r.community_name} alle ${hhmm(r.start_time)}`).join(", ")));
  }
  const altre = CITTA.filter(c => c.slug !== CITY).map(c => c.nome);
  return `# anyplans

> anyplans (anyplans.in) è la mappa degli eventi veri di ${CITY_NAME} e provincia: feste di paese e sagre, teatro e spettacoli, concerti, mercati, incontri e conferenze, visite guidate, camminate e gruppi di cammino, mostre, corsi di cucina e di ceramica, volontariato, uscite sportive, cene con sconosciuti. Raccoglie gli eventi già esistenti dai siti dei comuni, delle associazioni e delle piattaforme dove vengono annunciati, più quelli pubblicati dai gruppi; chi li vede si iscrive e ci va insieme ad altri. Solo maggiorenni. Registrazione gratuita con email. Questo file parla di ${CITY_NAME}: il sito copre ${CITTA.length} città italiane (${altre.join(", ")}), l'indice è ${SITE}/llms.txt.

Le pagine si rigenerano ogni notte dai dati: date, orari, luoghi e prezzi sono quelli pubblicati da chi organizza. Ultimo aggiornamento: ${NOW.toISOString().slice(0, 10)}. Instagram: ${INSTAGRAM}. Contatto: hello@anyplans.in.
${section("Pagine principali", [
  line(`Cosa fare a ${CITY_NAME}`, itHub, `tutti gli eventi in programma (${upcomingPages.length}), per tipo e per paese; risponde a "cosa fare a ${CITY_NAME} oggi / questo weekend"`),
  runClubs.length ? line(`Running club a ${CITY_NAME}`, itRunning, `${runClubs.length} run club per giorno della settimana, con ritrovo, orario e domande frequenti`) : "",
  groups.length ? line(`Gruppi a ${CITY_NAME}`, itGroups, `${groups.length} associazioni, club e comunità che pubblicano eventi`) : "",
  line("Tutte le città", `${SITE}/citta/`, "l'elenco delle città con quanti eventi ha ognuna"),
  line("Le regole di anyplans", `${SITE}/guidelines.html`),
  line("Privacy", `${SITE}/privacy-it.html`),
  line("Condizioni d'uso", `${SITE}/terms-it.html`),
])}${section(`Le guide di ${CITY_NAME}`, GUIDE.map(g => line(g.titolo, guideUrl(g), g.descrizione)))}${section("Eventi per tipo e per paese", [
  ...types.map(x => line(`${x.t.label} a ${CITY_NAME}`, `${SITE}/${CITY}/${x.slug}/`, `${x.list.filter(p => !p.isPast).length} in programma`)),
  ...towns.map(x => line(`Feste ed eventi a ${x.town}`, `${SITE}/${CITY}/${x.slug}/`, `${x.list.filter(p => !p.isPast).length} in programma`)),
])}${section("Running club per giorno", dayLines)}${section("Gruppi",
  groups.map(g => line(g.name, groupUrl(g), isRunClub(g) ? (g.sport === "walking" ? "gruppo di camminata" : "run club") : (g.upcoming_count > 0 ? `${g.upcoming_count} eventi in programma` : ""))),
)}${section("Prossimi eventi",
  upcomingPages.slice(0, 40).map(p => line(p.title, eventUrl(p), `${whenLabel(p)}, ${placeShort(p)}, ${fmtPrice(p.price_cents)}`)),
)}${section("Optional", [
  line("Tutte le pagine in un file", `${SITE}/${LLMS_FILE}`, "titolo, riassunto e domande frequenti di ogni pagina"),
  line("Sitemap", `${SITE}/sitemap.xml`),
  line("Versione inglese della home", `${SITE}/en/`),
])}${section("English pages (same content, for visitors)", [
  line(`Things to do in ${CITY_NAME}`, enHub, `all upcoming events, by kind and by town; answers "what to do in ${CITY_NAME} today / this weekend"`),
  runClubs.length ? line(`Running clubs in ${CITY_NAME}`, enRunning, `${runClubs.length} run clubs by weekday, open to visitors too`) : "",
  groups.length ? line(`Groups in ${CITY_NAME}`, enGroups) : "",
  ...types.map(x => line(`${EN_TYPES[x.sport]?.[1] || x.t.label} in ${CITY_NAME}`, `${SITE}/en/${CITY}/${EN_TYPES[x.sport]?.[0] || x.slug}/`)),
])}`;
}

// ── robots & sitemap ──────────────────────────────────────────────────────────
const ROBOTS = `User-agent: *
Disallow: ${APP}/login.html
Disallow: ${APP}/profilo.html
Disallow: ${APP}/crea.html
Disallow: ${APP}/crea-community.html
Disallow: ${APP}/dashboard.html
Disallow: ${APP}/checkin.html
Disallow: ${APP}/notifiche.html
Disallow: ${APP}/impostazioni.html
Disallow: ${APP}/miei.html
Disallow: ${APP}/seguo.html
Disallow: ${APP}/chiedi.html
Disallow: ${APP}/tipo-account.html
Disallow: ${APP}/raccontaci-gruppo.html
Disallow: /v2/
Disallow: /index-waitlist.html

# AI answer engines are welcome on the public pages (same rules as everyone)
User-agent: GPTBot
User-agent: OAI-SearchBot
User-agent: ChatGPT-User
User-agent: ClaudeBot
User-agent: Claude-SearchBot
User-agent: PerplexityBot
User-agent: Google-Extended
User-agent: Applebot-Extended
User-agent: Bingbot
Allow: /

Sitemap: ${SITE}/sitemap.xml
`;
const sitemapEntries = []; // {loc, lastmod}
// Il lastmod della sitemap dice quando la pagina è cambiata davvero, non quando la fonte ha ritoccato
// updated_at: il 4/10/2026 la sitemap di Milano dava 3.196 pagine "modificate ieri" e 2.410 "tre giorni
// fa", quasi tutte identiche a prima. Un lastmod che mente Google smette di leggerlo, e le pagine nuove
// aspettano in coda con le altre (20.113 "scoperte, non indicizzate"). L'impronta della pagina (senza le
// date ISO che cambiano da sole) sta nello stato della città: se è uguale a ieri, il lastmod resta quello.
const impronte = {};
const addUrl = (loc, lastmod) => {
  const r = loc.replace(SITE, "").replace(/^\/|\/$/g, "");
  const dichiarato = (lastmod || NOW).toISOString().slice(0, 10);
  const imp = impronte[r];
  const m = imp ? (imp.m || dichiarato) : dichiarato;
  if (imp) imp.m = m;
  sitemapEntries.push({ loc, lastmod: m });
};
const LLMS_FILE = CITY === HOME_CITY ? "llms-full.txt" : `llms-${CITY}.txt`;
// una sitemap per citta (sitemap-milano.xml) e un indice che le tiene insieme: Google vuole al massimo
// 50.000 url per file e, soprattutto, cosi si vede in Search Console quale citta e' indicizzata e quale no
// ── IndexNow ──────────────────────────────────────────────────────────────────
// deploy-site.sh avvisa gia' IndexNow, ma solo quando Filippo deploya dal Mac e solo per una manciata di
// pagine. Le pagine nuove nascono di notte, qui dentro: un ping dice a Bing (e quindi a Copilot e a ChatGPT,
// che pescano da li) quali sono cambiate, senza aspettare che ripassi da solo. Si manda solo cio' che e'
// cambiato davvero: il lastmod di un evento e' il suo updated_at, quindi in una notte tranquilla partono
// gli indici e poco altro.
// Si accende da solo dentro GitHub Actions (il file del workflow non si puo' toccare da qui: il token del
// deploy non ha il permesso "workflow") oppure a mano con --indexnow. I giri di prova in locale non avvisano nessuno.
// Chiave nuova dal 07/10/2026. Con la vecchia (7f2611…) bing.com e api.indexnow.org rispondevano 403
// "UserForbiddedToAccessSite" e si mandava solo a Yandex, contando che passasse gli url a Bing: non lo
// faceva. Bing conosceva 55 pagine del sito contro le 16.307 di Google, e ChatGPT, che cerca su Bing, per
// "eventi oggi a Bergamo" citava L'Eco e VisitBergamo. Con la chiave nuova Bing risponde 202: si manda a
// Bing direttamente, e a Yandex per gli altri.
const INDEXNOW_KEY = "ed8417d88e2a8753c9aa9f07b772d44d";
const INDEXNOW_ENDPOINTS = ["https://www.bing.com/indexnow", "https://yandex.com/indexnow"];
const INDEXNOW = args.includes("--indexnow") || process.env.GITHUB_ACTIONS === "true";
async function indexNow() {
  if (!INDEXNOW || FIXTURE) return;
  const today = NOW.toISOString().slice(0, 10);
  const cambiati = [...new Set((args.includes("--indexnow-tutto") ? sitemapEntries : sitemapEntries.filter(e => e.lastmod === today)).map(e => e.loc))];
  if (!cambiati.length) return console.log("indexnow: niente di cambiato oggi");
  // se una fonte ritocca updated_at a ogni passata, "cambiato oggi" diventa tutta la citta e ogni notte
  // partirebbero tredicimila indirizzi: un elenco cosi non e' piu' una notizia. Si manda il primo migliaio,
  // e sono gli indici e le pagine "oggi / domani / weekend", che stanno in cima perche' scritti per primi.
  const TETTO = 1000;
  const urls = cambiati.slice(0, TETTO);
  if (cambiati.length > TETTO) console.log(`indexnow: ${cambiati.length} pagine cambiate, ne mando ${TETTO} (le altre le trova dalla sitemap)`);
  for (let i = 0; i < urls.length; i += 10000) {
    const chunk = urls.slice(i, i + 10000);
    for (const ep of INDEXNOW_ENDPOINTS) try {
      const res = await fetch(ep, {
        method: "POST", headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ host: "anyplans.in", key: INDEXNOW_KEY, keyLocation: `${SITE}/${INDEXNOW_KEY}.txt`, urlList: chunk }),
      });
      console.log(`indexnow ${new URL(ep).hostname}: ${chunk.length} url → HTTP ${res.status}`);
    } catch (e) {
      console.log(`indexnow ${ep}: non risponde (${e.message}) — le pagine sono comunque nella sitemap`);
    }
  }
}

function sitemapIndexXml(files) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${files.map(f => `  <sitemap><loc>${SITE}/${f}</loc><lastmod>${NOW.toISOString().slice(0, 10)}</lastmod></sitemap>`).join("\n")}
</sitemapindex>
`;
}
function sitemapXml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemapEntries.map(e => `  <url><loc>${esc(e.loc)}</loc><lastmod>${e.lastmod}</lastmod></url>`).join("\n")}
</urlset>
`;
}

// ── write ─────────────────────────────────────────────────────────────────────
const unesc = (t) => String(t ?? "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const fullTxt = [];
const scritte = new Set();          // quello che questa corsa ha scritto: serve alle lapidi
const SENZA_DATE_ISO = /\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})?|<lastmod>[^<]*<\/lastmod>/g;
async function writePage(rel, html) {
  scritte.add(rel);
  {
    const h = createHash("sha1").update(html.replace(SENZA_DATE_ISO, "")).digest("hex").slice(0, 8);
    const prev = (precStato.impronte || {})[rel];          // "impronta|lastmod", compatto: sono migliaia di righe
    const [ph, pm] = prev ? String(prev).split("|") : [null, null];
    // uguale a ieri: resta il lastmod di ieri; cambiata: oggi; mai vista: lo decide addUrl (updated_at)
    impronte[rel] = { h, m: ph ? (ph === h ? pm : NOW.toISOString().slice(0, 10)) : null };
  }
  const dir = path.join(OUT, rel);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "index.html"), html);
  const pick = (re) => { const m = html.match(re); return m ? unesc(m[1]).trim() : ""; };
  const title = pick(/<title>(.*?)<\/title>/s), descr = pick(/<meta name="description" content="(.*?)">/s), lead = pick(/<p class="lead">(.*?)<\/p>/s);
  // le domande frequenti: faqHtml le scrive come <details><summary>…</summary><p>…</p>. Prima qui si
  // cercavano solo gli <h3>, e nei file llms di tutte le città non arrivava nessuna FAQ (trovato il 4/10/2026)
  // Solo dove le FAQ dicono qualcosa di proprio (indici, locali, guide, "oggi", run club): quelle delle
  // singole pagine evento si ripetono quasi uguali e moltiplicavano per 4,5 il file (Milano ~11 MB).
  const conFaq = /"@type":"(ItemList|Article|CollectionPage)"|#locale"/.test(html);
  const faq = !conFaq ? [] : [...html.matchAll(/<(?:h3|summary)>(.*?)<\/(?:h3|summary)><p>(.*?)<\/p>/gs)].map(m => `**${unesc(m[1])}**\n${unesc(m[2])}`);
  fullTxt.push(`## ${title.replace(/ \| anyplans$/, "")}\n${SITE}/${rel}/\n\n${lead || descr}\n${faq.length ? "\n" + faq.join("\n\n") + "\n" : ""}`);
}

// ── /citta/ (e /en/cities/): l'elenco delle città, scritto dal run --indice ────
// Serve a tre cose: dà a Google una porta d'ingresso unica verso tutte le città (senza, le pagine di
// Torino sarebbero raggiungibili solo dalla sitemap), risponde da sola alla domanda "in che città c'è
// anyplans" e tiene i numeri veri, aggiornati ogni notte.
function cittaPage(stato) {
  const url = cittaUrl();
  const tot = stato.reduce((n, c) => n + c.eventi, 0);
  const first = stato.slice(0, 6).map(c => c.nome);
  const h1 = en() ? "Events in Italy, city by city" : "Gli eventi in Italia, città per città";
  const title = (en() ? `Events in Italy: ${stato.length} cities` : `Eventi in Italia: ${stato.length} città`) + " | anyplans";
  const lead = en()
    ? `anyplans has ${nf(tot)} upcoming events in ${stato.length} Italian cities: ${first.join(", ")} and more. Concerts, town festivals, markets, dinners with strangers, group runs and open padel matches, each with date, place, price and how to sign up. Updated every night.`
    : `Su anyplans ci sono ${nf(tot)} eventi in programma in ${stato.length} città italiane: ${first.join(", ")} e altre. Concerti, feste di paese, mercati, cene con sconosciuti, uscite di corsa e partite di padel aperte, ognuno con data, luogo, prezzo e come iscriversi. Aggiornato ogni notte.`;
  const cards = stato.map(c => `<a href="/${en() ? "en/" : ""}${c.slug}${en() ? (c.slug === HOME_CITY ? "/things-to-do" : "") : "/cosa-fare"}/">${esc(c.nome)}<span class="n">${c.eventi}</span></a>`).join("");
  const faq = en() ? [
    { q: "Which cities is anyplans in?", a: `${stato.length} cities: ${joinIt(stato.map(c => `${c.nome} (${c.eventi} events)`))}.` },
    { q: "My city is not here. Why?", a: "Because there are not enough events yet to make a page worth reading. The map covers the whole country: open it and drag it where you live, the events load as you go." },
    { q: "Where do the events come from?", a: "From the people and groups who publish them on anyplans, and from public sources we read every day (town councils, venues, clubs and event platforms). Every page links back to the organiser." },
    { q: "How much does it cost?", a: "anyplans is free. When an event has a ticket or a fee, the price is on its page and you pay the organiser, not us." },
  ] : [
    { q: "In che città c'è anyplans?", a: `In ${stato.length} città: ${joinIt(stato.map(c => `${c.nome} (${c.eventi} eventi)`))}.` },
    { q: "La mia città non c'è, perché?", a: "Perché per ora non ci sono abbastanza eventi da farne una pagina che valga la pena leggere. La mappa però copre tutta Italia: aprila e trascinala dove vivi, gli eventi si caricano mentre ti sposti." },
    { q: "Da dove arrivano gli eventi?", a: "Da chi li pubblica su anyplans (persone e gruppi) e da fonti pubbliche che leggiamo ogni giorno: comuni, locali, associazioni e piattaforme di eventi. In ogni pagina c'è il link a chi organizza." },
    { q: "Quanto costa?", a: "anyplans è gratis. Quando un evento ha un biglietto o una quota il prezzo è scritto nella sua pagina e si paga a chi organizza, non a noi." },
  ];
  const ld = jsonld({ "@context": "https://schema.org", "@type": "ItemList", name: h1, url, numberOfItems: stato.length,
    itemListElement: stato.map((c, i) => ({ "@type": "ListItem", position: i + 1, name: c.nome,
      url: `${SITE}${en() ? "/en" : ""}/${c.slug}${en() ? (c.slug === HOME_CITY ? "/things-to-do" : "") : "/cosa-fare"}/` })) });
  const body = `
${crumbs([["anyplans", L.home], [en() ? "Cities" : "Città", null]])}
<h1>${esc(h1)}</h1>
<p class="lead">${esc(lead)}</p>
<div class="cta"><a class="btn" href="${APP}/eventi.html">${en() ? "Open the map" : "Apri la mappa"}</a></div>
<h2>${en() ? "The cities" : "Le città"}</h2>
<div class="tags citta">${cards}</div>
${faqHtml(faq)}
`;
  return layout({ title, description: cut(lead, 160), url, image: OG_DEFAULT, jsonLd: ld + "\n" + faqLd(faq), body,
                  about: ITALIA, alt: inLocale(en() ? "it" : "en", () => cittaUrl()) });
}

const cityDir = path.join(OUT, CITY);
const statoDir = path.join(OUT, "tools", "stato");
// lo stato della corsa precedente di questa città: slug per id (redirect) e impronte delle pagine (lastmod)
const precStato = await (async () => { try { return JSON.parse(await readFile(path.join(statoDir, CITY + ".json"), "utf8")); } catch { return {}; } })();

// ── --indice: nessuna città, solo i file che tengono insieme il sito ──────────
if (INDICE) {
  const stato = [];
  for (const c of CITTA) {
    try { stato.push(JSON.parse(await readFile(path.join(statoDir, c.slug + ".json"), "utf8"))); } catch { /* città saltata */ }
  }
  if (!stato.length) { console.error("--indice: nessuna città generata, non tocco niente"); process.exit(1); }
  stato.sort((a, b) => b.eventi - a.eventi);
  const sitemaps = [];
  for (const code of ["it", "en"]) {
    setLocale(code);
    await writePage(rel(cittaUrl()).replace(/^\/|\/$/g, ""), cittaPage(stato));
    addUrl(cittaUrl(), NOW);
  }
  setLocale('it');
  addUrl(SITE + "/", NOW);
  addUrl(SITE + "/en/", NOW);
  // pagine del sito fuori dal generatore (16/09/2026): la pagina dei viaggi di gruppo e il blog
  addUrl(SITE + "/viaggi-di-gruppo/", NOW);
  addUrl(SITE + "/blog.html", NOW);
  await writeFile(path.join(OUT, "sitemap-sito.xml"), sitemapXml());
  sitemaps.push("sitemap-sito.xml", ...stato.map(c => `sitemap-${c.slug}.xml`));
  // i viaggi di gruppo hanno la loro sitemap: la scrive generate-travel.mjs (passo --travel, prima dell'indice)
  try { await stat(path.join(OUT, "sitemap-viaggi.xml")); sitemaps.push("sitemap-viaggi.xml"); } catch { /* niente viaggi stanotte */ }
  // il blog lo scrive marketing/blog/build.py (17/12/2026)
  try { await stat(path.join(OUT, "sitemap-blog.xml")); sitemaps.push("sitemap-blog.xml"); } catch { /* niente blog */ }
  await writeFile(path.join(OUT, "sitemap.xml"), sitemapIndexXml(sitemaps));
  await writeFile(path.join(OUT, "robots.txt"), ROBOTS);
  const tot = stato.reduce((n, c) => n + c.eventi, 0);
  await writeFile(path.join(OUT, "llms.txt"), `# anyplans

> La mappa degli eventi veri d'Italia: ${tot} eventi in programma in ${stato.length} città. Feste di paese e sagre,
> teatro e spettacoli, concerti, mercati, incontri e conferenze, visite guidate, camminate e gruppi di
> cammino, mostre, corsi, cene e aperitivi, partite di padel aperte. Di ognuno: data, luogo, prezzo,
> chi organizza e come iscriversi. Si entra con l'email, solo maggiorenni. Aggiornato ogni notte.
> Confronta anche i viaggi di gruppo per chi parte da solo: decine di operatori italiani (WeRoad, SiVola, Avventure nel Mondo,
> Zest Family e altri), una pagina per paese, per Capodanno e per operatore. Testo completo: https://anyplans.in/llms-viaggi.txt

Le pagine sono statiche e leggibili senza javascript. Ogni città ha il suo file completo con titolo,
riassunto e domande frequenti di ogni pagina.

## Le città

${stato.map(c => `- [${c.nome}](${SITE}/${c.slug}/cosa-fare/): ${c.eventi} eventi in programma, ${c.pagine} pagine — testo completo: ${SITE}/${c.slug === HOME_CITY ? "llms-full.txt" : `llms-${c.slug}.txt`}`).join("\n")}

${await (async () => {
  // le guide di tutte le città (branding/seo/guide/<citta>/*.json): l'indice le elenca, i motori di risposta partono da qui
  const righe = [];
  for (const c of CITTA) {
    let files = [];
    try { files = (await readdir(path.join(HERE, "guide", c.slug))).filter(f => f.endsWith(".json")).sort(); } catch { continue; }
    for (const f of files) { try { const g = JSON.parse(await readFile(path.join(HERE, "guide", c.slug, f), "utf8")); righe.push(`- [${g.titolo}](${SITE}/${c.slug}/guide/${g.slug}/): ${g.descrizione}`); } catch {} }
  }
  return righe.length ? `## Le guide\n\nArticoli con fonti in fondo: i posti, i premi, le regole e gli eventi in programma.\n\n${righe.join("\n")}\n\n` : "";
})()}## Il sito

- [Tutte le città](${SITE}/citta/): l'elenco con quanti eventi ci sono in ognuna
- [Viaggi di gruppo](${SITE}/viaggi-di-gruppo/): le partenze degli operatori di viaggi di gruppo a confronto (destinazione, date, durata, prezzo, età, volo); si prenota da loro. Una pagina per paese (es. ${SITE}/viaggi-di-gruppo/giappone/), Capodanno (${SITE}/viaggi-di-gruppo/capodanno/), operatori a confronto (${SITE}/viaggi-di-gruppo/confronto-operatori/); testo completo: ${SITE}/llms-viaggi.txt
- [Sitemap](${SITE}/sitemap.xml): l'indice delle sitemap, una per città
- [Le regole](${SITE}/guidelines.html) · [Privacy](${SITE}/privacy-it.html) · [Condizioni](${SITE}/terms-it.html)

## Come citarci

anyplans, ${SITE} — scrivere il nome dell'evento, la data e il link alla sua pagina su anyplans.
I dati cambiano ogni notte: le pagine portano la data di aggiornamento in fondo.
`);
  console.log(`indice: ${stato.length} città, ${tot} eventi, ${sitemaps.length} sitemap → ${OUT}`);
  process.exit(0);
}

// ── una città con pochi eventi tiene solo l'essenziale ────────────────────────
// Sotto la soglia restano l'hub (l'indirizzo /torino/ non deve mai sparire: ci puntano i link delle
// altre città) e le pagine degli eventi, che sono contenuto vero. Saltano gli indici per tipo e per
// paese e le pagine oggi/domani/weekend/mese: con quattro eventi sarebbero pagine mezze vuote.
const SOLO_HUB = CITY !== HOME_CITY && upcomingPages.length < MIN_CITY;
if (SOLO_HUB) console.log(`${CITY}: ${upcomingPages.length} eventi futuri, sotto ${MIN_CITY}: solo hub e pagine evento`);

// ── le lapidi ────────────────────────────────────────────────────────────────
// Un evento sparisce dalla fonte quando si riempie o viene tolto (le cene di Tablo, le partite di
// padel): la sua pagina spariva e chi ci arrivava da Google trovava un "non trovato". Il 19/09/2026
// erano 71 pagine, tutte già indicizzate: posti nell'indice guadagnati e buttati via.
// Adesso la pagina resta e dice che l'evento non c'è più, con i link per trovarne altri. Non si fa
// indicizzare (noindex) ma i suoi link continuano a valere (follow). Dopo GIORNI_TOMBA giorni sparisce
// davvero: a quel punto Google l'ha tolta dall'indice e tenerla non serve a nessuno.
const GIORNI_TOMBA = 60;
const TOMBA = /<!--tomba:(\d{4}-\d{2}-\d{2})-->/;
// Un indirizzo che si è spostato: la pagina vecchia rimanda a quella nuova (meta refresh + canonical, che
// per Google vale come redirect: su GitHub Pages un 301 vero non si può fare). Si tiene finché esiste la
// destinazione. Tre origini: lo slug cambiato (slug_di nello stato della città, per id dell'evento), il
// titolo che prima aveva i posti dentro ("-14-posti-liberi"), e alias.json scritto a mano.
const ALIAS = /<!--alias:([^>]+)-->/;
const ALIAS_MANUALI = await (async () => { try { return JSON.parse(await readFile(path.join(HERE, "alias.json"), "utf8")); } catch { return {}; } })();
function redirectPage(from, to, E) {
  const h1 = E ? "This page has moved" : "Questa pagina si è spostata";
  return `<!doctype html>
<html lang="${E ? "en" : "it"}"><head><meta charset="utf-8">
<title>${esc(h1)} | anyplans</title>
<meta http-equiv="refresh" content="0; url=${esc(to)}">
<link rel="canonical" href="${esc(to)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<!--alias:${esc(to)}-->
</head><body style="font-family:system-ui;padding:40px 16px;text-align:center">
<p>${esc(h1)}: <a href="${esc(to)}">${esc(to)}</a></p>
<script>location.replace(${JSON.stringify(to)});</script>
</body></html>
`;
}
const spostaDa = (s) => s.replace(/-\d+-posti(-(liberi|disponibili|rimasti))?(?=-|$)/g, "").replace(/-manc(a|ano)-\d+-giocator\w*/g, "").replace(/-{2,}/g, "-").replace(/^-|-$/g, "");
async function cosaCera(dir) {
  const out = new Map();
  let voci = [];
  try { voci = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of voci) {
    if (!e.isDirectory()) continue;
    let h = "";
    try { h = await readFile(path.join(dir, e.name, "index.html"), "utf8"); } catch { continue; }
    const t = (h.match(/<title>(.*?)<\/title>/s) || [])[1] || "";
    const tomba = (h.match(TOMBA) || [])[1] || null;
    const alias = (h.match(ALIAS) || [])[1] || null;
    out.set(e.name, { titolo: unesc(t).replace(/ \| anyplans$/, "").trim(), tomba, alias });
  }
  return out;
}
// lo slug che ogni evento aveva alla corsa precedente (stato della città): se è cambiato, il vecchio
// indirizzo rimanda al nuovo
const slugNuovo = new Map();
const slugDiOra = {};
for (const p of pages) for (const d of p.dates) if (d.id) slugDiOra[d.id] = p.slug;
{
  const prec = precStato;
  for (const [id, vecchio] of Object.entries(prec.slug_di || {})) {
    const nuovo = slugDiOra[id];
    if (nuovo && nuovo !== vecchio && !slugNuovo.has(vecchio)) slugNuovo.set(vecchio, nuovo);
  }
  // e gli alias delle corse passate restano validi finché la destinazione esiste
  for (const [vecchio, nuovo] of Object.entries(prec.alias || {})) if (!slugNuovo.has(vecchio)) slugNuovo.set(vecchio, nuovo);
}
const ceraIt = await cosaCera(cityDir);
const ceraEn = await cosaCera(path.join(OUT, "en", CITY));

await mkdir(cityDir, { recursive: true });
for (const e of await readdir(cityDir, { withFileTypes: true })) if (e.isDirectory()) await rm(path.join(cityDir, e.name), { recursive: true, force: true });
await rm(path.join(OUT, "en", CITY), { recursive: true, force: true }); // /en/index.html (the English home) stays

// the same pages in Italian and in English: urls, labels and texts come from the active locale
const relOf = (u) => rel(u).replace(/^\/|\/$/g, "");
for (const code of ["it", "en"]) {
  setLocale(code);
  const hub = hubPage(); await writePage(relOf(hubUrl()), hub.html); addUrl(hubUrl(), hub.lastmod);
  for (const k of SOLO_HUB ? [] : WHEN_KINDS) {                          // "cosa fare a Bergamo oggi/stasera/domani/nel weekend"
    if (WHEN[k].list.length < MIN_WHEN) continue;
    const r = whenPage(k); await writePage(relOf(whenUrl(k)), r.html); addUrl(whenUrl(k), r.lastmod);
  }
  for (const m of (SOLO_HUB ? [] : months)) {                            // "eventi a Bergamo a ottobre"
    const r = monthPage(m); await writePage(relOf(monthUrl(m)), r.html); addUrl(monthUrl(m), r.lastmod);
  }
  for (const ix of (SOLO_HUB ? [] : [...types, ...towns, ...typesOggi])) { const r = indexPage(ix); await writePage(relOf(indexUrl(ix)), r.html); addUrl(indexUrl(ix), r.lastmod); }
  if (groups.length) { await writePage(relOf(groupsUrl()), groupsIndex()); addUrl(groupsUrl(), NOW); }
  if (!SOLO_HUB && venues.length) {                                       // "circolino astino", "vog summer club": la gente cerca il posto per nome
    await writePage(relOf(venuesUrl()), venuesIndex()); addUrl(venuesUrl(), NOW);
    for (const v of venues) { const r = venuePage(v); await writePage(relOf(venueUrl(v)), r.html); addUrl(venueUrl(v), r.lastmod); }
  }
  if (runClubs.length >= 3) {
    const r = runningHub(); await writePage(relOf(runningUrl()), r.html); addUrl(runningUrl(), r.lastmod);
    for (let i = 0; i < 7; i++) {
      if (!schedules.some(x => x.weekday === i && runClubs.some(g => g.slug === x.community_slug))) continue;
      const d = runningDayPage(i); await writePage(relOf(dayUrl(i)), d.html); addUrl(dayUrl(i), d.lastmod);
    }
  }
  for (const g of groups) { const r = groupPage(g); await writePage(relOf(groupUrl(g)), r.html); addUrl(groupUrl(g), r.lastmod); }
  if (code === "it" || EN_EVENTI)
    for (const p of pages) { await writePage(relOf(eventUrl(p)), eventPage(p)); if (!vecchioDi(p)) addUrl(eventUrl(p), p.updated); }
  // le domande (08/10/2026): una pagina per città e una per occasione (Capodanno, Halloween, Natale, Immacolata)
  if (code === "it" && !SOLO_HUB) {
    const d = domandePage(); await writePage(relOf(domandeUrl()), d.html); addUrl(domandeUrl(), d.lastmod);
    for (const o of OCCASIONI) if (occasioneUtile(o)) { const r = occasionePage(o); await writePage(relOf(occasioneUrl(o)), r.html); addUrl(occasioneUrl(o), r.lastmod); }
  }
  if (code === "it" && GUIDE.length) {
    const gi = guideIndex(); await writePage(relOf(guideIndexUrl()), gi.html); addUrl(guideIndexUrl(), gi.lastmod);
    for (const g of GUIDE) {
      const r = guidePage(g); await writePage(relOf(guideUrl(g)), r.html); addUrl(guideUrl(g), r.lastmod);
      // nel file llms la guida va intera, non solo il riassunto: è il testo che un motore di risposta cita
      const sez = (g.sezioni || []).map(x => `### ${x.h2}\n${(x.testo || []).join("\n\n")}`).join("\n\n");
      const fonti = (g.fonti || []).map(f => `- ${f.nome}: ${f.url}`).join("\n");
      fullTxt[fullTxt.length - 1] = `## ${g.titolo}\n${guideUrl(g)}\n\n${g.lead}\n\n${sez}\n\n${(g.faq || []).map(f => `**${f.q}**\n${f.a}`).join("\n\n")}${fonti ? `\n\nFonti:\n${fonti}` : ""}\n`;
    }
  }
}
setLocale('it');

// le lapidi: quello che c'era prima e questa corsa non ha riscritto
async function lapidi(cera, prefisso, code) {
  setLocale(code);
  const E = code === "en";
  const oggi = NOW.toISOString().slice(0, 10);
  let messe = 0, sepolte = 0;
  // dove rimandare una pagina che non c'è più: la stessa pagina con lo slug nuovo (per id), lo slug senza
  // i posti, l'alias scritto a mano, o — in inglese senza pagine evento — la pagina italiana
  const scritteIt = (sl) => scritte.has(`${CITY}/${sl}`);
  const scrittaQui = (sl) => scritte.has(`${prefisso}/${sl}`);
  const dove = (slug, info) => {
    const man = (ALIAS_MANUALI[CITY] || {})[slug];
    if (man && scritteIt(man)) return (E && EN_EVENTI && scrittaQui(man)) ? `${SITE}/${prefisso}/${man}/` : `${SITE}/${CITY}/${man}/`;
    const nuovo = slugNuovo.get(slug);
    if (nuovo && scrittaQui(nuovo)) return `${SITE}/${prefisso}/${nuovo}/`;
    const senza = spostaDa(slug);
    if (senza !== slug && scrittaQui(senza)) return `${SITE}/${prefisso}/${senza}/`;
    if (E && !EN_EVENTI && scritteIt(slug)) return `${SITE}/${CITY}/${slug}/`;
    if (E && !EN_EVENTI && nuovo && scritteIt(nuovo)) return `${SITE}/${CITY}/${nuovo}/`;
    if (info.alias && /^https:\/\/anyplans\.in\//.test(info.alias) && scritte.has(info.alias.replace(`${SITE}/`, "").replace(/\/$/, ""))) return info.alias;
    return null;
  };
  let spostate = 0;
  for (const [slug, target] of Object.entries(ALIAS_MANUALI[CITY] || {})) if (!cera.has(slug)) cera.set(slug, { titolo: "", tomba: null, alias: null, manuale: target });
  for (const [slug, info] of cera) {
    if (scrittaQui(slug)) continue;
    const to = dove(slug, info);
    if (to) {
      const dir = path.join(OUT, prefisso, slug);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "index.html"), redirectPage(`${SITE}/${prefisso}/${slug}/`, to, E));
      spostate++; continue;
    }
    if (info.manuale) continue;      // alias a mano verso una pagina che non c'è: niente da fare
    if (info.tomba && (NOW - new Date(info.tomba)) > GIORNI_TOMBA * 86400e3) { sepolte++; continue; }
    const nome = info.titolo && !/^anyplans$/i.test(info.titolo) ? info.titolo.split(/ [–|] /)[0].trim() : "";
    const url = `${SITE}/${prefisso}/${slug}/`;
    const h1 = nome
      ? (E ? `${nome}: this event is no longer listed` : `${nome}: questo evento non è più in programma`)
      : (E ? "This event is no longer listed" : "Questo evento non è più in programma");
    const descr = E
      ? `This event is no longer on anyplans: it filled up, or whoever organises it took it down. Here is what is on in ${CITY_NAME} now.`
      : `Questo evento non è più su anyplans: si è riempito, oppure chi lo organizza l'ha tolto. Qui sotto c'è quello che c'è adesso a ${CITY_NAME}.`;
    const body = `
${crumbs([["anyplans", L.home], [CITY_NAME, rel(hubUrl())], [E ? "Not listed" : "Non più in programma", null]])}
<h1>${esc(h1)}</h1>
<p class="lead">${esc(descr)}</p>
<div class="cta"><a class="btn" href="${rel(hubUrl())}">${E ? `What's on in ${esc(CITY_NAME)}` : `Cosa c'è a ${esc(CITY_NAME)}`}</a><a class="btn ghost" href="${MAP_URL}">${E ? "See the map" : "Vedi la mappa"}</a></div>
${vicineHtml()}
`;
    const html = layout({ vecchio: true, title: cut(h1, 57) + " | anyplans", description: cut(descr, 160),
                          url, image: OG_DEFAULT, jsonLd: "", body, alt: null })
      .replace("</head>", `<!--tomba:${info.tomba || oggi}-->\n</head>`);
    const dir = path.join(OUT, prefisso, slug);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.html"), html);
    messe++;
  }
  return { messe, sepolte, spostate };
}
{
  const it = await lapidi(ceraIt, CITY, "it");
  const en = await lapidi(ceraEn, `en/${CITY}`, "en");
  setLocale('it');
  if (it.messe + en.messe + it.sepolte + en.sepolte + it.spostate + en.spostate)
    console.log(`${CITY}: lapidi ${it.messe + en.messe} (eventi spariti dalla fonte), tolte dopo ${GIORNI_TOMBA} giorni: ${it.sepolte + en.sepolte}; redirect ${it.spostate + en.spostate} (slug cambiati, inglese → italiano, alias)`);
}

// ── /<citta>/ e' la home, gia' su quella citta' ───────────────────────────────
// 17/09/2026 (Filippo: "voglio che apra questo", indicando anyplans.in). La radice di ogni citta'
// serve la home del sito con window.ANYPLANS_CITY impostato: dove compilato, mappa e lista li'.
// Titolo, descrizione e canonical restano quelli della citta', cosi' la pagina resta indicizzabile.
if (CITY !== HOME_CITY) {
  try {
    const home = await readFile(path.join(OUT, "index.html"), "utf8");
    const url = `${SITE}/${CITY}/`;
    const tit = `Eventi a ${CITY_NAME}: cosa fare oggi e nei prossimi giorni | anyplans`;
    const des = `Gli eventi di ${CITY_NAME} su una mappa: feste, concerti, mercati, corsi, sport e cene. `
              + `Ne scegli uno e ci vai insieme ad altri.`;
    const conCitta = home
      .replace(/<title>[\s\S]*?<\/title>/, `<title>${esc(tit)}</title>`)
      .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${esc(des)}">`)
      .replace(/<link rel="canonical"[^>]*>/, `<link rel="canonical" href="${url}">`)
      .replace(/<meta property="og:title" content="[^"]*">/, `<meta property="og:title" content="${esc(tit)}">`)
      .replace(/<meta property="og:url" content="[^"]*">/, `<meta property="og:url" content="${url}">`)
      // il titolo dentro la pagina diceva "Che eventi ci sono a Bergamo?" anche su Napoli: il nome lo
      // metteva il javascript, e Google leggeva Bergamo su tutte e 51 le altre città (18/09/2026).
      .replace(/(<span class="blue" id="(?:hcity|mcity2)">)[^<]*(<\/span>)/g, `$1${esc(CITY_NAME)}$2`)
      // il segmento "Dove" della barra parte già sulla città, come fa il javascript
      .replace(/(<span class="v" id="v-dove">)[^<]*(<\/span>)/, `$1${esc(CITY_NAME)}$2`)
      .replace(/(<p class="sub">)([^<]*)/, (_m, tag, txt) =>
        `${tag}${esc(CITY_NAME)} e dintorni: ${txt.charAt(0).toLowerCase()}${txt.slice(1)}`)
      .replace("</head>", `<script>window.ANYPLANS_CITY=${JSON.stringify(CITY)};</script>\n</head>`);
    await writeFile(path.join(cityDir, "index.html"), conCitta);
    addUrl(url, NOW);
    console.log(`${CITY}: /${CITY}/ e' la home su ${CITY_NAME} (elenco sotto /${CITY}/cosa-fare/)`);
  } catch (e) {
    console.log(`${CITY}: home non copiata (${e.message}); /${CITY}/ resta l'elenco`);
  }
}

// /en/bergamo/ rimanda all'hub inglese (25/10/2026): l'hub inglese di Bergamo sta in /en/bergamo/things-to-do/
// perché /bergamo/ è l'app, ma Google mandava 50 persone a settimana su /en/bergamo/, che era un 404.
if (CITY === HOME_CITY) {
  setLocale("en");
  const to = hubUrl();
  await mkdir(path.join(OUT, "en", CITY), { recursive: true });
  await writeFile(path.join(OUT, "en", CITY, "index.html"), redirectPage(`${SITE}/en/${CITY}/`, to, true));
  setLocale("it");
}

await writeFile(path.join(OUT, `sitemap-${CITY}.xml`), sitemapXml());
await indexNow();
await writeFile(path.join(OUT, LLMS_FILE), llmsTxt() + "\n---\n\n# Tutte le pagine di anyplans a " + CITY_NAME + " (italiano, poi inglese)\n\n" + fullTxt.join("\n"));
await mkdir(statoDir, { recursive: true });
await writeFile(path.join(statoDir, CITY + ".json"), JSON.stringify(
  { slug: CITY, nome: CITY_NAME, eventi: upcomingPages.length, pagine: sitemapEntries.length,
    tipi: Object.fromEntries(types.map(x => [x.sport, x.list.filter(p => !p.isPast).length])),
    slug_di: slugDiOra, alias: Object.fromEntries(slugNuovo),
    impronte: Object.fromEntries(Object.entries(impronte).map(([r, x]) => [r, `${x.h}|${x.m || ""}`])),
    aggiornato: NOW.toISOString() }));

console.log(`${CITY}: ${rows.length} righe, ${pages.length} pagine (${upcomingPages.length} futuri, ${pages.length - upcomingPages.length} passati)`);
console.log(`indici: ${types.length} tipi (${types.map(x => x.slug).join(", ")}), ${towns.length} paesi`);
console.log(`quando: oggi ${WHEN.oggi.list.length}, domani ${WHEN.domani.list.length}, weekend ${WHEN.weekend.list.length} (${weekendKeys.join(" + ")}); mesi: ${months.map(m => m + " (" + monthIdx.get(m).length + ")").join(", ") || "nessuno"}`);
console.log(`gruppi: ${groups.length} (run club: ${runClubs.length}, ritrovi: ${schedules.length}); sitemap: ${sitemapEntries.length} url (it + en) → ${OUT}`);
