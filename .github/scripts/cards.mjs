// Generates assets/header.svg and assets/stats.svg from the GitHub GraphQL API.
// Usage: GITHUB_TOKEN=... PROFILE_USER=... node .github/scripts/cards.mjs
import { mkdirSync, writeFileSync } from 'node:fs';

const TOKEN = process.env.GITHUB_TOKEN;
const LOGIN = process.env.PROFILE_USER || 'adembilge';
if (!TOKEN) throw new Error('GITHUB_TOKEN is required');

// Palette matches the 3D contribution graph (night-view).
const C = {
  bg: '#00000f',
  panel: '#05061a',
  line: '#161a3a',
  fg: '#eeeeff',
  weak: '#8a8fb5',
  blue: 'rgb(25,165,240)',
  blueDim: 'rgb(25,90,210)',
  gold: 'rgb(255,200,55)',
};
const SANS = `'Segoe UI', Ubuntu, 'Helvetica Neue', Helvetica, Arial, sans-serif`;
const MONO = `'JetBrains Mono', 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace`;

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

function header() {
  const W = 1280, H = 300;
  // Deterministic "weak signal": low noise with a few clear peaks.
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const pts = [];
  const peaks = [{ x: 0.62, h: 70 }, { x: 0.74, h: 38 }, { x: 0.86, h: 55 }];
  for (let k = 0; k <= 160; k++) {
    const t = k / 160;
    let y = Math.sin(t * 38) * 4 + (rnd() - 0.5) * 9;
    for (const p of peaks) y -= p.h * Math.exp(-((t - p.x) ** 2) / 0.00018);
    pts.push([40 + t * (W - 80), 222 + y]);
  }
  const wave = smooth(pts);
  const dots = [];
  for (let x = 40; x <= W - 40; x += 32) for (let y = 30; y <= H - 30; y += 32) dots.push(`<circle cx="${x}" cy="${y}" r="1" fill="${C.line}"/>`);
  const peakMarks = peaks
    .map((p) => {
      const x = 40 + p.x * (W - 80), y = 222 - p.h - 4;
      return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="${C.gold}" class="pulse"/>`;
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<style>
.wave{stroke-dasharray:2600;stroke-dashoffset:2600;animation:draw 3.2s ease-out forwards}
.glow{opacity:0;animation:fade 1.2s ease-out 2.4s forwards}
.pulse{opacity:0;animation:fade .6s ease-out 2.8s forwards, pulse 2.4s ease-in-out 3.4s infinite}
.rise{opacity:0;animation:fade 1s ease-out .2s forwards}
@keyframes draw{to{stroke-dashoffset:0}}
@keyframes fade{to{opacity:1}}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}
</style>
<defs>
<linearGradient id="wg" x1="0" x2="1"><stop offset="0" stop-color="${C.blueDim}" stop-opacity=".25"/><stop offset=".55" stop-color="${C.blue}"/><stop offset="1" stop-color="${C.gold}"/></linearGradient>
<filter id="blur"><feGaussianBlur stdDeviation="6"/></filter>
</defs>
<rect width="${W}" height="${H}" rx="18" fill="${C.bg}"/>
${dots.join('')}
<g class="rise">
<text x="62" y="128" fill="${C.fg}" font-family="${SANS}" font-size="60" font-weight="700" letter-spacing="-1">Adem Bilge</text>
<text x="64" y="166" fill="${C.weak}" font-family="${SANS}" font-size="21">AI Engineer <tspan fill="${C.blue}">/</tspan> Milan</text>
</g>
<path d="${wave}" fill="none" stroke="url(#wg)" stroke-width="7" filter="url(#blur)" class="glow"/>
<path d="${wave}" fill="none" stroke="url(#wg)" stroke-width="2.2" stroke-linecap="round" class="wave"/>
${peakMarks}
</svg>`;
}

function stats(s) {
  const W = 1280, H = 420;
  const tiles = [
    { label: 'Total contributions', value: fmt(s.total), note: `since ${s.since}` },
    { label: 'Total stars', value: fmt(s.stars), note: 'on public repos' },
    { label: 'Pull requests', value: fmt(s.prs), note: 'opened, all time' },
    { label: 'Issues', value: fmt(s.issues), note: 'opened, all time' },
    { label: 'Contributed to', value: fmt(s.contributedTo), note: 'other repositories' },
  ];
  // Two wide tiles on top, three narrow ones below, both rows the same total width.
  const tx = 56, ty = 92, th = 118, gap = 22, rowW = 682;
  const tileSvg = tiles
    .map((t, i) => {
      const top = i < 2, cols = top ? 2 : 3, k = top ? i : i - 2;
      const tw = (rowW - gap * (cols - 1)) / cols;
      const x = tx + k * (tw + gap), y = ty + (top ? 0 : th + gap);
      return `<g class="in" style="animation-delay:${0.15 + i * 0.12}s">
<rect x="${x}" y="${y}" width="${tw}" height="${th}" rx="12" fill="${C.panel}" stroke="${C.line}"/>
<rect x="${x}" y="${y + 22}" width="3" height="${th - 44}" rx="1.5" fill="${C.blue}"/>
<text x="${x + 26}" y="${y + 38}" fill="${C.weak}" font-family="${MONO}" font-size="13" letter-spacing="1.5">${esc(t.label.toUpperCase())}</text>
<text x="${x + 24}" y="${y + 84}" fill="${C.fg}" font-family="${SANS}" font-size="42" font-weight="700">${esc(t.value)}</text>
<text x="${x + 26}" y="${y + 104}" fill="${C.weak}" font-family="${SANS}" font-size="13" opacity=".7">${esc(t.note)}</text>
</g>`;
    })
    .join('');

  // Streak dial.
  const cx = 930, cy = 210, r = 92;
  const circ = 2 * Math.PI * r;
  const ratio = s.longest.len ? Math.min(1, s.current.len / s.longest.len) : 0;
  const ticks = [];
  for (let k = 0; k < 60; k++) {
    const a = (k / 60) * 2 * Math.PI - Math.PI / 2;
    const r1 = r + 16, r2 = r + (k % 5 === 0 ? 26 : 21);
    ticks.push(`<line x1="${(cx + r1 * Math.cos(a)).toFixed(1)}" y1="${(cy + r1 * Math.sin(a)).toFixed(1)}" x2="${(cx + r2 * Math.cos(a)).toFixed(1)}" y2="${(cy + r2 * Math.sin(a)).toFixed(1)}" stroke="${C.line}" stroke-width="2"/>`);
  }
  const curRange = s.current.len ? `${fmtDate(s.current.start)} - ${fmtDate(s.current.end)}` : 'starts with the next commit';
  const longRange = s.longest.len ? `${fmtDate(s.longest.start)} - ${fmtDate(s.longest.end)}` : '';

  // Signal line of the last 52 weeks.
  const sx = 56, sw = 1168, sy = 382, sh = 46;
  const max = Math.max(1, ...s.weekly);
  const pts = s.weekly.map((v, k) => [sx + (k / Math.max(1, s.weekly.length - 1)) * sw, sy - Math.sqrt(v / max) * sh]);
  const line = pts.length > 1 ? smooth(pts) : `M${sx},${sy} L${sx + sw},${sy}`;
  const area = `${line} L${sx + sw},${sy} L${sx},${sy} Z`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H + 30}" viewBox="0 0 ${W} ${H + 30}">
<style>
.in{opacity:0;animation:in .7s ease-out forwards}
.arc{stroke-dasharray:${circ.toFixed(1)};stroke-dashoffset:${circ.toFixed(1)};animation:arc 1.6s ease-out .5s forwards}
.sig{stroke-dasharray:3000;stroke-dashoffset:3000;animation:sig 2.4s ease-out .6s forwards}
@keyframes in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes arc{to{stroke-dashoffset:${(circ * (1 - ratio)).toFixed(1)}}}
@keyframes sig{to{stroke-dashoffset:0}}
</style>
<defs>
<linearGradient id="ag" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${C.blue}"/><stop offset="1" stop-color="${C.gold}"/></linearGradient>
<linearGradient id="fg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${C.blue}" stop-opacity=".28"/><stop offset="1" stop-color="${C.blue}" stop-opacity="0"/></linearGradient>
</defs>
<rect width="${W}" height="${H + 30}" rx="18" fill="${C.bg}"/>
<text x="58" y="56" fill="${C.gold}" font-family="${MONO}" font-size="15" letter-spacing="4">READINGS</text>
<text x="${W - 56}" y="56" text-anchor="end" fill="${C.weak}" font-family="${MONO}" font-size="13" opacity=".7">updated ${esc(s.updated)}</text>
${tileSvg}
<g class="in" style="animation-delay:.4s">
${ticks.join('')}
<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${C.line}" stroke-width="10"/>
<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="url(#ag)" stroke-width="10" stroke-linecap="round" transform="rotate(-90 ${cx} ${cy})" class="arc"/>
<text x="${cx}" y="${cy + 14}" text-anchor="middle" fill="${C.fg}" font-family="${SANS}" font-size="56" font-weight="700">${s.current.len}</text>
<text x="${cx}" y="${cy + 42}" text-anchor="middle" fill="${C.weak}" font-family="${MONO}" font-size="12" letter-spacing="2">DAY STREAK</text>
</g>
<g class="in" style="animation-delay:.6s">
<text x="1088" y="168" fill="${C.weak}" font-family="${MONO}" font-size="12" letter-spacing="1.5">CURRENT</text>
<text x="1088" y="190" fill="${C.fg}" font-family="${SANS}" font-size="14">${esc(curRange)}</text>
<text x="1088" y="236" fill="${C.weak}" font-family="${MONO}" font-size="12" letter-spacing="1.5">LONGEST</text>
<text x="1088" y="262" fill="${C.gold}" font-family="${SANS}" font-size="22" font-weight="700">${s.longest.len} days</text>
<text x="1088" y="282" fill="${C.weak}" font-family="${SANS}" font-size="12">${esc(longRange)}</text>
</g>
<line x1="${sx}" y1="${sy}" x2="${sx + sw}" y2="${sy}" stroke="${C.line}"/>
<path d="${area}" fill="url(#fg)" class="in" style="animation-delay:1.4s"/>
<path d="${line}" fill="none" stroke="${C.blue}" stroke-width="2" stroke-linecap="round" class="sig"/>
<text x="${sx}" y="${sy + 26}" fill="${C.weak}" font-family="${MONO}" font-size="11" letter-spacing="1.5" opacity=".7">LAST 52 WEEKS</text>
<text x="${sx + sw}" y="${sy + 26}" text-anchor="end" fill="${C.weak}" font-family="${MONO}" font-size="11" letter-spacing="1.5" opacity=".7">PEAK ${max} / WEEK</text>
</svg>`;
}

const data = await collect();
mkdirSync('assets', { recursive: true });
// PREVIEW=1 skips animations so a screenshot shows the final state.
const still = (svg) => (process.env.PREVIEW ? svg.replace('</style>', '*{animation-duration:0s!important;animation-delay:0s!important;animation-iteration-count:1!important}</style>') : svg);
writeFileSync('assets/header.svg', still(header()));
writeFileSync('assets/stats.svg', still(stats(data)));
console.log(JSON.stringify({ ...data, weekly: data.weekly.length }, null, 2));
