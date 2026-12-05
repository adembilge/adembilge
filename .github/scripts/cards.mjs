// Generates assets/header.svg, assets/stats.svg and assets/project-*.svg from the GitHub GraphQL API,
// and rewrites the project grid in README.md.
// Usage: GITHUB_TOKEN=... PROFILE_USER=... node .github/scripts/cards.mjs
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const TOKEN = process.env.GITHUB_TOKEN;
const LOGIN = process.env.PROFILE_USER || 'adembilge';
if (!TOKEN) throw new Error('GITHUB_TOKEN is required');

// Palette: obsidian, ivory and champagne gold with a cold blue counter-light.
const C = {
  bg: '#08090d',
  fg: '#f5f1e8',
  soft: '#c9c5bb',
  weak: '#8b8c96',
  gold: '#cfae72',
  goldHi: '#f0d9a8',
  ice: '#8fb0ff',
  iceDim: '#3a55a8',
};
const SANS = `'Segoe UI', -apple-system, 'Helvetica Neue', Helvetica, Arial, sans-serif`;
const SERIF = `'Cormorant Garamond', 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif`;

async function gql(query, variables = {}) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'profile-cards' },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

async function collect() {
  const base = await gql(
    `query($login: String!) {
      user(login: $login) {
        createdAt
        pullRequests { totalCount }
        issues { totalCount }
        repositoriesContributedTo(first: 1, includeUserRepositories: false,
          contributionTypes: [COMMIT, PULL_REQUEST, ISSUE, PULL_REQUEST_REVIEW]) { totalCount }
        repositories(first: 100, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) {
          nodes { stargazerCount }
        }
      }
    }`,
    { login: LOGIN },
  );
  const u = base.user;
  const stars = u.repositories.nodes.reduce((s, r) => s + r.stargazerCount, 0);

  // Contribution calendar, one year at a time, from account creation until today.
  const days = [];
  let total = 0;
  const now = new Date();
  for (let y = new Date(u.createdAt).getUTCFullYear(); y <= now.getUTCFullYear(); y++) {
    const from = new Date(Date.UTC(y, 0, 1)).toISOString();
    const to = (y === now.getUTCFullYear() ? now : new Date(Date.UTC(y, 11, 31, 23, 59, 59))).toISOString();
    const d = await gql(
      `query($login: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $login) { contributionsCollection(from: $from, to: $to) {
          contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
        } }
      }`,
      { login: LOGIN, from, to },
    );
    const cal = d.user.contributionsCollection.contributionCalendar;
    total += cal.totalContributions;
    for (const w of cal.weeks) for (const day of w.contributionDays) days.push(day);
  }
  days.sort((a, b) => a.date.localeCompare(b.date));
  const today = now.toISOString().slice(0, 10);
  const past = days.filter((d) => d.date <= today);

  // Longest streak.
  let longest = { len: 0, start: null, end: null };
  let run = { len: 0, start: null };
  for (const d of past) {
    if (d.contributionCount > 0) {
      if (run.len === 0) run.start = d.date;
      run.len++;
      if (run.len > longest.len) longest = { len: run.len, start: run.start, end: d.date };
    } else run = { len: 0, start: null };
  }
  // Current streak: today may still be empty without breaking it.
  let i = past.length - 1;
  if (i >= 0 && past[i].contributionCount === 0) i--;
  let current = { len: 0, start: null, end: null };
  if (i >= 0 && past[i].contributionCount > 0) {
    current.end = past[i].date;
    while (i >= 0 && past[i].contributionCount > 0) { current.len++; current.start = past[i].date; i--; }
  }

  // Weekly totals for the last 52 weeks, for the signal line.
  const last = past.slice(-364);
  const weekly = [];
  for (let k = 0; k < last.length; k += 7) weekly.push(last.slice(k, k + 7).reduce((s, d) => s + d.contributionCount, 0));

  return {
    stars,
    total,
    prs: u.pullRequests.totalCount,
    issues: u.issues.totalCount,
    contributedTo: u.repositoriesContributedTo.totalCount,
    current,
    longest,
    weekly,
    since: u.createdAt.slice(0, 4),
    updated: today,
  };
}

// The six largest public repositories (by stars) with a merged pull request from this account.
async function topProjects() {
  const repos = new Map();
  let after = null;
  do {
    const { search } = await gql(
      `query($q: String!, $after: String) {
        search(query: $q, type: ISSUE, first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { ... on PullRequest { repository { owner { avatarUrl(size: 96) } nameWithOwner stargazerCount forkCount primaryLanguage { name color } } } }
        }
      }`,
      { q: `author:${LOGIN} -user:${LOGIN} is:pr is:merged is:public`, after },
    );
    for (const { repository: r } of search.nodes) {
      const seen = repos.get(r.nameWithOwner);
      if (seen) seen.merged++;
      else repos.set(r.nameWithOwner, { ...r, merged: 1 });
    }
    after = search.pageInfo.hasNextPage ? search.pageInfo.endCursor : null;
  } while (after);
  return [...repos.values()].sort((a, b) => b.stargazerCount - a.stargazerCount).slice(0, 6);
}

const fmt = (n) => n.toLocaleString('en-US');
const fmtDate = (s) => (s ? new Date(s + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

// Smooth path through points (Catmull-Rom to Bezier).
function smooth(pts) {
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += ` C${c1[0].toFixed(1)},${c1[1].toFixed(1)} ${c2[0].toFixed(1)},${c2[1].toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return d;
}

function random(seed) {
  return () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
}

// Shared surface: obsidian card, drifting light, fine grain of stars, hairline border.
function surface(W, H, { rx = 22, seed = 3, stars = 40, delay = 0 } = {}) {
  const rnd = random(seed);
  const dust = [];
  for (let k = 0; k < stars; k++) {
    dust.push(`<circle cx="${(rnd() * W).toFixed(0)}" cy="${(rnd() * H).toFixed(0)}" r="${(0.6 + rnd() * 0.9).toFixed(1)}" fill="${k % 4 === 0 ? C.gold : C.fg}" class="tw" style="animation-delay:-${(rnd() * 6).toFixed(2)}s;animation-duration:${(3 + rnd() * 4).toFixed(2)}s"/>`);
  }
  const css = `.tw{opacity:0;animation:tw 5s ease-in-out infinite}
.a1{animation:a1 16s ease-in-out infinite alternate}
.a2{animation:a2 21s ease-in-out infinite alternate}
@keyframes tw{0%,100%{opacity:0}50%{opacity:.65}}
@keyframes a1{to{transform:translate(${(W * 0.16).toFixed(0)}px,${(H * 0.14).toFixed(0)}px)}}
@keyframes a2{to{transform:translate(-${(W * 0.18).toFixed(0)}px,-${(H * 0.12).toFixed(0)}px)}}`;
  const defs = `<linearGradient id="base" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0f1118"/><stop offset=".55" stop-color="${C.bg}"/><stop offset="1" stop-color="#0c0b10"/></linearGradient>
<linearGradient id="rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${C.gold}" stop-opacity=".55"/><stop offset=".3" stop-color="#fff" stop-opacity=".09"/><stop offset=".75" stop-color="#fff" stop-opacity=".06"/><stop offset="1" stop-color="${C.ice}" stop-opacity=".4"/></linearGradient>
<linearGradient id="gold" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8d6f3f"/><stop offset=".45" stop-color="${C.goldHi}"/><stop offset="1" stop-color="${C.gold}"/></linearGradient>
<radialGradient id="warm"><stop offset="0" stop-color="${C.gold}" stop-opacity=".2"/><stop offset="1" stop-color="${C.gold}" stop-opacity="0"/></radialGradient>
<radialGradient id="cool"><stop offset="0" stop-color="${C.iceDim}" stop-opacity=".3"/><stop offset="1" stop-color="${C.iceDim}" stop-opacity="0"/></radialGradient>
<clipPath id="card"><rect width="${W}" height="${H}" rx="${rx}"/></clipPath>`;
  const back = `<g clip-path="url(#card)">
<rect width="${W}" height="${H}" fill="url(#base)"/>
<ellipse class="a1" cx="${W * 0.12}" cy="0" rx="${W * 0.4}" ry="${H * 0.75}" fill="url(#cool)"/>
<ellipse class="a2" cx="${W * 0.92}" cy="${H}" rx="${W * 0.38}" ry="${H * 0.8}" fill="url(#warm)"/>
${dust.join('')}
</g>`;
  const rim = `<rect x=".75" y=".75" width="${W - 1.5}" height="${H - 1.5}" rx="${rx}" fill="none" stroke="url(#rim)" stroke-width="1.2"/>`;
  return { css, defs, back, rim };
}

const svgDoc = (W, H, label, css, defs, body) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">
<style>
${css}
</style>
<defs>
${defs}
</defs>
${body}
</svg>`;

function header() {
  const W = 1280, H = 300;
  const s = surface(W, H, { seed: 41, stars: 70 });

  // Silk ribbons along the lower third.
  const ribbons = [];
  for (let n = 0; n < 14; n++) {
    const pts = [];
    for (let k = -2; k <= 14; k++) {
      const x = (k / 12) * W;
      pts.push([x, 258 + Math.sin(k * 0.82 + n * 0.17) * (17 + n * 1.2) + n * 2.4 - 16]);
    }
    ribbons.push(`<path d="${smooth(pts)}" fill="none" stroke="url(#silk)" stroke-width=".8" opacity="${(0.12 + (n % 7) * 0.055).toFixed(2)}" class="sway" style="animation-delay:-${(n * 0.45).toFixed(2)}s"/>`);
  }

  // Orbit system: a core with agents circling it on tilted rings.
  const cx = 985, cy = 142;
  const orbits = [
    { rx: 112, ry: 38, rot: -18, dur: 9, color: C.goldHi, r: 4.5 },
    { rx: 168, ry: 62, rot: 14, dur: 15, color: C.ice, r: 3.6 },
    { rx: 220, ry: 92, rot: -8, dur: 23, color: C.fg, r: 2.8 },
  ]
    .map((o, i) => {
      const path = `M${-o.rx},0 a${o.rx},${o.ry} 0 1,0 ${2 * o.rx},0 a${o.rx},${o.ry} 0 1,0 ${-2 * o.rx},0`;
      const body = (begin) => `<g><animateMotion dur="${o.dur}s" begin="-${begin}s" repeatCount="indefinite" path="${path}"/><circle r="${o.r * 3.4}" fill="${o.color}" opacity=".14"/><circle r="${o.r}" fill="${o.color}"/></g>`;
      return `<g transform="translate(${cx} ${cy}) scale(.95 .82) rotate(${o.rot})">
<path d="${path}" fill="none" stroke="url(#ring)" stroke-width="1"/>
<path d="${path}" pathLength="1000" fill="none" stroke="${o.color}" stroke-width="1.3" stroke-linecap="round" opacity=".7" class="arc" style="animation-duration:${o.dur * 0.8}s"/>
${body(i * 2.1)}${i ? body(i * 2.1 + o.dur / 2) : ''}
</g>`;
    })
    .join('\n');

  const lines = ['Building agents that use tools.', 'Shipping the software around LLMs.', 'Turning ideas into code.'];
  const typed = lines
    .map((t, i) => `<text class="line" style="animation-delay:${i * 4}s" x="82" y="204" fill="${C.soft}" font-family="${SERIF}" font-style="italic" font-size="23">${esc(t)}</text>`)
    .join('');
  const name = (fill, extra = '') => `<text x="76" y="150" fill="${fill}" font-family="${SERIF}" font-size="84" letter-spacing="-2" ${extra}>Adem Bilge</text>`;

  const css = `${s.css}
.sway{animation:sway 7s ease-in-out infinite alternate}
.arc{stroke-dasharray:150 850;animation:run 10s linear infinite}
.core{transform-box:fill-box;transform-origin:center;animation:core 4s ease-in-out infinite}
.wave{transform-box:fill-box;transform-origin:center;opacity:0;animation:wave 4s ease-out infinite}
.sheen{animation:sheen 7s ease-in-out infinite}
.line{opacity:0;animation:cycle 12s infinite both}
.rise{animation:rise 1.2s cubic-bezier(.2,.7,.2,1) both}
.d1{animation-delay:.15s}.d2{animation-delay:.3s}
@keyframes run{from{stroke-dashoffset:1000}to{stroke-dashoffset:0}}
@keyframes sway{to{transform:translate(-46px,12px)}}
@keyframes core{50%{transform:scale(1.18)}}
@keyframes wave{0%{opacity:.7;transform:scale(1)}100%{opacity:0;transform:scale(4.2)}}
@keyframes sheen{0%{transform:translateX(-300px)}55%,100%{transform:translateX(720px)}}
@keyframes cycle{0%{opacity:0;transform:translateY(8px)}5%,29%{opacity:1;transform:none}33%,100%{opacity:0;transform:translateY(-8px)}}
@keyframes rise{from{opacity:0;transform:translateY(14px)}}`;
  const defs = `${s.defs}
<linearGradient id="silk" gradientUnits="userSpaceOnUse" x1="0" x2="${W}" y1="0" y2="0"><stop offset="0" stop-color="${C.ice}" stop-opacity="0"/><stop offset=".35" stop-color="${C.ice}"/><stop offset=".72" stop-color="${C.goldHi}"/><stop offset="1" stop-color="${C.gold}" stop-opacity="0"/></linearGradient>
<linearGradient id="ring" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity=".04"/><stop offset=".5" stop-color="#fff" stop-opacity=".2"/><stop offset="1" stop-color="#fff" stop-opacity=".04"/></linearGradient>
<linearGradient id="metal" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset=".6" stop-color="${C.fg}"/><stop offset="1" stop-color="#b9ab8d"/></linearGradient>
<linearGradient id="light" x1="0" x2="1"><stop offset="0" stop-color="${C.goldHi}" stop-opacity="0"/><stop offset=".5" stop-color="${C.gold}"/><stop offset="1" stop-color="${C.goldHi}" stop-opacity="0"/></linearGradient>
<radialGradient id="sun"><stop offset="0" stop-color="#fff"/><stop offset=".35" stop-color="${C.goldHi}"/><stop offset="1" stop-color="#8d6f3f"/></radialGradient>
<clipPath id="name">${name('#000')}</clipPath>`;
  const body = `${s.back}
<g clip-path="url(#card)">
${ribbons.join('\n')}
<circle cx="${cx}" cy="${cy}" r="120" fill="url(#warm)"/>
${orbits}
<circle class="wave" cx="${cx}" cy="${cy}" r="20" fill="none" stroke="${C.goldHi}"/>
<circle class="wave" cx="${cx}" cy="${cy}" r="20" fill="none" stroke="${C.goldHi}" style="animation-delay:2s"/>
<circle class="core" cx="${cx}" cy="${cy}" r="15" fill="url(#sun)"/>
</g>
<g class="rise"><line x1="80" y1="58" x2="124" y2="58" stroke="url(#gold)" stroke-width="1.5"/><text x="138" y="63" fill="${C.gold}" font-family="${SANS}" font-size="14" letter-spacing="5">AI ENGINEER · MILAN</text></g>
<g class="rise d1">${name('url(#metal)')}<g clip-path="url(#name)"><g class="sheen"><rect x="40" y="60" width="150" height="125" fill="url(#light)"/></g></g></g>
<g class="rise d2">${typed}</g>
${s.rim}`;
  return svgDoc(W, H, 'Adem Bilge, AI Engineer in Milan', css, defs, body);
}

function stats(s) {
  const W = 1280, H = 312;
  const sf = surface(W, H, { seed: 11, stars: 46, delay: 3 });
  const label = (x, y, t, anchor = 'start') => `<text x="${x}" y="${y}" text-anchor="${anchor}" fill="${C.goldHi}" font-family="${SANS}" font-size="13" font-weight="600" letter-spacing="2">${esc(t.toUpperCase())}</text>`;
  const rule = (x1, y1, x2, y2) => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#fff" stroke-opacity=".08"/>`;

  const tiles = [
    { label: 'Pull requests', value: fmt(s.prs), note: 'opened, all time' },
    { label: 'Contributed to', value: fmt(s.contributedTo), note: 'other repositories' },
    { label: 'Stars', value: fmt(s.stars), note: 'on public repos' },
    { label: 'Issues', value: fmt(s.issues), note: 'opened, all time' },
  ]
    .map((t, i) => {
      const x = 450 + (i % 2) * 190, y = 48 + Math.floor(i / 2) * 84;
      return `<g class="in" style="animation-delay:${0.2 + i * 0.12}s">
${label(x, y, t.label)}
<text x="${x - 2}" y="${y + 36}" fill="${C.fg}" font-family="${SERIF}" font-size="36">${esc(t.value)}</text>
<text x="${x}" y="${y + 55}" fill="${C.soft}" font-family="${SANS}" font-size="12">${esc(t.note)}</text>
</g>`;
    })
    .join('\n');

  // Streak dial.
  const cx = 944, cy = 112, r = 58;
  const circ = 2 * Math.PI * r;
  const ratio = s.longest.len ? Math.min(1, s.current.len / s.longest.len) : 0;
  const ticks = [];
  for (let k = 0; k < 72; k++) {
    const a = (k / 72) * 2 * Math.PI - Math.PI / 2;
    const r1 = r + 13, r2 = r + (k % 6 === 0 ? 22 : 17);
    ticks.push(`<line x1="${(cx + r1 * Math.cos(a)).toFixed(1)}" y1="${(cy + r1 * Math.sin(a)).toFixed(1)}" x2="${(cx + r2 * Math.cos(a)).toFixed(1)}" y2="${(cy + r2 * Math.sin(a)).toFixed(1)}" stroke="${C.gold}" class="tick" style="animation-delay:-${((72 - k) / 12).toFixed(2)}s"/>`);
  }
  const longRange = s.longest.len ? `${fmtDate(s.longest.start)} – ${fmtDate(s.longest.end)}` : '';

  // Last 52 weeks as slender columns.
  const sx = 64, sw = 1152, base = 276, sh = 46;
  const max = Math.max(1, ...s.weekly);
  const step = sw / Math.max(1, s.weekly.length);
  const bars = s.weekly
    .map((v, k) => {
      const h = Math.max(3, Math.sqrt(v / max) * sh);
      return `<rect x="${(sx + k * step + step / 2 - 4).toFixed(1)}" y="${(base - h).toFixed(1)}" width="8" height="${h.toFixed(1)}" rx="4" fill="${v ? 'url(#bar)' : '#ffffff'}" fill-opacity="${v ? 1 : 0.09}" class="col" style="animation-delay:${(0.4 + k * 0.025).toFixed(3)}s,-${((52 - k) * 0.09).toFixed(2)}s"/>`;
    })
    .join('');

  const css = `${sf.css}
.in{animation:in .9s cubic-bezier(.2,.7,.2,1) both}
.arc{stroke-dasharray:${circ.toFixed(1)};stroke-dashoffset:${(circ * (1 - ratio)).toFixed(1)};animation:arc 1.8s cubic-bezier(.2,.7,.2,1) .4s both}
.tick{opacity:.18;animation:tick 6s linear infinite}
.orbit{transform-origin:${cx}px ${cy}px;animation:spin 7s linear infinite}
.col{transform-box:fill-box;transform-origin:bottom;animation:grow .8s cubic-bezier(.2,.7,.2,1) both,ripple 4.7s ease-in-out infinite}
.sheen{animation:sheen 8s ease-in-out infinite}
@keyframes in{from{opacity:0;transform:translateY(10px)}}
@keyframes arc{from{stroke-dashoffset:${circ.toFixed(1)}}}
@keyframes tick{0%{opacity:.95}18%,100%{opacity:.18}}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes grow{from{transform:scaleY(0)}}
@keyframes ripple{0%,14%,100%{filter:brightness(1)}7%{filter:brightness(1.9)}}
@keyframes sheen{0%{transform:translateX(-300px)}55%,100%{transform:translateX(560px)}}`;
  const total = (fill) => `<text x="60" y="136" fill="${fill}" font-family="${SERIF}" font-size="86" letter-spacing="-3">${esc(fmt(s.total))}</text>`;
  const defs = `${sf.defs}
<linearGradient id="bar" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="${base - sh}" y2="${base}"><stop offset="0" stop-color="${C.goldHi}"/><stop offset=".55" stop-color="${C.gold}"/><stop offset="1" stop-color="#5b4a31"/></linearGradient>
<linearGradient id="light" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
<clipPath id="total">${total('#000')}</clipPath>`;
  const body = `${sf.back}
<g class="in">${label(64, 48, 'Total contributions')}${total('url(#gold)')}<g clip-path="url(#total)"><g class="sheen"><rect x="0" y="54" width="110" height="104" fill="url(#light)" opacity=".8"/></g></g>
<text x="64" y="170" fill="${C.soft}" font-family="${SERIF}" font-style="italic" font-size="18">since ${esc(s.since)}</text></g>
${rule(406, 36, 406, 192)}
${tiles}
${rule(810, 36, 810, 192)}
<g class="in" style="animation-delay:.35s">
${ticks.join('')}
<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#fff" stroke-opacity=".07" stroke-width="5"/>
<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="url(#gold)" stroke-width="5" stroke-linecap="round" transform="rotate(-90 ${cx} ${cy})" class="arc"/>
<g class="orbit"><circle cx="${cx}" cy="${cy - r}" r="10" fill="${C.goldHi}" opacity=".18"/><circle cx="${cx}" cy="${cy - r}" r="3" fill="#fff"/></g>
<text x="${cx}" y="${cy + 9}" text-anchor="middle" fill="${C.fg}" font-family="${SERIF}" font-size="40">${s.current.len}</text>
<text x="${cx}" y="${cy + 28}" text-anchor="middle" fill="${C.goldHi}" font-family="${SANS}" font-size="10" font-weight="600" letter-spacing="2">DAY STREAK</text>
</g>
<g class="in" style="animation-delay:.55s">
${label(1066, 90, 'Longest')}
<text x="1066" y="123" fill="${C.goldHi}" font-family="${SERIF}" font-size="28">${s.longest.len} days</text>
<text x="1066" y="146" fill="${C.soft}" font-family="${SANS}" font-size="12">${esc(longRange)}</text>
</g>
${rule(64, 214, 1216, 214)}
${bars}
<text x="1216" y="298" text-anchor="end" fill="${C.weak}" font-family="${SANS}" font-size="11">updated ${esc(s.updated)}</text>
${sf.rim}`;
  return svgDoc(W, H, 'Contribution statistics', css, defs, body);
}

const short = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(n));

// SVGs shown through <img> cannot load remote files, so the owner's avatar is embedded.
async function dataUri(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'profile-cards' } });
  if (!res.ok) throw new Error(`avatar ${res.status}`);
  return `data:${res.headers.get('content-type')};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
}

function card(r, i, avatar) {
  const W = 300, H = 112;
  const [owner, name] = r.nameWithOwner.split('/');
  const title = name.length > 27 ? `${name.slice(0, 26)}…` : name;
  const lang = r.primaryLanguage;
  // Background only: faint ripples spreading from the lower right corner over a slow warm light.
  const ripples = [0, 1, 2, 3]
    .map((k) => `<circle cx="${W - 24}" cy="${H - 8}" r="18" fill="none" stroke="${C.gold}" class="ripple" style="animation-delay:-${(k * 2 + i * 0.7).toFixed(1)}s"/>`)
    .join('');
  const css = `.ripple{opacity:0;animation:ripple 8s linear infinite}
.light{animation:light 9s ease-in-out -${i * 1.5}s infinite alternate}
@keyframes ripple{0%{r:18px;opacity:0}15%{opacity:.22}100%{r:170px;opacity:0}}
@keyframes light{to{transform:translate(-90px,-26px)}}`;
  const defs = `<linearGradient id="base" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#11131b"/><stop offset="1" stop-color="${C.bg}"/></linearGradient>
<linearGradient id="rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${C.gold}" stop-opacity=".45"/><stop offset=".4" stop-color="#fff" stop-opacity=".08"/><stop offset="1" stop-color="${C.ice}" stop-opacity=".3"/></linearGradient>
<radialGradient id="warm"><stop offset="0" stop-color="${C.gold}" stop-opacity=".2"/><stop offset="1" stop-color="${C.gold}" stop-opacity="0"/></radialGradient>
<clipPath id="card"><rect width="${W}" height="${H}" rx="14"/></clipPath>
<clipPath id="av"><circle cx="30" cy="30" r="13"/></clipPath>`;
  const body = `<g clip-path="url(#card)">
<rect width="${W}" height="${H}" fill="url(#base)"/>
<ellipse class="light" cx="${W - 30}" cy="${H}" rx="130" ry="80" fill="url(#warm)"/>
${ripples}
</g>
<rect x=".75" y=".75" width="${W - 1.5}" height="${H - 1.5}" rx="14" fill="none" stroke="url(#rim)" stroke-width="1.2"/>
<image x="17" y="17" width="26" height="26" clip-path="url(#av)" href="${avatar}"/>
<circle cx="30" cy="30" r="14" fill="none" stroke="${C.gold}" stroke-opacity=".7"/>
<text x="52" y="34" fill="${C.soft}" font-family="${SANS}" font-size="11.5">${esc(owner.length > 22 ? `${owner.slice(0, 21)}…` : owner)}</text>
<text x="${W - 17}" y="34" text-anchor="end" fill="${C.fg}" font-family="${SANS}" font-size="12"><tspan fill="${C.goldHi}">★</tspan> ${short(r.stargazerCount)}</text>
<text x="17" y="69" fill="${C.fg}" font-family="${SERIF}" font-size="${title.length > 22 ? 16 : 21}">${esc(title)}</text>
${lang ? `<circle cx="21" cy="91" r="4" fill="${lang.color || C.weak}"/><text x="32" y="95" fill="${C.soft}" font-family="${SANS}" font-size="11">${esc(lang.name)}</text>` : ''}
<text x="${W - 17}" y="95" text-anchor="end" fill="${C.goldHi}" font-family="${SANS}" font-size="10" letter-spacing="1.6">${r.merged} MERGED</text>`;
  return svgDoc(W, H, r.nameWithOwner, css, defs, body);
}

// Two rows of three cards, written between the markers in README.md.
function grid(list) {
  const cell = (r, i) => `  <a href="https://github.com/${r.nameWithOwner}/pulls?q=is%3Apr+is%3Amerged+author%3A${LOGIN}"><img src="./assets/project-${i + 1}.svg" width="32%" alt="${r.nameWithOwner}"/></a>`;
  const cells = list.map(cell);
  const rows = [cells.slice(0, 3), cells.slice(3, 6)].filter((row) => row.length);
  return rows.map((row) => `<p align="center">\n${row.join('\n')}\n</p>`).join('\n');
}

const data = await collect();
const projects = await topProjects();
const avatars = await Promise.all(projects.map((r) => dataUri(r.owner.avatarUrl)));
mkdirSync('assets', { recursive: true });
// PREVIEW=1 skips animations so a screenshot shows the final state.
const still = (svg) => (process.env.PREVIEW ? svg.replace('</style>', '*{animation-duration:0s!important;animation-delay:0s!important;animation-iteration-count:1!important}</style>') : svg);
writeFileSync('assets/header.svg', still(header()));
writeFileSync('assets/stats.svg', still(stats(data)));
for (let i = 0; i < 6; i++) rmSync(`assets/project-${i + 1}.svg`, { force: true });
projects.forEach((r, i) => writeFileSync(`assets/project-${i + 1}.svg`, still(card(r, i, avatars[i]))));
const readme = readFileSync('README.md', 'utf8');
const marked = /(<!-- projects:start -->)[\s\S]*?(<!-- projects:end -->)/;
if (!marked.test(readme)) throw new Error('README.md is missing the project markers');
writeFileSync('README.md', readme.replace(marked, (_, a, b) => `${a}\n${grid(projects)}\n${b}`));
console.log(JSON.stringify({ ...data, weekly: data.weekly.length, projects: projects.map((r) => r.nameWithOwner) }, null, 2));
