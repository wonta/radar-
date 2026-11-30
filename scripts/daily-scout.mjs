import fs from 'node:fs';
import path from 'node:path';
import {issuePage, archivePath, validRepo} from './site.mjs';
import {flagForRepo} from './flags.mjs';

// Metadata-only radar. No LLM, README rewriting or external translation service.
// Existing dated HTML archives are immutable.
const token = process.env.GITHUB_TOKEN;
if (!token) throw Error('GITHUB_TOKEN is required');
const now = new Date();
const format = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Tokyo', year:'numeric', month:'2-digit', day:'2-digit'});
const date = format.format(now);
const target = archivePath(date);
if (fs.existsSync(target)) {
  console.log('Daily archive already exists; leaving it unchanged: ' + target);
  process.exit(0);
}
const headers = {
  Authorization: 'Bearer ' + token,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'radar-metadata-scout'
};
async function api(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(url, {headers, signal: AbortSignal.timeout(20000)});
    if (response.ok) return response.json();
    const retryable = [429, 500, 502, 503, 504].includes(response.status) ||
      (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
    const detail = (await response.text()).slice(0, 200);
    if (!retryable || attempt === 2) throw Error('GitHub API ' + response.status + ' ' + detail);
    await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 2500));
  }
}
const history = new Set();
for (const year of fs.readdirSync('archive').filter(x => /^\d{4}$/.test(x))) {
  for (const month of fs.readdirSync(path.join('archive', year)).filter(x => /^(0[1-9]|1[0-2])$/.test(x))) {
    for (const file of fs.readdirSync(path.join('archive', year, month)).filter(x => /^\d{2}\.html$/.test(x))) {
      const html = fs.readFileSync(path.join('archive', year, month, file), 'utf8');
      for (const hit of html.matchAll(/<article class="project"[^>]*data-repo="([^"]+)"/g))
        history.add(hit[1].toLowerCase());
    }
  }
}
const daysAgo = days => new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
const searches = [
  {query:'created:>=' + daysAgo(14) + ' stars:>=20', sort:'stars'},
  {query:'pushed:>=' + daysAgo(4) + ' stars:>=250', sort:'updated'},
  {query:'topic:self-hosted pushed:>=' + daysAgo(14) + ' stars:>=50', sort:'updated'},
  {query:'topic:cli pushed:>=' + daysAgo(14) + ' stars:>=50', sort:'updated'},
  {query:'topic:ai-agent pushed:>=' + daysAgo(14) + ' stars:>=40', sort:'updated'},
  {query:'topic:android pushed:>=' + daysAgo(14) + ' stars:>=50', sort:'updated'},
  {query:'topic:japanese pushed:>=' + daysAgo(14) + ' stars:>=10', sort:'updated'},
  {query:'topic:chinese pushed:>=' + daysAgo(14) + ' stars:>=10', sort:'updated'}
];
const candidates = new Map();
let successfulSearches = 0;
for (const search of searches) {
  const url = 'https://api.github.com/search/repositories?q=' +
    encodeURIComponent(search.query) + '&sort=' + search.sort + '&order=desc&per_page=75';
  try {
    const result = await api(url);
    successfulSearches++;
    for (const repo of result.items || []) {
      const id = String(repo.full_name || '').toLowerCase();
      const description = String(repo.description || '').trim();
      if (!validRepo(repo.full_name) || history.has(id) || candidates.has(id) ||
          repo.fork || repo.archived || repo.disabled || repo.private || repo.is_template ||
          !description || description.length < 20 ||
          !Number.isFinite(repo.stargazers_count) || repo.stargazers_count < 10 ||
          Number(repo.size || 0) < 15) continue;
      // Discard lists, prompts and obvious marketing-only entries.
      if (/^(?:awesome[-_ ]|prompts?[-_ ]|list[-_ ]of[-_ ])/i.test(repo.name) ||
          /(?:^|\s)(?:awesome list|prompt collection|collection of prompts)(?:\s|$)/i.test(description)) continue;
      candidates.set(id, repo);
    }
  } catch (error) {
    console.warn('GitHub search unavailable: ' + search.query + ': ' + error.message);
  }
}
if (!successfulSearches || !candidates.size) throw Error('No usable GitHub search results; no archive was written');

function category(repo) {
  const words = [repo.name, repo.description, ...(repo.topics || [])].join(' ').toLowerCase();
  if (/\b(?:ai-agent|agentic|llm|mcp|chatbot|ai agents?)\b/.test(words)) return 'ai';
  if (/\b(?:self-hosted|selfhost|homelab|home server|docker-compose|nas)\b/.test(words)) return 'selfhost';
  if (/\b(?:security|vulnerability|pentest|reverse.engineering|malware)\b/.test(words)) return 'security';
  if (/\b(?:android|ios|firmware|hardware|raspberry.pi|iot)\b/.test(words)) return 'hardware';
  if (/\b(?:game|gaming|emulator|emulation)\b/.test(words)) return 'games';
  if (/\b(?:graphics|image.editor|video.editor|rendering|3d)\b/.test(words)) return 'graphics';
  if (/\b(?:database|analytics|data.processing|data-science|sql)\b/.test(words)) return 'data';
  if (/\b(?:education|learning|japanese|translation|language-learning)\b/.test(words)) return 'learning';
  return 'dev';
}
function score(repo) {
  const ageDays = (now - new Date(repo.created_at)) / 86400000;
  const updateDays = (now - new Date(repo.pushed_at)) / 86400000;
  const topics = repo.topics || [];
  return Math.log2(repo.stargazers_count + 1) * 8 +
    Math.log2(Number(repo.forks_count || 0) + 1) * 2 +
    (ageDays <= 21 ? 11 : 0) +
    (updateDays <= 7 ? 6 : 0) +
    (topics.length >= 2 ? 2 : 0) +
    (repo.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION' ? 3 : 0);
}
const ranked = [...candidates.values()].sort((a, b) => score(b) - score(a) ||
  a.full_name.localeCompare(b.full_name));
const selected = [], selectedIds = new Set(), counts = new Map();
function add(repo) {
  const id = repo.full_name.toLowerCase();
  if (selectedIds.has(id) || selected.length >= 14) return false;
  selected.push(repo);
  selectedIds.add(id);
  const group = category(repo);
  counts.set(group, (counts.get(group) || 0) + 1);
  return true;
}
// Reserve space for up to two evidence-backed Chinese-topic and Japanese-topic
// repositories. Flags describe language/ecosystem relevance, never nationality.
for (const repo of ranked) {
  if (selected.length >= 10) break;
  if ((counts.get(category(repo)) || 0) >= 4) continue;
  add(repo);
}
for (const region of ['CN', 'JP']) {
  let included = selected.filter(repo => flagForRepo(repo.full_name, '', repo.topics || []) === region).length;
  for (const repo of ranked) {
    if (included >= 2) break;
    if (flagForRepo(repo.full_name, '', repo.topics || []) !== region) continue;
    if (add(repo)) included++;
  }
}
for (const repo of ranked) {
  if (selected.length >= 14) break;
  if ((counts.get(category(repo)) || 0) >= 4) continue;
  add(repo);
}
if (selected.length < 8) for (const repo of ranked) {
  if (selected.length >= 14) break;
  add(repo);
}
if (selected.length < 4) throw Error('Fewer than four eligible projects; refusing an empty daily issue');

function limit(text, max) {
  const letters = [...String(text).replace(/\s+/g, ' ').trim()];
  return letters.length <= max ? letters.join('') : letters.slice(0, max - 1).join('') + '…';
}
const entries = selected.map((repo, index) => {
  const description = limit(repo.description, 245);
  const chinese = /[\u3400-\u9fff]/.test(description);
  const topics = (repo.topics || []).slice(0, 5).join(', ');
  const language = repo.language || '未标注';
  const license = repo.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION' ?
    repo.license.spdx_id : '未标注';
  const summary = chinese ? description : 'GitHub 简介（原文）：' + description;
  const detail = '公开数据：主语言 ' + language +
    '；创建日期 ' + String(repo.created_at || '').slice(0, 10) +
    '；最近推送 ' + String(repo.pushed_at || '').slice(0, 10) +
    '；许可证 ' + license + (topics ? '；Topics：' + limit(topics, 110) : '') + '。';
  return {
    project:{id:repo.full_name, name:repo.name, category:category(repo),
      flag:flagForRepo(repo.full_name, '', repo.topics || []), tags:repo.topics || []},
    repo:repo.full_name, featured:index < 7, summary, detail,
    metric:{type:'total', value:repo.stargazers_count,
      display:repo.stargazers_count.toLocaleString('en-US'),
      verified:true, sourceUrl:repo.html_url, capturedAt:now.toISOString()}
  };
});
fs.mkdirSync(path.dirname(target), {recursive:true});
fs.writeFileSync(target, issuePage({date, source:'github-actions-scout', entries}), {flag:'wx'});
console.log('Created metadata-only radar: ' + target + ' (' + entries.length +
  ' projects; ' + successfulSearches + ' GitHub queries succeeded).');