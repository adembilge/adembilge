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
          nodes { ... on PullRequest { repository { owner { avatarUrl(size: 96) } nameWithOwner description stargazerCount forkCount primaryLanguage { name color } } } }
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

// Shared surface: obsidian card, drifting light, fine grain of stars, hairline border with a travelling glint.
function surface(W, H, { rx = 22, seed = 3, stars = 40, delay = 0 } = {}) {
  const rnd = random(seed);
  const dust = [];
  for (let k = 0; k < stars; k++) {
    dust.push(`<circle cx="${(rnd() * W).toFixed(0)}" cy="${(rnd() * H).toFixed(0)}" r="${(0.6 + rnd() * 0.9).toFixed(1)}" fill="${k % 4 === 0 ? C.gold : C.fg}" class="tw" style="animation-delay:-${(rnd() * 6).toFixed(2)}s;animation-duration:${(3 + rnd() * 4).toFixed(2)}s"/>`);
  }
  const css = `.tw{opacity:0;animation:tw 5s ease-in-out infinite}
.a1{animation:a1 16s ease-in-out infinite alternate}
.a2{animation:a2 21s ease-in-out infinite alternate}
.glint{stroke-dasharray:130 870;animation:run 9s linear -${delay}s infinite}
@keyframes tw{0%,100%{opacity:0}50%{opacity:.65}}
@keyframes a1{to{transform:translate(${(W * 0.16).toFixed(0)}px,${(H * 0.14).toFixed(0)}px)}}
@keyframes a2{to{transform:translate(-${(W * 0.18).toFixed(0)}px,-${(H * 0.12).toFixed(0)}px)}}
@keyframes run{from{stroke-dashoffset:1000}to{stroke-dashoffset:0}}`;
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
  const rim = `<rect x=".75" y=".75" width="${W - 1.5}" height="${H - 1.5}" rx="${rx}" fill="none" stroke="url(#rim)" stroke-width="1.2"/>
<rect x=".75" y=".75" width="${W - 1.5}" height="${H - 1.5}" rx="${rx}" pathLength="1000" fill="none" stroke="${C.goldHi}" stroke-width="1.4" stroke-linecap="round" opacity=".75" class="glint"/>`;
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
  const W = 1280, H = 400;
  const s = surface(W, H, { seed: 41, stars: 70 });

  // Silk ribbons along the lower third.
  const ribbons = [];
  for (let n = 0; n < 14; n++) {
    const pts = [];
    for (let k = -2; k <= 14; k++) {
      const x = (k / 12) * W;
      pts.push([x, 346 + Math.sin(k * 0.82 + n * 0.17) * (24 + n * 1.6) + n * 3.2 - 22]);
    }
    ribbons.push(`<path d="${smooth(pts)}" fill="none" stroke="url(#silk)" stroke-width=".8" opacity="${(0.12 + (n % 7) * 0.055).toFixed(2)}" class="sway" style="animation-delay:-${(n * 0.45).toFixed(2)}s"/>`);
  }

  // Orbit system: a core with agents circling it on tilted rings.
  const cx = 985, cy = 188;
  const orbits = [
    { rx: 112, ry: 38, rot: -18, dur: 9, color: C.goldHi, r: 4.5 },
    { rx: 168, ry: 62, rot: 14, dur: 15, color: C.ice, r: 3.6 },
    { rx: 220, ry: 92, rot: -8, dur: 23, color: C.fg, r: 2.8 },
  ]
    .map((o, i) => {
      const path = `M${-o.rx},0 a${o.rx},${o.ry} 0 1,0 ${2 * o.rx},0 a${o.rx},${o.ry} 0 1,0 ${-2 * o.rx},0`;
      const body = (begin) => `<g><animateMotion dur="${o.dur}s" begin="-${begin}s" repeatCount="indefinite" path="${path}"/><circle r="${o.r * 3.4}" fill="${o.color}" opacity=".14"/><circle r="${o.r}" fill="${o.color}"/></g>`;
      return `<g transform="translate(${cx} ${cy}) rotate(${o.rot})">
<path d="${path}" fill="none" stroke="url(#ring)" stroke-width="1"/>
<path d="${path}" pathLength="1000" fill="none" stroke="${o.color}" stroke-width="1.3" stroke-linecap="round" opacity=".7" class="arc" style="animation-duration:${o.dur * 0.8}s"/>
${body(i * 2.1)}${i ? body(i * 2.1 + o.dur / 2) : ''}
</g>`;
    })
    .join('\n');

  const lines = ['Building agents that use tools.', 'Shipping the software around LLMs.', 'Turning ideas into code.'];
  const typed = lines
    .map((t, i) => `<text class="line" style="animation-delay:${i * 4}s" x="82" y="270" fill="${C.soft}" font-family="${SERIF}" font-style="italic" font-size="23">${esc(t)}</text>`)
    .join('');
  const name = (fill, extra = '') => `<text x="76" y="190" fill="${fill}" font-family="${SERIF}" font-size="96" letter-spacing="-2" ${extra}>Adem Bilge</text>`;

  const css = `${s.css}
.sway{animation:sway 7s ease-in-out infinite alternate}
.arc{stroke-dasharray:150 850;animation:run 10s linear infinite}
.core{transform-box:fill-box;transform-origin:center;animation:core 4s ease-in-out infinite}
.wave{transform-box:fill-box;transform-origin:center;opacity:0;animation:wave 4s ease-out infinite}
.sheen{animation:sheen 7s ease-in-out infinite}
.line{opacity:0;animation:cycle 12s infinite both}
.rise{animation:rise 1.2s cubic-bezier(.2,.7,.2,1) both}
.d1{animation-delay:.15s}.d2{animation-delay:.3s}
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
<g class="rise"><line x1="80" y1="86" x2="124" y2="86" stroke="url(#gold)" stroke-width="1.5"/><text x="138" y="91" fill="${C.gold}" font-family="${SANS}" font-size="14" letter-spacing="5">AI ENGINEER · MILAN</text></g>
<g class="rise d1">${name('url(#metal)')}<g clip-path="url(#name)"><g class="sheen"><rect x="40" y="90" width="150" height="140" fill="url(#light)"/></g></g></g>
<g class="rise d2">${typed}</g>
${s.rim}`;
  return svgDoc(W, H, 'Adem Bilge, AI Engineer in Milan', css, defs, body);
}

function stats(s) {
  const W = 1280, H = 460;
  const sf = surface(W, H, { seed: 11, stars: 46, delay: 3 });
  const label = (x, y, t, anchor = 'start') => `<text x="${x}" y="${y}" text-anchor="${anchor}" fill="${C.weak}" font-family="${SANS}" font-size="12" letter-spacing="3">${esc(t.toUpperCase())}</text>`;
  const rule = (x1, y1, x2, y2) => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#fff" stroke-opacity=".08"/>`;

  const tiles = [
    { label: 'Pull requests', value: fmt(s.prs), note: 'opened, all time' },
    { label: 'Contributed to', value: fmt(s.contributedTo), note: 'other repositories' },
    { label: 'Stars', value: fmt(s.stars), note: 'on public repos' },
    { label: 'Issues', value: fmt(s.issues), note: 'opened, all time' },
  ]
    .map((t, i) => {
      const x = 450 + (i % 2) * 190, y = 72 + Math.floor(i / 2) * 112;
      return `<g class="in" style="animation-delay:${0.2 + i * 0.12}s">
${label(x, y, t.label)}
<text x="${x - 2}" y="${y + 48}" fill="${C.fg}" font-family="${SERIF}" font-size="42">${esc(t.value)}</text>
<text x="${x}" y="${y + 70}" fill="${C.weak}" font-family="${SANS}" font-size="12" opacity=".75">${esc(t.note)}</text>
</g>`;
    })
    .join('\n');

  // Streak dial.
  const cx = 944, cy = 156, r = 76;
  const circ = 2 * Math.PI * r;
  const ratio = s.longest.len ? Math.min(1, s.current.len / s.longest.len) : 0;
  const ticks = [];
  for (let k = 0; k < 72; k++) {
    const a = (k / 72) * 2 * Math.PI - Math.PI / 2;
    const r1 = r + 13, r2 = r + (k % 6 === 0 ? 22 : 17);
    ticks.push(`<line x1="${(cx + r1 * Math.cos(a)).toFixed(1)}" y1="${(cy + r1 * Math.sin(a)).toFixed(1)}" x2="${(cx + r2 * Math.cos(a)).toFixed(1)}" y2="${(cy + r2 * Math.sin(a)).toFixed(1)}" stroke="${C.gold}" class="tick" style="animation-delay:-${((72 - k) / 12).toFixed(2)}s"/>`);
  }
  const curRange = s.current.len ? `${fmtDate(s.current.start)} – ${fmtDate(s.current.end)}` : 'starts with the next commit';
  const longRange = s.longest.len ? `${fmtDate(s.longest.start)} – ${fmtDate(s.longest.end)}` : '';

  // Last 52 weeks as slender columns.
  const sx = 64, sw = 1152, base = 410, sh = 74;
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
  const total = (fill) => `<text x="60" y="190" fill="${fill}" font-family="${SERIF}" font-size="104" letter-spacing="-3">${esc(fmt(s.total))}</text>`;
  const defs = `${sf.defs}
<linearGradient id="bar" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="${base - sh}" y2="${base}"><stop offset="0" stop-color="${C.goldHi}"/><stop offset=".55" stop-color="${C.gold}"/><stop offset="1" stop-color="#5b4a31"/></linearGradient>
<linearGradient id="light" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
<clipPath id="total">${total('#000')}</clipPath>`;
  const body = `${sf.back}
<g class="in">${label(64, 72, 'Total contributions')}${total('url(#gold)')}<g clip-path="url(#total)"><g class="sheen"><rect x="0" y="90" width="110" height="130" fill="url(#light)" opacity=".8"/></g></g>
<text x="64" y="232" fill="${C.soft}" font-family="${SERIF}" font-style="italic" font-size="18">since ${esc(s.since)}</text></g>
${rule(406, 60, 406, 262)}
${tiles}
${rule(810, 60, 810, 262)}
<g class="in" style="animation-delay:.35s">
${ticks.join('')}
<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#fff" stroke-opacity=".07" stroke-width="5"/>
<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="url(#gold)" stroke-width="5" stroke-linecap="round" transform="rotate(-90 ${cx} ${cy})" class="arc"/>
<g class="orbit"><circle cx="${cx}" cy="${cy - r}" r="10" fill="${C.goldHi}" opacity=".18"/><circle cx="${cx}" cy="${cy - r}" r="3" fill="#fff"/></g>
<text x="${cx}" y="${cy + 12}" text-anchor="middle" fill="${C.fg}" font-family="${SERIF}" font-size="52">${s.current.len}</text>
<text x="${cx}" y="${cy + 36}" text-anchor="middle" fill="${C.weak}" font-family="${SANS}" font-size="10" letter-spacing="3">DAY STREAK</text>
</g>
<g class="in" style="animation-delay:.55s">
${label(1066, 108, 'Current')}
<text x="1066" y="131" fill="${C.soft}" font-family="${SANS}" font-size="12">${esc(curRange)}</text>
${rule(1066, 154, 1216, 154)}
${label(1066, 186, 'Longest')}
<text x="1066" y="217" fill="${C.goldHi}" font-family="${SERIF}" font-size="28">${s.longest.len} days</text>
<text x="1066" y="238" fill="${C.weak}" font-family="${SANS}" font-size="11">${esc(longRange)}</text>
</g>
${rule(64, 290, 1216, 290)}
${label(64, 320, 'Last 52 weeks')}
<text x="1216" y="320" text-anchor="end" fill="${C.weak}" font-family="${SANS}" font-size="12" letter-spacing="3">PEAK ${max} / WEEK</text>
${bars}
<text x="1216" y="438" text-anchor="end" fill="${C.weak}" font-family="${SANS}" font-size="11" opacity=".6">updated ${esc(s.updated)}</text>
${sf.rim}`;
  return svgDoc(W, H, 'Contribution statistics', css, defs, body);
}

// Greedy word wrap into at most `max` lines.
function wrap(text, width, max) {
  const out = [''];
  for (const word of String(text || '').split(/\s+/)) {
    const cur = out[out.length - 1];
    if (!cur) out[out.length - 1] = word;
    else if (cur.length + word.length + 1 <= width) out[out.length - 1] = `${cur} ${word}`;
    else if (out.length < max) out.push(word);
    else { out[out.length - 1] = `${cur.replace(/[,.;:]$/, '')}…`; break; }
  }
  return out;
}

const short = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(n));

// SVGs shown through <img> cannot load remote files, so the owner's avatar is embedded.
async function dataUri(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'profile-cards' } });
  if (!res.ok) throw new Error(`avatar ${res.status}`);
  return `data:${res.headers.get('content-type')};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
}

function card(r, i, avatar) {
  const W = 300, H = 210;
  const sf = surface(W, H, { rx: 16, seed: 101 + i * 13, stars: 9, delay: i * 1.4 });
  const [owner, name] = r.nameWithOwner.split('/');
  const title = wrap(name.replace(/-/g, '- '), 25, 2).map((l) => l.replace(/- /g, '-'));
  const titleSvg = title
    .map((l, k) => `<text x="20" y="${92 + k * 23}" fill="${C.fg}" font-family="${SERIF}" font-size="${title.length > 1 ? 19 : 23}">${esc(l)}</text>`)
    .join('');
  const dy = 118 + (title.length - 1) * 22;
  const desc = wrap(r.description, 43, title.length > 1 ? 2 : 3)
    .map((l, k) => `<text x="20" y="${dy + k * 16}" fill="${C.weak}" font-family="${SANS}" font-size="11.5">${esc(l)}</text>`)
    .join('');
  const lang = r.primaryLanguage;
  const css = `${sf.css}
.dot{animation:dot 2.8s ease-in-out infinite}
@keyframes dot{50%{opacity:.3}}`;
  const defs = `${sf.defs}
<clipPath id="av"><circle cx="36" cy="36" r="16"/></clipPath>`;
  const body = `${sf.back}
<image x="20" y="20" width="32" height="32" clip-path="url(#av)" href="${avatar}"/>
<circle cx="36" cy="36" r="17" fill="none" stroke="url(#gold)" stroke-width="1"/>
<text x="62" y="40" fill="${C.soft}" font-family="${SANS}" font-size="11.5">${esc(owner.length > 20 ? `${owner.slice(0, 19)}…` : owner)}</text>
<text x="${W - 20}" y="40" text-anchor="end" fill="${C.fg}" font-family="${SANS}" font-size="12"><tspan fill="${C.goldHi}">★</tspan> ${short(r.stargazerCount)}</text>
${titleSvg}
${desc}
<line x1="20" y1="171" x2="${W - 20}" y2="171" stroke="#fff" stroke-opacity=".08"/>
${lang ? `<circle cx="24" cy="189" r="4" fill="${lang.color || C.weak}"/><text x="35" y="193" fill="${C.soft}" font-family="${SANS}" font-size="11">${esc(lang.name)}</text>` : ''}
<circle cx="${W - 98}" cy="189" r="3" fill="${C.goldHi}" class="dot"/>
<text x="${W - 20}" y="193" text-anchor="end" fill="${C.goldHi}" font-family="${SANS}" font-size="10" letter-spacing="1.6">${r.merged} MERGED</text>
${sf.rim}`;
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
