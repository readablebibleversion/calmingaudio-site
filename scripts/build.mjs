// Builds the static site into dist/ from data/videos.json, categories.json and site.config.json.
// No dependencies: every page is plain, pre-rendered HTML so search engines see all content and links.

import { readFile, writeFile, mkdir, rm, cp, readdir, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist");
const readJson = async (f) => JSON.parse(await readFile(path.join(root, f), "utf8"));

const config = await readJson("site.config.json");
const { categories } = await readJson("categories.json");
const data = await readJson("data/videos.json");
const SITE = config.siteUrl.replace(/\/+$/, "");
const BUILD = Date.now().toString(36);
const YT_CHANNEL = `https://www.youtube.com/${config.channelHandle}`;
const YT_SUB = `${YT_CHANNEL}?sub_confirmation=1`;

// ---------- helpers ----------
const esc = (s = "") => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const abs = (p) => SITE + p;

// Security policy for every page. GitHub Pages can't send custom headers, so the Content Security Policy goes in a
// <meta> tag. It only lets the browser run this site's own script (plus the exact inline snippets passed in, by hash),
// load the privacy-enhanced YouTube player (only after a click), and send the contact form to its Google Apps Script
// endpoint. Fonts and video thumbnails are served from this site, so visitors' browsers never contact Google on page load.
// If you embed something new (another video host, analytics), add its domain here or the browser will block it.
const JS_FLAG = 'document.documentElement.classList.add("js")'; // the only inline script on normal pages
const sha256 = (s) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
const securityMeta = (inlineScripts = []) => `<meta http-equiv="Content-Security-Policy" content="${[
  "default-src 'self'",
  // static.cloudflareinsights.com: Cloudflare Web Analytics, which Cloudflare adds to every page itself.
  `script-src 'self' https://static.cloudflareinsights.com ${inlineScripts.map(sha256).join(" ")}`.trim(),
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "frame-src https://www.youtube-nocookie.com",
  "connect-src 'self' https://script.google.com https://script.googleusercontent.com https://cloudflareinsights.com",
  "form-action 'self' https://script.google.com",
  "base-uri 'self'",
  "object-src 'none'",
  "upgrade-insecure-requests",
].join("; ")}">
<meta name="referrer" content="strict-origin-when-cross-origin">`;
const ytWatch = (id) => `https://www.youtube.com/watch?v=${id}`;
const ytEmbed = (id) => `https://www.youtube-nocookie.com/embed/${id}`;
// YouTube's own thumbnail address. Only for search engines and link previews (structured data, og:image), which
// fetch it themselves; anything a visitor's browser shows uses localThumb() instead.
const thumb = (id, q = "hqdefault") => `https://i.ytimg.com/vi/${id}/${q}.jpg`;
const fmtNum = (n) => new Intl.NumberFormat("en-US").format(n);
const fmtCompact = (n) => new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(n);
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "");
const isoDate = (iso) => (iso ? new Date(iso).toISOString() : undefined);

function fmtDuration(s) {
  if (!s) return "";
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  if (s < 60) return `0:${String(s).padStart(2, "0")}`;
  if (h === 0) return `${m} min`;
  if (m === 0 || m === 60) return `${m === 60 ? h + 1 : h} hr`;
  return `${h} hr ${m} min`;
}
function isoDuration(s) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `PT${h ? h + "H" : ""}${m ? m + "M" : ""}${sec || (!h && !m) ? sec + "S" : ""}`;
}
function excerpt(text = "", max = 155) {
  const firstPara = text.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()).find((p) => p.length > 30) || text.replace(/\s+/g, " ").trim();
  return firstPara.length > max ? firstPara.slice(0, max - 1).replace(/\s+\S*$/, "") + "…" : firstPara;
}
function linkify(text = "") {
  return esc(text)
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" rel="nofollow noopener" target="_blank">$1</a>')
    .replace(/\n/g, "<br>");
}
const jsonLd = (obj) => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, "\\u003c")}</script>`;

// ---------- data prep ----------
const hidden = new Set(config.hiddenVideoIds || []);
const compiled = categories.map((c) => ({ ...c, re: new RegExp(c.match, "i"), pin: new Set(c.pin || []), exclude: new Set(c.exclude || []), videos: [] }));
const catBySlug = Object.fromEntries(compiled.map((c) => [c.slug, c]));

const videos = data.videos
  .filter((v) => !hidden.has(v.id) && v.title)
  .map((v) => {
    const isShort = /#shorts?\b/i.test(v.title) || (v.durationSeconds > 0 && v.durationSeconds <= 60) || (v.shortsEligible && v.durationSeconds <= 180);
    let cats = isShort
      ? compiled.filter((c) => c.shorts)
      : compiled.filter((c) => !c.shorts && !c.exclude.has(v.id) && (c.pin.has(v.id) || c.re.test(v.title)));
    return { ...v, isShort, cats, url: `/watch/${v.slug}/` };
  });
for (const v of videos) for (const c of v.cats) c.videos.push(v);
const activeCats = compiled.filter((c) => c.videos.length);
const longform = videos.filter((v) => !v.isShort);

// ---------- thumbnails, served from this site ----------
// Every thumbnail a visitor sees is downloaded here at build time and served from /thumbs/, so browsing the site never
// sends visitors' IP addresses to Google. Downloads are kept in .cache/thumbs (cached between deploys) and only new
// ones are fetched. If a size doesn't exist on YouTube (maxres and sd are missing for some videos), the next smaller
// one is used; if none can be fetched, a plain placeholder is.
const THUMB_CACHE = path.join(root, ".cache", "thumbs");
const THUMB_ORDER = ["maxresdefault", "sddefault", "hqdefault", "mqdefault"];
const thumbFile = (id, q) => `${id}-${q}.jpg`;
const haveThumb = new Set();
{
  await mkdir(THUMB_CACHE, { recursive: true });
  for (const f of await readdir(THUMB_CACHE)) if (f.endsWith(".jpg") && (await stat(path.join(THUMB_CACHE, f))).size > 0) haveThumb.add(f);
  const missingFile = path.join(THUMB_CACHE, "missing.json"); // sizes YouTube doesn't have, so they aren't re-asked every build
  const missing = new Set(await readFile(missingFile, "utf8").then(JSON.parse, () => []));
  const featuredId = (videos.find((v) => v.id === config.featuredVideoId) || longform[0])?.id;
  const want = [];
  for (const v of videos) {
    for (const q of ["mqdefault", "hqdefault", "sddefault", ...(v.id === featuredId ? ["maxresdefault"] : [])]) {
      const f = thumbFile(v.id, q);
      if (!haveThumb.has(f) && !missing.has(f)) want.push([v.id, q, f]);
    }
  }
  let fetched = 0, failed = 0;
  const worker = async () => {
    for (let job; (job = want.shift()); ) {
      const [id, q, f] = job;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const res = await fetch(`https://i.ytimg.com/vi/${id}/${q}.jpg`);
          if (res.status === 404) { missing.add(f); break; }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          await writeFile(path.join(THUMB_CACHE, f), Buffer.from(await res.arrayBuffer()));
          haveThumb.add(f); fetched++;
          break;
        } catch (err) {
          if (attempt === 3) { failed++; console.warn(`Thumbnail ${f}: ${err.message}`); }
        }
      }
    }
  };
  await Promise.all(Array.from({ length: 12 }, worker));
  await writeFile(missingFile, JSON.stringify([...missing].sort()));
  console.log(`Thumbnails: ${fetched} downloaded, ${haveThumb.size} available${failed ? `, ${failed} failed` : ""}`);
}
// The local address of the best thumbnail we have at or below the size asked for.
function localThumb(id, q = "hqdefault") {
  const f = THUMB_ORDER.slice(THUMB_ORDER.indexOf(q)).map((s) => thumbFile(id, s)).find((name) => haveThumb.has(name));
  return f ? `/thumbs/${f}` : "/assets/thumb-placeholder.svg";
}
const totalHours = Math.round(videos.reduce((a, v) => a + (v.durationSeconds || 0), 0) / 3600);
const firstYear = Math.min(...videos.map((v) => (v.publishedAt ? new Date(v.publishedAt).getFullYear() : 9999)));
const uncategorized = longform.filter((v) => !v.cats.length);
const stats = { videos: videos.length, hours: totalHours, categories: activeCats.length, since: firstYear };
// Pages without their own image share the newest upload's thumbnail (wide, unlike the square channel avatar).
const defaultImage = longform[0] ? thumb(longform[0].id) : data.channel?.avatar || "";
const defaultImageAlt = longform[0]?.title || config.siteName;
const newest = (list) => list.reduce((a, v) => (v.publishedAt > a ? v.publishedAt : a), "") || data.fetchedAt;
// Meta descriptions use the first paragraph that is unique to the video, skipping shared
// boilerplate ("For more sleep sounds…") and link lists, so no two pages share a snippet.
const paragraphs = (text = "") => text.split(/\n\s*\n|\n(?=[A-Z🎵#•-])/).map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
const paraCount = new Map();
for (const v of videos) for (const p of new Set(paragraphs(v.description))) paraCount.set(p, (paraCount.get(p) || 0) + 1);
const ownSummary = (v, max) => {
  const p = paragraphs(v.description).find((x) => x.length >= 60 && paraCount.get(x) === 1 && !/https?:\/\/|\b[A-Z] [A-Z] [A-Z]\b|subscribe/i.test(x));
  return p ? excerpt(p, max) : "";
};
const genericDesc = (v) => {
  const length = v.durationSeconds >= 3600 ? `${fmtDuration(v.durationSeconds)} of ` : "";
  const kind = v.cats[0] && !v.cats[0].shorts ? v.cats[0].name.toLowerCase() : "calming sound";
  return `${v.title}: ${length}${kind} from Calming Audio for sleep, study and relaxation.`;
};

// ---------- partials ----------
const icons = {
  yt: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8zM9.6 15.6V8.4l6.3 3.6-6.3 3.6z"/></svg>',
  ext: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M7 17 17 7M8 7h9v9"/></svg>',
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M8 5.5v13a1 1 0 0 0 1.5.86l10.6-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>',
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="m20 20-3.5-3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  share: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7M16 6l-4-4-4 4M12 2v13"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M5 12h14M13 6l6 6-6 6"/></svg>',
};

const logo = `<span class="logo-mark" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>`;

// The Calming Audio iOS app. Until config.app.appStoreUrl is set, it's shown as "coming soon".
// config.app.oldPaths are earlier addresses of the app page; each one redirects to config.app.path.
const APP = config.app?.name || "Sleep Globes";
const APP_PATH = config.app?.path || "/sleep-globes/";
const APP_URL = config.app?.appStoreUrl || "";
const appleIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16.4 12.6c0-2.6 2.1-3.8 2.2-3.9-1.2-1.8-3.1-2-3.7-2-1.6-.2-3.1.9-3.9.9-.8 0-2-.9-3.3-.9-1.7 0-3.3 1-4.2 2.5-1.8 3.1-.5 7.7 1.3 10.2.9 1.2 1.9 2.6 3.2 2.6 1.3-.1 1.8-.8 3.3-.8 1.5 0 2 .8 3.3.8 1.4 0 2.3-1.2 3.1-2.5 1-1.4 1.4-2.8 1.4-2.9-.1 0-2.7-1-2.7-4zM13.9 4.9c.7-.9 1.2-2 1-3.2-1 0-2.3.7-3 1.6-.7.8-1.2 2-1.1 3.1 1.2.1 2.3-.6 3.1-1.5z"/></svg>';
const appCta = (extra = "") => APP_URL
  ? `<a class="btn btn-primary${extra}" href="${esc(APP_URL)}" target="_blank" rel="noopener">${appleIcon}<span>Download on the App Store</span></a>`
  : `<span class="btn btn-soon${extra}" aria-label="Coming soon to the App Store">${appleIcon}<span>Coming soon to iPhone</span></span>`;
// App Store screenshots in src/assets/app/ (each has a 920px and a 460px version).
const appShots = {
  palace: { alt: `${APP} screen: “Where are you sleeping tonight?” showing the Arabian Courtyard Palace world with a Sleep here button` },
  mix: { alt: `${APP} sleep screen in the Nordic Longhouse: music, fire and wind sliders, white and pink noise, a 45 minute timer and fade to black` },
  castle: { alt: `${APP} screen showing the Medieval Castle world: a bed by a fireplace and a rainy gothic window` },
  cabin: { alt: `${APP} screen showing the Cabin in the Woods world: a wood stove, an oil lamp and rain on the window` },
};
const appShot = (name, { eager = false, sizes = "(max-width: 760px) 70vw, 300px", dir = "app", shots = appShots } = {}) =>
  `<img class="app-shot" src="/assets/${dir}/shot-${name}.webp" srcset="/assets/${dir}/shot-${name}-460.webp 460w, /assets/${dir}/shot-${name}.webp 920w" sizes="${sizes}" width="920" height="2000" alt="${esc(shots[name].alt)}" ${eager ? 'fetchpriority="high"' : 'loading="lazy"'} decoding="async">`;

// Moonhum: Calming Audio's free sleep-sounds app. Until config.moonhum.appStoreUrl is set, it's shown as "coming soon".
const MH = "Moonhum";
const MH_PATH = "/moonhum/";
const MH_URL = config.moonhum?.appStoreUrl || "";
const mhCta = () => MH_URL
  ? `<a class="btn btn-primary" href="${esc(MH_URL)}" target="_blank" rel="noopener">${appleIcon}<span>Get it free on the App Store</span></a>`
  : `<span class="btn btn-soon" aria-label="Coming soon to the App Store, free">${appleIcon}<span>Free · coming soon to iPhone</span></span>`;
const mhShots = {
  mixer: { alt: `${MH} home screen, “Drift off”: sound cards for Tin Roof Rain at 30%, Rain & Thunder at 75%, Light Rain and Ocean Waves, a Mixes row with Save mix and Rainy Night, and Timer, Play and Settings buttons` },
  timer: { alt: `${MH} sleep timer: 15, 30 and 45 minutes, 1 hour, 1 hour 30 or custom, and a fade out of 30 seconds to 10 minutes` },
};
const mhShot = (name, opts = {}) => appShot(name, { ...opts, dir: "moonhum", shots: mhShots });

// SkyCalm: Calming Audio's fear-of-flying app. Its privacy, terms and support pages live on its own site, skycalm.net.
const SC = "SkyCalm";
const SC_PATH = "/skycalm/";
const SC_URL = config.skycalm?.appStoreUrl || "";
const SC_SITE = (config.skycalm?.site || "https://skycalm.net/").replace(/\/$/, "");
const scCta = () => SC_URL
  ? `<a class="btn btn-primary" href="${esc(SC_URL)}" target="_blank" rel="noopener">${appleIcon}<span>Get it free on the App Store</span></a>`
  : `<span class="btn btn-soon" aria-label="Coming soon to the App Store">${appleIcon}<span>Coming soon to iPhone</span></span>`;
// App Store screenshots in src/assets/skycalm/ (each has a 920px and a 460px version).
const scShots = {
  sos: { alt: `${SC} SOS screen, “Panic help that talks you through it”: a breathing circle saying Breathe in, breath 2 of 18, a Show the crew button, and I’m feeling better and Bumpy right now links` },
  home: { alt: `${SC} home screen, “Meet Puff, your calm companion”: an Austin to London flight in 2 days, day 2 of the Fly calmer course, a note that turbulence is uncomfortable, not dangerous, and Puff’s night sky of 11 calm days` },
  course: { alt: `${SC} course screen, “7 days to calmer flying”: day 1 of 7, Your fear makes sense, with Puff the cloud and a Let’s start button` },
  "flight-plan": { alt: `${SC} flight screen, “Know what to expect on your route”: Austin to London in 2 hours, a turbulence outlook with light and moderate bumps, and a plan for days before, night before and at the airport` },
  "in-flight": { alt: `${SC} in-flight screen, “Calm in the air, even offline”: cruising with 6 hours 30 minutes to go, SOS, Breathe and Cabin sound buttons, and explanations of bumps, the seatbelt sign and altitude changes` },
  crew: { alt: `${SC} crew card, “Help, even when you can’t find the words”: a message for a flight attendant saying I’m a nervous flyer and having a panic attack, in 9 languages` },
  turbulence: { alt: `${SC} turbulence screen, “Bumpy? Here’s why you’re safe”: what a plane is built for compared with what you feel, and short facts about why bumps are safe` },
};
const scShot = (name, opts = {}) => appShot(name, { ...opts, dir: "skycalm", shots: scShots });

function header(active) {
  const link = (href, label, key) => `<a href="${href}"${active === key ? ' aria-current="page"' : ""}>${label}</a>`;
  return `<header class="site-header" data-header>
  <div class="wrap header-inner">
    <a class="brand" href="/" aria-label="${esc(config.siteName)} home">${logo}<span>${esc(config.siteName)}</span></a>
    <button class="nav-toggle" aria-expanded="false" aria-controls="site-nav" data-nav-toggle><span></span><span></span><span class="sr-only">Menu</span></button>
    <nav id="site-nav" class="site-nav" data-nav>
      ${link("/videos/", "All videos", "videos")}
      ${link("/categories/", "Categories", "categories")}
      ${link(APP_PATH, "App", "app")}
      ${link("/contact/", "Sponsorships", "contact")}
      <a class="btn btn-sub" href="${YT_SUB}" target="_blank" rel="noopener">${icons.yt}<span>Subscribe</span></a>
    </nav>
  </div>
</header>`;
}

function footer() {
  return `<footer class="site-footer">
  <div class="wrap footer-grid">
    <div>
      <a class="brand" href="/">${logo}<span>${esc(config.siteName)}</span></a>
      <p class="muted">${esc(config.tagline)}. Making calm, hours-long soundscapes since ${stats.since}.</p>
      <a class="btn btn-ghost" href="${YT_CHANNEL}" target="_blank" rel="noopener">${icons.yt}<span>Calming Audio on YouTube</span></a>
    </div>
    <div>
      <h2 class="footer-h">Categories</h2>
      <ul class="footer-links">${activeCats.map((c) => `<li><a href="/category/${c.slug}/">${esc(c.name)}</a></li>`).join("")}</ul>
    </div>
    <div>
      <h2 class="footer-h">Work with us</h2>
      <ul class="footer-links">
        <li><a href="/contact/">Sponsorships</a></li>
        <li><a href="/contact/?type=licensing">Licensing</a></li>
        <li><a href="/contact/?type=custom">Custom soundscapes</a></li>
        <li><a href="/videos/">All ${stats.videos} videos</a></li>
      </ul>
    </div>
  </div>
  <div class="wrap footer-bottom muted"><span>© ${new Date().getFullYear()} Calming Audio LLC. All rights reserved.</span><span class="footer-legal"><a href="${APP_PATH}">${esc(APP)}</a> app: <a href="/privacy/">Privacy</a> · <a href="/terms/">Terms</a> · <a href="/support/">Support</a></span><span class="footer-legal"><a href="/moonhum/">Moonhum</a> app: <a href="/moonhum/privacy/">Privacy</a> · <a href="/moonhum/support/">Support</a></span><span class="footer-legal">Beam app: <a href="/beam/privacy/">Privacy</a> · <a href="/beam/support/">Support</a></span><span class="footer-legal">Pedometer app: <a href="/pedometer/privacy/">Privacy</a> · <a href="/pedometer/support/">Support</a></span><span class="footer-legal"><a href="${SC_PATH}">${SC}</a> app: <a href="${SC_SITE}/privacy">Privacy</a> · <a href="${SC_SITE}/terms">Terms</a> · <a href="${SC_SITE}/support">Support</a></span></div>
</footer>`;
}

// Apple's Smart App Banner: Safari on iPhone shows a small "Get" bar for one app at the top of the page.
// Moonhum and SkyCalm pages promote their own app; Beam and Pedometer pages show none (their pages are only support and
// privacy); every other page promotes Sleep Globes once it's on the App Store.
const appIdFrom = (url) => (url || "").match(/\/id(\d+)/)?.[1] || "";
function smartBannerAppId(pathname) {
  if (pathname.startsWith("/moonhum/")) return appIdFrom(config.moonhum?.appStoreUrl);
  if (pathname.startsWith("/skycalm/")) return appIdFrom(config.skycalm?.appStoreUrl);
  if (pathname.startsWith("/beam/") || pathname.startsWith("/pedometer/")) return "";
  return appIdFrom(config.app?.appStoreUrl);
}

function layout({ title, description, pathname, body, active, head = "", ld = [], ogImage, ogImageAlt, ogImageWidth = 480, ogImageHeight = 360, ogType = "website", bodyClass = "", noindex = false }) {
  const canonical = abs(pathname);
  const fullTitle = pathname === "/" ? `${config.siteName}: ${config.tagline}` : `${title} | ${config.siteName}`;
  const img = ogImage || defaultImage;
  const imgAlt = ogImageAlt || (ogImage ? title : defaultImageAlt);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${securityMeta([JS_FLAG])}
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(description)}">
${noindex ? '<meta name="robots" content="noindex, follow">' : `<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1">
<link rel="canonical" href="${canonical}">`}
<meta name="author" content="${esc(config.siteName)}">
<meta name="theme-color" content="#060912">
<meta name="color-scheme" content="dark">
<meta property="og:site_name" content="${esc(config.siteName)}">
<meta property="og:locale" content="en_US">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${canonical}">
<meta property="og:type" content="${ogType}">
${img ? `<meta property="og:image" content="${esc(img)}">
<meta property="og:image:secure_url" content="${esc(img)}">
<meta property="og:image:width" content="${ogImageWidth}">
<meta property="og:image:height" content="${ogImageHeight}">
<meta property="og:image:alt" content="${esc(imgAlt)}">` : ""}
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
${img ? `<meta name="twitter:image" content="${esc(img)}">
<meta name="twitter:image:alt" content="${esc(imgAlt)}">` : ""}
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="alternate" type="application/rss+xml" title="${esc(config.siteName)}: new videos" href="/feed.xml">
<link rel="alternate" type="text/plain" title="LLM-friendly site summary" href="/llms.txt">
${smartBannerAppId(pathname) ? `<meta name="apple-itunes-app" content="app-id=${smartBannerAppId(pathname)}">\n` : ""}<link rel="preload" href="/assets/fonts/manrope-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/assets/fonts/fraunces-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/styles.css?v=${BUILD}">
${head}
${ld.map(jsonLd).join("\n")}
<script>${JS_FLAG}</script>
<script src="/assets/app.js?v=${BUILD}" defer></script>
</head>
<body class="${bodyClass}">
<a class="skip" href="#main">Skip to content</a>
<div class="sky" aria-hidden="true"><div class="aurora a1"></div><div class="aurora a2"></div><div class="aurora a3"></div><canvas class="motes" data-motes></canvas><div class="grain"></div></div>
${header(active)}
<main id="main">
${body}
</main>
${footer()}
</body>
</html>`;
}

function card(v, i = 0, { showCat = true } = {}) {
  const c = v.cats[0];
  const cats = v.cats.map((x) => x.slug).join(" ");
  return `<article class="card${v.isShort ? " card-short" : ""}" data-reveal style="--i:${i % 8}" data-cats="${cats}" data-title="${esc(v.title.toLowerCase())}" data-date="${v.publishedAt ? Date.parse(v.publishedAt) : 0}" data-dur="${v.durationSeconds || 0}" data-views="${v.viewCount || 0}">
  <a class="card-media" href="${v.url}" tabindex="-1" aria-hidden="true">
    <img src="${localThumb(v.id, "mqdefault")}" srcset="${localThumb(v.id, "mqdefault")} 320w, ${localThumb(v.id, "hqdefault")} 480w" sizes="(max-width: 640px) 92vw, 360px" width="320" height="180" loading="lazy" decoding="async" alt="${esc(v.title)}">
    ${v.durationSeconds ? `<span class="badge">${fmtDuration(v.durationSeconds)}</span>` : ""}
    <span class="card-play">${icons.play}</span>
  </a>
  <div class="card-body">
    ${showCat && c ? `<a class="card-cat" href="/category/${c.slug}/">${esc(c.name)}</a>` : ""}
    <h3 class="card-title"><a href="${v.url}">${esc(v.title)}</a></h3>
    <div class="card-meta">
      ${v.publishedAt ? `<time datetime="${isoDate(v.publishedAt)}">${fmtDate(v.publishedAt)}</time>` : "<span></span>"}
      <a class="yt-link" href="${ytWatch(v.id)}" target="_blank" rel="noopener" aria-label="Watch ${esc(v.title)} on YouTube">${icons.yt}<span>YouTube</span></a>
    </div>
  </div>
</article>`;
}

const grid = (list, opts) => `<div class="grid" data-grid>${list.map((v, i) => card(v, i, opts)).join("\n")}</div>`;

function catTile(c, i) {
  const sample = c.videos.slice(0, 3);
  return `<a class="cat-tile" href="/category/${c.slug}/" data-reveal data-glow style="--i:${i % 6}">
  <span class="cat-thumbs" aria-hidden="true">${sample.map((v) => `<img src="${localThumb(v.id, "mqdefault")}" alt="" loading="lazy" width="320" height="180">`).join("")}</span>
  <span class="cat-icon" aria-hidden="true">${c.icon || "◦"}</span>
  <span class="cat-name">${esc(c.name)}</span>
  <span class="cat-desc">${esc(c.description)}</span>
  <span class="cat-count">${c.videos.length} video${c.videos.length === 1 ? "" : "s"} ${icons.arrow}</span>
</a>`;
}

const chips = (current) => `<div class="chips" role="list" data-chips>
  <a role="listitem" class="chip" href="/videos/" data-filter="all"${!current ? ' aria-current="true"' : ""}>All <span>${videos.length}</span></a>
  ${activeCats.map((c) => `<a role="listitem" class="chip" href="/category/${c.slug}/" data-filter="${c.slug}"${current === c.slug ? ' aria-current="true"' : ""}>${esc(c.name)} <span>${c.videos.length}</span></a>`).join("\n  ")}
</div>`;

const toolbar = (current) => `<div class="toolbar" data-reveal>
  <label class="search">${icons.search}<span class="sr-only">Search videos</span><input type="search" placeholder="Search rain, fan, piano…" data-search autocomplete="off"></label>
  <label class="sort"><span class="sr-only">Sort</span><select data-sort>
    <option value="date">Newest first</option>
    <option value="views">Most played</option>
    <option value="dur">Longest</option>
    <option value="old">Oldest first</option>
  </select></label>
</div>
${chips(current)}
<p class="result-count muted" data-count aria-live="polite"></p>
<p class="empty" data-empty hidden>Nothing matches that yet. Try “rain”, “ocean” or “brown noise”.</p>`;

const ORG_ID = SITE + "/#organization";
const SITE_ID = SITE + "/#website";
const orgLd = {
  "@context": "https://schema.org", "@type": "Organization", "@id": ORG_ID,
  name: "Calming Audio", legalName: "Calming Audio LLC", url: SITE + "/", description: config.description,
  ...(data.channel?.avatar && { logo: { "@type": "ImageObject", url: data.channel.avatar }, image: data.channel.avatar }),
  sameAs: [YT_CHANNEL, `https://www.youtube.com/channel/${config.channelId}`],
  contactPoint: { "@type": "ContactPoint", contactType: "sponsorships and partnerships", url: abs("/contact/") },
};
const publisherRef = { "@id": ORG_ID };
const webPage = (type, name, description, p, extra = {}) => ({
  "@context": "https://schema.org", "@type": type, "@id": abs(p) + "#webpage", name, description, url: abs(p),
  inLanguage: "en-US", isPartOf: { "@id": SITE_ID }, ...extra,
});
const breadcrumbLd = (items) => ({
  "@context": "https://schema.org", "@type": "BreadcrumbList",
  itemListElement: items.map(([name, p], i) => ({ "@type": "ListItem", position: i + 1, name, item: abs(p) })),
});
const itemListLd = (list) => ({
  "@type": "ItemList", numberOfItems: list.length,
  itemListElement: list.slice(0, 100).map((v, i) => ({ "@type": "ListItem", position: i + 1, url: abs(v.url), name: v.title })),
});

// ---------- pages ----------
const pages = [];
const page = (pathname, html) => pages.push([pathname, html]);

// Home
{
  const featured = videos.find((v) => v.id === config.featuredVideoId) || longform[0];
  const latest = longform.filter((v) => v !== featured).slice(0, 8);
  const popular = [...longform].sort((a, b) => b.viewCount - a.viewCount).slice(0, 8);
  const words = ["Sound", "for", "<em>slower</em>", "nights."];
  const body = `
<section class="hero">
  <div class="wrap hero-inner">
    <div class="hero-copy">
      <p class="eyebrow" data-reveal>Since ${stats.since} · ${stats.videos} videos · ${fmtNum(stats.hours)}+ hours of calm</p>
      <h1 class="hero-title" aria-label="Sound for slower nights.">${words.map((w, i) => `<span class="w" style="--i:${i}" aria-hidden="true">${w}</span>`).join(" ")}</h1>
      <p class="lede" data-reveal style="--i:3">Rain on tin roofs, distant thunder, crackling fires, deep brown noise and gentle music. Long, steady soundscapes made for sleep, study and quiet minds.</p>
      <div class="hero-cta" data-reveal style="--i:4">
        <a class="btn btn-primary" href="#latest">${icons.play}<span>Start listening</span></a>
        <a class="btn btn-ghost" href="/categories/"><span>Find your sound</span></a>
      </div>
    </div>
    <div class="breath" data-breath aria-hidden="true">
      <span class="ring r1"></span><span class="ring r2"></span><span class="ring r3"></span>
      <span class="orb"></span>
      <span class="breath-text"><b data-breath-in>Breathe in</b><b data-breath-out>Breathe out</b></span>
    </div>
  </div>
  <a class="scroll-cue" href="#latest" aria-label="Scroll to latest video"><span></span></a>
</section>

<section class="section" id="latest">
  <div class="wrap">
    <div class="section-head" data-reveal><p class="eyebrow">Newest soundscape</p><h2>Latest upload</h2></div>
    <article class="feature" data-reveal>
      <div class="feature-media lite-yt" data-yt="${featured.id}" data-title="${esc(featured.title)}">
        <img src="${localThumb(featured.id, "maxresdefault")}" alt="${esc(featured.title)}" width="1280" height="720" fetchpriority="high">
        <button class="lite-play" type="button" aria-label="Play ${esc(featured.title)}">${icons.play}</button>
      </div>
      <div class="feature-copy">
        ${featured.cats[0] ? `<a class="card-cat" href="/category/${featured.cats[0].slug}/">${esc(featured.cats[0].name)}</a>` : ""}
        <h3><a href="${ytWatch(featured.id)}" target="_blank" rel="noopener">${esc(featured.title)}</a></h3>
        <p class="muted">${esc(ownSummary(featured, 220) || genericDesc(featured))}</p>
        <div class="feature-meta muted"><time datetime="${isoDate(featured.publishedAt)}">${fmtDate(featured.publishedAt)}</time><span>${fmtDuration(featured.durationSeconds)}</span></div>
        <div class="row"><a class="btn btn-primary" href="${featured.url}"><span>Open video page</span>${icons.arrow}</a><a class="btn btn-ghost" href="${ytWatch(featured.id)}" target="_blank" rel="noopener">${icons.yt}<span>Watch on YouTube</span></a></div>
      </div>
    </article>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="section-head" data-reveal><p class="eyebrow">${stats.categories} moods</p><h2>Find your sound</h2><a class="link-arrow" href="/categories/">All categories ${icons.arrow}</a></div>
    <div class="cat-grid">${activeCats.filter((c) => !c.shorts).slice(0, 6).map(catTile).join("")}</div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="section-head" data-reveal><p class="eyebrow">Fresh from the channel</p><h2>Recently added</h2><a class="link-arrow" href="/videos/">All ${stats.videos} videos ${icons.arrow}</a></div>
    ${grid(latest)}
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="section-head" data-reveal><p class="eyebrow">Listener favorites</p><h2>Most played</h2></div>
    ${grid(popular)}
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="app-promo" data-reveal data-glow>
      <div>
        <p class="eyebrow">${APP_URL ? "New on iPhone" : "Coming soon to iPhone"}</p>
        <h2>Meet <em>${esc(APP)}</em>, our sleep app.</h2>
        <p class="muted">Fall asleep in a different room every night: a cabin in the woods, a medieval castle, a palace courtyard, a Nordic longhouse. Mix in rain, fans or soft noise, set a timer that fades out, and wake to a gentle alarm.</p>
        <div class="row">${appCta()}<a class="btn btn-ghost" href="${APP_PATH}"><span>Take a look inside</span>${icons.arrow}</a></div>
      </div>
      <div class="app-shot-wrap">${appShot("cabin")}</div>
    </div>
    <div class="app-promo app-promo-alt" data-reveal data-glow>
      <div>
        <p class="eyebrow">Free${MH_URL ? " on iPhone" : " · coming soon to iPhone"}</p>
        <h2>Or keep it simple with <em>${MH}</em>.</h2>
        <p class="muted">Our free sleep-sounds app. Drag rain, thunder and ocean waves up or down to mix them, save your favorite mixes, and let a sleep timer fade them out. No ads, no account, and it never collects your data.</p>
        <div class="row">${mhCta()}<a class="btn btn-ghost" href="${MH_PATH}"><span>See ${MH}</span>${icons.arrow}</a></div>
      </div>
      <div class="app-shot-wrap">${mhShot("mixer")}</div>
    </div>
    <div class="app-promo" data-reveal data-glow>
      <div>
        <p class="eyebrow">Free${SC_URL ? " on iPhone" : " · coming soon to iPhone"}</p>
        <h2>Nervous about flying? Try <em>${SC}</em>.</h2>
        <p class="muted">Panic help that talks you through it, a 7-day course for calmer flying, a turbulence outlook for your route, and calm sounds that work in flight mode.</p>
        <div class="row">${scCta()}<a class="btn btn-ghost" href="${SC_PATH}"><span>See ${SC}</span>${icons.arrow}</a></div>
      </div>
      <div class="app-shot-wrap">${scShot("sos")}</div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="partner" data-reveal data-glow>
      <div>
        <p class="eyebrow">Sponsorships &amp; partnerships</p>
        <h2>Reach people in their calmest moments.</h2>
        <p class="muted">Our listeners press play to sleep, study and slow down, and they stay for hours. We partner with brands that fit that space: sleep, wellness, focus, home and comfort.</p>
        <a class="btn btn-primary" href="/contact/">${icons.arrow}<span>Start a conversation</span></a>
      </div>
      <dl class="stats">
        <div><dt>Videos</dt><dd data-count-to="${stats.videos}">${stats.videos}</dd></div>
        <div><dt>Hours of audio</dt><dd data-count-to="${stats.hours}" data-suffix="+">${fmtNum(stats.hours)}+</dd></div>
        <div><dt>Creating since</dt><dd>${stats.since}</dd></div>
      </dl>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="download-band" data-reveal data-glow>
      <p class="eyebrow">Free${MH_URL ? " on iPhone" : " · coming soon to iPhone"}</p>
      <h2>Take Calming Audio to bed with <em>${MH}</em>.</h2>
      <p class="muted">Mix rain, thunder and ocean waves, set a sleep timer, and drift off. Free, with no ads and no account.</p>
      <div class="row center">${mhCta()}<a class="btn btn-ghost" href="${MH_PATH}"><span>See ${MH}</span>${icons.arrow}</a></div>
    </div>
  </div>
</section>`;
  page("/", layout({
    title: config.siteName, description: config.description, pathname: "/", body, bodyClass: "home",
    ld: [
      orgLd,
      { "@context": "https://schema.org", "@type": "WebSite", "@id": SITE_ID, name: config.siteName, alternateName: "Calming Audio sleep sounds", url: SITE + "/", description: config.description, inLanguage: "en-US", publisher: publisherRef },
      webPage("CollectionPage", `${config.siteName}: ${config.tagline}`, config.description, "/", { about: publisherRef, mainEntity: itemListLd(longform.slice(0, 20)) }),
    ],
  }));
}

// All videos
{
const description = `Browse all ${stats.videos} Calming Audio videos: rain, ocean, fireplace, white noise, nature sounds and relaxing music for sleep and focus.`;
page("/videos/", layout({
  title: "All videos", active: "videos", pathname: "/videos/", description,
  ld: [webPage("CollectionPage", `All videos | ${config.siteName}`, description, "/videos/", { mainEntity: itemListLd(videos) }), breadcrumbLd([["Home", "/"], ["All videos", "/videos/"]])],
  body: `<section class="page-head"><div class="wrap"><nav class="crumbs" aria-label="Breadcrumb" data-reveal><a href="/">Home</a><span>/</span><span aria-current="page">All videos</span></nav><p class="eyebrow" data-reveal>The full library</p><h1 data-reveal>All videos</h1><p class="lede" data-reveal>Every Calming Audio upload, ${fmtNum(stats.hours)}+ hours in all. Filter by mood, search by sound, or sort by what listeners play most.</p></div></section>
<section class="section section-tight"><div class="wrap" data-library>${toolbar()}${grid(videos)}</div></section>`,
}));
}

// Categories hub
{
const description = `Explore ${stats.categories} Calming Audio categories: rain and storms, ocean, fireplace, white and brown noise, baby sleep, nature, study music and more.`;
page("/categories/", layout({
  title: "Categories", active: "categories", pathname: "/categories/", description,
  ld: [
    webPage("CollectionPage", `Categories | ${config.siteName}`, description, "/categories/", {
      mainEntity: { "@type": "ItemList", numberOfItems: activeCats.length, itemListElement: activeCats.map((c, i) => ({ "@type": "ListItem", position: i + 1, url: abs(`/category/${c.slug}/`), name: c.name })) },
    }),
    breadcrumbLd([["Home", "/"], ["Categories", "/categories/"]]),
  ],
  body: `<section class="page-head"><div class="wrap"><nav class="crumbs" aria-label="Breadcrumb" data-reveal><a href="/">Home</a><span>/</span><span aria-current="page">Categories</span></nav><p class="eyebrow" data-reveal>${stats.categories} moods</p><h1 data-reveal>Find your sound</h1><p class="lede" data-reveal>Some people sleep best with rain, others need a fan. Pick a mood and press play.</p></div></section>
<section class="section section-tight"><div class="wrap"><div class="cat-grid">${activeCats.map(catTile).join("")}</div></div></section>`,
}));
}

// Category pages
for (const c of activeCats) {
  const p = `/category/${c.slug}/`;
  const description = excerpt(`${c.description} ${c.videos.length} videos from Calming Audio.`, 160);
  page(p, layout({
    title: `${c.name}`, active: "categories", pathname: p, description,
    ogImage: c.videos[0] ? thumb(c.videos[0].id) : undefined, ogImageAlt: c.videos[0]?.title,
    ld: [
      webPage("CollectionPage", `${c.name} | ${config.siteName}`, c.description, p, { mainEntity: itemListLd(c.videos) }),
      breadcrumbLd([["Home", "/"], ["Categories", "/categories/"], [c.name, p]]),
    ],
    body: `<section class="page-head"><div class="wrap">
  <nav class="crumbs" aria-label="Breadcrumb" data-reveal><a href="/">Home</a><span>/</span><a href="/categories/">Categories</a><span>/</span><span aria-current="page">${esc(c.name)}</span></nav>
  <p class="eyebrow" data-reveal><span class="big-icon">${c.icon || ""}</span> ${c.videos.length} videos</p>
  <h1 data-reveal>${esc(c.name)}</h1><p class="lede" data-reveal>${esc(c.description)}</p></div></section>
<section class="section section-tight"><div class="wrap" data-library data-scope="${c.slug}">${toolbar(c.slug)}${grid(c.videos, { showCat: false })}</div></section>`,
  }));
}

// Watch pages
for (const v of videos) {
  const main = v.cats[0];
  const related = (main ? main.videos : longform).filter((x) => x.id !== v.id).slice(0, 8);
  const own = ownSummary(v, 158);
  const desc = own.length >= 70 ? own : excerpt(genericDesc(v), 158);
  const crumbs = [["Home", "/"]];
  if (main) crumbs.push([main.name, `/category/${main.slug}/`]);
  crumbs.push([v.title, v.url]);
  const videoLd = {
    "@context": "https://schema.org", "@type": "VideoObject", "@id": abs(v.url) + "#video",
    name: v.title, description: (v.description || genericDesc(v)).slice(0, 2000),
    thumbnailUrl: [thumb(v.id, "maxresdefault"), thumb(v.id, "hqdefault")],
    uploadDate: isoDate(v.publishedAt || data.fetchedAt), embedUrl: ytEmbed(v.id), url: abs(v.url),
    ...(v.durationSeconds && { duration: isoDuration(v.durationSeconds) }),
    ...(v.viewCount && { interactionStatistic: { "@type": "InteractionCounter", interactionType: { "@type": "WatchAction" }, userInteractionCount: v.viewCount } }),
    inLanguage: "en", isFamilyFriendly: true,
    ...(v.cats.length && { genre: v.cats.map((c) => c.name) }),
    author: publisherRef, publisher: publisherRef,
    potentialAction: { "@type": "WatchAction", target: ytWatch(v.id) },
    sameAs: ytWatch(v.id),
    ...(v.keywords?.length && { keywords: v.keywords.slice(0, 20).join(", ") }),
  };
  const descBlock = v.description ? `<div class="desc" data-desc><div class="desc-body">${linkify(v.description)}</div><button class="desc-toggle" type="button" data-desc-toggle>Show more</button></div>` : "";

  page(v.url, layout({
    title: v.title, pathname: v.url, description: desc, ogImage: thumb(v.id, "hqdefault"), ogType: "video.other",
    head: `<meta property="og:video" content="${ytEmbed(v.id)}"><meta property="og:video:secure_url" content="${ytEmbed(v.id)}"><meta property="og:video:type" content="text/html"><meta property="og:video:width" content="1280"><meta property="og:video:height" content="720">${v.publishedAt ? `<meta property="video:release_date" content="${isoDate(v.publishedAt)}">` : ""}${v.durationSeconds ? `<meta property="video:duration" content="${v.durationSeconds}">` : ""}`,
    ld: [videoLd, webPage("WebPage", v.title, desc, v.url, { primaryImageOfPage: thumb(v.id, "hqdefault"), mainEntity: { "@id": abs(v.url) + "#video" }, ...(v.publishedAt && { datePublished: isoDate(v.publishedAt) }) }), breadcrumbLd(crumbs)],
    bodyClass: "watch",
    body: `<section class="watch-hero">
  <div class="ambient" aria-hidden="true" style="background-image:url('${localThumb(v.id, "mqdefault")}')"></div>
  <div class="wrap">
    <nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a><span>/</span>${main ? `<a href="/category/${main.slug}/">${esc(main.name)}</a><span>/</span>` : ""}<span aria-current="page">${esc(v.title)}</span></nav>
    <div class="player lite-yt${v.isShort ? " player-short" : ""}" data-reveal data-yt="${v.id}" data-title="${esc(v.title)}">
      <img src="${localThumb(v.id, "sddefault")}" alt="${esc(v.title)}" width="640" height="480" fetchpriority="high">
      <button class="lite-play" type="button" aria-label="Play ${esc(v.title)}">${icons.play}</button>
    </div>
    <div class="watch-info">
      <div class="watch-main">
        <h1 class="watch-title" data-reveal><a href="${ytWatch(v.id)}" target="_blank" rel="noopener">${esc(v.title)}<span class="title-ext">${icons.ext}</span></a></h1>
        <div class="watch-meta muted" data-reveal>
          ${v.publishedAt ? `<time datetime="${isoDate(v.publishedAt)}">${fmtDate(v.publishedAt)}</time>` : ""}
          ${v.durationSeconds ? `<span>${fmtDuration(v.durationSeconds)}</span>` : ""}
          ${v.viewCount ? `<span>${fmtCompact(v.viewCount)} plays</span>` : ""}
        </div>
        <div class="tag-row" data-reveal>${v.cats.map((c) => `<a class="chip" href="/category/${c.slug}/">${c.icon || ""} ${esc(c.name)}</a>`).join("")}</div>
        ${descBlock}
      </div>
      <aside class="watch-side" data-reveal>
        <a class="btn btn-primary btn-block" href="${ytWatch(v.id)}" target="_blank" rel="noopener">${icons.yt}<span>Watch on YouTube</span></a>
        <a class="btn btn-ghost btn-block" href="${YT_SUB}" target="_blank" rel="noopener"><span>Subscribe to Calming Audio</span></a>
        <button class="btn btn-ghost btn-block" type="button" data-share data-url="${abs(v.url)}" data-title="${esc(v.title)}">${icons.share}<span>Share</span></button>
        <p class="tip muted">Tip: lower the volume, dim the screen and let it play all night.</p>
      </aside>
    </div>
  </div>
</section>
${related.length ? `<section class="section"><div class="wrap"><div class="section-head" data-reveal><p class="eyebrow">Keep listening</p><h2>More ${main ? esc(main.name.toLowerCase()) : "from Calming Audio"}</h2>${main ? `<a class="link-arrow" href="/category/${main.slug}/">See all ${icons.arrow}</a>` : ""}</div>${grid(related)}</div></section>` : ""}`,
  }));
}

// Contact
{
  const endpoint = process.env.CONTACT_FORM_ENDPOINT || config.contactForm?.endpoint || "";
  const body = `<section class="page-head"><div class="wrap"><p class="eyebrow" data-reveal>Sponsorships · Licensing · Custom work</p><h1 data-reveal>Let’s make something calm together.</h1></div></section>
<section class="section section-tight"><div class="wrap contact-grid">
  <div class="contact-copy" data-reveal>
    <p class="lede">Calming Audio is where people go to fall asleep, focus and decompress, often for the full length of a ${fmtDuration(36000)} video. If your brand belongs in that moment, we’d love to hear from you.</p>
    <ul class="offer">
      <li><b>Sponsored integrations</b><span>Tasteful mentions and pinned links on new and evergreen uploads.</span></li>
      <li><b>Brand soundscapes</b><span>A custom ambience built around your product, space or story.</span></li>
      <li><b>Licensing</b><span>Use Calming Audio sound in apps, spas, retail, hospitality or film.</span></li>
      <li><b>Requests &amp; feedback</b><span>Have a sound you can’t sleep without? Tell us.</span></li>
    </ul>
    <dl class="stats stats-inline">
      <div><dt>Videos</dt><dd>${stats.videos}</dd></div>
      <div><dt>Hours of audio</dt><dd>${fmtNum(stats.hours)}+</dd></div>
      <div><dt>Since</dt><dd>${stats.since}</dd></div>
    </dl>
  </div>
  <form class="contact-form" data-contact data-reveal data-glow data-endpoint="${esc(endpoint)}" method="POST" novalidate>
    <input type="hidden" name="started" value="">
    <input type="checkbox" name="botcheck" value="1" class="hp" tabindex="-1" autocomplete="off" aria-hidden="true">
    <div class="field"><input id="f-name" name="name" maxlength="100" required autocomplete="name" placeholder=" "><label for="f-name">Your name</label></div>
    <div class="field"><input id="f-email" name="email" type="email" maxlength="254" required autocomplete="email" placeholder=" "><label for="f-email">Email</label></div>
    <div class="field"><input id="f-company" name="company" maxlength="120" autocomplete="organization" placeholder=" "><label for="f-company">Company or brand (optional)</label></div>
    <div class="field field-select"><select id="f-type" name="inquiry_type" required data-type>
      <option value="sponsorship">Sponsorship</option>
      <option value="partnership">Brand partnership</option>
      <option value="licensing">Licensing</option>
      <option value="custom">Custom soundscape</option>
      <option value="press">Press</option>
      <option value="other">Something else</option>
    </select><label for="f-type">What’s this about?</label></div>
    <div class="field field-select" data-budget><select id="f-budget" name="budget">
      <option value="">Prefer not to say</option>
      <option>Under $500</option><option>$500 – $2,000</option><option>$2,000 – $5,000</option><option>$5,000+</option>
    </select><label for="f-budget">Budget (optional)</label></div>
    <div class="field"><textarea id="f-msg" name="message" rows="5" maxlength="5000" required placeholder=" "></textarea><label for="f-msg">Tell us a little about it</label></div>
    <button class="btn btn-primary btn-block" type="submit" data-submit><span>Send message</span>${icons.arrow}</button>
    <p class="form-status" data-status role="status" aria-live="polite"></p>
    <div class="form-done" data-done hidden><span class="done-ring"></span><h2>Message sent</h2><p class="muted">Thanks for reaching out. We usually reply within a few days.</p></div>
  </form>
</div></section>`;
  const description = "Sponsor, partner with or license audio from Calming Audio. Get in touch about integrations, brand soundscapes and custom requests.";
  page("/contact/", layout({
    title: "Sponsorships & contact", active: "contact", pathname: "/contact/", description, body,
    ld: [webPage("ContactPage", `Sponsorships & contact | ${config.siteName}`, description, "/contact/", { about: publisherRef }), breadcrumbLd([["Home", "/"], ["Sponsorships & contact", "/contact/"]])],
  }));
}

// App landing page
{
  const p = APP_PATH;
  const description = `${APP} is the Calming Audio sleep app for iPhone: fall asleep in a cabin, castle, palace or Arctic lodge, mix in soft noise, and fade out on a timer. ${APP_URL ? "Available now." : "Coming soon."}`;
  const features = [
    ["🗺️", "A new room every night", "Swipe through rooms from around the world, from a cabin in the woods to a palace courtyard, and tap Sleep here."],
    ["🎚️", "Mix in the sounds you love", "Set the music and the room’s own sound, then mix in white, pink or brown noise over any world."],
    ["🌘", "Fades out as you drift off", "Pick a timer and the sound fades out on its own, while the screen fades to black so it never keeps you up."],
    ["⏰", "Gentle alarms & bedtime reminders", "Wake up softly, and get a nudge when it’s time to wind down. Everything is scheduled right on your phone."],
    ["✉️", "Stamps & postcards", "Every night you spend in a room counts. Collect stamps, postcards and rewards along the way."],
    ["🔒", "Private by design", "No account needed, no ads and no tracking across apps. Sign in only if you want your progress on a new phone."],
  ];
  const rooms = ["a Japanese garden room", "an Arabian palace courtyard", "an Arctic cabin under the northern lights", "a Nordic longhouse", "a room beneath the sea"];
  page(p, layout({
    title: `${APP}: the Calming Audio sleep app`, active: "app", pathname: p, description,
    ogImage: abs("/assets/app/og-app.jpg"), ogImageWidth: 1200, ogImageHeight: 630,
    ogImageAlt: `Four ${APP} app screens: Arabian Courtyard Palace, the Nordic Longhouse sound mixer, Medieval Castle and Cabin in the Woods`,
    ld: [
      { "@context": "https://schema.org", "@type": "MobileApplication", name: APP, operatingSystem: "iOS", applicationCategory: "HealthApplication",
        description, url: abs(p), publisher: publisherRef, author: publisherRef,
        screenshot: Object.keys(appShots).map((n) => abs(`/assets/app/shot-${n}.webp`)), image: abs("/assets/app/og-app.jpg"),
        ...(APP_URL ? { downloadUrl: APP_URL, installUrl: APP_URL } : {}) },
      webPage("WebPage", `${APP}: the Calming Audio sleep app`, description, p, { about: { "@type": "MobileApplication", name: APP } }),
      breadcrumbLd([["Home", "/"], [APP, p]]),
    ],
    body: `<section class="page-head app-hero"><div class="wrap">
  <div class="app-hero-copy">
    <nav class="crumbs" aria-label="Breadcrumb" data-reveal><a href="/">Home</a><span>/</span><span aria-current="page">${esc(APP)}</span></nav>
    <p class="eyebrow" data-reveal>${APP_URL ? "Now on iPhone" : "Coming soon to iPhone"}</p>
    <h1 data-reveal>${esc(APP)}</h1>
    <p class="lede" data-reveal>Where are you sleeping tonight? The sleep app from Calming Audio puts you in a different room every night, with the sounds to match. Set your timer and let the night take care of itself.</p>
    <div class="row" data-reveal>${appCta()}<a class="btn btn-ghost" href="${YT_SUB}" target="_blank" rel="noopener">${icons.yt}<span>${APP_URL ? "Sleep sounds on YouTube" : "Follow on YouTube for launch news"}</span></a></div>
  </div>
  <div class="app-shot-wrap" data-reveal>${appShot("palace", { eager: true })}</div>
</div></section>
<section class="section section-tight"><div class="wrap">
  <figure class="app-strip" data-reveal>
    <img src="/assets/app/rooms.webp" srcset="/assets/app/rooms-1000.webp 1000w, /assets/app/rooms.webp 2000w" sizes="(max-width: 1240px) 100vw, 1200px" width="2000" height="857" loading="lazy" decoding="async" alt="Five ${esc(APP)} rooms side by side: ${rooms.join(", ")}">
    <figcaption><span class="eyebrow">The rooms</span><span>Castles, palaces, cabins, the Arctic and beyond.</span></figcaption>
  </figure>
</div></section>
<section class="section section-tight"><div class="wrap">
  <div class="section-head" data-reveal><p class="eyebrow">Inside the app</p><h2>A look around</h2></div>
  <div class="app-gallery" tabindex="0" aria-label="${esc(APP)} screenshots">${Object.keys(appShots).map((n, i) => `<figure data-reveal style="--i:${i}">${appShot(n, { sizes: "(max-width: 760px) 72vw, 280px" })}</figure>`).join("")}</div>
</div></section>
<section class="section"><div class="wrap">
  <div class="section-head" data-reveal><p class="eyebrow">What’s inside</p><h2>Made for falling asleep</h2></div>
  <div class="app-features">${features.map(([icon, h, t], i) => `<div class="app-feature" data-reveal data-glow style="--i:${i}"><span class="cat-icon" aria-hidden="true">${icon}</span><h3>${h}</h3><p class="muted">${t}</p></div>`).join("")}</div>
</div></section>
<section class="section"><div class="wrap">
  <div class="partner" data-reveal data-glow>
    <div>
      <p class="eyebrow">Plans</p>
      <h2>Weekly, Monthly, Annual, Family or Lifetime.</h2>
      <p class="muted">${esc(APP)} offers Weekly, Monthly, Annual and Family subscriptions, plus a one-time Lifetime purchase, all handled securely by Apple. Cancel anytime in your App Store settings.</p>
      <div class="row">${appCta()}</div>
    </div>
    <ul class="app-help">
      <li><a href="/support/">Support &amp; FAQs ${icons.arrow}</a></li>
      <li><a href="/privacy/">Privacy Policy ${icons.arrow}</a></li>
      <li><a href="/terms/">Terms of Use ${icons.arrow}</a></li>
    </ul>
  </div>
</div></section>`,
  }));
}

// SkyCalm landing page
{
  const p = SC_PATH;
  const title = `${SC}: fear of flying help for iPhone`;
  const description = `${SC} is a free fear-of-flying app from Calming Audio: hands-free panic help, a 7-day course for calmer flying, a turbulence outlook for your route, and calm sounds that work offline.`;
  const features = [
    ["🆘", "SOS that works when you can’t think", "Open SOS and it starts by itself. A calm voice talks you through it, your phone taps gently to guide your breathing, and there’s a card to show the crew if you can’t find the words."],
    ["📅", "Fly calmer: a 7-day course", "Short daily steps based on proven techniques: how anxiety works, calm breathing, how flying really works, rethinking “what if” thoughts, and a plan for flight day."],
    ["🗺️", "Your flight, planned", "Add your flight, or let SkyCalm find it in your calendar. It checks in at the right moments, downloads your sounds for flight mode, and shows a turbulence outlook for your route."],
    ["✈️", "Calm in the air, even offline", "In-flight mode, a Live Activity on your Lock Screen, “Bumpy right now?” help and “What’s that noise?” explanations. It all works offline."],
    ["💌", "Your people", "Ask loved ones for a note to read on the plane, tell your travel companion how to help, and let someone know when you land."],
    ["🎧", "Sounds and meditations", "Cabin sounds, calming music and guided meditations for every stage of your trip."],
    ["⌚", "Apple Watch, widgets and Siri", "Breathe with gentle taps on your wrist, plus SOS widgets, Control Center buttons and “Hey Siri, SkyCalm SOS.”"],
    ["❤️", "Apple Health, if you want it", "Save breathing and course time as Mindful Minutes. Your health data never leaves your phone."],
  ];
  page(p, layout({
    title, active: "app", pathname: p, description,
    ogImage: abs("/assets/skycalm/og-skycalm.jpg"), ogImageWidth: 1200, ogImageHeight: 630,
    ogImageAlt: `Three ${SC} screens: hands-free panic help, a flight plan with a turbulence outlook, and in-flight mode`,
    ld: [
      { "@context": "https://schema.org", "@type": "MobileApplication", name: SC, alternateName: "SkyCalm: Fear of Flying", operatingSystem: "iOS", applicationCategory: "HealthApplication",
        description, url: abs(p), sameAs: [`${SC_SITE}/`], publisher: publisherRef, author: publisherRef,
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
        screenshot: Object.keys(scShots).map((n) => abs(`/assets/skycalm/shot-${n}.webp`)), image: abs("/assets/skycalm/og-skycalm.jpg"),
        ...(SC_URL ? { downloadUrl: SC_URL, installUrl: SC_URL } : {}) },
      webPage("WebPage", title, description, p, { about: { "@type": "MobileApplication", name: SC } }),
      breadcrumbLd([["Home", "/"], [SC, p]]),
    ],
    body: `<section class="page-head app-hero"><div class="wrap">
  <div class="app-hero-copy">
    <nav class="crumbs" aria-label="Breadcrumb" data-reveal><a href="/">Home</a><span>/</span><span aria-current="page">${SC}</span></nav>
    <p class="eyebrow" data-reveal>Fear of flying · Free${SC_URL ? " on iPhone" : " · coming soon to iPhone"}</p>
    <h1 data-reveal>${SC}</h1>
    <p class="lede" data-reveal>Feel calmer about flying, from the day you book to the moment you land. Hands-free panic help, a 7-day course, a turbulence outlook for your route, and calm that works in flight mode.</p>
    <div class="row" data-reveal>${scCta()}<a class="btn btn-ghost" href="${SC_SITE}/guides/" target="_blank" rel="noopener"><span>Read the flying guides</span>${icons.arrow}</a></div>
  </div>
  <div class="app-shot-wrap" data-reveal>${scShot("sos", { eager: true })}</div>
</div></section>
<section class="section section-tight"><div class="wrap">
  <div class="section-head" data-reveal><p class="eyebrow">Inside the app</p><h2>A look around</h2></div>
  <div class="app-gallery" tabindex="0" aria-label="${SC} screenshots">${Object.keys(scShots).map((n, i) => `<figure data-reveal style="--i:${i}">${scShot(n, { sizes: "(max-width: 760px) 72vw, 280px" })}</figure>`).join("")}</div>
</div></section>
<section class="section"><div class="wrap">
  <div class="section-head" data-reveal><p class="eyebrow">What’s inside</p><h2>With you for the whole trip</h2></div>
  <div class="app-features">${features.map(([icon, h, t], i) => `<div class="app-feature" data-reveal data-glow style="--i:${i}"><span class="cat-icon" aria-hidden="true">${icon}</span><h3>${h}</h3><p class="muted">${t}</p></div>`).join("")}</div>
</div></section>
<section class="section"><div class="wrap">
  <div class="partner" data-reveal data-glow>
    <div>
      <p class="eyebrow">Price</p>
      <h2>Free to download.</h2>
      <p class="muted">SOS, flight planning and in-flight help are free. SkyCalm Premium, a weekly, monthly or yearly subscription, unlocks the full Fly calmer course, 16 guided meditations, calm puzzle games and more breathing patterns.</p>
      <p class="muted">${SC} is a wellness app. It isn’t medical advice and doesn’t replace care from a qualified professional.</p>
      <div class="row">${scCta()}</div>
    </div>
    <ul class="app-help">
      <li><a href="${SC_SITE}/support" target="_blank" rel="noopener">Support &amp; FAQs ${icons.arrow}</a></li>
      <li><a href="${SC_SITE}/privacy" target="_blank" rel="noopener">Privacy Policy ${icons.arrow}</a></li>
      <li><a href="${SC_SITE}/terms" target="_blank" rel="noopener">Terms of Use ${icons.arrow}</a></li>
    </ul>
  </div>
</div></section>`,
  }));
}

// Moonhum landing page
{
  const p = MH_PATH;
  const title = `${MH}: free sleep sounds for iPhone`;
  const description = `${MH} is a free sleep-sounds app from Calming Audio: mix rain, thunder and ocean waves, save mixes, and fade out on a sleep timer. No ads, no account, no data collected.`;
  const features = [
    ["🎚️", "Mix by dragging", "Drag any sound card up or down to set its volume, and hold one to pin it to the front. Every sound is built into the app, so it works offline."],
    ["💜", "Save your mixes", "Found the perfect blend of rain and thunder? Tap Save mix, and it’s one tap away every night after."],
    ["🌘", "A timer that fades out", "Pick 15 minutes to an hour and a half, or set your own, then choose how slowly it fades: from 30 seconds to 10 minutes."],
    ["⏰", "A gentle wake-up alarm", "Set a wake-up time and tone. On iOS 26 and later, the alarm is scheduled by iOS right on your phone."],
    ["📱", "Widgets, Control Center and Siri", "Start sleeping from your Lock Screen, Control Center, or by saying “Start sleeping with Moonhum”."],
    ["🔒", "Free, and nothing collected", "No ads, no in-app purchases, no account and no analytics. The app never sends anything off your phone."],
  ];
  page(p, layout({
    title, active: "app", pathname: p, description,
    ogImage: abs("/assets/moonhum/og-moonhum.jpg"), ogImageWidth: 1200, ogImageHeight: 630,
    ogImageAlt: `Two ${MH} screens: the sound mixer with rain and thunder, and the sleep timer`,
    ld: [
      { "@context": "https://schema.org", "@type": "MobileApplication", name: MH, operatingSystem: "iOS", applicationCategory: "HealthApplication",
        description, url: abs(p), publisher: publisherRef, author: publisherRef,
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
        screenshot: Object.keys(mhShots).map((n) => abs(`/assets/moonhum/shot-${n}.webp`)), image: abs("/assets/moonhum/og-moonhum.jpg"),
        ...(MH_URL ? { downloadUrl: MH_URL, installUrl: MH_URL } : {}) },
      webPage("WebPage", title, description, p, { about: { "@type": "MobileApplication", name: MH } }),
      breadcrumbLd([["Home", "/"], [MH, p]]),
    ],
    body: `<section class="page-head app-hero"><div class="wrap">
  <div class="app-hero-copy">
    <nav class="crumbs" aria-label="Breadcrumb" data-reveal><a href="/">Home</a><span>/</span><span aria-current="page">${MH}</span></nav>
    <p class="eyebrow" data-reveal>Free${MH_URL ? " on iPhone" : " · coming soon to iPhone"}</p>
    <h1 data-reveal>${MH}</h1>
    <p class="lede" data-reveal>Drift off to rain on a tin roof, a distant thunderstorm or ocean waves. Mix the sounds you love, set a timer that fades them out, and sleep. Free, with no ads and no account.</p>
    <div class="row" data-reveal>${mhCta()}<a class="btn btn-ghost" href="${YT_SUB}" target="_blank" rel="noopener">${icons.yt}<span>${MH_URL ? "Sleep sounds on YouTube" : "Follow on YouTube for launch news"}</span></a></div>
  </div>
  <div class="app-shot-wrap" data-reveal>${mhShot("mixer", { eager: true })}</div>
</div></section>
<section class="section section-tight"><div class="wrap">
  <div class="section-head" data-reveal><p class="eyebrow">Inside the app</p><h2>A look around</h2></div>
  <div class="app-gallery" tabindex="0" aria-label="${MH} screenshots">${Object.keys(mhShots).map((n, i) => `<figure data-reveal style="--i:${i}">${mhShot(n, { sizes: "(max-width: 760px) 72vw, 280px" })}</figure>`).join("")}</div>
</div></section>
<section class="section"><div class="wrap">
  <div class="section-head" data-reveal><p class="eyebrow">What’s inside</p><h2>Simple sounds for sleep</h2></div>
  <div class="app-features">${features.map(([icon, h, t], i) => `<div class="app-feature" data-reveal data-glow style="--i:${i}"><span class="cat-icon" aria-hidden="true">${icon}</span><h3>${h}</h3><p class="muted">${t}</p></div>`).join("")}</div>
</div></section>
<section class="section"><div class="wrap">
  <div class="partner" data-reveal data-glow>
    <div>
      <p class="eyebrow">Price</p>
      <h2>Free. Really.</h2>
      <p class="muted">${MH} costs nothing, with no ads, no subscriptions and no in-app purchases. Want more? <a href="${APP_PATH}">${esc(APP)}</a>, our other sleep app, puts you in a different room every night.</p>
      <div class="row">${mhCta()}</div>
    </div>
    <ul class="app-help">
      <li><a href="/moonhum/support/">Support &amp; FAQs ${icons.arrow}</a></li>
      <li><a href="/moonhum/privacy/">Privacy Policy ${icons.arrow}</a></li>
    </ul>
  </div>
</div></section>`,
  }));
}

// App privacy, terms and support pages. The iOS app links to these exact addresses, so keep the paths.
{
  const SUPPORT_EMAIL = "calmingaudio@gmail.com";
  const mail = `<a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>`;
  const appLinks = `<p class="legal-links"><a href="/privacy/">Privacy Policy</a> · <a href="/terms/">Terms of Use</a> · <a href="/support/">Support</a></p>`;
  // effective: ISO date shown as "Effective" at the top; update it whenever the policy changes.
  const fmtLongDate = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  // app/links: which app the page belongs to and the related-page links at the bottom (Sleep Globes by default).
  const legal = (slug, title, description, effective, content, { app = APP, links = appLinks, category = "HealthApplication" } = {}) => {
    const p = `/${slug}/`;
    page(p, layout({
      title, pathname: p, description,
      ld: [webPage("WebPage", title, description, p, { about: { "@type": "MobileApplication", name: app, operatingSystem: "iOS", applicationCategory: category, publisher: publisherRef }, ...(effective && { datePublished: effective, dateModified: effective }) }), breadcrumbLd([["Home", "/"], [title, p]])],
      body: `<section class="page-head"><div class="wrap">
  <nav class="crumbs" aria-label="Breadcrumb" data-reveal><a href="/">Home</a><span>/</span><span aria-current="page">${esc(title)}</span></nav>
  <p class="eyebrow" data-reveal>${esc(app)} app</p>
  <h1 data-reveal>${esc(title)}</h1>
  ${effective ? `<p class="muted" data-reveal>Effective: <time datetime="${effective}">${fmtLongDate(effective)}</time></p>` : ""}
</div></section>
<section class="section section-tight"><div class="wrap"><article class="prose" data-reveal>
${content}
${links}
</article></div></section>`,
    }));
  };

  legal("privacy", `${APP} Privacy Policy`, `How the ${APP} app by Calming Audio handles your information: no ads, no tracking, optional accounts, and purchases handled by Apple.`, "2026-11-10", `
<p>${APP} is an app by Calming Audio LLC (“we”, “us”). This policy explains what information the app uses, why, and the choices you have.</p>

<h2>The short version</h2>
<ul>
  <li>You can use ${APP} without an account. If you do, everything stays on your phone.</li>
  <li>If you create an account, we keep your email address and your sleep progress so you can get it back on a new phone.</li>
  <li>Purchases are handled by Apple. We never see your card or payment details.</li>
  <li>We don’t show ads, we don’t sell your information, and we don’t track you across other apps or websites.</li>
</ul>

<h2>Information that stays on your phone</h2>
<p>Your worlds, settings, alarms, sleep timer, the nights you’ve spent in each world, your stamps and postcards are saved on your device. We can’t see them unless you create an account.</p>

<h2>If you create an account</h2>
<p>Accounts are optional. If you sign in with your email address or with Apple, we store:</p>
<ul>
  <li><strong>Your email address</strong> (or the private relay address Apple gives us if you choose “Hide My Email”), so you can sign in.</li>
  <li><strong>Your progress</strong>: which nights you completed, which world you slept in, how long each session lasted, and the stamps, postcards and rewards you’ve earned. This lets you keep your progress on a new phone.</li>
</ul>
<p>This information is stored by our account provider, Supabase, on our behalf.</p>

<h2>Purchases</h2>
<p>Subscriptions and purchases are processed by Apple. We never receive your payment details. To know what you’ve bought and unlock it on your devices, we use RevenueCat, which receives your purchase history and an app user ID. If you’re signed in, that ID is your ${APP} account ID, so your purchases follow your account.</p>

<h2>Notifications and alarms</h2>
<p>If you turn on alarms or bedtime reminders, they are scheduled on your phone. We don’t receive them.</p>

<h2>Apple Health</h2>
<p>Apple Health is optional and off until you turn it on in <strong>Settings → Apple Health</strong>. If you do:</p>
<ul>
  <li>${APP} saves your breathing before sleep to Apple Health as Mindful Minutes.</li>
  <li>${APP} reads your sleep from Apple Health (recorded by an Apple Watch or your iPhone) to show how long you slept on the morning card.</li>
</ul>
<p>Your Health data stays on your phone. We never send it to our servers, our account provider, RevenueCat or anyone else, and we never use it for advertising or marketing. You can change what ${APP} can see or save at any time in the Health app under <strong>Sharing → Apps → ${APP}</strong>.</p>

<h2>Microphone</h2>
<p>${APP} never records audio. iOS may show a microphone notice because an audio library inside the app contains microphone code. The app never turns the microphone on.</p>

<h2>Services we use</h2>
<div class="table-wrap"><table>
  <thead><tr><th scope="col">Service</th><th scope="col">What it does for us</th><th scope="col">What it receives</th></tr></thead>
  <tbody>
    <tr><td>Apple (App Store)</td><td>Payments and subscriptions</td><td>Your purchases, under Apple’s privacy policy</td></tr>
    <tr><td>Supabase</td><td>Accounts and saved progress</td><td>Email address and progress, only if you create an account</td></tr>
    <tr><td>RevenueCat</td><td>Knowing what you’ve bought</td><td>Purchase history and an app user ID</td></tr>
  </tbody>
</table></div>
<p>We don’t sell or share your information with anyone else, and we don’t use it for advertising.</p>

<h2>Keeping and deleting your information</h2>
<p>We keep your account information until you delete your account. You can delete it at any time in the app under <strong>Settings → Account → Delete account</strong>. This permanently removes your email address and saved progress from our account system. If you signed in with Apple, it also removes ${APP}’ access to your Apple ID.</p>
<p>To ask us to delete purchase records held by RevenueCat, or for any other privacy request, contact us at the address below.</p>

<h2>Children</h2>
<p>${APP} is not directed to children under 13, and we don’t knowingly collect personal information from them.</p>

<h2>Changes</h2>
<p>If we change this policy, we’ll update the date at the top and, for significant changes, tell you in the app.</p>

<h2>Contact</h2>
<p>Calming Audio LLC<br>${mail}</p>`);

  legal("terms", `${APP} Terms of Use`, `Terms of use for the ${APP} app by Calming Audio, including how subscriptions, renewals, cancellations and refunds work.`, "2026-11-09", `
<p>${APP} is provided by Calming Audio LLC. Your use of the app is governed by Apple’s Licensed Application End User License Agreement (the “Standard EULA”):</p>
<p><a href="https://www.apple.com/legal/internet-services/itunes/dev/stdeula/" target="_blank" rel="noopener">https://www.apple.com/legal/internet-services/itunes/dev/stdeula/</a></p>

<h2>Subscriptions</h2>
<ul>
  <li>${APP} offers Weekly, Monthly, Annual and Family subscriptions, and one-time Lifetime purchases.</li>
  <li>Payment is charged to your Apple Account when you confirm the purchase.</li>
  <li>Subscriptions renew automatically unless you cancel at least 24 hours before the end of the current period. Your account is charged for renewal within 24 hours before the period ends.</li>
  <li>If a free trial is offered, any unused part of it ends when you buy a subscription.</li>
  <li>You can manage and cancel subscriptions in your App Store account settings.</li>
  <li>Refunds are handled by Apple under its policies.</li>
</ul>

<h2>Wellbeing</h2>
<p>${APP} offers sounds and scenes to help you relax. It is not a medical device and doesn’t diagnose or treat any condition. If you have ongoing trouble sleeping, talk to a doctor.</p>

<h2>Contact</h2>
<p>${mail}</p>`);

  legal("support", `${APP} Support`, `Get help with the ${APP} app: restore purchases, cancel a subscription, delete your account, fix alarms, or email Calming Audio support.`, "", `
<p class="lede">Need help with ${APP}? Email us at ${mail} and we’ll get back to you.</p>

<h2>Common questions</h2>
<ul>
  <li><strong>Restore purchases:</strong> open the app, go to Settings → Purchases → Restore purchases.</li>
  <li><strong>Cancel a subscription:</strong> go to Settings → Purchases → Manage subscription, or to your Apple Account’s Subscriptions in the iPhone Settings app.</li>
  <li><strong>Delete your account:</strong> open the app, go to Settings → Account → Delete account.</li>
  <li><strong>The alarm didn’t sound:</strong> check that ${APP} is allowed to use Alarms in iPhone Settings, and that your phone’s volume is up.</li>
</ul>`);

  // Moonhum: a separate free app with no accounts, purchases or network use. App Store Connect links to these
  // exact addresses, and its App Privacy answer is "Data Not Collected", so keep this policy in step with the app.
  // No terms page: Moonhum is free, so Apple's standard EULA applies.
  const MH = "Moonhum";
  const mhLinks = `<p class="legal-links"><a href="/moonhum/privacy/">Privacy Policy</a> · <a href="/moonhum/support/">Support</a></p>`;
  legal("moonhum/privacy", `${MH} Privacy Policy`, `${MH} by Calming Audio collects no information: no account, no ads, no analytics, no tracking, and nothing leaves your phone.`, "2026-11-12", `
<p>${MH} is an app by Calming Audio LLC (“we”, “us”). This policy explains what information the app uses. The short answer: none.</p>

<h2>The short version</h2>
<ul>
  <li>${MH} collects no information about you. There’s no account, no sign-up, no ads, no analytics and no tracking.</li>
  <li>Every sound is stored in the app on your phone. Nothing is streamed, and the app doesn’t send anything to us or anyone else.</li>
  <li>We don’t sell or share any information, because we don’t have any.</li>
</ul>

<h2>Information that stays on your phone</h2>
<p>So the app can remember how you like it, these are saved on your device only:</p>
<ul>
  <li>your sound levels, pinned sounds and saved mixes</li>
  <li>your sleep timer, playback and alarm settings</li>
  <li>a count of how many times you’ve listened, used only to decide when to ask for a rating</li>
</ul>
<p>We can’t see any of this. It’s removed when you delete the app. If you back up your iPhone, it may be included in your iCloud or computer backup, which Apple manages.</p>

<h2>Alarms</h2>
<p>If you turn on the wake-up alarm, iOS asks for permission to set alarms. The alarm is scheduled and run by iOS on your phone.</p>

<h2>Siri, Shortcuts, widgets and Control Center</h2>
<p>These work on your device. When you use one, the app only learns which mix to play.</p>

<h2>Ratings</h2>
<p>The app may ask you to rate it. Apple shows the rating window and handles your rating and review under Apple’s privacy policy.</p>

<h2>Children</h2>
<p>${MH} is suitable for all ages. It collects no personal information from anyone, including children.</p>

<h2>Changes</h2>
<p>If we change this policy, we’ll update the date at the top. If the app ever starts collecting information, we’ll say so here before it does.</p>

<h2>Contact</h2>
<p>Calming Audio LLC<br>${mail}</p>`, { app: MH, links: mhLinks });

  legal("moonhum/support", `${MH} Support`, `Get help with ${MH}: no sound, playing with podcasts, alarms, saving mixes, and starting sleep from the Lock Screen, Control Center or Siri.`, "", `
<p class="lede">Need help with ${MH}? Email us at ${mail} and we’ll get back to you.</p>

<h2>Common questions</h2>
<ul>
  <li><strong>No sound:</strong> check the volume buttons, and that the sound card you want shows a percentage (tap it to turn it on). ${MH} plays even with the Silent switch on.</li>
  <li><strong>The sound stops when I play a podcast:</strong> open ${MH} → Settings → turn on <strong>Play with other audio</strong>.</li>
  <li><strong>The alarm didn’t sound:</strong> the wake-up alarm needs iOS 26 or later. Check that ${MH} is allowed to use Alarms in the iPhone Settings app, and that the alarm is switched on in ${MH} → Settings.</li>
  <li><strong>Save a mix:</strong> turn on the sounds you like, then tap <strong>Save mix</strong> in the Mixes row. Press and hold a saved mix to rename or delete it.</li>
  <li><strong>Start sleeping from the Lock Screen:</strong> add the ${MH} widget to your Lock Screen or Home Screen, add the “Start sleeping” control to Control Center, or say “Start sleeping with ${MH}” to Siri.</li>
  <li><strong>Does it cost anything?</strong> No. ${MH} is free, with no ads and no in-app purchases.</li>
</ul>`, { app: MH, links: mhLinks });

  // Beam: Calming Audio's smart TV remote (paid Pro features). App Store Connect links to /beam/privacy/ and
  // /beam/support/. Its App Privacy answer is "Purchases → Purchase History" (RevenueCat), not linked to the
  // user and not used for tracking. Keep this policy in step with the app. No terms page: the app links
  // Apple's standard EULA.
  const BM = "Beam";
  const bmLinks = `<p class="legal-links"><a href="/beam/privacy/">Privacy Policy</a> · <a href="/beam/support/">Support</a> · <a href="https://www.apple.com/legal/internet-services/itunes/dev/stdeula/" target="_blank" rel="noopener">Terms of Use</a></p>`;
  const bmOpts = { app: BM, links: bmLinks, category: "UtilitiesApplication" };
  legal("beam/privacy", `${BM} Privacy Policy`, `${BM} by Calming Audio controls your TV over your home Wi-Fi. No account, no ads, no tracking. Your TVs, settings and home location stay on your phone.`, "2026-11-19", `
<p>${BM} is a TV remote app by Calming Audio LLC (“we”, “us”). This policy explains what information the app uses, why, and the choices you have.</p>

<h2>The short version</h2>
<ul>
  <li>There’s no account and no sign-up. We don’t show ads, we don’t use analytics, and we don’t track you across other apps or websites.</li>
  <li>${BM} talks directly to your TVs over your home Wi-Fi. Your TVs, scenes, settings and home location stay on your phone.</li>
  <li>Purchases are handled by Apple. To unlock Beam Pro we use RevenueCat, which receives your purchase history and a random app ID, not your name or email.</li>
</ul>

<h2>Information that stays on your phone</h2>
<p>So the app works the way you set it up, these are saved on your device only:</p>
<ul>
  <li>your saved TVs: their names, brands, addresses on your home network, and the pairing codes some TVs hand out</li>
  <li>your scenes, schedules, input names, theme and other settings</li>
  <li>your recent Watch it searches</li>
  <li>your home spot, if you turn on Leave home (see below)</li>
</ul>
<p>We can’t see any of this. It’s removed when you delete the app. If you back up your iPhone, it may be included in your iCloud or computer backup, which Apple manages.</p>

<h2>Your TVs and your home network</h2>
<p>${BM} finds TVs on your Wi-Fi and sends them commands (keys, volume, apps, searches, messages, and photos you choose to cast) directly. Nothing passes through our servers. iOS asks for Local Network permission the first time.</p>

<h2>Microphone and speech</h2>
<ul>
  <li><strong>Voice search:</strong> when you tap the mic, iOS turns what you say into text using Apple’s speech recognition, and ${BM} sends that text to your TV. Apple may process the audio under Apple’s privacy policy. We never receive or keep recordings.</li>
  <li><strong>Loudness guard:</strong> when you turn it on, ${BM} measures how loud the room is to turn the TV down. It only reads the sound level. Nothing is recorded or saved.</li>
</ul>

<h2>Location (Leave home)</h2>
<p>Leave home is optional and off until you turn it on. If you do, ${BM} saves your home spot on your phone and asks iOS to tell it when you leave that area, so it can turn your TVs off. This needs “Always” location access. Your location is never sent to us or anyone else. You can turn Leave home off in the app, or change ${BM}’s location access in the iPhone Settings app at any time.</p>

<h2>Photos and videos</h2>
<p>If you cast a photo or video, you pick it, and ${BM} streams it from your phone to your TV over your Wi-Fi. It isn’t uploaded anywhere.</p>

<h2>Sharing with family</h2>
<p>If you share your TVs with family, the other phone scans a QR code and copies your saved TVs and scenes straight from your phone over your Wi-Fi, only while the share screen is open. Nothing goes through a server.</p>

<h2>Notifications</h2>
<p>TV-left-on alerts and Leave home messages are created on your phone. We don’t send or receive them.</p>

<h2>Siri, widgets, Control Center, Lock Screen and Apple Watch</h2>
<p>These work on your devices and share your saved TVs and scenes between the app, its widgets and your Apple Watch.</p>

<h2>Purchases</h2>
<p>Subscriptions and purchases are processed by Apple. We never receive your payment details. To know what you’ve bought and unlock Beam Pro (including for Family Sharing members), we use RevenueCat, which receives your purchase history and a random app user ID.</p>

<h2>Services we use</h2>
<div class="table-wrap"><table>
  <thead><tr><th scope="col">Service</th><th scope="col">What it does for us</th><th scope="col">What it receives</th></tr></thead>
  <tbody>
    <tr><td>Apple (App Store)</td><td>Payments and subscriptions</td><td>Your purchases, under Apple’s privacy policy</td></tr>
    <tr><td>Apple (speech recognition)</td><td>Turning voice search into text</td><td>What you say when you use voice search, under Apple’s privacy policy</td></tr>
    <tr><td>RevenueCat</td><td>Knowing what you’ve bought</td><td>Purchase history and a random app user ID</td></tr>
  </tbody>
</table></div>
<p>We don’t sell or share your information with anyone else, and we don’t use it for advertising.</p>

<h2>Deleting your information</h2>
<p>Deleting the app removes everything it saved on your phone. To ask us to delete purchase records held by RevenueCat, or for any other privacy request, contact us at the address below.</p>

<h2>Children</h2>
<p>${BM} is not directed to children under 13, and we don’t knowingly collect personal information from them.</p>

<h2>Changes</h2>
<p>If we change this policy, we’ll update the date at the top. If the app ever starts collecting more information, we’ll say so here before it does.</p>

<h2>Contact</h2>
<p>Calming Audio LLC<br>${mail}</p>`, bmOpts);

  legal("beam/support", `${BM} Support`, `Get help with ${BM}: connecting your TV, pairing, Beam Pro purchases, Leave home, Watch it and Family Sharing.`, "", `
<p class="lede">Need help with ${BM}? Email us at ${mail} with your TV’s brand and model, and we’ll get back to you.</p>

<h2>Common questions</h2>
<ul>
  <li><strong>Beam can’t find my TV:</strong> make sure your phone and TV are on the same Wi-Fi and the TV is on, and that ${BM} is allowed to use the Local Network in iPhone Settings → Privacy &amp; Security → Local Network. Some TVs need “control by mobile apps” (or similar) turned on in their network settings.</li>
  <li><strong>The TV asks to allow a connection or shows a PIN:</strong> that’s normal the first time. Accept it on the TV or type the PIN into ${BM}.</li>
  <li><strong>Turning the TV on doesn’t work:</strong> many TVs switch off their Wi-Fi when they’re off. Look for “Quick start”, “Wake on LAN” or “Network standby” in the TV’s settings and turn it on.</li>
  <li><strong>Restore purchases:</strong> open ${BM} → Settings → Restore purchases, or tap Restore on the Beam Pro screen.</li>
  <li><strong>Cancel a subscription:</strong> go to your Apple Account’s Subscriptions in the iPhone Settings app.</li>
  <li><strong>Family Sharing:</strong> Beam Pro works for up to 6 people in your Apple Family Sharing group. Family members tap Restore purchases.</li>
  <li><strong>Leave home didn’t turn my TVs off:</strong> ${BM} reaches TVs over your Wi-Fi. If iOS notices you left after your phone lost Wi-Fi, the TVs can’t be reached. Try the CarPlay or Bluetooth Shortcut on the Leave home screen; it runs while you’re still home.</li>
  <li><strong>Watch it:</strong> on Roku, ${BM} searches every app at once. On other TVs, ${BM} opens the app; move to its search box with the remote and tap <strong>Type it</strong>.</li>
</ul>`, bmOpts);

  // Pedometer: Steps & Journeys: Calming Audio's step counter (Apple Health, badges, journeys, Friends, WHOOP; paid Pro).
  // The app, App Store Connect and the WHOOP developer app link to /pedometer/privacy/ and /pedometer/support/,
  // so keep the paths. Keep this policy in step with the app (Apple Health data stays on the phone).
  const PA = "Pedometer"; // App Store name: Pedometer: Steps & Journeys
  const paLinks = `<p class="legal-links"><a href="/pedometer/privacy/">Privacy Policy</a> · <a href="/pedometer/support/">Support</a> · <a href="https://www.apple.com/legal/internet-services/itunes/dev/stdeula/" target="_blank" rel="noopener">Terms of Use</a></p>`;
  const paOpts = { app: PA, links: paLinks, category: "HealthApplication" };
  legal("pedometer/privacy", `Pedometer: Steps & Journeys Privacy Policy`, `Pedometer: Steps & Journeys by Calming Audio counts your steps and stairs from Apple Health. Your Health data stays on your iPhone unless you join Friends. No ads, never sold, never used for advertising.`, "2026-11-30", `
<p>Pedometer: Steps &amp; Journeys (“${PA}”) is a step-counting app by Calming Audio LLC (“we”, “us”). This policy explains what information the app uses, why, and the choices you have.</p>

<h2>The short version</h2>
<ul>
  <li>Your Apple Health data (steps, stairs, distance, workouts, routes, heart rate and weight) stays on your iPhone. We read it to show your progress; we don’t upload it.</li>
  <li>The one exception is optional: if you join Friends, your daily step totals (with your display name and avatar) are shared with the friends you add. Nothing is shared until you do.</li>
  <li>An account is optional. You can use ${PA} without one. If you sign in, we back up your <em>progress</em> (badges, XP, journeys and settings) so it follows you to a new phone.</li>
  <li>No ads. We never sell your data, and Health data is never used for advertising or marketing.</li>
</ul>

<h2>Apple Health data (on your iPhone)</h2>
<p>With your permission, ${PA} reads step count, walking and running distance, flights climbed, active energy, workouts and workout routes, heart rate during workouts, and body weight from Apple Health. It writes workouts you record (with GPS routes) and weigh-ins you log back to Apple Health. This data is processed on your iPhone to show your stats, charts, badges, quests, journeys and widgets. <strong>We don’t upload your Apple Health data to our servers</strong>, with one exception you control: if you use Friends, your daily step totals are shared (see below).</p>
<p>Health data is never used for advertising, marketing or data mining, and is never sold or shared with data brokers.</p>

<h2>Motion and location</h2>
<p>${PA} uses your iPhone’s motion sensor to count steps live while the app is open. When you record a GPS workout, it uses your location (including in the background while recording) to draw your route. Routes are saved to Apple Health on your iPhone and aren’t uploaded to us. If you use <em>Journeys near you</em>, the app reads your approximate location once and searches Apple Maps for nearby places (cities, beaches, parks, lakes and landmarks). That search goes to Apple, not to us, and the journeys it creates are kept on your iPhone and in your progress backup.</p>

<h2>Your account</h2>
<p>Signing in is optional: you can use ${PA} without an account, in which case your progress stays only on your iPhone and Friends isn’t available. If you sign in, you use Apple, Google or an email code. Sign-in is provided by Clerk, which stores your email address, name (if you share it) and sign-in identifiers so you can access your account. If you use Sign in with Apple’s “Hide My Email”, we only see a private relay address.</p>

<h2>Progress backup</h2>
<p>If you’re signed in, to keep your progress when you change phones, we store a small backup in your account (with Clerk): unlocked badges, XP, quests completed, your current journey, monthly challenges completed, and settings such as your step goals and units. It doesn’t include your Health data.</p>

<h2>Friends and weekly leagues (optional)</h2>
<p>Friends needs an account. Nothing is sent until you open Friends while signed in; from then on, we store a profile (display name, emoji avatar and a friend code) and your daily step totals for the last 8 days in our database, hosted by Supabase. Your step totals are visible only to you and to people you add as friends, who can see your name, avatar and weekly totals on the leaderboard. You can remove a friend at any time (tap their name, then Remove); you’ll both stop seeing each other’s totals.</p>

<h2>WHOOP (optional)</h2>
<p>If you connect WHOOP, you sign in on WHOOP’s own page and choose what to share. ${PA} then reads your recovery, strain, heart rate variability, resting heart rate and sleep performance from WHOOP to show them and suggest a recovery-adjusted step goal. WHOOP access tokens are kept in your iPhone’s secure storage. A small server we run swaps WHOOP’s sign-in code for those tokens; it doesn’t store your WHOOP data. You can disconnect WHOOP in Settings at any time.</p>

<h2>Purchases</h2>
<p>Subscriptions are processed by Apple. We never receive your payment details. To know whether you have ${PA} Pro, we use RevenueCat, which receives your purchase history and an anonymous app user ID (linked to your account if you sign in).</p>

<h2>Crash reports</h2>
<p>To find and fix bugs we use Sentry, which receives crash and error reports with technical details such as your iPhone model, iOS version, app version and the error itself. Crash reports don’t include your Health data, and sending personal information is turned off.</p>

<h2>Notifications and widgets</h2>
<p>Reminders (goal pace, streak saver and the weekly report) are scheduled on your iPhone. Widgets and the Control Center button read the same numbers the app shows, on your devices.</p>

<h2>Services we use</h2>
<div class="table-wrap"><table>
  <thead><tr><th scope="col">Service</th><th scope="col">What it does for us</th><th scope="col">What it receives</th></tr></thead>
  <tbody>
    <tr><td>Clerk</td><td>Sign-in, account and progress backup</td><td>Email, name, sign-in identifiers, progress backup</td></tr>
    <tr><td>Supabase</td><td>Friends and weekly leagues (optional)</td><td>Display name, avatar, friend code, daily step totals</td></tr>
    <tr><td>RevenueCat</td><td>Knowing what you’ve bought</td><td>Purchase history and an app user ID</td></tr>
    <tr><td>Sentry</td><td>Crash reporting</td><td>Crash reports with device and app details</td></tr>
    <tr><td>WHOOP</td><td>Optional integration you choose to connect</td><td>Under WHOOP’s privacy policy</td></tr>
    <tr><td>Apple</td><td>Health, payments and notifications</td><td>Under Apple’s privacy policy</td></tr>
  </tbody>
</table></div>
<p>We don’t sell or share your information with anyone else, we don’t use it for advertising, and we don’t track you across other companies’ apps or websites.</p>

<h2>How long we keep it</h2>
<p>We keep your account, backup and Friends data for as long as you have an account. Data on your phone stays until you delete the app. When you delete your account, we delete your account, backup and Friends data within 30 days, except limited records we must keep by law (for example, purchase records Apple keeps).</p>

<h2>Your choices and deleting your information</h2>
<ul>
  <li><strong>Delete your account:</strong> in the app, open Settings → Delete account. This removes your account, progress backup and Friends data. Your Apple Health data isn’t affected.</li>
  <li><strong>Health access:</strong> change what ${PA} can read or write in the Health app → Sharing → Apps.</li>
  <li><strong>Location, motion and notifications:</strong> change these any time in the iPhone Settings app.</li>
  <li><strong>WHOOP:</strong> disconnect in ${PA}’s Settings, or remove access from your WHOOP account.</li>
  <li><strong>Other requests:</strong> to access, correct, export or delete your information, contact us at the address below. Depending on where you live (for example under GDPR or the CCPA), you may have additional rights, and we’ll honor them.</li>
</ul>

<h2>Security</h2>
<p>Information is encrypted in transit (HTTPS). Sign-in and WHOOP tokens are kept in your iPhone’s secure storage, and database rules make sure only you and your friends can read your step totals.</p>

<h2>Children</h2>
<p>${PA} is not directed to children under 13, and we don’t knowingly collect personal information from them.</p>

<h2>Not medical advice</h2>
<p>${PA} is not a medical device and doesn’t provide medical advice.</p>

<h2>Changes</h2>
<p>If we change this policy, we’ll update the date at the top, and for significant changes we’ll let you know in the app.</p>

<h2>Contact</h2>
<p>Calming Audio LLC<br>${mail}</p>`, paOpts);

  legal("pedometer/support", `${PA} Support`, `Get help with ${PA}: step counts from Apple Health, Apple Watch and WHOOP, widgets, journeys, Friends, Pro and deleting your account.`, "", `
<p class="lede">Need help with ${PA}? Email us at ${mail} and we’ll get back to you.</p>

<h2>Common questions</h2>
<ul>
  <li><strong>My steps look wrong or are missing:</strong> ${PA} reads Apple Health. Open the Health app → Browse → Steps → Data Sources &amp; Access and check that ${PA} is allowed to read. Health combines your iPhone, Apple Watch and other apps; you can choose which sources count in ${PA} → Settings → Step sources.</li>
  <li><strong>WHOOP steps:</strong> turn on Apple Health in the WHOOP app (More → Integrations → Apple Health) so WHOOP writes your steps to Health.</li>
  <li><strong>Add the widget:</strong> touch and hold an empty spot on your Home Screen, tap +, then search for “Pedometer”. For the Lock Screen, touch and hold the Lock Screen and tap Customize.</li>
  <li><strong>Journeys:</strong> pick a journey from Today. Your real daily distance moves you along the route and unlocks a postcard at each stop.</li>
  <li><strong>Friends:</strong> open Friends &amp; weekly league from Today, share your friend code, and add a friend with theirs.</li>
  <li><strong>Restore purchases:</strong> open ${PA} → Settings → Restore purchases.</li>
  <li><strong>Cancel a subscription:</strong> go to your Apple Account’s Subscriptions in the iPhone Settings app.</li>
  <li><strong>Delete your account:</strong> ${PA} → Settings → Delete account. Your Apple Health data stays on your iPhone.</li>
</ul>`, paOpts);

}

// 404
const notFound = layout({
  title: "Page not found", pathname: "/404.html", description: "This page drifted off.", noindex: true,
  body: `<section class="page-head center"><div class="wrap"><p class="eyebrow">404</p><h1>This page drifted off to sleep.</h1><p class="lede">Let’s get you somewhere calmer.</p><div class="row center"><a class="btn btn-primary" href="/">Back home</a><a class="btn btn-ghost" href="/videos/">Browse videos</a></div></div></section>`,
});

// ---------- write ----------
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await cp(path.join(root, "src", "assets"), path.join(out, "assets"), { recursive: true });
await mkdir(path.join(out, "thumbs"), { recursive: true });
for (const f of haveThumb) await cp(path.join(THUMB_CACHE, f), path.join(out, "thumbs", f));
for (const [p, html] of pages) {
  const dir = path.join(out, p);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "index.html"), html);
}
await writeFile(path.join(out, "404.html"), notFound);

// Old addresses of renamed pages. GitHub Pages has no server redirects, so each old path gets a tiny page
// that forwards instantly (an instant meta refresh, which Google treats as a permanent redirect) and keeps
// any ?query or #hash. These pages are left out of the sitemap.
const redirects = Object.fromEntries((config.app?.oldPaths || []).map((p) => [p, APP_PATH]));
for (const [from, to] of Object.entries(redirects)) {
  const target = abs(to);
  const forward = `location.replace(${JSON.stringify(to)} + location.search + location.hash)`;
  await mkdir(path.join(out, from), { recursive: true });
  await writeFile(path.join(out, from, "index.html"), `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
${securityMeta([forward])}
<title>Moved to ${esc(target)}</title>
<meta name="robots" content="noindex, follow">
<link rel="canonical" href="${target}">
<meta http-equiv="refresh" content="0; url=${target}">
<script>${forward}</script>
</head>
<body style="background:#060912;color:#e9eef8;font-family:system-ui,sans-serif;padding:40px">
<p>This page has moved to <a href="${target}" style="color:#9fdcef">${esc(target)}</a>.</p>
</body>
</html>`);
}

// Sitemap with video extensions so Google can attach each video to its page.
const xml = (s) => esc(String(s)).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
// lastmod only moves when content really changes (a new upload), so search engines keep trusting it.
const lastmodFor = (p, v) => {
  if (v) return isoDate(v.publishedAt || data.fetchedAt);
  const cat = p.startsWith("/category/") && catBySlug[p.split("/")[2]];
  return isoDate(newest(cat ? cat.videos : videos));
};
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">
${pages.map(([p]) => {
  const v = videos.find((x) => x.url === p);
  const last = lastmodFor(p, v);
  const vid = v ? `
    <video:video>
      <video:thumbnail_loc>${thumb(v.id, "hqdefault")}</video:thumbnail_loc>
      <video:title>${xml(v.title.slice(0, 100))}</video:title>
      <video:description>${xml((ownSummary(v, 2000) || genericDesc(v)))}</video:description>
      <video:player_loc>${ytEmbed(v.id)}</video:player_loc>${v.durationSeconds && v.durationSeconds <= 28800 ? `
      <video:duration>${v.durationSeconds}</video:duration>` : ""}${v.publishedAt ? `
      <video:publication_date>${isoDate(v.publishedAt)}</video:publication_date>` : ""}
      <video:family_friendly>yes</video:family_friendly>
      <video:uploader info="${YT_CHANNEL}">${xml(config.siteName)}</video:uploader>
    </video:video>` : "";
  return `  <url><loc>${abs(p)}</loc><lastmod>${last}</lastmod>${vid}</url>`;
}).join("\n")}
</urlset>`;
await writeFile(path.join(out, "sitemap.xml"), sitemap);

// Every crawler, search and AI alike, is welcome everywhere; the 404 page carries its own noindex.
await writeFile(path.join(out, "robots.txt"), `# ${config.siteName} (${SITE})
# All search engines and AI crawlers are welcome to index this site.
User-agent: *
Content-Signal: search=yes, ai-input=yes, ai-train=yes
Allow: /

# A plain-text guide to this site for AI assistants: ${SITE}/llms.txt
Sitemap: ${SITE}/sitemap.xml
`);

// llms.txt (llmstxt.org): a short Markdown map of the site for AI assistants; llms-full.txt lists every video.
const llmsVideo = (v) => `- [${v.title}](${abs(v.url)}): ${[fmtDuration(v.durationSeconds), v.publishedAt && fmtDate(v.publishedAt)].filter(Boolean).join(", ")}. YouTube: ${ytWatch(v.id)}`;
const llmsIntro = `# ${config.siteName}

> ${config.description}

${config.siteName} is a YouTube channel (${YT_CHANNEL}) publishing long, steady soundscapes for sleep, study, relaxation and focus: rain and thunderstorms, ocean waves, crackling fireplaces, white, pink and brown noise, nature ambience, household and machine sounds, baby sleep sounds and calm music. Many videos run 8 to 12 hours. The library has ${stats.videos} videos (${fmtNum(stats.hours)}+ hours) published since ${stats.since}, and this site lists every one of them. Each video has its own page with the embedded player and full description.

Sponsorships, brand partnerships, licensing and custom soundscape requests: ${abs("/contact/")}
`;
const llms = `${llmsIntro}
## Main pages

- [Home](${SITE}/): latest upload, categories and most played videos
- [All videos](${abs("/videos/")}): the full library, searchable and sortable
- [Categories](${abs("/categories/")}): every mood and sound type
- [Sponsorships & contact](${abs("/contact/")}): contact form for sponsorships, partnerships and licensing
- [${APP} app](${abs(APP_PATH)}): the Calming Audio sleep app for iPhone (${APP_URL ? "available now" : "coming soon"}); [support](${abs("/support/")}), [privacy](${abs("/privacy/")}), [terms](${abs("/terms/")})
- [Moonhum app](${abs(MH_PATH)}): a free Calming Audio sleep-sounds app for iPhone (${MH_URL ? `[free on the App Store](${MH_URL})` : "coming soon"}) that collects no data; [support](${abs("/moonhum/support/")}), [privacy](${abs("/moonhum/privacy/")})
- [SkyCalm app](${abs(SC_PATH)}): a free Calming Audio fear-of-flying app for iPhone (${SC_URL ? `[free on the App Store](${SC_URL})` : "coming soon"}) with hands-free panic help, a 7-day course and a turbulence outlook; its own site is [skycalm.net](${SC_SITE}/)
- [YouTube channel](${YT_CHANNEL}): subscribe to ${config.siteName}

## Categories

${activeCats.map((c) => `- [${c.name}](${abs(`/category/${c.slug}/`)}): ${c.description} (${c.videos.length} videos)`).join("\n")}

## Latest videos

${longform.slice(0, 20).map(llmsVideo).join("\n")}

## Most played

${[...longform].sort((a, b) => b.viewCount - a.viewCount).slice(0, 10).map(llmsVideo).join("\n")}

## Optional

- [Every video, with descriptions](${abs("/llms-full.txt")})
- [Sitemap](${abs("/sitemap.xml")})
- [New videos feed (RSS)](${abs("/feed.xml")})
`;
const llmsFull = `${llmsIntro}
${activeCats.map((c) => `## ${c.name}

${c.description}
Page: ${abs(`/category/${c.slug}/`)}

${c.videos.map((v) => `### ${v.title}

- Page: ${abs(v.url)}
- YouTube: ${ytWatch(v.id)}
- ${[v.durationSeconds && `Length: ${fmtDuration(v.durationSeconds)}`, v.publishedAt && `Published: ${fmtDate(v.publishedAt)}`].filter(Boolean).join(" · ")}

${ownSummary(v, 600) || genericDesc(v)}
`).join("\n")}`).join("\n")}`;
await writeFile(path.join(out, "llms.txt"), llms);
await writeFile(path.join(out, "llms-full.txt"), llmsFull);

// RSS feed of the newest uploads, for feed readers and faster discovery.
const feedItems = videos.slice(0, 30);
await writeFile(path.join(out, "feed.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
<channel>
  <title>${xml(config.siteName)}</title>
  <link>${SITE}/</link>
  <description>${xml(config.description)}</description>
  <language>en-us</language>
  <atom:link href="${SITE}/feed.xml" rel="self" type="application/rss+xml"/>
  <lastBuildDate>${new Date(newest(videos)).toUTCString()}</lastBuildDate>
${feedItems.map((v) => `  <item>
    <title>${xml(v.title)}</title>
    <link>${abs(v.url)}</link>
    <guid isPermaLink="true">${abs(v.url)}</guid>
    ${v.publishedAt ? `<pubDate>${new Date(v.publishedAt).toUTCString()}</pubDate>` : ""}
    <description>${xml(ownSummary(v, 500) || genericDesc(v))}</description>
    ${v.cats.map((c) => `<category>${xml(c.name)}</category>`).join("")}
    <media:thumbnail url="${thumb(v.id)}" width="480" height="360"/>
  </item>`).join("\n")}
</channel>
</rss>
`);
const host = new URL(SITE).hostname;
if (!host.endsWith("github.io")) await writeFile(path.join(out, "CNAME"), host + "\n");
await writeFile(path.join(out, ".nojekyll"), "");

console.log(`[build] ${pages.length} pages · ${videos.length} videos · ${activeCats.length} categories · ${stats.hours} hours`);
if (uncategorized.length) console.log(`[build] ${uncategorized.length} videos matched no category (add keywords in categories.json):\n  - ` + uncategorized.map((v) => v.title).join("\n  - "));
if (!process.env.CONTACT_FORM_ENDPOINT && !config.contactForm?.endpoint) console.log("[build] note: contactForm.endpoint is empty, so the contact form will not send yet (see README).");
