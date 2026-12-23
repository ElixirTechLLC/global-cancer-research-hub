// Consistency checks on the hand-maintained data files. Run locally (`node scripts/check-data.mjs`) and by the daily job
// before anything is published. Exits 1 on the first kind of problem found.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const window = {};
for (const f of ['cancers', 'citations', 'chromosomes', 'guidance', 'patient', 'stats', 'countries', 'registries', 'support']) {
  const p = join(ROOT, 'data', `${f}.js`);
  if (existsSync(p)) new Function('window', readFileSync(p, 'utf8'))(window);
}
const problems = [];
const need = (ok, msg) => { if (!ok) problems.push(msg); };
const isUrl = (u) => /^https?:\/\/\S+$/.test(u || '');

need((window.__unmatchedCitations || []).length === 0, `citations not matched to a statement: ${(window.__unmatchedCitations || []).join('; ')}`);
need((window.__missedUpdates || []).length === 0, `guidance updates not applied: ${(window.__missedUpdates || []).join('; ')}`);
need((window.__missingSources || []).length === 0, `research groups without a source: ${(window.__missingSources || []).join('; ')}`);

// Every written statement on a disease page must carry at least one citation with a URL.
(function walk(list, path) {
  for (const n of list) {
    if (n.soon || n.dataOnly) continue;
    for (const field of ['overview', 'facts']) for (const x of n[field] || []) {
      need(typeof x !== 'string', `uncited statement in ${path}${n.slug}.${field}: "${String(x.text || x).slice(0, 60)}"`);
      for (const c of x.cites || []) need(isUrl(c.url), `bad citation URL in ${path}${n.slug}: ${c.url}`);
    }
    if (n.children) walk(n.children, `${path}${n.slug}/`);
  }
})(window.CANCERS || [], '');

const chrLabels = new Set(Object.values(window.CHROMOSOME_CHANGES || {}).flat().map((x) => x.label));
for (const [page, v] of Object.entries(window.CHROMOSOME_INFO || {})) for (const it of v.items || []) {
  need(!it.filter || chrLabels.has(it.filter), `chromosome item "${it.name}" on ${page} points at unknown filter "${it.filter}"`);
  need((it.cites || []).every((c) => isUrl(c.url)), `chromosome item "${it.name}" on ${page} has a bad citation`);
}
const G = window.GUIDANCE;
if (G) for (const x of [...G.urgent.bullets, G.urgent.closing, ...G.living, G.outcomeContext]) need((x.cites || []).length > 0 && x.cites.every((c) => isUrl(c.url)), `guidance statement without a valid citation: "${x.text.slice(0, 50)}"`);
for (const g of (window.PATIENT || {}).glossary || []) need(isUrl(g.source?.url) && g.definition, `glossary term "${g.term}" lacks a source or definition`);
for (const c of window.COUNTRIES || []) for (const k of ['registry', 'regulator', 'guideline', 'patientOrg']) need(!c[k] || isUrl(c[k].url), `${c.name}: ${k} has a bad URL`);
for (const s of window.SUPPORT_SERVICES || []) need(isUrl(s.url) && (window.COUNTRIES || []).some((c) => c.code === s.country), `support service "${s.name}" has a bad URL or unknown country`);

const names = join(ROOT, 'data', 'drug-names.json');
if (existsSync(names)) {
  const cur = JSON.parse(readFileSync(names, 'utf8'));
  const seen = new Map();
  for (const d of cur.drugs) for (const a of d.aliases || []) { need(!seen.has(a) || seen.get(a) === d.name, `drug alias "${a}" is listed under both ${seen.get(a)} and ${d.name}`); seen.set(a, d.name); }
  for (const g of cur.generic || []) need(!seen.has(g), `"${g}" is both a drug alias and a dropped generic entry`);
}

if (problems.length) { console.error(`${problems.length} data problem(s):\n- ${problems.join('\n- ')}`); process.exit(1); }
console.log('data checks passed');
