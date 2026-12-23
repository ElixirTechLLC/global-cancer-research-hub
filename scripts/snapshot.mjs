// Daily snapshot job. Builds, per cancer: the updates feed (new trials, status changes, results posted, FDA approvals)
// and the "drugs in open trials" table, plus a drug status file (FDA label and EMA authorisation).
// Sources: ClinicalTrials.gov API, FDA oncology approvals list, openFDA, EMA medicines data.
// Run by .github/workflows/snapshot.yml; no dependencies.
//   node scripts/snapshot.mjs            (all enabled cancers)
//   node scripts/snapshot.mjs leukemia   (one cancer)
// Exit code 1 = a critical check failed and nothing should be published.
// Non-critical problems are written to meta.json `warnings`; the workflow publishes the data and then fails, so the owner is emailed.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'data', 'snapshot');
const CT = 'https://clinicaltrials.gov/api/v2/studies';
const OPEN = ['RECRUITING', 'NOT_YET_RECRUITING', 'ENROLLING_BY_INVITATION', 'ACTIVE_NOT_RECRUITING'];
const FIELDS = 'NCTId,BriefTitle,OverallStatus,Phase,StudyFirstPostDate,LastUpdatePostDate,ResultsFirstPostDate,InterventionName,InterventionType,LeadSponsorName,Condition,StudyType';
const WINDOW_DAYS = 90;
const NOW = new Date();
const TODAY = NOW.toISOString().slice(0, 10);
const SINCE = new Date(Date.now() - WINDOW_DAYS * 864e5).toISOString().slice(0, 10);
const PHASE_RANK = { PHASE4: 4, PHASE3: 3, PHASE2: 2, PHASE1: 1, EARLY_PHASE1: 0.5, NA: 0 };
const GENERIC = ['placebo', 'standard of care', 'standard therapy', 'standard treatment', 'chemotherapy', 'best supportive care', 'supportive care', 'usual care', 'saline', 'vehicle', 'control', 'no intervention', 'observation', 'questionnaire', 'biospecimen', 'biomarker analysis', 'laboratory', 'radiation', 'radiotherapy', "investigator's choice", "physician's choice", 'treatment of physician', 'sham', 'conventional', 'surgery', 'blood draw', 'sample collection', 'quality of life'];
const UA = 'Mozilla/5.0 (compatible; global-cancer-research-hub snapshot; non-commercial, once daily)';
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const warnings = [];
const fail = (msg) => { console.error(`CRITICAL: ${msg}`); process.exitCode = 1; };

// Load the cancer tree and site settings from the browser data file.
const window = {};
new Function('window', readFileSync(join(ROOT, 'data', 'cancers.js'), 'utf8'))(window);
const enabled = window.SITE_CONFIG?.cancers;
const ROOTS = window.CANCERS.filter((c) => !c.soon && (!enabled || enabled.includes(c.slug)));
const only = process.argv[2];

// Hand-checked drug names (data/drug-names.json): aliases merged into one drug, supportive-care drugs, and non-drug entries.
const curation = existsSync(join(ROOT, 'data', 'drug-names.json')) ? JSON.parse(readFileSync(join(ROOT, 'data', 'drug-names.json'), 'utf8')) : { drugs: [], generic: [] };
const ALIAS = new Map();
for (const d of curation.drugs) for (const a of [d.name, ...(d.aliases || []), ...(d.brands || []), ...(d.codes || [])]) ALIAS.set(normDrug(a), d);
const DROP = new Set((curation.generic || []).map((x) => normDrug(x)));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url, { tries = 3, ua = UA, text = false } = {}) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': ua, Accept: text ? 'text/html' : 'application/json' }, signal: AbortSignal.timeout(60000) });
      if (r.status === 404 && !text) return null;                 // openFDA answers 404 for "no match"
      if (r.status === 429) { const err = new Error('rate limited'); err.rateLimited = true; throw err; }
      if (!r.ok) throw new Error(`${r.status} ${url.slice(0, 120)}`);
      return text ? await r.text() : await r.json();
    } catch (err) {
      if (err.rateLimited || i >= tries) throw err;
      await sleep(2000 * i);
    }
  }
}
const readJSON = (p, fallback) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback);
const writeJSON = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v)); };

async function fetchAll(params) {
  const out = [];
  let pageToken;
  do {
    const p = new URLSearchParams({ ...params, pageSize: '1000', fields: FIELDS });
    if (pageToken) p.set('pageToken', pageToken);
    const d = await get(`${CT}?${p}`);
    out.push(...(d.studies || []).map(slim));
    pageToken = d.nextPageToken;
    await sleep(300);
  } while (pageToken);
  return out;
}
function slim(s) {
  const p = s.protocolSection || {};
  const phases = p.designModule?.phases || [];
  return {
    id: p.identificationModule?.nctId,
    title: (p.identificationModule?.briefTitle || '').slice(0, 160),
    status: p.statusModule?.overallStatus,
    phase: phases.length ? phases.reduce((a, b) => (PHASE_RANK[b] > PHASE_RANK[a] ? b : a)) : null,
    first: p.statusModule?.studyFirstPostDateStruct?.date,
    updated: p.statusModule?.lastUpdatePostDateStruct?.date,
    results: p.statusModule?.resultsFirstPostDateStruct?.date,
    type: p.designModule?.studyType,
    sponsor: p.sponsorCollaboratorsModule?.leadSponsor?.name,
    cond: (p.conditionsModule?.conditions || []).slice(0, 4),
    drugs: (p.armsInterventionsModule?.interventions || []).filter((i) => ['DRUG', 'BIOLOGICAL', 'GENETIC', 'COMBINATION_PRODUCT'].includes(i.type)).map((i) => i.name)
  };
}
async function statusesFor(ids) {
  const out = {};
  for (let i = 0; i < ids.length; i += 100) {
    const p = new URLSearchParams({ 'filter.ids': ids.slice(i, i + 100).join(','), pageSize: '100', fields: 'NCTId,OverallStatus,LastUpdatePostDate,BriefTitle,Phase,Condition' });
    for (const t of (await get(`${CT}?${p}`)).studies || []) { const s = slim(t); out[s.id] = s; }
    await sleep(300);
  }
  return out;
}

// Drug name normalisation for the drugs table.
function normDrug(name) {
  let s = String(name).toLowerCase().replace(/\(.*?\)|\[.*?\]/g, ' ');
  s = s.replace(/\b\d+(\.\d+)?\s*(mg|mcg|µg|ug|g|ml|%|iu|units?)\b.*$/, '');
  s = s.replace(/\b(injection|injections|tablet|tablets|capsule|capsules|oral|intravenous|iv|sc|subcutaneous|infusion|solution|suspension|dose|doses|low[- ]dose|high[- ]dose|reduced[- ]dose|arm [a-z]|cohort \w+|level \d+)\b/g, ' ');
  return s.replace(/[^a-z0-9+\- ]/g, ' ').replace(/\s+/g, ' ').trim();
}
const isGeneric = (s) => !s || s.length < 3 || DROP.has(s) || GENERIC.some((g) => s.includes(g));

function buildDrugs(open) {
  const drugs = {};
  for (const t of open) {
    if (t.type !== 'INTERVENTIONAL') continue;
    const seen = new Set();
    for (const raw of t.drugs) {
      const norm = normDrug(raw);
      if (isGeneric(norm)) continue;
      const cur = ALIAS.get(norm);
      const key = cur ? `c:${cur.name}` : norm;
      if (seen.has(key)) continue;
      seen.add(key);
      const d = (drugs[key] ||= { key, cur, names: {}, trials: 0, phases: {}, sponsors: new Set(), ids: [] });
      d.names[raw.trim()] = (d.names[raw.trim()] || 0) + 1;
      d.trials++;
      d.phases[t.phase || 'NA'] = (d.phases[t.phase || 'NA'] || 0) + 1;
      if (t.sponsor) d.sponsors.add(t.sponsor);
      d.ids.push({ id: t.id, phase: t.phase });
    }
  }
  return Object.values(drugs)
    // Keep every curated drug; for unrecognised names require two trials, which removes most one-off free-text entries.
    .filter((d) => d.cur || d.trials >= 2)
    .map((d) => ({
      name: d.cur ? d.cur.name : Object.entries(d.names).sort((a, b) => b[1] - a[1])[0][0],
      search: d.cur ? [d.cur.name, ...(d.cur.brands || []), ...(d.cur.codes || [])].slice(0, 6) : undefined,
      category: d.cur?.category || 'unreviewed',
      discontinued: d.cur?.discontinued || undefined,
      trials: d.trials,
      top: Object.keys(d.phases).reduce((a, b) => (PHASE_RANK[b] > PHASE_RANK[a] ? b : a)),
      phases: d.phases,
      sponsors: d.sponsors.size,
      ids: d.ids.sort((a, b) => (PHASE_RANK[b.phase] || 0) - (PHASE_RANK[a.phase] || 0)).slice(0, 6).map((x) => x.id)
    }))
    .sort((a, b) => b.trials - a.trials || (PHASE_RANK[b.top] || 0) - (PHASE_RANK[a.top] || 0));
}

const eventKey = (ev) => `${ev.type}:${ev.id || ev.url}:${ev.to || ''}:${ev.type === 'approval' ? ev.date : ''}`;
function mergeEvents(prev, fresh) {
  const map = new Map(prev.filter((ev) => ev.date >= SINCE).map((ev) => [eventKey(ev), ev]));
  for (const ev of fresh) if (ev.date && ev.date >= SINCE) map.set(eventKey(ev), ev);
  return [...map.values()].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}
const brief = (t) => ({ id: t.id, title: t.title, phase: t.phase, cond: t.cond });

async function runCancer(root) {
  console.log(`[${root.slug}] fetching open trials for "${root.term}"…`);
  const open = await fetchAll({ 'query.cond': root.term, 'filter.overallStatus': OPEN.join(',') });
  console.log(`[${root.slug}] ${open.length} open trials`);
  const withResults = await fetchAll({ 'query.cond': root.term, 'filter.advanced': `AREA[ResultsFirstPostDate]RANGE[${SINCE},MAX]` });

  const statePath = join(OUT, 'state', `${root.slug}.json`);
  const prev = readJSON(statePath, { date: null, trials: {} });
  // Check before anything is written: an empty or wildly different result means the source is misbehaving.
  const before = Object.keys(prev.trials).length;
  if (!open.length) throw new Error('no open trials returned');
  if (before && Math.abs(open.length - before) / before > 0.4) throw new Error(`open-trial count changed from ${before} to ${open.length} in one day`);

  const cur = Object.fromEntries(open.map((t) => [t.id, { status: t.status, phase: t.phase, updated: t.updated, title: t.title, cond: t.cond }]));
  const events = [];
  for (const t of open) if (t.first >= SINCE) events.push({ type: 'new', date: t.first, status: t.status, ...brief(t) });
  for (const t of withResults) events.push({ type: 'results', date: t.results, status: t.status, ...brief(t) });

  if (prev.date) {
    const gone = [];
    for (const [id, was] of Object.entries(prev.trials)) {
      const now = cur[id];
      if (now && now.status !== was.status) events.push({ type: 'status', date: now.updated || TODAY, id, title: now.title, phase: now.phase, cond: now.cond, from: was.status, to: now.status });
      else if (!now) gone.push(id);
    }
    if (gone.length) {
      console.log(`[${root.slug}] ${gone.length} trials left the open set; checking their status…`);
      const now = await statusesFor(gone);
      for (const id of gone) {
        const t = now[id], was = prev.trials[id];
        if (t && t.status !== was.status) events.push({ type: 'status', date: t.updated || TODAY, id, title: t.title || was.title, phase: t.phase || was.phase, cond: t.cond || was.cond, from: was.status, to: t.status });
      }
    }
  }

  const feedPath = join(OUT, 'feed', `${root.slug}.json`);
  const prevFeed = readJSON(feedPath, { events: [] });
  // Approvals are rebuilt from the FDA list in a later step; carry forward only ones that came from that list.
  const kept = (prevFeed.events || []).filter((ev) => ev.type !== 'approval' || ev.src === 'fda-list');
  const feed = { date: TODAY, since: SINCE, previous: prev.date, open: open.length, approvalsAsOf: prevFeed.approvalsAsOf || null, events: mergeEvents(kept, events) };
  const drugs = buildDrugs(open);
  return { root, feed, drugs, state: { date: TODAY, trials: cur }, interventional: open.filter((t) => t.type === 'INTERVENTIONAL').length };
}

// ---- FDA approvals: the agency's own list of oncology and hematologic-malignancy approval announcements.
// Each row is one approval action with FDA's headline, so an entry is matched on what was approved, not on what a label mentions.
// The page has moved before; the addresses are tried in order.
const FDA_LISTS = [
  'https://www.fda.gov/drugs/cancer-approvals/oncology-cancerhematologic-malignancies-approval-notifications',
  'https://www.fda.gov/drugs/resources-information-approved-drugs/oncology-cancer-hematologic-malignancies-approval-notifications'
];
const CANCER_RE = {
  leukemia: /leuk(a)?emia|\b(AML|CLL|CML|APL|B-ALL|T-ALL)\b/, lymphoma: /lymphoma|macroglobulinemia/i, myeloma: /myeloma/i, breast: /breast cancer/i,
  lung: /lung cancer|\bNSCLC\b|\bSCLC\b/i, colorectal: /colorectal|colon cancer|rectal cancer/i, prostate: /prostate cancer/i, brain: /glioma|glioblastoma|astrocytoma|brain tumor/i
};
const MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const strip = (h) => h.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#039;|&rsquo;|&#8217;/g, "'").replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
async function fdaApprovals() {
  let html = null, lastError;
  for (const url of FDA_LISTS) {
    try { html = await get(url, { text: true, ua: BROWSER_UA, tries: 2 }); if (html) break; } catch (err) { lastError = err; }
  }
  if (!html) throw lastError || new Error('no response');
  const rows = [...html.matchAll(/<tr[^>]*>\s*<td[^>]*>\s*<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/g)];
  const all = [];
  for (const [, href, rawTitle, rawDesc] of rows) {
    const title = strip(rawTitle), desc = strip(rawDesc);
    const m = /On (\w+) (\d{1,2}), (\d{4})/.exec(desc);
    if (!m || !MONTHS[m[1].toLowerCase()]) continue;
    const date = `${m[3]}-${String(MONTHS[m[1].toLowerCase()]).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    // "…approved pirtobrutinib (Jaypirca, Eli Lilly and Company) for…"
    const d = /(?:approved|approval to|approval for)\s+(?:an? )?(?:oral combination of )?([^()]{2,80}?)\s*\(([^,()]+),\s*([^()]+?)\)/i.exec(desc);
    all.push({ type: 'approval', src: 'fda-list', date, kind: title, generic: d ? d[1].trim().toLowerCase() : '', drug: d ? d[2].trim() : '', sponsor: d ? d[3].trim() : '', url: href.startsWith('http') ? href : `https://www.fda.gov${href}`, text: `${title} ${desc.split('. ')[0]}` });
  }
  // The page lists years of approvals; too few rows, or nothing recent, means its layout changed.
  const yearAgo = new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 10);
  if (all.length < 50 || !all.some((x) => x.date >= yearAgo)) throw new Error(`FDA approvals list looked wrong (${all.length} rows parsed)`);
  return all;
}

// Fallback when the FDA web page cannot be reached (it refuses requests from some cloud networks, GitHub's included):
// the FDA's data service, openFDA. An efficacy supplement counts for a cancer only if the label section that changed in the
// same month ("recent major changes" → Indications and Usage, subsection 1.x) is about that cancer. A first approval counts
// if the new label's approved uses mention it. Cell therapies are regulated separately and are not in this data.
async function fdaApprovalsFromOpenFda() {
  const since = SINCE.replace(/-/g, ''), today = TODAY.replace(/-/g, '');
  const out = [];
  let skip = 0, total = Infinity;
  while (skip < total && skip < 4000) {
    const p = new URLSearchParams({ search: `submissions.submission_status_date:[${since} TO ${today}] AND submissions.submission_status:AP`, limit: '100', skip: String(skip) });
    const d = await get(`https://api.fda.gov/drug/drugsfda.json?${p}`);
    total = d?.meta?.results?.total || 0;
    for (const r of d?.results || []) {
      if (!/^(NDA|BLA)/.test(r.application_number || '')) continue;
      const subs = (r.submissions || []).filter((x) => x.submission_status === 'AP' && x.submission_status_date >= since && ((x.submission_type === 'ORIG' && (/^BLA/.test(r.application_number) || /^TYPE 1(\b|\/)/.test(x.submission_class_code || ''))) || x.submission_class_code === 'EFFICACY'));
      if (!subs.length) continue;
      const label = (await get(`https://api.fda.gov/drug/label.json?search=${encodeURIComponent(`openfda.application_number:"${r.application_number}"`)}&limit=1`))?.results?.[0];
      await sleep(300);
      if (!label) continue;
      const indic = (label.indications_and_usage || []).join(' ').replace(/\s+/g, ' ');
      const rmc = (label.recent_major_changes || []).join(' ').replace(/\s+/g, ' ');
      const brand = (label.openfda?.brand_name || [r.products?.[0]?.brand_name]).filter(Boolean)[0] || r.application_number;
      const generic = ((label.openfda?.generic_name || [])[0] || '').toLowerCase();
      for (const x of subs) {
        const date = ymd(x.submission_status_date);
        let about = [];
        if (x.submission_type === 'ORIG') about = [{ heading: 'first approval', text: indic }];
        else {
          // e.g. "Indications and Usage, Previously Untreated CLL ( 1.3 ) 10/2026"
          for (const m of rmc.matchAll(/Indications? and Usage,?\s*([^()]*?)\(\s*([\d.,\s]+)\)\s*(\d{1,2})\/(\d{4})/g)) {
            const months = Math.abs((+m[4] * 12 + +m[3]) - (+date.slice(0, 4) * 12 + +date.slice(5, 7)));
            if (months > 1) continue;
            for (const num of m[2].split(',').map((n) => n.trim()).filter((n) => /^1\.\d+$/.test(n))) {
              // The full text of that subsection: from its last heading to the next subsection heading.
              const start = indic.lastIndexOf(` ${num} `);
              const rest = start < 0 ? '' : indic.slice(start + num.length + 2);
              const end = rest.search(/\s1\.\d+\s+[A-Z]/);
              const body = (end < 0 ? rest : rest.slice(0, end)).trim();
              about.push({ heading: (m[1].trim() || body.split(/ [A-Z][A-Za-z-]+ is indicated| is indicated/)[0]).slice(0, 140), text: `${m[1]} ${body}` });
            }
          }
        }
        for (const a of about) out.push({ type: 'approval', src: 'openfda', date, drug: brand, generic, sponsor: r.sponsor_name || '', kind: x.submission_type === 'ORIG' ? `First FDA approval of ${brand}${generic ? ` (${generic})` : ''}` : `FDA approves a new or changed use for ${brand}${generic ? ` (${generic})` : ''}: ${a.heading}`, url: `https://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&ApplNo=${r.application_number.replace(/\D/g, '')}`, text: a.text.slice(0, 1500), app: r.application_number });
      }
    }
    skip += 100;
    await sleep(300);
  }
  return out;
}

// ---- Drug status: FDA label (openFDA) and EU authorisation (EMA medicines data), cached and refreshed gradually.
const LEUK = /leuk(a)?emia/i;
const ymd = (s) => (s ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : '');
async function fdaStatus(names) {
  // Brand names first (labels for cell therapies and some combinations are only findable that way), then the generic name.
  const [generic, ...others] = names;
  const tries = [...others.map((b) => `openfda.brand_name:"${b}"`), `openfda.generic_name:"${generic}"`, ...others.map((b) => `"${b}"`)];
  let best = null;
  for (const q of tries) {
    const d = await get(`https://api.fda.gov/drug/label.json?search=${encodeURIComponent(q)}&limit=10`);
    await sleep(350);
    const results = d?.results || [];
    // Prefer the original (NDA/BLA) application over generics (ANDA).
    let label = results.find((r) => /^(NDA|BLA)/.test(r.openfda?.application_number?.[0] || '')) || (q.startsWith('"') ? results.find((r) => (r.indications_and_usage || []).length) : results[0]);
    if (!label) continue;
    // Old generic drugs have many labels; if the one picked does not cover leukemia but another in the same result does, use that one.
    const covers = (r) => LEUK.test((r.indications_and_usage || []).join(' '));
    if (!covers(label)) label = results.find(covers) || label;
    const indic = (label.indications_and_usage || []).join(' ').replace(/^\s*1\s+INDICATIONS AND USAGE\s*/i, '').replace(/\(\s*\d+(\.\d+)?\s*\)/g, '').replace(/\s+/g, ' ').trim();
    const o = label.openfda || {};
    const out = { label: true, leukemia: LEUK.test(indic), brand: (o.brand_name || [])[0] || others[0] || '', maker: (o.manufacturer_name || [])[0] || '', app: (o.application_number || [])[0] || '', classes: (o.pharm_class_epc || []).map((x) => x.replace(/\s*\[EPC\]/, '')), indications: indic.slice(0, 900), setid: (o.spl_set_id || [])[0] || label.set_id || '', revised: ymd(label.effective_time) };
    // A drug can have several labels (brands, generics). Keep looking until one covers leukemia; otherwise use the first found.
    if (!out.leukemia) { best ||= out; continue; }
    best = out;
    break;
  }
  if (!best) return { label: false };
  {
    const out = best;
    if (out.brand) {
      // Earliest original approval across every application that carries this brand name (the first one may since be discontinued).
      const f = await get(`https://api.fda.gov/drug/drugsfda.json?search=${encodeURIComponent(`products.brand_name:"${out.brand}"`)}&limit=20`);
      await sleep(350);
      const apps = (f?.results || []).filter((r) => /^(NDA|BLA)/.test(r.application_number));
      const dates = apps.flatMap((r) => (r.submissions || []).filter((s) => s.submission_type === 'ORIG' && s.submission_status === 'AP').map((s) => ({ d: s.submission_status_date, app: r.application_number, sponsor: r.sponsor_name }))).sort((a, b) => (a.d < b.d ? -1 : 1));
      if (dates[0]) { out.first = ymd(dates[0].d); out.developer = dates[0].sponsor; if (!out.app) out.app = dates[0].app; }
    }
    return out;
  }
}
async function emaIndex() {
  const d = await get('https://www.ema.europa.eu/en/documents/report/medicines-output-medicines_json-report_en.json', { ua: BROWSER_UA });
  const rows = (Array.isArray(d) ? d : d.data || []).filter((r) => r.category === 'Human');
  if (rows.length < 1000) throw new Error(`EMA medicines list looked wrong (${rows.length} rows)`);
  return rows;
}
function emaStatus(rows, names) {
  const wanted = names.map((n) => n.toLowerCase());
  const hits = rows.filter((r) => {
    const inn = (r.international_non_proprietary_name_common_name || '').toLowerCase(), brand = (r.name_of_medicine || '').toLowerCase();
    return wanted.some((w) => inn === w || brand === w || inn.split(/\s*[\/,]\s*|\s+and\s+/).includes(w));
  });
  if (!hits.length) return { listed: false };
  // An originator product authorised for leukemia wins over generics and over other indications.
  const score = (r) => (r.medicine_status === 'Authorised' ? 4 : 0) + (LEUK.test(`${r.therapeutic_indication} ${r.therapeutic_area_mesh}`) ? 2 : 0) + (r.generic === 'Yes' || r.biosimilar === 'Yes' ? 0 : 1);
  const r = hits.sort((a, b) => score(b) - score(a))[0];
  return { listed: true, name: r.name_of_medicine, status: r.medicine_status, leukemia: LEUK.test(`${r.therapeutic_indication} ${r.therapeutic_area_mesh}`), holder: r.marketing_authorisation_developer_applicant_holder, date: (r.marketing_authorisation_date || r.european_commission_decision_date || '').slice(0, 10).split('/').reverse().join('-'), url: r.medicine_url, indications: (r.therapeutic_indication || '').replace(/\s+/g, ' ').slice(0, 900) };
}

// =================== run ===================
const roots = only ? ROOTS.filter((r) => r.slug === only) : ROOTS;
const built = [];
for (const root of roots) {
  try { built.push(await runCancer(root)); } catch (err) { fail(`[${root.slug}] ${err.message}`); }
}
if (process.exitCode) { console.error('Stopping: nothing was written.'); process.exit(1); }

// FDA approvals (non-critical: on failure the last good approvals stay and are marked stale).
let approvals = null, approvalsSource = 'fda-list';
try {
  if (process.env.FORCE_OPENFDA) throw new Error('forced');
  approvals = await fdaApprovals();
} catch (err) {
  console.log(`FDA approvals page not available (${err.message}); using openFDA label-change data instead.`);
  approvalsSource = 'openfda';
  try { approvals = await fdaApprovalsFromOpenFda(); } catch (err2) { warnings.push(`FDA approvals could not be refreshed from the FDA page or from openFDA (${err2.message}); approvals shown are from the last successful run.`); }
}
if (approvals && process.env.DEBUG_APPROVALS) for (const b of built) console.log('matched before merge:', approvals.filter((x) => CANCER_RE[b.root.slug]?.test(x.text)).map((x) => `${x.date} ${x.drug}: ${x.kind.slice(0, 110)}`));
if (approvals) for (const b of built) {
  const re = CANCER_RE[b.root.slug];
  const mine = re ? approvals.filter((a) => re.test(a.text)).map(({ text, ...rest }) => rest) : [];
  // From the FDA page: replace the whole set. From openFDA: keep earlier page-sourced items and add anything new for a drug.
  const earlier = approvalsSource === 'fda-list' ? [] : b.feed.events.filter((ev) => ev.type === 'approval' && ev.src === 'fda-list');
  const fresh = mine.filter((m) => !earlier.some((ev) => (ev.drug || '').toLowerCase() === (m.drug || '').toLowerCase() && Math.abs(new Date(ev.date) - new Date(m.date)) < 45 * 864e5));
  b.feed.events = mergeEvents([...b.feed.events.filter((ev) => ev.type !== 'approval'), ...earlier], fresh);
  b.feed.approvalsAsOf = TODAY;
  b.feed.approvalsSource = approvalsSource;
  console.log(`[${b.root.slug}] ${b.feed.events.filter((ev) => ev.type === 'approval').length} FDA approvals in window (source: ${approvalsSource}, ${fresh.length} added)`);
}

// Drug status (non-critical, cached).
const statusPath = join(OUT, 'drugs.json');
const status = readJSON(statusPath, { drugs: {} });
let ema = null;
try { ema = await emaIndex(); } catch (err) { warnings.push(`EMA medicines data could not be read (${err.message}); EU status shown is from the last successful run.`); }
const wantedDrugs = new Map();
for (const b of built) for (const d of b.drugs) if (!wantedDrugs.has(d.name)) wantedDrugs.set(d.name, d);
const stale = (e) => !e || !e.checked || (Date.now() - new Date(e.checked).getTime()) / 864e5 > 30;
let budget = Number(process.env.FDA_LOOKUPS || 150), limited = false;
for (const [name, d] of wantedDrugs) {
  const entry = (status.drugs[name] ||= {});
  const names = d.search || [name];
  if (ema) entry.ema = emaStatus(ema, names);
  // Re-check when the entry is old, or when the names it was searched under have changed (new brand or code names).
  const searched = names.join('|');
  const recheck = process.env.FDA_RECHECK === 'other' && entry.fda?.label && !entry.fda.leukemia;
  if ((stale(entry) || entry.names !== searched || recheck) && budget > 0 && !limited) {
    try { entry.fda = await fdaStatus(names); entry.checked = TODAY; entry.names = searched; budget--; }
    catch (err) { if (err.rateLimited) { limited = true; warnings.push('openFDA rate limit reached; remaining drug statuses will be refreshed on the next run.'); } else console.error(`fda ${name}: ${err.message}`); }
  }
}
status.date = TODAY;
status.emaAsOf = ema ? TODAY : status.emaAsOf || null;

// Attach status to each drugs table and group it.
for (const b of built) {
  for (const d of b.drugs) {
    const st = status.drugs[d.name] || {};
    d.fda = st.fda ? (st.fda.label ? (st.fda.leukemia ? 'leukemia' : 'other') : 'none') : 'unchecked';
    d.ema = st.ema ? (st.ema.listed && st.ema.status === 'Authorised' ? (st.ema.leukemia ? 'leukemia' : 'other') : 'none') : 'unchecked';
    d.group = d.category === 'supportive' ? 'supportive' : (b.root.slug === 'leukemia' && (d.fda === 'leukemia' || d.ema === 'leukemia')) ? 'approved' : 'experimental';
  }
}

// Final checks, then write everything.
for (const b of built) {
  if (!b.drugs.length) fail(`[${b.root.slug}] drugs table is empty`);
  if (!b.feed.events.length) fail(`[${b.root.slug}] updates feed is empty`);
}
if (process.exitCode) { console.error('Stopping: nothing was written.'); process.exit(1); }
for (const b of built) {
  writeJSON(join(OUT, 'feed', `${b.root.slug}.json`), b.feed);
  writeJSON(join(OUT, 'pipeline', `${b.root.slug}.json`), { date: TODAY, open: b.interventional, drugs: b.drugs });
  writeJSON(join(OUT, 'state', `${b.root.slug}.json`), b.state);
  const n = (t) => b.feed.events.filter((ev) => ev.type === t).length;
  console.log(`[${b.root.slug}] feed ${b.feed.events.length} events (${n('new')} new, ${n('status')} status, ${n('results')} results, ${n('approval')} approvals); ${b.drugs.length} drugs`);
}
writeJSON(statusPath, status);
writeJSON(join(OUT, 'meta.json'), { date: TODAY, generatedAt: NOW.toISOString(), since: SINCE, windowDays: WINDOW_DAYS, cancers: ROOTS.map((r) => r.slug), warnings });
for (const w of warnings) console.warn(`WARNING: ${w}`);
console.log('done', TODAY, warnings.length ? `with ${warnings.length} warning(s)` : 'clean');
