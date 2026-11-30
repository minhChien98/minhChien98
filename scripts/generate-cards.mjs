// Generates profile dashboard SVG cards (light + dark) from the GitHub GraphQL API.
// Includes private repositories and private contributions, but only ever writes
// aggregate numbers — no private repository names leave the API response.
//
// Usage: GH_TOKEN=<token with repo scope> node scripts/generate-cards.mjs <outDir>

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const TOKEN = process.env.GH_TOKEN;
const OUT = process.argv[2] || "dist";
if (!TOKEN) {
  console.error("GH_TOKEN is not set");
  process.exit(1);
}

// ---------------------------------------------------------------- API
async function gql(query, variables = {}, attempt = 1) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "profile-cards" },
    body: JSON.stringify({ query, variables }),
  });
  const raw = await res.text();
  let json;
  try { json = JSON.parse(raw); } catch { json = null; }
  if (!res.ok || !json || json.errors) {
    if (attempt < 4 && (res.status >= 500 || !json)) {
      await new Promise((r) => setTimeout(r, 2000 * attempt));
      return gql(query, variables, attempt + 1);
    }
    throw new Error(`GraphQL ${res.status}: ${json ? JSON.stringify(json.errors || json) : raw.slice(0, 200)}`);
  }
  return json.data;
}

const MANIFESTS = {
  pkg: "package.json", pkgFe: "frontend/package.json", pkgBe: "backend/package.json",
  pkgClient: "client/package.json", pkgServer: "server/package.json", pkgWeb: "web/package.json",
  pkgApp: "app/package.json", pubspec: "pubspec.yaml", gomod: "go.mod", cargo: "Cargo.toml",
};
const manifestFields = Object.entries(MANIFESTS)
  .map(([alias, path]) => `${alias}: object(expression: "HEAD:${path}") { ... on Blob { text } }`)
  .join("\n");

async function fetchRepos() {
  const repos = [];
  let after = null;
  do {
    const d = await gql(
      `query($after: String) { viewer { repositories(first: 15, after: $after, isFork: false,
          ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]) {
        pageInfo { hasNextPage endCursor }
        nodes { isPrivate owner { login }
          languages(first: 20, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name } } }
          ${manifestFields} } } } }`,
      { after }
    );
    const page = d.viewer.repositories;
    repos.push(...page.nodes);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return repos;
}

async function fetchContributions() {
  const v = (await gql(`{ viewer { login name createdAt pullRequests { totalCount }
      contributionsCollection { contributionYears } } }`)).viewer;
  const years = [...v.contributionsCollection.contributionYears].sort();
  const perYear = [];
  const days = [];
  for (const y of years) {
    const d = await gql(
      `query($from: DateTime!, $to: DateTime!) { viewer { contributionsCollection(from: $from, to: $to) {
        contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } } } } }`,
      { from: `${y}-01-01T00:00:00Z`, to: `${y}-12-31T23:59:59Z` }
    );
    const cal = d.viewer.contributionsCollection.contributionCalendar;
    perYear.push({ year: y, total: cal.totalContributions });
    for (const w of cal.weeks) days.push(...w.contributionDays);
  }
  const last = (await gql(`{ viewer { contributionsCollection { contributionCalendar { totalContributions } } } }`))
    .viewer.contributionsCollection.contributionCalendar.totalContributions;
  return { user: v, perYear, days, lastYear: last };
}

// ---------------------------------------------------------------- Aggregation
const STACK_RULES = [
  ["Next.js", (d) => d.has("next")],
  ["React", (d) => d.has("react") && !d.has("react-native")],
  ["React Native", (d) => d.has("react-native")],
  ["Node.js + Express", (d) => d.has("express")],
  ["NestJS", (d) => d.has("@nestjs/core")],
  ["MongoDB", (d) => d.has("mongoose") || d.has("mongodb")],
  ["PostgreSQL", (d) => d.has("pg") || d.has("postgres") || d.has("@prisma/client") || d.has("prisma")],
  ["Tailwind CSS", (d) => d.has("tailwindcss")],
  ["Ant Design", (d) => d.has("antd")],
  ["React Query", (d) => d.has("@tanstack/react-query") || d.has("react-query")],
  ["Web3 (ethers / viem)", (d) => ["ethers", "web3", "viem", "wagmi", "@web3-react/core"].some((k) => d.has(k))],
  ["Telegram bots", (d) => ["telegraf", "node-telegram-bot-api", "grammy"].some((k) => d.has(k))],
  ["Socket.IO", (d) => d.has("socket.io") || d.has("socket.io-client")],
  ["AWS SDK", (d) => d.has("aws-sdk") || [...d].some((k) => k.startsWith("@aws-sdk/"))],
  ["AI / LLM integrations", (d) =>
    ["openai", "@anthropic-ai/sdk", "@google/generative-ai", "@google/genai", "ai", "langchain", "replicate",
     "@huggingface/inference", "@fal-ai/client", "@fal-ai/serverless-client", "groq-sdk", "@mistralai/mistralai", "ollama"]
      .some((k) => d.has(k)) || [...d].some((k) => k.startsWith("@ai-sdk/") || k.startsWith("@langchain/"))],
  ["Redux", (d) => d.has("redux") || d.has("@reduxjs/toolkit")],
  ["Vite", (d) => d.has("vite")],
  ["Firebase", (d) => d.has("firebase") || d.has("firebase-admin")],
  ["Supabase", (d) => d.has("@supabase/supabase-js")],
];

function depsOf(repo) {
  const deps = new Set();
  for (const k of Object.keys(MANIFESTS).filter((k) => k.startsWith("pkg"))) {
    const text = repo[k]?.text;
    if (!text) continue;
    try {
      const j = JSON.parse(text);
      for (const f of ["dependencies", "devDependencies"]) Object.keys(j[f] || {}).forEach((n) => deps.add(n));
    } catch {}
  }
  return deps;
}

function aggregate(repos, contrib, login) {
  const langBytes = new Map();
  const stack = new Map();
  for (const r of repos) {
    for (const e of r.languages.edges) langBytes.set(e.node.name, (langBytes.get(e.node.name) || 0) + e.size);
    const d = depsOf(r);
    const hit = new Set(STACK_RULES.filter(([, test]) => test(d)).map(([name]) => name));
    if (r.pubspec?.text) hit.add("Flutter");
    if (r.gomod?.text) hit.add("Go");
    if (r.cargo?.text) hit.add("Rust");
    for (const h of hit) stack.set(h, (stack.get(h) || 0) + 1);
  }
  const totalBytes = [...langBytes.values()].reduce((a, b) => a + b, 0) || 1;
  const langs = [...langBytes].sort((a, b) => b[1] - a[1]).map(([name, b]) => ({ name, pct: (b / totalBytes) * 100 }));

  // streaks over the full calendar
  const days = [...new Map(contrib.days.map((d) => [d.date, d.contributionCount]))].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  let longest = 0, run = 0;
  for (const [, c] of days) { run = c > 0 ? run + 1 : 0; longest = Math.max(longest, run); }
  const activeDays = days.filter(([, c]) => c > 0).length;

  const owned = repos.filter((r) => r.owner.login.toLowerCase() === login.toLowerCase());
  return {
    langs,
    stack: [...stack].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, n]) => ({ name, n })),
    totals: {
      allTime: contrib.perYear.reduce((a, y) => a + y.total, 0),
      lastYear: contrib.lastYear,
      projects: repos.length,
      privateProjects: repos.filter((r) => r.isPrivate).length,
      collabProjects: repos.length - owned.length,
      longestStreak: longest,
      activeDays,
      since: new Date(contrib.user.createdAt).getUTCFullYear(),
      prs: contrib.user.pullRequests.totalCount,
    },
    perYear: contrib.perYear,
  };
}

// ---------------------------------------------------------------- Rendering
const THEMES = {
  light: {
    bg: "#ffffff", border: "#d0d7de", text: "#1f2328", muted: "#59636e", grid: "#eaeef2", track: "#eef1f4",
    accent: "#257de0", accentSoft: "#9dc8f7", other: "#8c959f",
    series: ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2"],
    heroFrom: "#eef5ff", heroTo: "#ffffff", heroGlow: "#cce3fd",
  },
  dark: {
    bg: "#161b22", border: "#30363d", text: "#e6edf3", muted: "#8b949e", grid: "#21262d", track: "#21262d",
    accent: "#338ced", accentSoft: "#1b64be", other: "#6e7681",
    series: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef"],
    heroFrom: "#0d1b2e", heroTo: "#161b22", heroGlow: "#1757ac",
  },
};
const FONT = `font-family="-apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"`;
const MONO = `font-family="'Fira Code', Consolas, Menlo, monospace"`;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmt = (n) => n.toLocaleString("en-US");

function frame(t, w, h, title, body, subtitle = "") {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title || "GitHub overview")}">
<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="12" fill="${t.bg}" stroke="${t.border}"/>
<g ${FONT}>
${title ? `<text x="24" y="36" fill="${t.text}" font-size="15" font-weight="600">${esc(title)}</text>` : ""}
${subtitle ? `<text x="${w - 24}" y="36" fill="${t.muted}" font-size="12" text-anchor="end">${esc(subtitle)}</text>` : ""}
${body}
</g>
</svg>`;
}

function banner(t, a, user) {
  const w = 830, h = 190;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(user.name)}, Full-stack Developer">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${t.heroFrom}"/><stop offset="1" stop-color="${t.heroTo}"/></linearGradient>
  <radialGradient id="glow" cx="0.85" cy="0.15" r="0.6"><stop offset="0" stop-color="${t.heroGlow}" stop-opacity="0.6"/><stop offset="1" stop-color="${t.heroGlow}" stop-opacity="0"/></radialGradient>
  <pattern id="dots" width="18" height="18" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="${t.border}"/></pattern>
  <linearGradient id="fade" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#fff" stop-opacity="1"/></linearGradient>
  <mask id="m"><rect x="460" width="${w - 460}" height="${h}" fill="url(#fade)"/></mask>
  <clipPath id="clip"><rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="12"/></clipPath>
</defs>
<g clip-path="url(#clip)">
  <rect width="${w}" height="${h}" fill="url(#bg)"/>
  <rect width="${w}" height="${h}" fill="url(#dots)" mask="url(#m)"/>
  <rect width="${w}" height="${h}" fill="url(#glow)"/>
</g>
<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="12" fill="none" stroke="${t.border}"/>
<g ${FONT}>
  <text x="40" y="58" fill="${t.muted}" font-size="13" ${MONO}><tspan fill="${t.accent}">~/minhChien98</tspan> $ whoami</text>
  <text x="38" y="102" fill="${t.text}" font-size="40" font-weight="700" letter-spacing="-0.8">${esc(user.name)}</text>
  <text x="40" y="134" fill="${t.accent}" font-size="17" font-weight="600">Full-stack Developer  ·  TypeScript  ·  Next.js  ·  Node.js</text>
  <text x="40" y="160" fill="${t.muted}" font-size="13.5">Shipping web apps, AI products, bots &amp; Web3 tools since ${a.totals.since}<tspan fill="${t.accent}" dx="3">▍<animate attributeName="opacity" values="1;1;0;0" keyTimes="0;0.5;0.5;1" dur="1.1s" repeatCount="indefinite"/></tspan></text>
</g>
</svg>`;
}

function overview(t, a) {
  const w = 830, h = 124;
  const years = new Date().getUTCFullYear() - a.totals.since;
  const tiles = [
    [fmt(a.totals.projects), "projects", `${a.totals.privateProjects} private · ${a.totals.collabProjects} with teams`],
    [`${years}+ years`, "building software", `since ${a.totals.since}`],
    [String(a.stack.length), "frameworks & tools", "used across real projects"],
    [fmt(a.totals.lastYear), "contributions", "in the last 12 months"],
    [fmt(a.totals.allTime), "total contributions", "public + private"],
  ];
  const tw = (w - 48) / tiles.length;
  const body = tiles
    .map(([v, label, sub], i) => {
      const x = 24 + i * tw;
      return `${i ? `<line x1="${x}" y1="26" x2="${x}" y2="${h - 26}" stroke="${t.grid}" stroke-width="1"/>` : ""}
<text x="${x + 16}" y="56" fill="${t.text}" font-size="28" font-weight="700" letter-spacing="-0.5">${esc(v)}</text>
<text x="${x + 16}" y="78" fill="${t.text}" font-size="13" font-weight="600">${esc(label)}</text>
<text x="${x + 16}" y="96" fill="${t.muted}" font-size="11.5">${esc(sub)}</text>`;
    })
    .join("\n");
  return frame(t, w, h, "", body);
}

function languages(t, a) {
  const w = 410, h = 280, x0 = 24, bw = w - 48;
  const top = a.langs.slice(0, 7);
  const rest = a.langs.slice(7).reduce((s, l) => s + l.pct, 0);
  const items = top.map((l, i) => ({ ...l, color: t.series[i] }));
  if (rest > 0.05) items.push({ name: "Other", pct: rest, color: t.other });
  let x = x0;
  const gap = 2;
  const usable = bw - gap * (items.length - 1);
  const segs = items
    .map((it) => {
      const sw = Math.max(2, (it.pct / 100) * usable);
      const s = `<rect x="${x.toFixed(1)}" y="58" width="${sw.toFixed(1)}" height="12" fill="${it.color}"/>`;
      x += sw + gap;
      return s;
    })
    .join("");
  const bar = `<clipPath id="lb"><rect x="${x0}" y="58" width="${bw}" height="12" rx="4"/></clipPath><g clip-path="url(#lb)">${segs}</g>`;
  const colW = bw / 2;
  const legend = items
    .map((it, i) => {
      const cx = x0 + (i % 2) * colW, cy = 106 + Math.floor(i / 2) * 42;
      return `<rect x="${cx}" y="${cy - 10}" width="10" height="10" rx="3" fill="${it.color}"/>
<text x="${cx + 18}" y="${cy}" fill="${t.text}" font-size="13" font-weight="600">${esc(it.name)}</text>
<text x="${cx + 18}" y="${cy + 17}" fill="${t.muted}" font-size="12">${it.pct.toFixed(1)}%</text>`;
    })
    .join("\n");
  return frame(t, w, h, "Languages", bar + legend, `across ${a.totals.projects} projects`);
}

function activity(t, a) {
  const w = 410, h = 280, left = 24, right = w - 24, top = 78, bottom = h - 40;
  const ys = a.perYear;
  const max = Math.max(...ys.map((y) => y.total), 1);
  const step = (right - left) / ys.length;
  const bwid = Math.min(26, step - 10);
  const best = ys.reduce((b, y) => (y.total > b.total ? y : b), ys[0]);
  const bars = ys
    .map((y, i) => {
      const cx = left + step * i + step / 2;
      const bh = y.total > 0 ? Math.max(3, ((bottom - top) * y.total) / max) : 0;
      const isBest = y.year === best.year;
      const fill = isBest ? t.accent : t.accentSoft;
      const r = Math.min(4, bh / 2, bwid / 2);
      const x = cx - bwid / 2, yTop = bottom - bh;
      const path = bh > 0
        ? `<path d="M${x},${bottom} V${yTop + r} Q${x},${yTop} ${x + r},${yTop} H${x + bwid - r} Q${x + bwid},${yTop} ${x + bwid},${yTop + r} V${bottom} Z" fill="${fill}"/>`
        : "";
      return `${path}
<text x="${cx}" y="${yTop - 7}" fill="${isBest ? t.text : t.muted}" font-size="11" ${isBest ? 'font-weight="700"' : ""} text-anchor="middle">${fmt(y.total)}</text>
<text x="${cx}" y="${bottom + 18}" fill="${t.muted}" font-size="11" text-anchor="middle">${y.year}</text>`;
    })
    .join("\n");
  const base = `<line x1="${left}" y1="${bottom + 0.5}" x2="${right}" y2="${bottom + 0.5}" stroke="${t.border}"/>`;
  return frame(t, w, h, "Contributions per year", base + bars, "public + private");
}

function stackCard(t, a) {
  const items = a.stack.slice(0, 12);
  const w = 830, rowH = 32, cols = 2, rows = Math.ceil(items.length / cols);
  const h = 66 + rows * rowH + 8;
  const colW = (w - 48 - 40) / cols;
  const labelW = 150, max = Math.max(...items.map((i) => i.n), 1);
  const body = items
    .map((it, i) => {
      const col = Math.floor(i / rows), row = i % rows;
      const x = 24 + col * (colW + 40), y = 64 + row * rowH;
      const barMax = colW - labelW - 78;
      const bw = Math.max(4, (barMax * it.n) / max);
      return `<text x="${x}" y="${y + 9}" fill="${t.text}" font-size="13">${esc(it.name)}</text>
<rect x="${x + labelW}" y="${y}" width="${barMax}" height="10" rx="4" fill="${t.track}"/>
<rect x="${x + labelW}" y="${y}" width="${bw.toFixed(1)}" height="10" rx="4" fill="${t.accent}"/>
<text x="${x + labelW + barMax + 10}" y="${y + 9}" fill="${t.muted}" font-size="12">${it.n} ${it.n === 1 ? "project" : "projects"}</text>`;
    })
    .join("\n");
  return frame(t, w, h, "What I build with", body, "detected from dependencies in every repo I work on");
}

// ---------------------------------------------------------------- Main
const [repos, contrib] = await Promise.all([fetchRepos(), fetchContributions()]);
const a = aggregate(repos, contrib, contrib.user.login);
mkdirSync(OUT, { recursive: true });
for (const [mode, t] of Object.entries(THEMES)) {
  const sfx = mode === "dark" ? "-dark" : "";
  writeFileSync(join(OUT, `banner${sfx}.svg`), banner(t, a, contrib.user));
  writeFileSync(join(OUT, `overview${sfx}.svg`), overview(t, a));
  writeFileSync(join(OUT, `languages${sfx}.svg`), languages(t, a));
  writeFileSync(join(OUT, `activity${sfx}.svg`), activity(t, a));
  writeFileSync(join(OUT, `stack${sfx}.svg`), stackCard(t, a));
}
console.log(JSON.stringify({ totals: a.totals, perYear: a.perYear, langs: a.langs.slice(0, 9), stack: a.stack }));
