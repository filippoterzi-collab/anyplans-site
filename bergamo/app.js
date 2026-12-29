// anyplans : helper condivisi per le pagine /v2 (sessione, rpc, catalogo, date)
const SB_URL = "https://uudccbzihhgoeaevkewr.supabase.co";
const SB_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InV1ZGNjYnppaGhnb2VhZXZrZXdyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODYzNzk0NzEsImV4cCI6MjEwMTk1NTQ3MX0.OHJC3vmT8eRLczFkH0QdZybbjudDfSi4VEX8Mc22ABQ";
// google places (new) per il punto di ritrovo: chiave pubblica limitata al referrer anyplans.in.
// vuota = si usa photon (openstreetmap). TODO Filippo: incollare qui la chiave creata su console.cloud.google.com
const GOOGLE_MAPS_KEY = "AIzaSyDyIS3owtm8TQamqAN9wMKsJz-0Qg9UjqA";

let session = null;
// fonti dove ci si iscrive fuori da anyplans (Playtomic 10/09/2026, comehome 14/09/2026): card e fumetto del pin portano
// dritti al loro sito (su telefono, all'app se c'è); nella pagina evento "Ci sono" apre il loro sito e, da loggati, segna
// anche "ci vado" qui (un solo bottone, deciso 14/09/2026).
// Dal 15/09/2026 vale per OGNI evento aggregato (`source` diverso da 'ugc') con un link alla fonte, non solo per queste:
// le fonti qui sotto hanno nome e copy propri, per le altre `extSourceFor` ricava il nome dal dominio (UI.md §4, regola 7).
// centri delle citta con pagine sul sito (copia di branding/seo/citta.json: tenere allineato).
// Serve quando si arriva da un link vecchio /<citta>/<slug>: il router di 404.html manda a
// evento.html?slug=…&city=…, e l'evento va cercato intorno a QUELLA citta, non a Bergamo.
const CITTA_CENTRI = { milano: [45.4642, 9.19], bergamo: [45.698, 9.67], torino: [45.0703, 7.6869], roma: [41.9028, 12.4964], bologna: [44.4949, 11.3426], brescia: [45.5416, 10.2118], napoli: [40.8518, 14.2681], verona: [45.4384, 10.9916], padova: [45.4064, 11.8768], varese: [45.8206, 8.8251], firenze: [43.7696, 11.2558], genova: [44.4056, 8.9463], bari: [41.1171, 16.8719], perugia: [43.1107, 12.3908], parma: [44.8015, 10.3279], cagliari: [39.2238, 9.1217], palermo: [38.1157, 13.3615], trieste: [45.6495, 13.7768], trento: [46.0748, 11.1217], pescara: [42.4618, 14.2161], catania: [37.5079, 15.083], ravenna: [44.4184, 12.2035], udine: [46.0711, 13.2346], rimini: [44.0678, 12.5695], bolzano: [46.4983, 11.3548], pisa: [43.7228, 10.4017], taranto: [40.4644, 17.247], salerno: [40.6824, 14.7681], lecce: [40.3515, 18.175] };
// signup: true = piattaforma dove ci si iscrive o si prende il biglietto: nella pagina evento il suo bottone prende il posto
// di "Ci sono" (UI.md §4 regola 7, 29/12/2026). Senza = un programma da leggere: resta "Ci sono" + bottone della fonte.
// Le fonti ricavate dal dominio (extSourceFor) non sono mai signup.
const EXT_SOURCES = [
  { rx: /^https:\/\/(app\.)?playtomic\.com\//, name: "Playtomic", signup: true, how: "Posto e pagamento si prendono su Playtomic, dal club." },
  { rx: /^https:\/\/(www\.)?comehome\.fun\//, name: "comehome", signup: true, how: "Posto e accredito si prendono su comehome, dall'host: l'indirizzo esatto lo vedi lì dopo l'iscrizione." },
  { rx: /^https:\/\/(www\.)?weroad\.(it|com)\/wemeet\//, name: "WeMeet", signup: true, how: "Posto e pagamento si prendono su WeMeet (WeRoad), dal coordinatore." },
  { rx: /^https:\/\/(www\.)?meeters\.org\//, name: "Meeters", signup: true, how: "Ci si iscrive su Meeters, dove l'evento è proposto da un membro della community." },
  { rx: /^https:\/\/(www\.)?tabloapp\.com\//, name: "Tablo", signup: true, how: "Ci si unisce al tavolo nell'app Tablo (dal loro sito scarichi l'app): al ristorante ognuno paga il suo." },
  { rx: /^https:\/\/(www\.)?(lu\.ma|luma\.com)\//, name: "Luma", signup: true, how: "Ci si registra su Luma, sulla pagina dell'evento della community che lo organizza." },
  { rx: /^https:\/\/(www\.)?eventbrite\.(it|com|co\.uk)\//, name: "Eventbrite", signup: true, cta: "Biglietti su Eventbrite →", how: "Il biglietto si prende su Eventbrite, dalla pagina di chi organizza: orari e prezzo sono lì." },
  { rx: /^https:\/\/(www\.)?play2match\.it\//, name: "play2match", signup: true, how: "Ci si iscrive su play2match da soli: le squadre le fanno loro, miste ed equilibrate, e dopo la partita c'è il terzo tempo." },
  { rx: /^https:\/\/share\.nomadtable\.app\//, name: "Nomadtable", signup: true, cta: "Join chat su Nomadtable →", how: "L'evento vive nella chat di nomadtable: con \"Join chat\" entri nell'app e lì si decidono ora e posto." },
  { rx: /^https:\/\/(www\.)?allevents\.in\//, name: "AllEvents", cta: "Dettagli su AllEvents →", how: "L'evento è pubblicato su AllEvents: lì trovi i dettagli di chi organizza e, se servono, i biglietti." },
  { rx: /^https:\/\/(site\.)?fourvenues\.com\//, name: "Fourvenues", signup: true, cta: "Lista e biglietti su Fourvenues →", how: "Lista e biglietti si prendono su Fourvenues, dal locale." },
  { rx: /^https:\/\/(www\.)?choruslife\.com\//, name: "ChorusLife", signup: true, cta: "Biglietti su ChorusLife →", how: "Biglietti e dettagli sono sul sito di ChorusLife." },
  { rx: /^https:\/\/(www\.)?eventi\.bergamo\.it\//, name: "eventi.bergamo.it", cta: "Programma su eventi.bergamo.it →", how: "L'evento è pubblicato su eventi.bergamo.it: programma, orari e contatti sono lì." },
  { rx: /^https:\/\/(www\.)?berghinfest\.it\//, name: "Berghinfest", cta: "Programma su Berghinfest →", how: "La festa è pubblicata su Berghinfest: programma e orari sono lì." },
  { rx: /^https:\/\/(www\.)?panesalamina\.com\//, name: "Pane & Salamina", cta: "Programma su Pane & Salamina →", how: "La festa è pubblicata su Pane & Salamina: programma, orari e contatti sono lì." },
  { rx: /^https:\/\/storage\.ecodibergamo\.it\//, name: "L'Eco di Bergamo", cta: "Programma su L'Eco di Bergamo →", how: "Il programma (un pdf) è sul sito de L'Eco di Bergamo: orari e dettagli sono lì." },
];
// label of the external button: "Iscriviti su X →" unless the source says otherwise (nomadtable: "Join chat")
function extCta(src){ return src.cta || ("Iscriviti su " + src.name + " →"); }
// Un link che NON e' una pagina dove si entra all'evento non deve prendere il posto del "Ci sono" (04/10/2026).
// Succedeva coi profili Instagram delle fonti: 147 eventi futuri mandavano la gente sul profilo di chi
// ripubblica, non all'evento. Stessa cosa per le homepage nude: la home di un sito non e' l'annuncio.
// In questi casi ci si iscrive qui e il link resta solo nella riga "l'abbiamo trovato su un altro sito".
const NO_SIGNUP = [
  /^https?:\/\/([a-z0-9-]+\.)*(instagram\.com|facebook\.com|fb\.com|fb\.me|threads\.(net|com)|tiktok\.com|(twitter|x)\.com|youtube\.com|youtu\.be|linkedin\.com|wa\.me|t\.me)(\/|$)/i,
  /^https?:\/\/[^/]+\/?$/,                                 // la sola homepage, senza nemmeno un path
  /^https?:\/\/(www\.)?ats-bg\.it\/gruppi-cammino/i,        // la lista dei gruppi di cammino, non la camminata
];
function noSignup(url){ return NO_SIGNUP.some(rx => rx.test(url || "")); }
function extSourceOf(url){ return EXT_SOURCES.find(x => x.rx.test(url || "")) || null; }
// the external source of an activity row (feed_activities / activity_by_id / public_activities_for_seo): a known one, or
// for any aggregated event (source != 'ugc') a generic entry named after the domain. A user's own event that only links
// an external race (source 'ugc' + source_url) is joined here, unless the link is a known sign-up platform.
function extSourceFor(x){
  if (!x || !x.source_url) return null;
  const known = extSourceOf(x.source_url);
  if (known) return known;                                  // fonte curata a mano: li' ci si iscrive davvero
  if (x.source === "ugc" || noSignup(x.source_url)) return null;
  let host = ""; try { host = new URL(x.source_url).hostname.replace(/^www\./, ""); } catch (_) { return null; }
  if (!host) return null;
  return { name: host, cta: "Apri su " + host + " →", how: "L'evento è pubblicato su " + host + ": dettagli e iscrizione sono lì." };
}
try { session = JSON.parse(localStorage.getItem("anyplans_session")); } catch (_) {}
if (!session) { try { session = JSON.parse(sessionStorage.getItem("anyplans_session")); } catch (_) {} }

function saveSession(s){
  session = s;
  try { localStorage.setItem("anyplans_session", JSON.stringify(s)); } catch (_) {
    try { sessionStorage.setItem("anyplans_session", JSON.stringify(s)); } catch (_) {}
  }
}
// la pagina di accesso: relativa dentro /bergamo/, assoluta dalla home (15/09/2026, la home usa app.js)
const LOGIN_URL = location.pathname.startsWith("/bergamo/") ? "login.html" : "/bergamo/login.html";
function logout(){
  try { localStorage.removeItem("anyplans_session"); } catch (_) {}
  try { sessionStorage.removeItem("anyplans_session"); } catch (_) {}
  location.href = LOGIN_URL;
}
function requireLogin(){
  if (!session || !session.access_token) {
    try { sessionStorage.setItem("anyplans_next", location.pathname + location.search); } catch (_) {}
    location.replace(LOGIN_URL);
  }
}
function myUid(){
  try { return JSON.parse(atob(session.access_token.split(".")[1])).sub; } catch (_) { return null; }
}

// Un solo rinnovo alla volta (17/12/2026): la home fa molte chiamate insieme e ognuna rinnovava per conto suo.
// Torna "ok", "invalid" (il server rifiuta la sessione: si esce) o "retry" (rete o server giu': si resta collegati).
let refreshing = null;
function storedSession(){
  for (const st of ["localStorage", "sessionStorage"]) {
    try { const x = JSON.parse(window[st].getItem("anyplans_session")); if (x && x.refresh_token) return x; } catch (_) {}
  }
  return null;
}
function refreshSession(usedToken){
  if (refreshing) return refreshing;
  const other = storedSession();   // un'altra scheda puo' aver gia' rinnovato
  if (other && other.access_token !== usedToken && other.refresh_token !== session.refresh_token) { session = other; return Promise.resolve("ok"); }
  if (session.access_token !== usedToken) return Promise.resolve("ok");
  refreshing = (async () => {
    try {
      const r = await fetch(SB_URL + "/auth/v1/token?grant_type=refresh_token", {
        method: "POST", headers: {"apikey": SB_ANON, "Content-Type": "application/json"},
        body: JSON.stringify({ refresh_token: session.refresh_token })
      });
      if (r.status === 400 || r.status === 401 || r.status === 403) return "invalid";
      if (!r.ok) return "retry";
      const b = await r.json();
      if (!b.access_token || !b.refresh_token) return "retry";
      saveSession({ ...session, access_token: b.access_token, refresh_token: b.refresh_token, expires_at: b.expires_at });
      return "ok";
    } catch (_) { return "retry"; }
  })().finally(() => { refreshing = null; });
  return refreshing;
}

// escape per tutto ciò che viene dal backend o da terzi e finisce in innerHTML
function esc(t){
  return String(t ?? "").replace(/[&<>"']/g, c =>
    ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

// rpc autenticata se c'è la sessione, altrimenti anonima; null se la rete fallisce
// I campi del feed che servono alle LISTE (home, mappa, i miei, chiedi). Fuori "description", che è
// il campo più pesante della risposta e nelle liste non si mostra: la risposta passa da 1,43 MB a
// 787 KB per mille righe, -45%. Serve perché il 21/09/2026 Supabase ha scritto che il piano Free ha
// sforato i 5 GB di egress, con periodo di grazia fino al 20/10: 20.611 chiamate a feed_activities
// in 24 ore, quasi tutte dal sito. La pagina del singolo evento continua a chiedere tutto, lì la
// descrizione si legge davvero.
// Risposte alle domande (23/12/2026): se la domanda parla di Instagram, o la risposta e' un @handle,
// la risposta diventa un link al profilo (come su Luma). Testo sempre escapato.
function answerHtml(prompt, answer){
  const a = String(answer || "").trim();
  const m = a.match(/^(?:https?:\/\/(?:www\.)?instagram\.com\/)?@?([A-Za-z0-9._]{1,30})\/?(?:\?.*)?$/);
  // "no", "sì" e simili non sono un profilo: la domanda può nominare Instagram senza chiederlo (bug del 24/12/2026)
  const plain = /^(s[iì]|no|yes|ok|boh|niente|nessuno|nessuna|none|nope)$/i.test(a);
  if (m && (a.startsWith("@") || /instagram\.com/i.test(a) || (/insta|\big\b/i.test(prompt || "") && !plain))) {
    const h = m[1];
    return '<a href="https://instagram.com/' + encodeURIComponent(h) + '" target="_blank" rel="noopener" style="color:var(--blue); font-weight:700">@' + esc(h) + "</a>";
  }
  // Telefono (0122): se la domanda chiede il numero e la risposta è un numero, diventa tel: da toccare
  const digits = a.replace(/[\s().\/-]/g, "");
  if (/telefono|cellulare|phone|numero/i.test(prompt || "") && /^\+?\d{6,15}$/.test(digits)) {
    return '<a href="tel:' + digits + '" style="color:var(--blue); font-weight:700">' + esc(a) + "</a>";
  }
  return esc(a);
}
// Fascia d'eta' (0118, 23/12/2026): il bollino "25–40 anni" accanto a "Solo donne". "" = tutti i maggiorenni.
function ageLabel(min, max){
  min = Number(min) || 18;
  if (max != null && max !== "") return min + "–" + max + " anni";
  return min > 18 ? "Dai " + min + " anni in su" : "";
}
// activity_ages restituisce solo gli eventi con una fascia: Map id -> etichetta. Mai bloccante.
async function fetchAges(ids){
  const out = new Map();
  ids = [...new Set(ids.filter(Boolean))].slice(0, 500);
  if (!ids.length) return out;
  try {
    const r = await rpc("activity_ages", { p_ids: ids });
    if (r && r.ok) for (const a of await r.json()) { const l = ageLabel(a.min_age, a.max_age); if (l) out.set(a.id, l); }
  } catch (e) {}
  return out;
}
const FEED_LISTA = "feed_activities?select=id,sport,emoji,title,meeting_point_text,lat,lng,start_at,end_at,going_count,max_participants,my_status,is_mine,waitlist_count,claimed_by,gender_allowed,price_cents,photo_url,source,source_url,visibility,host_name,host_avatar,club_name,community_id,community_name,selected_at";
// keepalive: la chiamata arriva anche se intanto si chiude o si lascia la pagina (annulla di 4 secondi, UI.md §3.30)
async function rpc(name, body, retry = true, keepalive = false){
  let r;
  const used = session && session.access_token;
  try {
    r = await fetch(SB_URL + "/rest/v1/rpc/" + name, {
      method: "POST", keepalive: !!keepalive,
      headers: {"apikey": SB_ANON, "Content-Type": "application/json", "Authorization": "Bearer " + ((session && session.access_token) || SB_ANON)},
      body: JSON.stringify(body || {})
    });
  } catch (_) { return null; }
  if (r.status === 401 && retry && session && session.refresh_token) {
    const esito = await refreshSession(used);
    if (esito === "ok") return rpc(name, body, false, keepalive);
    if (esito === "invalid") logout();
    return null;
  }
  return r;
}

function toast(msg){
  let t = document.getElementById("toast");
  if (!t) {
    t = document.createElement("div"); t.id = "toast";
    t.style.cssText = "position:fixed; left:50%; bottom:26px; transform:translateX(-50%);" +
      "background:#191919; color:#fff; font-size:14px; font-weight:600; padding:12px 18px;" +
      "border-radius:999px; z-index:99; max-width:86vw; text-align:center;";
    document.body.appendChild(t);
  }
  t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => { t.hidden = true; }, 4500);
}

// catalogo sport/attività (docs/UI.md §1) : slug -> {emoji, label it, cat sito}
const CATALOG = {
  running:   { e:"🏃", l:"Corsa",                     c:"sport" },
  trail:     { e:"⛰️", l:"Corsa in montagna",             c:"sport" },
  hyrox:     { e:"🏋️", l:"Hyrox (gara in palestra)",                     c:"sport" },
  walking:   { e:"🚶", l:"Camminata",                 c:"sport" },
  cycling:   { e:"🚴", l:"Bici da strada",            c:"sport" },
  mtb:       { e:"🚵", l:"Mountain bike",              c:"sport" },
  moto:      { e:"🏍️", l:"Moto",                      c:"sport" },
  hiking:    { e:"🥾", l:"Escursionismo",             c:"sport" },
  climbing:  { e:"🧗", l:"Arrampicata",               c:"sport" },
  skitouring:{ e:"🎿", l:"Scialpinismo",              c:"sport" },
  gym:       { e:"💪", l:"Palestra",       c:"sport" },
  yoga:      { e:"🧘", l:"Yoga / pilates",            c:"benessere" },
  football:  { e:"⚽", l:"Calcio",                    c:"sport" },
  basketball:{ e:"🏀", l:"Basket",                    c:"sport" },
  volleyball:{ e:"🏐", l:"Volley",                    c:"sport" },
  tennis:    { e:"🎾", l:"Tennis",                    c:"sport" },
  padel:     { e:"🏸", l:"Padel",                     c:"sport" },
  swimming:  { e:"🏊", l:"Nuoto",                     c:"sport" },
  surf:      { e:"🏄", l:"Surf / sup",                c:"sport" },
  paddling:  { e:"🚣", l:"Canoa / kayak",             c:"sport" },
  skiing:    { e:"⛷️", l:"Sci",                       c:"sport" },
  snowboard: { e:"🏂", l:"Snowboard",                 c:"sport" },
  skating:   { e:"⛸️", l:"Pattinaggio",               c:"sport" },
  golf:      { e:"⛳", l:"Golf",                      c:"sport" },
  bowling:   { e:"🎳", l:"Bowling",                   c:"sport" },
  ceramics:  { e:"🏺", l:"Ceramica",                  c:"creatività" },
  cooking:   { e:"🍳", l:"Cucina",                    c:"cucina" },
  dinner:    { e:"🍽️", l:"Cena",                      c:"cucina" },
  // 04/11/2026 (migrazione 0103): aperitivo, pranzo e degustazione vini non sono più "cena"
  aperitivo: { e:"🥂", l:"Aperitivo",                 c:"cucina" },
  lunch:     { e:"🍝", l:"Pranzo",                    c:"cucina" },
  wine:      { e:"🍷", l:"Degustazione vini",         c:"cucina" },
  painting:  { e:"🎨", l:"Pittura / arte",            c:"creatività" },
  gardening: { e:"🌱", l:"Giardinaggio / volontariato", c:"giardinaggio" },
  festival:  { e:"🎉", l:"Feste, sagre ed eventi di paese",     c:"cultura" },
  estivo:    { e:"☀️", l:"Estivo",                    c:"cultura" },
  concert:   { e:"🎸", l:"Concerti e musica dal vivo", c:"cultura" },
  show:      { e:"🎭", l:"Spettacoli e teatro",        c:"cultura" },
  market:    { e:"🛍️", l:"Mercatini",                 c:"cultura" },
  karaoke:   { e:"🎤", l:"Karaoke",                   c:"cultura" },
  tour:      { e:"🏛️", l:"Visite guidate",            c:"cultura" },
  culture:   { e:"📚", l:"Incontri culturali",        c:"cultura" },
  fair:      { e:"🎡", l:"Fiere",                     c:"cultura" },
  // 15/09/2026 (migrazione 0087): categorie nate con gli eventi di tutta Italia
  dancing:   { e:"💃", l:"Ballo e danza",             c:"cultura" },
  nightlife: { e:"🌙", l:"Serate e discoteca",        c:"cultura" },
  match:     { e:"🏟️", l:"Partite da vedere",         c:"sport" },
  cinema:    { e:"🎬", l:"Cinema",                    c:"cultura" },
  games:     { e:"🎲", l:"Giochi da tavolo",          c:"cultura" },
  exhibition:{ e:"🖼️", l:"Mostre",                    c:"cultura" },
  singles:   { e:"💘", l:"Serate per single",         c:"cultura" },
  networking:{ e:"🤝", l:"Networking",                c:"cultura" },
  // 22/12/2026 (migrazione 0117): eventi online, pin nella città di chi organizza e «Online» al posto del posto
  online:    { e:"💻", l:"Online",                    c:"cultura" },
  // 24/12/2026: c'era nel database e nell'app, qui no: un evento "altro" in modifica perdeva il tipo
  other:     { e:"✨", l:"Altro",                     c:"cultura" }
};

// [categoria, tipi, emoji, colore del cartello]: gli stessi tipi dell'app, stesso ordine e stessi nomi (Filippo, 24/12/2026). Copia di SportCatalog.swift
// e EventCategory: se cambia l'app cambia qui. Il test CatalogMirrorTests lo controlla.
const TYPE_GROUPS = [
  ["Sagre", {festival:"Sagra / festa di paese", fair:"Fiera"}, "🎪", "#8A5A0B"],
  ["Sport", {hyrox:"Hyrox", cycling:"Bici da strada", mtb:"Mountain bike / gravel", hiking:"Escursionismo", climbing:"Arrampicata", skitouring:"Scialpinismo", gym:"Palestra / crossfit", football:"Calcio", basketball:"Basket", volleyball:"Pallavolo", tennis:"Tennis", swimming:"Nuoto", surf:"Surf / sup", paddling:"Canoa / kayak", skiing:"Sci", snowboard:"Snowboard", skating:"Pattinaggio", golf:"Golf", bowling:"Bowling", moto:"Moto"}, "🏃", "#1F7A50"],
  ["Padel", {padel:"Padel"}, "🏸", "#13766C"],
  ["Corsa", {running:"Corsa", trail:"Corsa in montagna", walking:"Camminata"}, "👟", "#2F7A2F"],
  ["Cucina e cene", {dinner:"Cena", aperitivo:"Aperitivo", lunch:"Pranzo / brunch", wine:"Degustazione di vini", cooking:"Cucina"}, "🍳", "#B4512F"],
  ["Serate", {nightlife:"Serata in discoteca / DJ set", karaoke:"Karaoke", dancing:"Ballo (tango, salsa, swing)"}, "🎤", "#7B4FD8"],
  ["Concerti", {concert:"Concerto / musica dal vivo"}, "🎸", "#A8326F"],
  ["Cultura", {culture:"Incontro / talk", tour:"Visita guidata", exhibition:"Mostra", show:"Spettacolo / teatro", cinema:"Cinema", games:"Giochi da tavolo", networking:"Networking"}, "📚", "#1B4FD8"],
  ["Creatività", {ceramics:"Ceramica", painting:"Pittura / arte"}, "🏺", "#8F5812"],
  ["Benessere", {yoga:"Yoga / pilates"}, "🧘", "#3F7676"],
  ["Volontariato", {gardening:"Giardinaggio / volontariato"}, "🌱", "#56721A"],
  ["Estivi", {estivo:"Estivo"}, "☀️", "#806400"],
  ["Mercati", {market:"Mercatino"}, "🛍️", "#B8412B"],
  ["Altro", {match:"Partita da vedere", singles:"Serata per single", online:"Online", other:"Altro"}, "✨", "#55555A"]
];

// "Scrivila per me" in crea.html: frasi pronte, niente AI. Uguali all'app (DescriptionWriter.swift).
const DESC_KINDS = [
  ["dinner lunch", "Ci si siede, si ordina e si chiacchiera."],
  ["aperitivo wine", "Un bicchiere in mano e un tavolo da condividere."],
  ["cooking", "Si cucina insieme, un passo alla volta."],
  ["running trail", "Bastano scarpe comode e un po' di fiato."],
  ["walking hiking", "Scarpe comode, e strada facendo si chiacchiera."],
  ["cycling mtb moto", "Si parte insieme e non si lascia indietro nessuno."],
  ["football basketball volleyball tennis padel golf bowling", "Si gioca per divertirsi, e poi due chiacchiere."],
  ["skiing snowboard skitouring skating", "Vestiti caldi, e ognuno va al suo ritmo."],
  ["hyrox gym yoga climbing swimming surf paddling", "Ognuno va al suo ritmo."],
  ["games", "Un tavolo, un gioco, e si impara giocando."],
  ["tour exhibition show cinema", "Si guarda insieme e dopo se ne parla."],
  ["culture networking", "Si ascolta, si fanno domande e ci si scambia idee."],
  ["ceramics painting", "Si crea qualcosa con le mani, senza fretta."],
  ["gardening", "Con qualche mano in più è tutto più facile."],
  ["concert nightlife karaoke dancing festival fair market estivo match", "Ci si va insieme, così all'ingresso non c'è nessuno da solo."],
  ["online", "Si partecipa da casa, basta un link."],
];
const DESC_CLOSERS = ["Vieni anche se non conosci nessuno.", "Se vieni per conto tuo va benissimo.", "Quando arrivi cercami, ti presento agli altri."];
function writeDescription({ title, slug, ages, asksFirst, version }){
  const name = title.replace(/^[\s.!?,;:]+|[\s.!?,;:]+$/g, ""), v = version % 3;
  const kind = DESC_KINDS.find(k => k[0].split(" ").includes(slug));
  return [[name + ". Ci stai?", "Ti va? " + name + ".", "L'idea: " + name + "."][v], kind ? kind[1] : "Più siamo, meglio è.",
    DESC_CLOSERS[slug === "online" ? 0 : v], ages && "L'ho pensato per la fascia " + ages + " anni.",
    asksFirst && "Mandami la richiesta e ti rispondo."].filter(Boolean).join(" ");
}
// le stesse voci per i menu a tendina (pagine dei gruppi)
const typeOptions = () => TYPE_GROUPS.map(([t, items]) => `<optgroup label="${t}">` +
  Object.entries(items).map(([s, n]) => `<option value="${s}">${CATALOG[s].e}  ${n}</option>`).join("") + "</optgroup>").join("");

// le categorie dei gruppi (Filippo, 24/12/2026: «dentro sport i vari gruppi»). Copia di GroupFamily.swift
const GROUP_FAMILIES = [
  ["sport", "🏃", "Sport", "#1F7A4D", "sport running trail hyrox walking cycling mtb hiking climbing skitouring gym football basketball volleyball tennis padel swimming surf paddling skiing snowboard skating golf bowling moto"],
  ["people", "👋", "Conoscere persone", "#1B4FD8", "networking singles aperitivo"],
  ["university", "🎓", "Università", "#2B4A6F", "università"],
  ["craft", "🏺", "Ceramica e arte", "#9A4A7C", "ceramics painting"],
  ["food", "🍝", "Cene e cucina", "#B4502D", "dinner lunch cooking wine"],
  ["night", "🪩", "Serate e locali", "#6B4BC8", "nightlife karaoke dancing estivo"],
  ["games", "🎲", "Giochi", "#8A5A0B", "games"],
  ["culture", "🎭", "Cultura e spettacoli", "#A8326B", "culture tour exhibition show cinema concert"],
  ["wellbeing", "🧘", "Benessere", "#13766C", "yoga"],
  ["fairs", "🎪", "Sagre e mercati", "#7A5C1E", "festival fair market"],
  ["volunteering", "🌱", "Volontariato", "#3F7A2F", "gardening"],
  ["other", "✨", "Altro", "#5A5F6B", ""]
];
const GROUP_ALIAS = { cucina:"cooking", "creatività":"painting", giardinaggio:"gardening", cultura:"culture", benessere:"yoga" };
const groupKind = g => { const k = g.sport || g.category; return GROUP_ALIAS[k] || k; };
const groupFamily = g => (GROUP_FAMILIES.find(f => f[4].split(" ").includes(groupKind(g))) || GROUP_FAMILIES[GROUP_FAMILIES.length - 1])[0];

// categoria del sito per ogni slug non sportivo; tutto il resto è "sport"
const CAT_BY_SLUG = { cooking:"cucina", dinner:"cucina", aperitivo:"cucina", lunch:"cucina", wine:"cucina", ceramics:"creatività", painting:"creatività",
                      gardening:"giardinaggio", festival:"cultura", estivo:"cultura", yoga:"benessere",
                      concert:"cultura", show:"cultura", market:"cultura", karaoke:"cultura", tour:"cultura", culture:"cultura", fair:"cultura",
                      dancing:"cultura", nightlife:"cultura", cinema:"cultura", games:"cultura", exhibition:"cultura",
                      singles:"cultura", networking:"cultura", online:"cultura", match:"sport" };
// parole con cui la gente cerca ogni attività (il titolo da solo non basta: "corsa" vs "corro 10k")
const SEARCH_WORDS = {
  running: "corsa correre corro run running jogging km parco allenamento",
  trail: "trail corsa montagna sentiero sentieri running mountain",
  hyrox: "hyrox palestra gara fitness workout crossfit",
  walking: "camminata passeggiata camminare walk walking passeggio piedi",
  cycling: "bici bicicletta ciclismo pedalare pedalata giro bike cycling ride road",
  mtb: "mtb gravel bici montagna mountain bike ebike e-bike ciclismo",
  moto: "moto motociclette motociclismo giro motorbike ride",
  hiking: "escursione escursionismo trekking hiking hike camminata montagna gita sentiero rifugio cima trek",
  climbing: "arrampicata scalata scalare climbing boulder bouldering falesia parete corda montagna",
  skitouring: "scialpinismo sci alpinismo montagna neve ski touring",
  gym: "palestra crossfit allenamento workout gym fitness pesi",
  yoga: "yoga pilates benessere rilassamento meditazione stretching respiro wellness",
  football: "calcio calcetto pallone partita football soccer",
  basketball: "basket pallacanestro partita basketball canestro",
  volleyball: "volley pallavolo beach partita volleyball",
  tennis: "tennis racchetta partita",
  padel: "padel racchetta partita paddle",
  swimming: "nuoto piscina nuotare swim swimming lago mare",
  surf: "surf sup tavola paddle board surfing onde",
  paddling: "canoa kayak pagaia canoe paddling fiume lago rafting",
  skiing: "sci neve sciare ski skiing pista montagna",
  snowboard: "snowboard neve tavola snow",
  skating: "pattinaggio pattini skate skating rollerblade ghiaccio",
  golf: "golf green campo pratica buche driving range",
  bowling: "bowling birilli boccia sala giochi",
  ceramics: "ceramica argilla tornio corso creativo pottery clay laboratorio manuale scultura modellare terracotta smalto raku",
  cooking: "cucina cucinare corso pasta chef cooking cena pranzo ricetta food mangiare cibo aperitivo",
  dinner: "cena mangiare ristorante pizzeria pizza dinner compagnia tavolata",
  aperitivo: "aperitivo apericena spritz bere birra drink cocktail happy hour",
  lunch: "pranzo pranzare brunch lunch mangiare ristorante trattoria",
  wine: "vino vini degustazione cantina enoteca sommelier wine tasting calici",
  painting: "pittura disegno arte corso creativo painting drawing art acquerello quadro laboratorio scultura scolpire modellare mosaico incisione calligrafia illustrazione fumetto",
  gardening: "giardinaggio orto volontariato verde gardening garden piante natura pulizia ambiente",
  festival: "festa sagra festival evento paese party serata luna park oratorio alpini",
  estivo: "estivo estivi estate bar all'aperto parco serata aperitivo birra dj chiringuito",
  concert: "concerto concerti musica live band tribute cantautore suonare canzoni rock jazz cover",
  show: "spettacolo spettacoli teatro commedia cabaret musical dialettale palco attori fuochi",
  market: "mercatino mercatini mercato antiquariato hobbisti artigianato vintage usato seconda mano bancarelle natale",
  karaoke: "karaoke cantare canta canto microfono serata bar coro",
  tour: "visita guidata visite guidate guida museo chiesa torre castello borgo storia tour",
  culture: "libro libri lettura presentazione conferenza incontro mostra fotografica cultura scienza autore poesia dibattito reading",
  fair: "fiera fiere patronale zootecnica agricoltura modellismo sposi esposizione",
  dancing: "ballo ballare danza tango milonga salsa bachata kizomba swing burlesque discoteca latino",
  nightlife: "serata serate discoteca club dj dj set party festa notte techno house after",
  match: "partita partite stadio calcio serie a basket volley biglietto tifo squadra",
  cinema: "cinema film proiezione rassegna corto documentario schermo arena estiva",
  games: "giochi gioco tavolo board game quiz trivia burraco scacchi carte escape room bingo",
  exhibition: "mostra mostre esposizione vernissage galleria quadri fotografia biennale museo",
  singles: "single singles speed date speed dating cuori solitari conoscere gente appuntamento",
  networking: "networking aperitivo di lavoro meetup business freelance startup imprenditori professionisti contatti"
};
// parole simili: "corse" trova "corsa", "scalate" trova "scalata" (si confronta anche la radice)
const stem = w => w.length > 4 ? w.replace(/(ando|endo|are|ere|ire|ate|ata|ato|ati|ing|s|e|a|o|i)$/, "") : w;
const hit = (hay, w) => hay.includes(w) || (w.length > 3 && hay.includes(stem(w)));
const norm = t => String(t ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

// ── PAROLE CHE LA GENTE USA ─────────────────────────────────────────────────
// Filippo: per far capire una parola nuova alla pagina "chiedi" (e alla ricerca degli eventi)
// aggiungila qui, minuscola, separata da spazio, senza accenti. Niente altro da toccare.
// Le frasi che la pagina non capisce si leggono con:
//   select path, count(*) from site_event where name = 'chiedi_text_miss' group by 1 order by 2 desc;
const DAY_WORDS = {
  oggi: "oggi stasera stamattina stanotte pomeriggio adesso subito",
  domani: "domani",
  weekend: "weekend finesettimana sabato domenica venerdi",
  all: "tutto tutti prossimi prossimamente qualsiasi quando sempre dopodomani settimana"
};
const CAT_WORDS = {
  sport: "sport sportivo sportiva muovermi allenarmi allenamento attivita",
  cucina: "cucina cucinare mangiare cena aperitivo pranzo cibo",
  "creatività": "creativo creativa creativita arte manuale laboratorio",
  giardinaggio: "giardinaggio orto volontariato verde natura pulizia",
  cultura: "festa feste sagra sagre cultura concerto musica paese",
  benessere: "benessere rilassarmi rilassante rilassarsi meditazione"
};
const SURPRISE_WORDS = "sorprendimi sorpresa caso boh qualunque scegli consiglia consigliami consiglio";
const YES_WORDS = "si ok okay vabene certo volentieri dai sisi";
const NO_WORDS = "no nah";
const FREE_WORDS = "gratis gratuito gratuita gratuiti gratuite";
// parole vuote: non dicono niente su cosa cerca la persona
const STOP_WORDS = "c e ce che chi cosa cose fa fare fanno da di a in con per il la lo gli le un una uno qualcuno " +
                   "qualcosa qualche bergamo piano piani evento eventi vorrei voglio cerco cerca andare vado ci sono " +
                   "sera mattina pomeriggio niente nessuno esiste non mi ti ma o oppure anche tipo come dove " +
                   "uscire esce usciamo gente persone nuove nuovi nuova amici amico conoscere conosco compagnia solo sola " +
                   "giornata serata vicino vicina zona posto dintorni intorno programma succede consigli consigliate dite " +
                   "sapete sai avete hai posso possiamo potrei vorremmo vogliamo cerchiamo organizzate organizza organizzato " +
                   "fate fai ce ne ho hanno bello bella bellino divertente qualcosina roba cose ciao buongiorno buonasera grazie " +
                   "nel nella nello nei negli nelle al allo alla ai agli alle dal dalla dallo dai dagli dalle sul sulla sui sulle " +
                   "del della dello dei degli delle verso presso su tra fra qui li la ad ed frazione quartiere zona";
// parole ambigue per gli sport: "corso" ha la stessa radice di "corsa" e accenderebbe la corsa
const NOISE_WORDS = "corso corsi lezione lezioni";

// parola per parola (non sottostringa): "corso" non trova "corsa", "escursioni" trova "escursione"
const sameWord = (a, b) => a === b || (a.length > 3 && b.length > 3 && stem(a) === stem(b));
const NOISE = NOISE_WORDS.split(" ");
// le parole ambigue ("corso") si confrontano solo intere: "corsa" non deve accendere ceramica o cucina per il loro "corso"
const inWords = (list, w) => list.split(" ").some(x => NOISE.includes(x) ? x === w : sameWord(x, w));

// distanza in km tra due punti {lat, lng} (formula di Haversine)
function distKm(a, b){
  if (a.lat == null || b.lat == null) return Infinity;
  const R = 6371, dLat = (b.lat - a.lat) * Math.PI / 180, dLng = (b.lng - a.lng) * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// frase scritta → quello che serve a save_search (design/sito-landing/plan-avvisami.md §4):
// sports = slug del catalogo (una categoria vale tutti i suoi slug), terms = parole non capite con la radice (max 5),
// category = etichetta della categoria o null; in più day, free, slugs (solo quelli scritti) e rest (parole non capite com'erano)
function expandQuery(text){
  const p = parseQuery(text);
  const sports = p.slugs.slice();
  p.cats.forEach(c => Object.keys(CATALOG).forEach(s => { if (CATALOG[s].c === c && !sports.includes(s)) sports.push(s); }));
  const cats = [...new Set(p.cats.concat(p.slugs.map(s => CAT_BY_SLUG[s] || "sport")))];
  const category = p.cats[0] || (cats.length === 1 ? cats[0] : null);
  const terms = [...new Set(p.rest.map(stem))].filter(w => /^[a-z0-9]{2,30}$/.test(w)).slice(0, 5);
  return { sports, terms, category, day: p.day, free: p.free, slugs: p.slugs, rest: p.rest };
}
// ricerca salvata (riga di my_saved_searches) → "ceramica vicino a Stezzano, il 12 settembre" / "qualsiasi cosa a Bergamo"
function searchLabel(s){
  let t = (s.query_text || "").trim() || "qualsiasi cosa";
  if (s.place_label === "vicino a te") t += " vicino a te";
  else if (s.place_label === "Bergamo città") t += " a Bergamo";
  else if (s.place_label) t += (/^[aeiou]/i.test(s.place_label) ? " vicino ad " : " vicino a ") + s.place_label;
  if (s.when_kind === "weekend") t += ", nel fine settimana";
  else if (s.when_kind === "date" && s.on_date) { const [y, m, d] = s.on_date.split("-").map(Number); t += ", il " + d + " " + MONTHS[m - 1]; }
  return t;
}

// frase scritta → { day, slugs, cats, free, surprise, yes, no, rest }
// day: "" | "oggi" | "domani" | "weekend" | "all"; rest: parole non capite (per la ricerca sui titoli)
function parseQuery(text){
  let t = norm(text).replace(/[^a-z0-9\s]/g, " ");
  const out = { day: "", slugs: [], cats: [], free: false, surprise: false, yes: false, no: false, rest: [] };
  if (/\bfine ?settimana\b|\bweek ?end\b/.test(t)) { out.day = "weekend"; t = t.replace(/\bfine ?settimana\b|\bweek ?end\b/g, " "); }
  const toks = t.split(/\s+/).filter(w => w.length > 1 && !inWords(STOP_WORDS, w));
  toks.forEach(w => {
    let used = false;
    if (inWords(YES_WORDS, w)) { out.yes = true; used = true; }
    if (inWords(NO_WORDS, w)) { out.no = true; used = true; }
    if (inWords(SURPRISE_WORDS, w)) { out.surprise = true; used = true; }
    if (inWords(FREE_WORDS, w)) { out.free = true; used = true; }
    if (NOISE.includes(w)) used = true;
    else Object.keys(SEARCH_WORDS).forEach(s => { if (inWords(SEARCH_WORDS[s], w)) { if (!out.slugs.includes(s)) out.slugs.push(s); used = true; } });
    Object.keys(CAT_WORDS).forEach(c => { if (inWords(CAT_WORDS[c], w)) { if (!out.cats.includes(c)) out.cats.push(c); used = true; } });
    Object.keys(DAY_WORDS).forEach(d => { if (inWords(DAY_WORDS[d], w)) { if (!out.day) out.day = d; used = true; } });
    if (!used) out.rest.push(w);
  });
  return out;
}
// kind: "" | "all" (tutti) | "oggi" | "domani" | "weekend" (sabato o domenica entro 7 giorni)
function inDayKind(d, kind){
  if (!kind || kind === "all") return true;
  if (kind === "weekend") { const wd = d.getDay(), diff = (d - Date.now()) / 86400000; return (wd === 0 || wd === 6) && diff < 7; }
  return dayKind(d) === kind;
}

// date in italiano
const DAYS = ["Domenica","Lunedì","Martedì","Mercoledì","Giovedì","Venerdì","Sabato"];
const MONTHS = ["gennaio","febbraio","marzo","aprile","maggio","giugno","luglio","agosto","settembre","ottobre","novembre","dicembre"];
function timeStr(d){ return d.getHours() + ":" + String(d.getMinutes()).padStart(2, "0"); }
function dayKey(d){ return d.toDateString(); }
// città e luoghi salvati in minuscolo si mostrano con le maiuscole ("bergamo" → "Bergamo", "città alta" → "Città Alta")
function cityCase(t){
  if (/[A-ZÀ-Ý]/.test(String(t || ""))) return t;
  const small = new Set(["di","del","della","dei","delle","da","in","a","al","alla","e","sul","sulla","con","per"]);
  return String(t || "").split(/(\s+|-|')/).map((w, i) => (!w || /^\s+$|^[-']$/.test(w)) ? w : (i > 0 && small.has(w) ? w : w[0].toUpperCase() + w.slice(1))).join("");
}
function goingTxt(n){ n = Number(n) || 0; return n === 0 ? "nessuno ancora" : n === 1 ? "1 ci va" : n + " ci vanno"; }
// lucchetto (docs/UI.md §3.9, SCHEMA.md §2.17): l'evento si vede sempre, chiusa è la compagnia.
// "closed" = nessun gruppo e nessuno ci va · "waiting" = nessun gruppo e una persona sola · "open" = due o più, o evento di un gruppo.
// Calcolato qui e basta: nel database non c'è nessuno stato, è un confronto su going_count.
// Lock switched off on 11/09/2026 (Filippo: "togli il lucchetto, non ha senso ora"): every event is open.
// The states and the callers stay in place so it can be switched back on by restoring the three lines below.
function lockState(x){
  return "open";
  // if (x.community_id) return "open";
  // const n = Number(x.going_count) || 0;
  // return n === 0 ? "closed" : n === 1 ? "waiting" : "open";
}
// tocco su "Sblocca l'evento": una finestra spiega il perché (richiesta 06/09/2026, UI.md §3.9), poi si va a `next`.
// Il lessico è quello nostro (mai "conoscere gente").
function explainLock(next){
  // si vede ogni volta (richiesta del committente 06/09/2026 sera: prima era una volta sola per telefono)
  const ov = document.createElement("div");
  ov.setAttribute("role", "dialog"); ov.setAttribute("aria-modal", "true"); ov.setAttribute("aria-labelledby", "lk-h");
  ov.style.cssText = "position:fixed; inset:0; z-index:60; background:rgba(25,25,25,.45); display:flex; align-items:flex-end; justify-content:center; padding:16px;";
  ov.innerHTML = `<div style="background:#fff; border-radius:22px; padding:22px 20px calc(18px + env(safe-area-inset-bottom)); width:100%; max-width:440px; font-family:var(--round, system-ui); color:#191919; box-shadow:0 12px 40px rgba(0,0,0,.18)">
      <div style="font-size:34px; line-height:1; margin-bottom:10px">🔒</div>
      <h2 id="lk-h" style="font:800 22px var(--display, var(--round, system-ui)); margin:0 0 10px">Perché il lucchetto?</h2>
      <p style="margin:0 0 10px; font-size:15px; line-height:1.45">Gli eventi ci sono già: sagre, corsi, serate. Quello che manca è qualcuno con cui andarci.</p>
      <p style="margin:0 0 10px; font-size:15px; line-height:1.45">Il lucchetto vuol dire che <b>non ci va ancora nessuno</b>. Se lo sblocchi tu, l'evento è tuo: decidi chi può venire, gli altri lo vedono e si aggiungono.</p>
      <p style="margin:0 0 18px; font-size:15px; line-height:1.45">Quando arriva un'altra persona, <b>l'evento si fa: ci andate insieme.</b></p>
      <div style="display:flex; gap:10px; flex-wrap:wrap">
        <button id="lk-go" style="flex:1; min-width:160px; height:48px; border:none; border-radius:999px; background:#1B4FD8; color:#fff; font:700 15px var(--round, system-ui); cursor:pointer">Ho capito, sblocco</button>
        <button id="lk-no" style="height:48px; padding:0 18px; border:none; border-radius:999px; background:#EEF2FC; color:#1B4FD8; font:700 15px var(--round, system-ui); cursor:pointer">Non ora</button>
      </div>
    </div>`;
  document.body.appendChild(ov);
  const done = () => { try { localStorage.setItem("anyplans_lock_seen", "1"); } catch (_) {} };
  ov.querySelector("#lk-go").onclick = () => { done(); track("lock_explained_go"); location.href = next; };
  ov.querySelector("#lk-no").onclick = () => { done(); track("lock_explained_no"); ov.remove(); };
  ov.addEventListener("click", e => { if (e.target === ov) ov.remove(); });
  ov.querySelector("#lk-go").focus();
}
// da chiuso si vede solo la città: ultimo pezzo dopo la virgola ("Oratorio, Via Roma 5, Nembro" → "Nembro")
function cityOf(text){ const parts = String(text || "").split(",").map(x => x.trim()).filter(Boolean); return parts.length ? parts[parts.length - 1] : ""; }
// testo al posto di goingTxt quando il piano non è ancora aperto
function lockTxt(x){
  const st = lockState(x);
  if (st === "open" && x.community_id && !(Number(x.going_count) || 0)) return "già organizzato · aggiungiti";   // evento di un gruppo: c'è già chi lo fa
  return st === "closed" ? "🔒 nessuno ci va ancora" : st === "waiting" ? "🔒 manca una persona" : goingTxt(x.going_count);
}
// lista d'attesa (design/sito-landing/spec-lista-attesa.md): "3°"; "Pieno · 3 in lista d'attesa" o "" se ci sono posti
function ordinal(n){ return (Number(n) || 0) + "°"; }
function fullTxt(going, cap, wl){
  if (!cap || (Number(going) || 0) < cap) return "";
  wl = Number(wl) || 0;
  return "Pieno" + (wl ? " · " + wl + " in lista d'attesa" : "");
}
// prezzo: null/0 = gratis; "12 €" oppure "12,50 €" (spazio non separabile)
function fmtPrice(c){ if (c == null || c <= 0) return "Gratis";
  const e = Math.floor(c / 100), r = c % 100;
  return (r ? e + "," + String(r).padStart(2, "0") : e) + "\u00a0€"; }
function fmtAmount(c){ return fmtPrice(c).replace("\u00a0€", ""); }
// "Gratis" solo quando lo sappiamo davvero (22/09/2026). Su un evento UGC il prezzo nullo e' l'host che
// dichiara gratis; su uno preso da un altro sito vuol dire soltanto che il prezzo non l'abbiamo letto.
// Prima 11.418 aggregate su 11.569 si presentavano come gratis, comprese quelle con nota "Biglietti su
// Eventbrite" o "si paga su Playtomic". Senza prova non si scrive niente: il prezzo sta sul sito di chi organizza.
function isFree(e){ if (!e || e.price_cents > 0) return false;
  if (e.source && e.source !== "ugc") return /gratis|gratuit|libero|free/i.test(e.price_note || "");
  return true; }
// ---- "Ci puoi andare da solo" (UI.md §3.14, spec design/aggregatore-sociale-spec.md §3) ----
// Livello automatico per categoria; "pick" (scelto a mano) per i gruppi con ritrovo fisso che abbiamo
// verificato noi (i run club con community su anyplans). Niente campo nello schema per ora: la lista
// vive qui e in branding/seo/generate.mjs (copia, stesso commento). Esclusi sempre singles e multi-giorno.
const SOLO_GROUPS = {
  corsa: ["running", "trail", "walking", "hiking"],
  lab: ["ceramics", "painting", "cooking"],
  corso: ["culture", "yoga", "dancing"],
  gioco: ["games"],
  squadra: ["padel", "tennis", "volleyball", "football"],
  tavolo: ["dinner", "aperitivo", "lunch", "wine"],
};
const SOLO_WHY = {
  corsa: "Si parte tutti insieme dal ritrovo: non serve conoscere nessuno.",
  lab: "Ognuno ha il suo posto al tavolo da lavoro: si viene anche senza compagnia.",
  corso: "Si va per imparare o per ascoltare: arrivare con qualcuno non serve.",
  gioco: "Squadre e coppie si formano lì: chi organizza cerca proprio chi manca.",
  squadra: "Squadre e coppie si formano lì: chi organizza cerca proprio chi manca.",
  tavolo: "Il tavolo è aperto apposta: ci si siede con chi c'è.",
  pick: "Ritrovo fisso, ogni settimana: si parte insieme e chi arriva da solo si accoda al gruppo.",
};
function soloGroup(e){ return Object.keys(SOLO_GROUPS).find(g => SOLO_GROUPS[g].includes(e && e.sport)) || null; }
function isMultiDay(e){ if (!e || !e.end_at || !e.start_at) return false; return new Date(e.end_at) - new Date(e.start_at) > 12 * 3600e3; }
// → "pick" | "auto" | null
function soloLevel(e){
  if (!e || e.sport === "singles" || isMultiDay(e)) return null;
  const g = soloGroup(e); if (!g) return null;
  const u = e.source_url || "";
  if (g === "squadra" && !/play2match\.it/.test(u)) return null;      // tornei a coppie: no; partita aperta Playtomic: TODO 10
  if (g === "tavolo" && !/tabloapp\.com/.test(u)) return null;
  if (g === "corsa" && e.community_name && ["running", "trail"].includes(e.sport)) return "pick";   // i run club con gruppo su anyplans
  return "auto";
}
function soloWhy(e){ const l = soloLevel(e); if (!l) return ""; return l === "pick" ? SOLO_WHY.pick : SOLO_WHY[soloGroup(e)]; }
function soloChip(e){ const l = soloLevel(e); return l ? `<span class="solo ${l}">Ci puoi andare da solo</span>` : ""; }
// ---- conteggio: solo il numero, mai i nomi (UI.md §3.15, spec §4). Sulle importate "da anyplans", perché il
// nostro conteggio non e' il totale della sagra o del concerto (UI.md §4 regola 3). ----
function goingPhrase(n, e, long){
  n = Number(n) || 0; const ext = !!(e && e.source && e.source !== "ugc");
  if (!n) return e && e.community_id ? "Organizzato da " + (e.host_name || e.community_name || "un gruppo") + ": sei il primo ad aggiungerti" : "Nessuno ancora, sei il primo?";
  if (ext) return n === 1 ? (long ? "1 persona da anyplans ci va" : "1 da anyplans ci va") : n + (long ? " persone" : "") + " da anyplans ci vanno";
  return n === 1 ? "1 persona ci va" : n + " persone ci vanno";
}
function priceLabel(e){ if (!e) return "";
  if (e.price_cents > 0) return fmtPrice(e.price_cents);
  if (isFree(e)) return "Gratis";
  const n = (e.price_note || "").trim();   // prezzo ignoto: la nota breve ("Info in DM", "Biglietti su
  return n && n.length <= 30 ? n : "";     // Eventbrite"); se e' lunga non si scrive niente
}
function parsePrice(s){ const t = String(s).trim().replace(/[\s€]/g, "").replace(",", ".");
  if (!/^\d{1,4}(\.\d{1,2})?$/.test(t)) return NaN; return Math.round(parseFloat(t) * 100); }
// "oggi" | "domani" | "" (valore tecnico per i confronti; il testo visibile è dayLabel)
function dayKind(d){
  const today = new Date(); const tomorrow = new Date(); tomorrow.setDate(today.getDate() + 1);
  if (dayKey(d) === dayKey(today)) return "oggi";
  if (dayKey(d) === dayKey(tomorrow)) return "domani";
  return "";
}
function dayLabel(d){
  const k = dayKind(d);
  if (k === "oggi") return "Oggi";
  if (k === "domani") return "Domani";
  return DAYS[d.getDay()] + " " + d.getDate();
}
function daySub(d){ return DAYS[d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()]; }
// Un evento resta "in programma" finché non finisce: fino a end_at se c'è, altrimenti 3 ore
// dall'inizio. Stessa regola del database (migrazione 0062, activity_is_current): se cambia lì,
// cambiare anche qui.
function endsAt(start, end){
  const s = start instanceof Date ? start : new Date(start);
  if (end) return end instanceof Date ? end : new Date(end);
  return new Date(s.getTime() + 3 * 3600 * 1000);
}
function isCurrent(start, end){ return endsAt(start, end) > new Date(); }
// "tra 2h", "tra 3 giorni": quanto manca, a colpo d'occhio; passa anche la fine, se la conosci
function relTime(d, end){
  const ms = d - Date.now(), min = Math.round(ms / 60000);
  if (min <= 0) return isCurrent(d, end) ? "in corso" : "già passato";
  if (min < 60) return "tra " + min + " min";
  // sotto le 24 ore il timer è preciso al minuto e corre (tick nelle pagine): "tra 2 h 14 min"
  if (min < 24 * 60) { const h = Math.floor(min / 60), m = min % 60; return "tra " + h + " h" + (m ? " " + m + " min" : ""); }
  const days = Math.round(min / 1440);
  return "tra " + days + (days === 1 ? " giorno" : " giorni");
}
// colore del timer: "live" in corso (verde), "soon" sotto le 6 ore (arancione), altrimenti niente
function relClass(d, end){
  const min = Math.round((d - Date.now()) / 60000);
  if (min <= 0) return isCurrent(d, end) ? "live" : "";
  return min < 6 * 60 ? "soon" : "";
}

// analytics first-party (supabase/migrations/0046, 0084): nessun cookie, nessun dato personale.
// visitor: id casuale del browser (localStorage) per contare chi torna; mai legato all'account
function visitorId(){
  try {
    let v = localStorage.getItem("anyplans_visitor");
    if (!v) { v = Math.random().toString(36).slice(2, 12) + Date.now().toString(36); localStorage.setItem("anyplans_visitor", v); }
    return v;
  } catch (_) { return null; }
}
// Città dell'evento sito (28/10/2026): prima era "bergamo" fissa, così /milano/ e le iscrizioni dei
// milanesi finivano contate come Bergamo (1.915 visitatori di Milano in 14 giorni, 0 profili visibili).
// Ordine: la città della pagina (window.ANYPLANS_CITY, messa dal generatore su /<citta>/), poi la
// città scelta nella home (localStorage anyplans_city), altrimenti Bergamo.
function trackCity(){
  try {
    const s = String(window.ANYPLANS_CITY || "").toLowerCase().trim();
    if (s) return s;
    const c = JSON.parse(localStorage.getItem("anyplans_city") || "null");
    if (c && c.slug) return String(c.slug).toLowerCase();
  } catch (_) {}
  return "bergamo";
}
function track(name, path){
  if (location.protocol === "file:") return;
  let ref = "";
  try { ref = document.referrer ? new URL(document.referrer).hostname : ""; } catch (_) {}
  if (ref === location.hostname) ref = "";
  try {
    fetch(SB_URL + "/rest/v1/rpc/log_site_event", {
      method: "POST", keepalive: true,
      headers: {"apikey": SB_ANON, "Content-Type": "application/json"},
      body: JSON.stringify({ p_name: name, p_path: path || location.pathname, p_ref: ref || null, p_city: trackCity(), p_visitor: visitorId() })
    }).catch(() => {});
  } catch (_) {}
}

// Prima sorgente di questo browser (utm dell'annuncio, altrimenti il referrer): evento `campaign`
// loggato UNA volta sola, con le utm in `path`. Il visitor id tiene insieme tutto quello che
// succede dopo, quindi il funnel per campagna si fa in SQL senza aggiungere campi allo schema.
// Solo i parametri utm_*: nella query string passano anche il token del biglietto (?t=) e le
// ricerche scritte dagli utenti (?q=), che non devono finire nell'analytics.
function firstTouch(){
  try {
    if (localStorage.getItem("anyplans_src")) return null;
    let ref = "";
    try { ref = document.referrer ? new URL(document.referrer).hostname : ""; } catch (_) {}
    const q = new URLSearchParams(location.search);
    const utm = ["utm_source", "utm_medium", "utm_campaign", "utm_content"]
      .map(k => (q.get(k) || "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40));
    // le utm contano anche con referrer interno: il link in bio porta su /bergamo/, che rimanda qui con
    // le utm e con anyplans.in come referrer (07/10/2026: prima quelle visite restavano senza sorgente)
    if (ref === location.hostname && !utm.some(Boolean)) return null;
    const src = utm.some(Boolean) ? utm.join("/") : (ref || "diretto");
    localStorage.setItem("anyplans_src", src);
    return src;
  } catch (_) { return null; }
}

track("page_view");
const firstSrc = firstTouch();
if (firstSrc) track("campaign", firstSrc);



// menu unico in alto per le pagine da loggato: eventi · i miei eventi · gruppi · crea evento · avvisi · profilo
function mountNav(active, opts){
  opts = opts || {};
  const st = document.createElement("style");
  st.textContent = `
    header.sn{padding:0 22px;}
    .sn .nav{display:flex; align-items:center; gap:22px; height:62px; max-width:${opts.wide ? "none" : "1000px"}; margin:0 auto;}
    .sn .brand{display:flex; align-items:center; gap:9px; font-family:"Bricolage Grotesque", ui-rounded, system-ui, sans-serif; font-weight:800;
               font-size:20px; letter-spacing:-.045em; line-height:1; color:#191919; text-decoration:none;}
    .sn .brand img{width:28px; height:28px; display:block;}
    .sn .lnk{font-weight:600; font-size:15px; color:#66666B; text-decoration:none;}
    .sn .lnk.on{font-weight:700; color:#1B4FD8;}
    .sn .right{margin-left:auto; display:flex; align-items:center; gap:12px;}
    .sn .cta{background:#1B4FD8; color:#fff; font-weight:700; font-size:13.5px; padding:9px 16px; border-radius:999px; white-space:nowrap; text-decoration:none;}
    .sn .ib{width:36px; height:36px; border-radius:999px; background:#E9EEFB; border:none; cursor:pointer; display:flex; align-items:center;
            justify-content:center; font-weight:800; font-size:14px; color:#1B4FD8; font-family:inherit; position:relative; text-decoration:none;
            background-size:cover; background-position:center;}
    .sn #bell-dot{position:absolute; top:6px; right:6px; width:8px; height:8px; border-radius:999px; background:#1B4FD8; display:none;}
    .sn #menu{position:absolute; right:0; top:44px; background:#fff; border:1.5px solid rgba(25,25,25,.14); border-radius:14px; padding:8px;
              min-width:220px; box-shadow:0 8px 24px rgba(0,0,0,.1); z-index:50;}
    .sn #menu a, .sn #menu button{display:block; width:100%; text-align:left; background:none; border:none; cursor:pointer; padding:10px 12px;
              border-radius:9px; font-family:inherit; font-weight:600; font-size:14px; color:#191919; text-decoration:none;}
    .sn #menu a:hover, .sn #menu button:hover{background:#E9EEFB;}
    @media (max-width:700px){ .sn .lnk, .sn .cta{display:none;} header.sn{padding:0 18px;} }`;
  document.head.appendChild(st);
  // "Viaggi" al posto di "Chiedi" (15/09/2026: chiedi va rifatto; i viaggi di gruppo sono online)
  const links = [["eventi","Eventi","/"],["i miei eventi","I miei eventi","miei.html"],["viaggi","Viaggi di gruppo","/viaggi-di-gruppo/"],["gruppi","Gruppi","gruppi.html"]];
  const initial = ((session && session.email) || "?")[0].toUpperCase();
  const h = document.createElement("header"); h.className = "sn";
  h.innerHTML = `<div class="nav">
    <a class="brand" href="/"><img src="/logo.png" alt=""><span>anyplans<span style="font-size:.92em">?</span></span></a>
    ${links.map(([k, l, href]) => `<a class="lnk${k === active ? " on" : ""}" href="${href}">${l}</a>`).join("")}
    <div class="right">
      <a class="cta" href="crea.html">Crea evento</a>
      <a class="ib" id="bell" href="notifiche.html" title="Avvisi" aria-label="Avvisi">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#1B4FD8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 10 C 6 6.7, 8.7 4, 12 4 C 15.3 4, 18 6.7, 18 10 L18 15 L20 17.5 L4 17.5 L6 15 Z"/><path d="M10 20.5 C 10.5 21.3, 13.5 21.3, 14 20.5"/></svg>
        <span id="bell-dot"></span>
      </a>
      <div style="position:relative">
        <button class="ib" id="avatar" title="Il tuo profilo" aria-label="Il tuo profilo">${esc(initial)}</button>
        <div id="menu" hidden>
          <div style="padding:9px 12px; border-bottom:1px solid rgba(25,25,25,.08); margin-bottom:4px">
            <div id="menu-name" style="font-weight:700; font-size:14px"></div>
            <div id="menu-email" style="font-size:12px; color:#66666B; overflow:hidden; text-overflow:ellipsis">${esc((session && session.email) || "")}</div>
          </div>
          <a href="profilo.html">Il mio profilo</a>
          <a href="miei.html">I miei eventi</a>
          <a href="gruppi.html">Gruppi</a>
          <a href="notifiche.html">Avvisi</a>
          <a href="impostazioni.html">Impostazioni</a>
          <button onclick="if(confirm('Vuoi uscire?')) logout()">Esci</button>
        </div>
      </div>
    </div></div>`;
  const old = document.querySelector("body > header");
  if (old) old.replaceWith(h); else document.body.prepend(h);
  // griglia unica (design/sito-landing/spec-griglia.md): menu a tutta larghezza, foglio centrato sotto
  const grid = document.createElement("style");
  grid.textContent = `
    :root{ --nav-h:64px; --pad-x:32px; --gap-title:16px; --h1:36px; --h1-hero:44px; --col-form:760px; --col-list:860px; --col-detail:1000px; --card:480px; --pad-bottom:72px; }
    @media (max-width:700px){ :root{ --nav-h:60px; --pad-x:18px; --gap-title:8px; --h1:28px; --h1-hero:28px; --pad-bottom:96px; } }
    header.sn{padding:0 var(--pad-x);}
    .sn .nav{height:var(--nav-h); max-width:none;}
    ${opts.col ? `main{width:100%; max-width:calc(${opts.col}px + 2*var(--pad-x)); margin:0 auto; padding:var(--gap-title) var(--pad-x) var(--pad-bottom);}
    main h1{font-size:${opts.hero ? "var(--h1-hero)" : "var(--h1)"};}` : `
    .topbar{padding:8px var(--pad-x) 16px;} .list{padding-left:var(--pad-x);}
    @media (max-width:700px){ .topbar{padding:4px var(--pad-x) 10px;} .list{padding:12px var(--pad-x) 96px;} }`}
    ${opts.card ? `main .card, main #view{max-width:var(--card);}` : ""}`;
  document.head.appendChild(grid);
  document.getElementById("avatar").onclick = (e) => { e.stopPropagation(); const m = document.getElementById("menu"); m.hidden = !m.hidden; };
  document.addEventListener("click", (e) => { if (!e.target.closest("#menu")) { const m = document.getElementById("menu"); if (m) m.hidden = true; } });
  // nome e foto dal profilo, pallino avvisi: in silenzio se falliscono; senza sessione non si chiede niente
  if (!(session && session.access_token)) return;
  rpc("my_profile").then(async r => {
    if (!r || !r.ok) return;
    const me = (await r.json().catch(() => []))[0];
    if (!me) return;
    if (me.display_name) { document.getElementById("menu-name").textContent = me.display_name; document.getElementById("avatar").textContent = me.display_name[0].toUpperCase(); }
    if (me.avatar_url) { const av = document.getElementById("avatar"); av.style.backgroundImage = "url('" + me.avatar_url.replace(/'/g, "") + "')"; av.textContent = ""; }
  }).catch(() => {});
  rpc("unread_notifications").then(async r => {
    if (!r || !r.ok) return;
    const n = await r.json().catch(() => 0);
    if (Number(n) > 0) document.getElementById("bell-dot").style.display = "block";
  }).catch(() => {});
}

// tab bar mobile (scopri · crea · i miei eventi · profilo), solo sotto i 700px
function mountTabbar(active){
  const tabs = [
    ["eventi", "Eventi", "/",        '<svg viewBox="0 0 24 24"><path d="M3 6.5 9 4l6 2.5L21 4v13.5L15 20l-6-2.5L3 20z"/><path d="M9 4v13.5M15 6.5V20"/></svg>'],
    // "Chiedi" (deciso 06/09/2026, design/sito-landing/spec-chiedi-mobile.md): la conversazione di chiedi.html.
    // Sta al posto di Profilo, che è già nel tondo in alto a destra su ogni pagina.
    // Fumetto a contorno, senza "?": il punto di domanda del marchio non va mai in blu (kit, regola 5).
    // "Viaggi di gruppo" al posto di "Chiedi" (15/09/2026): aeroplanino a contorno
    ["viaggi", "Viaggi", "/viaggi-di-gruppo/", '<svg viewBox="0 0 24 24"><path d="M2.5 16.5 21.5 8.5l-1-2.5-6.5 1.5-5-4-2 .7 3.5 4.5-4.5 1.5-2.5-2-1.5.5 2 4z"/><path d="M8 20h10"/></svg>'],
    ["crea", "Crea", "crea.html",          '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>'],
    ["i miei eventi", "I miei eventi", "miei.html",          '<svg viewBox="0 0 24 24"><path d="M5 5.5h14v15l-7-4-7 4z"/></svg>']
  ];
  const st = document.createElement("style");
  st.textContent = `
    #tabbar{display:none;}
    @media (max-width:700px){
      body{padding-bottom:calc(66px + env(safe-area-inset-bottom));}
      #tabbar{display:flex; position:fixed; left:0; right:0; bottom:0; z-index:45; background:#fff;
        border-top:1.5px solid rgba(25,25,25,.10); padding:6px 4px calc(6px + env(safe-area-inset-bottom));}
      #tabbar a{flex:1; display:flex; flex-direction:column; align-items:center; gap:3px;
        font-weight:700; font-size:10.5px; color:#66666B; text-decoration:none; padding:4px 0;}
      #tabbar a svg{width:24px; height:24px; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round;}
      #tabbar a.on{color:#1B4FD8;}
      #tabbar a.crea svg{width:40px; height:40px; background:#1B4FD8; color:#fff; border-radius:999px; padding:9px; margin-top:-16px; box-shadow:0 4px 12px rgba(27,79,216,.35);}
      #tabbar a.crea{color:#1B4FD8;}
    }`;
  document.head.appendChild(st);
  const bar = document.createElement("nav"); bar.id = "tabbar";
  bar.innerHTML = tabs.map(([k, l, h, i]) =>
    `<a href="${h}" class="${k === "crea" ? "crea" : ""}${k === active ? " on" : ""}">${i}<span>${l}</span></a>`).join("");
  document.body.appendChild(bar);
}

// url carini: anyplans.in/bergamo/nome-evento
function slugify(t){
  return t.toLowerCase()
    .replace(/[àáâä]/g,"a").replace(/[èéêë]/g,"e").replace(/[ìíîï]/g,"i")
    .replace(/[òóôö]/g,"o").replace(/[ùúûü]/g,"u").replace(/[^a-z0-9]+/g,"-")
    .replace(/^-+|-+$/g,"").slice(0, 60);
}
function eventUrl(ev, city){
  const s = slugify(ev.title);
  if (ev.visibility === "private") return location.origin + "/bergamo/evento.html?id=" + ev.id;
  // ?id= (16/12/2026): lo slug è solo il titolo, e un evento settimanale ha più date con lo stesso titolo;
  // senza l'id il link condiviso apriva un'altra data. 404.html e la pagina statica seguono l'id se c'è.
  return s ? location.origin + "/" + (city || "bergamo") + "/" + s + "/?id=" + ev.id
           : location.origin + "/bergamo/evento.html?id=" + ev.id;
}

// accessibilità (17/12/2026): interruttori, foto e righe cliccabili si usano anche da tastiera, Esc chiude le finestre,
// e chi cerca un campo lo vede. I div con onclick restano com'erano: qui si aggiungono ruolo, fuoco e tasti.
(function(){
  const st = document.createElement("style");
  st.textContent = `[role=button]:focus-visible,[role=switch]:focus-visible,summary:focus-visible,textarea:focus-visible,.chip:focus-within{outline:2px solid #1B4FD8;outline-offset:2px}
    .srch:focus-within,.search:focus-within,.prefix:focus-within,.igrow:focus-within,.cc-field:focus-within,.ck-in:focus-within{outline:2px solid #1B4FD8;outline-offset:1px}`;
  document.head.appendChild(st);
  const NAMES = { pic: "Scegli una foto", ph: "Scegli una foto" };
  const SEL = ".toggle-row[onclick], #pic[onclick], #ph[onclick], .row[onclick]";
  function dress(el){
    const sw = el.classList.contains("toggle-row");
    if (!el.hasAttribute("role")) el.setAttribute("role", sw ? "switch" : "button");
    if (!el.hasAttribute("tabindex")) el.tabIndex = 0;
    if (NAMES[el.id] && !el.hasAttribute("aria-label")) el.setAttribute("aria-label", NAMES[el.id]);
    const state = sw ? ["aria-checked", "on"] : el.classList.contains("row") ? ["aria-pressed", "in"] : null;
    if (state) { const v = String(el.classList.contains(state[1])); if (el.getAttribute(state[0]) !== v) el.setAttribute(state[0], v); }
  }
  const all = () => document.querySelectorAll(SEL).forEach(dress);
  function start(){ all(); new MutationObserver(all).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] }); }
  document.body ? start() : document.addEventListener("DOMContentLoaded", start);
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") document.querySelectorAll(".ov:not([hidden]), .mov:not([hidden])").forEach(o => { o.hidden = true; });
    const el = e.target;
    if ((e.key === "Enter" || e.key === " ") && el.matches && el.matches(SEL) && !el.hasAttribute("onkeydown")) { e.preventDefault(); el.click(); }
  });
})();

// ══ Ospiti a righe, il tuo evento e i consigliati sulla mappa (docs/UI.md §3.30, §3.31, §3.32; 29/12/2026) ══
// >>> regole pure: niente pagina, niente rete. Le prova scripts di test con deno estraendo questo blocco.
// Una risposta "dice qualcosa" se, tolti spazi e punteggiatura e senza badare alle maiuscole, non è vuota, non è «no», «niente»,
// «nessuna», «nessuno», «sì», «si», «yes», «none», «nope», «nothing», «ok», e non è un numero di telefono (6 cifre o più).
function answerSays(answer){
  const a = String(answer == null ? "" : answer).trim();
  const plain = a.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  if (!plain) return false;
  if (["no", "niente", "nessuna", "nessuno", "si", "yes", "none", "nope", "nothing", "ok"].includes(plain)) return false;
  if (/^[\d\s+\-./()]+$/.test(a) && a.replace(/\D/g, "").length >= 6) return false;
  return true;
}
// La riga sotto il nome: solo le risposte che dicono qualcosa, unite da « · », mai il testo della domanda. Vuota = «Niente da segnalare».
function answerSummary(list){
  return (list || []).map(x => String((x && typeof x === "object" ? x.answer : x) ?? "").trim().replace(/\s+/g, " ")).filter(answerSays).join(" · ");
}
// Posti liberi: null se l'evento non ha un tetto (la riga non si mostra).
function spotsLeft(max, taken){ const m = Number(max) || 0; return m > 0 ? Math.max(0, m - (Number(taken) || 0)) : null; }
function spotsLeftTxt(n){ return n === 1 ? "1 posto libero" : n + " posti liberi"; }
// «Accetta N» si spegne quando le persone scelte sono più dei posti liberi (free null = nessun tetto).
function canAcceptMany(n, free){ return n > 0 && (free == null || n <= free); }
function tooManyTxt(n, free){
  const picked = n === 1 ? "Ne hai scelto 1" : "Ne hai scelti " + n;
  return picked + (free <= 0 ? ", ma non c'è nessun posto" : free === 1 ? ", ma c'è solo 1 posto" : ", ma ci sono solo " + free + " posti");
}
// Il tuo evento sulla mappa: tra quelli che organizzo e che devono ancora finire, il più vicino nel tempo.
// Finito = dopo end_at, o 3 ore dopo l'inizio se la fine non c'è (stessa regola di endsAt).
function pickHostEvent(rows, nowMs){
  const end = x => x.end_at ? new Date(x.end_at).getTime() : new Date(x.start_at).getTime() + 3 * 3600e3;
  return (rows || []).filter(x => x && x.is_mine && end(x) > nowMs)
    .sort((a, b) => new Date(a.start_at) - new Date(b.start_at))[0] || null;
}
// «In corso», «Oggi», «Domani», «Tra 7 giorni» fino a 13 giorni, poi la data «15 gen» (giorni di calendario, ora locale)
function hostWhenTxt(startMs, nowMs){
  if (startMs <= nowMs) return "In corso";
  const day = ms => { const d = new Date(ms); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); };
  const n = Math.round((day(startMs) - day(nowMs)) / 864e5);
  if (n > 13) { const d = new Date(startMs); return d.getDate() + " " + ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"][d.getMonth()]; }
  return n <= 0 ? "Oggi" : n === 1 ? "Domani" : "Tra " + n + " giorni";
}
// Sotto il titolo: «Domani · 47 ci vanno»; a 0 persone resta solo il giorno.
function hostSubTxt(startMs, nowMs, going){
  const n = Number(going) || 0;
  return hostWhenTxt(startMs, nowMs) + (n > 0 ? " · " + (n === 1 ? "1 ci va" : n + " ci vanno") : "");
}
// Consigliati, «per te»: conta il tipo di attività (lo slug di `sport`), non la categoria larga: chi corre non si vede consigliare il padel.
// Mi interessa = i tipi preferiti del profilo più i tipi degli eventi che ho organizzato o a cui vado / sono andato.
function recInterests(favoriteSports, mySports){
  return new Set((favoriteSports || []).concat(mySports || []).filter(s => typeof s === "string" && s));
}
// rows: eventi del giorno, {id, sport, t (inizio in ms), going, ugc, photo, mine, my, km (dal centro del feed), selected (selected_at; mancante = non scelto)}
// Torna al massimo 10 voci {row, why: "picked" | "foryou"}: prima gli scelti da noi (per orario, senza limite di distanza), poi fino a 5 «per te»
// (solo con un account: non miei, non già iscritto, di un tipo che mi interessa, entro 20 km dal centro del feed; prima quelli con
// 5 o più persone, poi quelli creati da utenti, poi quelli con foto, poi per orario).
function recommendedEvents(rows, o){
  o = o || {};
  const max = o.max || 10, maxForYou = o.maxForYou == null ? 5 : o.maxForYou, maxKm = o.maxKm == null ? 20 : o.maxKm;
  const picked = (rows || []).filter(r => r && r.selected).sort((a, b) => a.t - b.t).map(r => ({ row: r, why: "picked" }));
  const seen = new Set(picked.map(x => x.row.id));
  let forYou = [];
  if (o.logged && o.interests && o.interests.size) {
    const joined = r => r.my === "going" || r.my === "requested" || r.my === "waitlisted";
    forYou = (rows || []).filter(r => r && !seen.has(r.id) && !r.mine && !joined(r) && o.interests.has(r.sport) && !(r.km > maxKm))
      .sort((a, b) => ((b.going >= 5) - (a.going >= 5)) || ((!!b.ugc) - (!!a.ugc)) || ((!!b.photo) - (!!a.photo)) || (a.t - b.t))
      .slice(0, maxForYou).map(r => ({ row: r, why: "foryou" }));
  }
  return picked.concat(forYou).slice(0, max);
}
// «Consigliato» per gli scelti da noi; «Per te · Corsa» col nome del tipo di attività (names: slug -> nome), con la maiuscola
function recWhyTxt(x, names){
  if (x.why === "picked") return "Consigliato";
  const n = String((names && names[x.row.sport]) || x.row.sport || "").trim();
  return "Per te · " + n.charAt(0).toUpperCase() + n.slice(1);
}
// La riga di prova: «12 ci vanno» solo da 5 in su, altrimenti «Gratis» se è gratis, altrimenti niente (mai 0 persone, mai nomi: §3.15)
function recProof(going, free){ const n = Number(going) || 0; return n >= 5 ? n + " ci vanno" : free ? "Gratis" : ""; }
// Pagina evento, UI.md §4 regola 7: il bottone principale è quello della fonte quando lì ci si iscrive (signup) e chi guarda
// non ha niente da togliere qui (non ci va, non ha chiesto, non è in fila), non organizza e l'evento non è finito.
function sourceIsMain(o){
  o = o || {};
  if (!o.signup || o.mine || o.past) return false;
  return !["going", "requested", "waitlisted"].includes(o.status);
}
// Mai «0 ci vanno»: la riga di chi ci va con zero persone la vede solo chi organizza.
function showGoingLine(going, mine){ return (Number(going) || 0) > 0 || !!mine; }
// <<< regole pure

// ── pezzi condivisi dalle mappe (index.html e bergamo/eventi.html) ──
const AP_BASE = LOGIN_URL.replace("login.html", "");
let _myActs = null;
function myActivitiesOnce(){
  if (!_myActs) _myActs = rpc("my_activities", {}).then(r => r && r.ok ? r.json() : []).catch(() => []);
  return _myActs;
}
function apMapCss(){
  if (document.getElementById("apmap-css")) return;
  const st = document.createElement("style"); st.id = "apmap-css";
  st.textContent = `
    .apbottom{position:absolute; left:0; right:0; bottom:var(--apb-bottom,12px); z-index:7; display:flex; flex-direction:column; gap:10px; pointer-events:none;
      font-family:ui-rounded,"SF Pro Rounded",system-ui,-apple-system,"Segoe UI",sans-serif;}
    .apbottom > *{pointer-events:auto;}
    .apbottom > :empty{display:none;}
    .aphost{display:flex; align-items:center; gap:10px; margin:0 12px; padding:9px 9px 9px 14px; min-height:60px; background:#fff; color:#191919; border-radius:999px;
      box-shadow:0 6px 20px rgba(25,25,25,.2); text-decoration:none; max-width:520px;}
    .aphost .em{font-size:28px; line-height:1; flex:none;}
    .aphost .tx{display:flex; flex-direction:column; min-width:0; flex:1; line-height:1.25;}
    .aphost .tx b{font-size:15px; font-weight:800; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;}
    .aphost .tx small{font-size:12.5px; color:#66666B; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;}
    .aphost .req{flex:none; background:#FFD84D; color:#191919; font-weight:800; font-size:13px; padding:9px 12px; border-radius:999px; white-space:nowrap;}
    .aprec{display:flex; gap:12px; overflow-x:auto; overflow-y:hidden; padding:2px 12px 6px; scroll-snap-type:x mandatory; scroll-padding:0 12px;
      scrollbar-width:none; -webkit-overflow-scrolling:touch; overscroll-behavior-x:contain;}
    .aprec::-webkit-scrollbar{display:none;}
    .apcard{flex:none; width:min(78%,300px); scroll-snap-align:start; background:#fff; color:#191919; border-radius:20px; overflow:hidden; text-decoration:none;
      box-shadow:0 6px 20px rgba(25,25,25,.2); display:flex; flex-direction:column; opacity:.92; transition:opacity .15s;}
    .apcard.on{opacity:1;}
    .apcard .cov{position:relative; display:block; height:104px; background:#E9EEFB center/cover no-repeat;}
    .apcard .cov .em{position:absolute; inset:0; display:flex; align-items:center; justify-content:center; font-size:46px; line-height:1;}
    .apcard .why{position:absolute; left:10px; top:10px; background:#fff; color:#1B4FD8; font-weight:800; font-size:12px; padding:4px 10px; border-radius:999px;
      max-width:calc(100% - 20px); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; box-shadow:0 1px 4px rgba(25,25,25,.15);}
    .apcard .bd{display:flex; flex-direction:column; padding:10px 14px 12px; line-height:1.3; min-width:0;}
    .apcard .bd b{font-size:15.5px; font-weight:800; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;}
    .apcard .bd small{font-size:13px; color:#66666B; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;}
    .apcard .bd em{font-style:normal; font-size:13.5px; font-weight:800; color:#1B4FD8;}
    /* niente position:relative sul segnaposto: MapLibre lo mette già absolute, e in flusso i pin si spostano uno dopo l'altro */
    .aprpin{width:44px; height:44px; padding:0; border:0; background:none; cursor:pointer; font-family:ui-rounded,"SF Pro Rounded",system-ui,-apple-system,"Segoe UI",sans-serif;}
    .aprpin .em{position:relative; width:44px; height:44px; border-radius:999px; background:#fff; border:3px solid #1B4FD8; box-shadow:0 2px 8px rgba(25,25,25,.25);
      display:flex; align-items:center; justify-content:center; font-size:21px; line-height:1;}
    .aprpin .ck{position:absolute; right:-5px; top:-5px; width:17px; height:17px; border-radius:999px; background:#1B4FD8; color:#fff; border:2px solid #fff;
      font-size:9px; font-weight:800; font-style:normal; display:flex; align-items:center; justify-content:center; box-sizing:content-box;}
    .aprpin .lb{display:none; position:absolute; left:-5px; top:-5px; height:54px; box-sizing:border-box; padding:0 18px 0 58px; border-radius:999px; background:#1B4FD8; color:#fff;
      flex-direction:column; justify-content:center; text-align:left; white-space:nowrap; max-width:250px; line-height:1.25; box-shadow:0 6px 18px rgba(27,79,216,.4);}
    .aprpin .lb b{font-size:14.5px; font-weight:800; overflow:hidden; text-overflow:ellipsis;}
    .aprpin .lb small{font-size:12.5px; font-weight:600; opacity:.92; overflow:hidden; text-overflow:ellipsis;}
    .aprpin.on{z-index:5;}
    .aprpin.on .lb{display:flex;}
    .aprpin.on .em{border-color:#fff;}
    .aprpin.on .ck{display:none;}
    .aprpin:focus-visible .em{outline:2px solid #191919; outline-offset:2px;}
    @media (min-width:701px){ .apcard{width:260px;} }
    @media (prefers-reduced-motion:reduce){ .apcard{transition:none;} }`;
  document.head.appendChild(st);
}
// il contenitore in basso sulla mappa: sopra la barra del tuo evento, sotto le schede dei consigliati.
// Scrive in --apb-h quanto è alto, così la pagina può alzare i suoi bottoni (pillola «Lista», «vai dove sono»).
function apMapBottom(container){
  apMapCss();
  let w = container.querySelector(":scope > .apbottom");
  if (w) return w;
  w = document.createElement("div"); w.className = "apbottom";
  w.innerHTML = '<div class="aphost-slot"></div><div class="aprec-slot"></div>';
  container.appendChild(w);
  const sync = () => document.documentElement.style.setProperty("--apb-h", (w.offsetHeight ? w.offsetHeight + 10 : 0) + "px");
  if (window.ResizeObserver) new ResizeObserver(sync).observe(w);
  sync();
  return w;
}
// §3.31: la barra bianca con il mio prossimo evento. Niente per chi non ha un account o non organizza niente.
async function mountHostBar(container){
  if (!session || !session.access_token) return;
  const ev = pickHostEvent(await myActivitiesOnce(), Date.now());
  if (!ev) return;
  let nReq = 0;
  try {
    const r = await rpc("get_participants", { p_activity_id: ev.id });
    if (r && r.ok) nReq = (await r.json()).filter(x => x.status === "requested").length;
  } catch (_) {}
  const slot = apMapBottom(container).querySelector(".aphost-slot");
  const sub = hostSubTxt(new Date(ev.start_at).getTime(), Date.now(), ev.going_count);
  slot.innerHTML = `<a class="aphost" href="${AP_BASE}gestisci.html?id=${esc(ev.id)}${nReq ? "#ospiti" : ""}" aria-label="Gestisci ${esc(ev.title)}${nReq ? ", " + nReq + " da approvare" : ""}">
    <span class="em" aria-hidden="true">${esc(ev.emoji || "📍")}</span>
    <span class="tx"><b>${esc(ev.title)}</b><small>${esc(sub)}</small></span>
    ${nReq ? `<span class="req">${nReq} da approvare</span>` : ""}</a>`;
  slot.querySelector("a").addEventListener("click", () => track("mappa_mio_evento"));
}
// i nomi dei tipi di attività, gli stessi dell'app (TYPE_GROUPS): «Corsa», «Padel», «Yoga / pilates»
const REC_NAMES = Object.assign({}, ...TYPE_GROUPS.map(g => g[1]));
// §3.32, per te: i tipi di attività che mi interessano (profilo + i miei eventi). Senza account: insieme vuoto.
let _recInterests = null;
function recInterestsOnce(){
  if (!session || !session.access_token) return Promise.resolve(new Set());
  if (!_recInterests) _recInterests = Promise.all([
    rpc("my_profile").then(r => r && r.ok ? r.json() : []).catch(() => []),
    myActivitiesOnce()
  ]).then(([prof, acts]) => recInterests((prof[0] && prof[0].favorite_sports) || [],
    (acts || []).filter(x => x.is_mine || x.my_status === "going").map(x => x.sport)));
  return _recInterests;
}
// §3.32: i segnaposto dei consigliati e le schede in basso. items: {id, emoji, title, time, place, photo, proof, why, href, lat, lng}
// o: {map, container, items, top (px occupati in alto da filtri e testata), gate (data-gate sulle schede, per la home)}
function mountRecommended(o){
  const map = o.map, items = o.items, box = apMapBottom(o.container), slot = box.querySelector(".aprec-slot");
  const row = document.createElement("div"); row.className = "aprec"; row.setAttribute("role", "list"); row.setAttribute("aria-label", "Eventi consigliati");
  row.innerHTML = items.map((x, i) => `<a class="apcard" role="listitem" href="${esc(x.href)}" data-i="${i}"${o.gate ? ` data-gate="${esc(o.gate)}"` : ""}>
    <span class="cov"${x.photo ? ` style="background-image:url('${esc(x.photo)}')"` : ""}>${x.photo ? "" : `<span class="em" aria-hidden="true">${esc(x.emoji)}</span>`}<span class="why">${esc(x.why)}</span></span>
    <span class="bd"><b>${esc(x.title)}</b><small>${esc([x.time, x.place].filter(Boolean).join(" · "))}</small>${x.proof ? `<em>${esc(x.proof)}</em>` : ""}</span></a>`).join("");
  slot.innerHTML = ""; slot.appendChild(row);
  row.addEventListener("click", e => { if (e.target.closest(".apcard")) track("mappa_consigliato"); });
  let cur = -1, dead = false, t = null;
  const pins = items.map((x, i) => {
    const el = document.createElement("button"); el.type = "button"; el.className = "aprpin";
    el.setAttribute("aria-label", x.title + ", " + [x.time, x.proof].filter(Boolean).join(", "));
    el.innerHTML = `<span class="lb"><b>${esc(x.title)}</b><small>${esc([x.time, x.proof].filter(Boolean).join(" · "))}</small></span><span class="em">${esc(x.emoji)}<i class="ck" aria-hidden="true">✓</i></span>`;
    // il cartello a fuoco apre l'evento (passando dalla scheda, così vale lo stesso muro); gli altri prendono il fuoco
    el.addEventListener("click", e => { e.stopPropagation(); if (i === cur) row.children[i].click(); else focus(i, true); });
    return new maplibregl.Marker({ element: el }).setLngLat([x.lng, x.lat]).addTo(map);
  });
  // la mappa si sposta e tiene l'evento nella parte libera: sotto i filtri, sopra la barra e le schede
  function pan(i){
    const x = items[i], c = o.container, W = c.clientWidth, H = c.clientHeight; if (!W || !H) return;
    const top = o.top || 0, covered = Math.max(0, c.getBoundingClientRect().bottom - box.getBoundingClientRect().top);
    const midY = top + Math.max(60, H - covered - top) / 2;
    const lb = pins[i].getElement().querySelector(".lb"), lw = Math.min(250, lb && lb.offsetWidth ? lb.offsetWidth : 220);
    const pinX = Math.max(34, Math.min(W / 2, (W - lw) / 2 + 27));   // il cartello intero sta nello schermo
    const opt = { center: [x.lng, x.lat], offset: [pinX - W / 2, midY - H / 2], duration: 350 };
    if (map.getZoom() < 11) opt.zoom = 12.5;
    map.easeTo(opt, { recPan: true });   // recPan: lo spostamento lo fa la pagina per seguire le schede, e non deve ricaricare il feed
  }
  function focus(i, scrollCard){
    if (dead || i === cur || !items[i]) return;
    cur = i;
    pins.forEach((p, k) => p.getElement().classList.toggle("on", k === i));
    [...row.children].forEach((c, k) => c.classList.toggle("on", k === i));
    if (scrollCard) { const c = row.children[i]; row.scrollTo({ left: c.offsetLeft - 12, behavior: "smooth" }); }
    pan(i);
  }
  // scorrendo le schede prende il fuoco quella più vicina al bordo sinistro (dove si aggancia lo scorrimento)
  row.addEventListener("scroll", () => {
    clearTimeout(t);
    t = setTimeout(() => {
      const left = row.getBoundingClientRect().left + 12; let best = 0, bd = Infinity;
      [...row.children].forEach((c, k) => { const d = Math.abs(c.getBoundingClientRect().left - left); if (d < bd) { bd = d; best = k; } });
      if (row.scrollLeft > 4 && row.scrollLeft + row.clientWidth >= row.scrollWidth - 4) best = items.length - 1;
      focus(best, false);
    }, 90);
  }, { passive: true });
  // col mouse (schede tutte in vista, niente da scorrere) il fuoco segue il puntatore
  [...row.children].forEach((c, k) => c.addEventListener("mouseenter", () => focus(k, false)));
  setTimeout(() => focus(0, false), 0);
  return { repan(){ if (cur >= 0 && !dead) pan(cur); }, destroy(){ dead = true; clearTimeout(t); pins.forEach(p => p.remove()); row.remove(); } };
}
