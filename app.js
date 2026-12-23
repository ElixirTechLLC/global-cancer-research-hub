(() => {
  const CONFIG0 = window.SITE_CONFIG || {};
  const CANCERS = (window.CANCERS || []).filter((c) => !CONFIG0.cancers || CONFIG0.cancers.includes(c.slug));
  const COUNTRIES = window.COUNTRIES || [];
  const REGISTRIES = window.REGISTRIES || [];
  const WORLD = window.WORLD_STATS || null;
  const STATS = window.CANCER_STATS || {};
  const CONFIG = window.SITE_CONFIG || {};
  const ROOTS = CANCERS.filter((c) => !c.soon);
  const FOCUS = ROOTS.find((c) => c.slug === CONFIG.homeFocus) || null;
  const DEFAULT_COND = FOCUS ? FOCUS.term : 'Cancer';
  const statsSource = WORLD ? `<a href="${WORLD.sourceUrl}" target="_blank" rel="noopener noreferrer">${WORLD.source}</a>, retrieved 5 October 2026` : '';
  const LIT = window.LITERATURE_SOURCES || [];
  const REGIONS = ['Americas', 'Europe', 'Asia-Pacific', 'Middle East & Africa'];
  const main = document.getElementById('main');

  // ---------- helpers ----------
  const e = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => (n == null || n === '' ? '—' : Number(n).toLocaleString('en-US'));
  const titleCase = (s) => String(s || '').toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  const ext = (url, text) => `<a href="${e(url)}" target="_blank" rel="noopener noreferrer">${e(text)}</a>`;
  const country = (code) => COUNTRIES.find((c) => c.code.toLowerCase() === String(code).toLowerCase());

  const cache = new Map();
  // Fetch with a timeout so a stalled registry never leaves a page spinning.
  const withTimeout = (ms) => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? { signal: AbortSignal.timeout(ms) } : {});
  const friendly = (err) => (err && (err.name === 'TimeoutError' || err.name === 'AbortError') ? new Error('the request timed out') : err);
  function getJSON(url, ms = 20000) {
    if (!cache.has(url)) {
      cache.set(url, fetch(url, withTimeout(ms)).then((r) => {
        if (!r.ok) throw new Error(`request failed (${r.status})`);
        return r.json();
      }).catch((err) => { cache.delete(url); throw friendly(err); }));
    }
    return cache.get(url);
  }

  // Run a loader only when its section is about to scroll into view, so a page does not fire dozens of requests on load.
  function whenVisible(el, fn) {
    if (!el || typeof IntersectionObserver === 'undefined') return fn();
    const io = new IntersectionObserver((entries) => { if (entries.some((x) => x.isIntersecting)) { io.disconnect(); fn(); } }, { rootMargin: '300px' });
    io.observe(el);
  }

  // Run async jobs a few at a time so we stay polite to public APIs.
  async function pool(items, limit, job) {
    let i = 0;
    const run = async () => { while (i < items.length) { const item = items[i++]; await job(item).catch(() => {}); } };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  }

  const profile = {
    get() { try { return JSON.parse(localStorage.getItem('gcrh-profile') || '{}'); } catch { return {}; } },
    set(p) { try { localStorage.setItem('gcrh-profile', JSON.stringify(p)); } catch { /* storage unavailable */ } }
  };

  // ---------- content tree ----------
  function findNode(slugs) {
    let list = CANCERS, node = null;
    const path = [];
    for (const s of slugs) {
      node = (list || []).find((n) => n.slug === s);
      if (!node) return null;
      path.push(node);
      list = node.children;
    }
    return { node, path };
  }
  const nodeHref = (path) => '#/cancers/' + path.map((n) => n.slug).join('/');
  function flatten(list, depth = 0, out = []) {
    for (const n of list) {
      if (n.soon) continue;
      if (!n.group) out.push({ name: (n.abbr ? `${n.name} (${n.abbr})` : n.name), term: n.term, depth });
      if (n.children) flatten(n.children, n.group ? depth : depth + 1, out);
    }
    return out;
  }

  // ---------- data sources ----------
  // ClinicalTrials.gov (US National Library of Medicine) — lists studies in 200+ countries.
  const CT = 'https://clinicaltrials.gov/api/v2/studies';
  const LIST_FIELDS = 'NCTId,BriefTitle,OverallStatus,Phase,LeadSponsorName,Condition,InterventionName,MinimumAge,MaximumAge,Sex,EnrollmentCount,StudyType,LastUpdatePostDate,LocationCountry,LocationStatus,LocationCity,LocationFacility,LocationGeoPoint';
  const OPEN_STATUSES = ['RECRUITING', 'NOT_YET_RECRUITING', 'ENROLLING_BY_INVITATION'];
  const SUBTYPE = window.SUBTYPE_SEARCH || {};
  // A filter phrase must be looked for in the eligibility criteria too: the registry's general search does not cover them.
  const everywhere = (expr) => `((${expr}) OR AREA[EligibilityCriteria](${expr}))`;
  const bare = (s) => (/[^A-Za-z0-9-]/.test(s) ? `"${s.replace(/"/g, '')}"` : s);
  const MARKER_Q = {};
  for (const list of [...Object.values(window.BIOMARKERS || {}), ...Object.values(window.CHROMOSOME_CHANGES || {})]) for (const m of list) { if (typeof m === 'string') MARKER_Q[m] = bare(m); else MARKER_Q[m.label] = m.q; }
  const labelsOf = (csv) => (csv || '').split(',').map((x) => x.trim()).filter(Boolean);

  // The filter "concepts" in play for a search: used to build the query and to explain why each trial matched.
  function conceptsOf(q) {
    const out = [];
    const sub = SUBTYPE[q.cond];
    if (sub) out.push({ kind: 'subtype', label: (flatten(ROOTS).find((t) => t.term === q.cond) || {}).name || q.cond, expr: sub.any });
    const setting = SETTINGS.find((x) => x[0] === q.setting && x[2]);
    if (setting) out.push({ kind: 'setting', label: setting[1], expr: setting[2] });
    for (const label of [...labelsOf(q.bio), ...labelsOf(q.chr)]) out.push({ kind: 'marker', label, expr: MARKER_Q[label] || bare(label) });
    return out;
  }

  function trialQuery(q, extra = {}) {
    const p = new URLSearchParams();
    const sub = SUBTYPE[q.cond];
    if (q.cond) p.set('query.cond', sub ? sub.cond : q.cond);
    const terms = [];
    if (q.term) terms.push(`(${q.term.replace(/[()]/g, ' ')})`);
    const concepts = conceptsOf(q);
    for (const c of concepts.filter((x) => x.kind !== 'marker')) terms.push(everywhere(c.expr));
    const markers = concepts.filter((x) => x.kind === 'marker').map((c) => everywhere(c.expr));
    // Several ticked markers: "any" widens the search, "all" narrows it.
    if (markers.length) terms.push(`(${markers.join(q.mm === 'all' ? ' AND ' : ' OR ')})`);
    if (q.elig) terms.push(`AREA[EligibilityCriteria]"${q.elig.replace(/"/g, '').trim()}"`);
    if (terms.length) p.set('query.term', terms.join(' AND '));
    if (q.intr) p.set('query.intr', q.intr);
    const soon = q.status === 'all-open';
    if (q.country) {
      // Require a site in that country that is itself recruiting (or, for "opening soon", about to), not just any site there.
      const name = `AREA[LocationCountry]"${q.country.replace(/"/g, '')}"`;
      p.set('query.locn', `SEARCH[Location](${name} AND AREA[LocationStatus]${soon ? `(${OPEN_STATUSES.join(' OR ')})` : 'RECRUITING'})`);
    }
    if (q.lat != null && q.lon != null) p.set('filter.geo', `distance(${q.lat},${q.lon},${parseInt(q.radius, 10) || 100}km)`);
    p.set('filter.overallStatus', soon ? OPEN_STATUSES.join(',') : 'RECRUITING');
    const adv = [];
    const age = parseFloat(q.age);
    if (!isNaN(age) && age >= 0) {
      // Trials with no stated age limit must still match, hence the MISSING clauses.
      adv.push(`(AREA[MinimumAge]RANGE[MIN, ${age} years] OR AREA[MinimumAge]MISSING)`);
      adv.push(`(AREA[MaximumAge]RANGE[${age} years, MAX] OR AREA[MaximumAge]MISSING)`);
    }
    if (q.sex === 'FEMALE' || q.sex === 'MALE') adv.push(`AREA[Sex](ALL OR ${q.sex})`);
    const phases = (q.phases || '').split(',').filter((x) => /^(EARLY_PHASE1|PHASE[1-4])$/.test(x));
    if (phases.length) adv.push(`AREA[Phase](${phases.join(' OR ')})`);
    if (adv.length) p.set('filter.advanced', adv.join(' AND '));
    p.set('countTotal', 'true');
    for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
    return `${CT}?${p}`;
  }
  const searchTrials = (q, pageToken) => getJSON(trialQuery(q, { pageSize: 12, fields: LIST_FIELDS + (conceptsOf(q).length ? ',EligibilityCriteria,Keyword' : ''), sort: 'LastUpdatePostDate:desc', pageToken }));
  const countTrials = (q) => getJSON(trialQuery(q, { pageSize: 1, fields: 'NCTId' })).then((d) => d.totalCount || 0);

  // Country names as people type them, mapped to the spelling the registries use.
  const COUNTRY_ALIASES = { uk: 'United Kingdom', 'u.k.': 'United Kingdom', 'great britain': 'United Kingdom', britain: 'United Kingdom', england: 'United Kingdom', scotland: 'United Kingdom', wales: 'United Kingdom', 'northern ireland': 'United Kingdom', usa: 'United States', us: 'United States', 'u.s.': 'United States', 'u.s.a.': 'United States', america: 'United States', 'united states of america': 'United States', korea: 'South Korea', 'republic of korea': 'South Korea', 'korea, republic of': 'South Korea', turkey: 'Türkiye', turkiye: 'Türkiye', uae: 'United Arab Emirates', holland: 'Netherlands', 'the netherlands': 'Netherlands', 'czech republic': 'Czechia', 'russian federation': 'Russia', 'viet nam': 'Vietnam', 'iran, islamic republic of': 'Iran' };
  function canonCountry(name) {
    const s = String(name || '').trim();
    if (!s) return '';
    const hit = COUNTRY_ALIASES[s.toLowerCase()];
    if (hit) return hit;
    return ALL_COUNTRIES.find((n) => n.toLowerCase() === s.toLowerCase()) || s;
  }

  // Place lookup for "near me" searches (OpenStreetMap Nominatim). Only called when the visitor types a city or postcode.
  async function geocode(place, countryName) {
    const cc = (COUNTRIES.find((c) => c.name === countryName) || {}).code;
    const key = `gcrh-geo-${place.toLowerCase()}|${cc || ''}`;
    try { const hit = sessionStorage.getItem(key); if (hit) return JSON.parse(hit); } catch { /* ignore */ }
    const d = await getJSON(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(place)}${cc ? `&countrycodes=${cc.toLowerCase()}` : ''}`, 12000);
    if (!d.length) return null;
    const out = { lat: +(+d[0].lat).toFixed(4), lon: +(+d[0].lon).toFixed(4), label: d[0].display_name };
    try { sessionStorage.setItem(key, JSON.stringify(out)); } catch { /* ignore */ }
    return out;
  }
  const km = (a, b) => {
    const R = 6371, r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };

  const UK_SPELLING = (t) => t.replace(/leukemia/gi, (m) => (m[0] === 'L' ? 'Leukaemia' : 'leukaemia')).replace(/tumor/gi, (m) => (m[0] === 'T' ? 'Tumour' : 'tumour')).replace(/anemia/gi, 'anaemia');

  // Literature: publications whose authors list an institution in the given country.
  const publications = async (term, c, size = 3) => {
    const aff = c ? ' AND (' + (c.aff || [c.name]).map((a) => `AFF:"${a}"`).join(' OR ') + ')' : '';
    const uk = UK_SPELLING(term);
    const title = uk === term ? `TITLE:"${term}"` : `(TITLE:"${term}" OR TITLE:"${uk}")`;
    const query = `${title}${aff} AND SRC:(MED OR PPR)`;
    const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(query)}&format=json&resultType=core&pageSize=${size}&sort=${encodeURIComponent('P_PDATE_D desc')}`;
    const d = await getJSON(url);
    return {
      total: d.hitCount || 0, retrieved: stamp(),
      items: (d.resultList?.result || []).map((r) => ({
        title: r.title, authors: r.authorString, journal: r.journalInfo?.journal?.title || r.journalTitle, date: r.firstPublicationDate || r.pubYear,
        url: r.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${r.pmid}/` : `https://europepmc.org/article/${r.source}/${r.id}`,
        ...classifyPub(r)
      }))
    };
  };

  // Evidence stage and source type, derived from the index's article types and subject headings (automatic, so imperfect).
  function classifyPub(r) {
    const types = (r.pubTypeList?.pubType || []).map((x) => x.toLowerCase());
    const mesh = (r.meshHeadingList?.meshHeading || []).map((m) => m.descriptorName.toLowerCase());
    const has = (re) => types.some((t) => re.test(t));
    const source = r.source === 'PPR' ? 'Preprint, not peer reviewed' : 'Journal article';
    let stage;
    const phase = types.find((t) => /clinical trial, phase/.test(t));
    if (phase) stage = `Phase ${{ i: 1, ii: 2, iii: 3, iv: 4 }[/phase (iv|iii|ii|i)/.exec(phase)?.[1]] || ''} trial`.replace('  ', ' ');
    else if (has(/clinical trial|randomized controlled/)) stage = 'Clinical trial';
    else if (has(/systematic review|meta-analysis/)) stage = 'Systematic review';
    else if (has(/guideline|consensus/)) stage = 'Guideline';
    else if (has(/review/)) stage = 'Review';
    else if (has(/case report/)) stage = 'Case report';
    else if (has(/observational/)) stage = 'Observational study';
    else {
      const lab = mesh.some((m) => /^animals$|^mice$|^rats$|cell line|in vitro|xenograft|zebrafish/.test(m));
      const human = mesh.includes('humans');
      stage = lab && !human ? 'Lab study' : lab ? 'Lab and patient data' : human ? 'Patient data' : 'Not classified';
    }
    return { stage, source };
  }

  // OpenAlex: number of papers per country (one request per cancer type; keyless quota is small, so cache per session).
  async function paperCounts(term) {
    const key = 'gcrh-oa2-' + term;
    const uk = UK_SPELLING(term);
    const titles = uk === term ? `"${term}"` : `"${term}"|"${uk}"`;
    try { const hit = sessionStorage.getItem(key); if (hit) return JSON.parse(hit); } catch { /* ignore */ }
    const d = await getJSON(`https://api.openalex.org/works?filter=${encodeURIComponent(`title.search:${titles}`)}&group_by=authorships.institutions.country_code`);
    const out = {};
    for (const g of d.group_by || []) out[String(g.key).split('/').pop().toUpperCase()] = g.count;
    try { sessionStorage.setItem(key, JSON.stringify(out)); } catch { /* ignore */ }
    return out;
  }

  // ISRCTN registry (UK-based, international). Official XML API; full-text search, so we re-check the condition client-side.
  // Returns { trials, dropped } where dropped counts records also registered on ClinicalTrials.gov (left out to avoid duplicates).
  async function isrctnTrials(term, countryName) {
    const sub = SUBTYPE[term];
    if (sub) term = sub.cond;
    const uk = UK_SPELLING(term);
    const q = `("${term}" OR "${uk}") AND recruitmentStatus:recruiting`;
    const url = `https://www.isrctn.com/api/query/format/default?q=${encodeURIComponent(q)}&limit=40`;
    if (!cache.has(url)) cache.set(url, fetch(url, withTimeout(20000)).then((r) => { if (!r.ok) throw new Error(r.status); return r.text(); }).catch((err) => { cache.delete(url); throw friendly(err); }));
    const doc = new DOMParser().parseFromString(await cache.get(url), 'application/xml');
    const one = (el, name) => el?.getElementsByTagNameNS('*', name)[0];
    const txt = (el, name) => (one(el, name)?.textContent || '').trim();
    const norm = (x) => x.toLowerCase().replace(/leukaemia|leukemia/g, 'leuk').replace(/tumour/g, 'tumor').replace(/[^a-z0-9 ]+/g, ' ');
    const words = norm(term).split(/\s+/).filter(Boolean);
    const seen = new Set();
    let dropped = 0;
    const trials = [...doc.getElementsByTagNameNS('*', 'fullTrial')].map((ft) => {
      // ISRCTN lists the UK nations separately; fold them into one country name.
      const countries = [...new Set([...(one(ft, 'recruitmentCountries')?.getElementsByTagNameNS('*', 'country') || [])].map((x) => canonCountry(x.textContent)))];
      return {
        id: 'ISRCTN' + txt(ft, 'isrctn'), nct: txt(ft, 'clinicalTrialsGovNumber'), updated: (one(ft, 'trial')?.getAttribute('lastUpdated') || '').slice(0, 10), title: txt(one(ft, 'trialDescription'), 'title'), condition: (one(ft, 'conditions')?.textContent || '').replace(/\s+/g, ' ').trim(),
        minAge: txt(ft, 'lowerAgeLimit'), maxAge: txt(ft, 'upperAgeLimit'), sex: txt(ft, 'gender'), phase: txt(ft, 'phase'), countries
      };
    }).filter((t) => {
      const hay = norm(t.title + ' ' + t.condition);
      if (!words.every((w) => hay.includes(w))) return false;
      if (countryName && !t.countries.some((c) => c.toLowerCase() === countryName.toLowerCase())) return false;
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      if (/^NCT\d{8}$/i.test(t.nct)) { dropped++; return false; }
      return true;
    });
    return { trials, dropped };
  }

  const registryLink = (r, term) => (r.search ? r.search.replace('{q}', encodeURIComponent(term || 'cancer')) : r.url);

  // ---------- shared fragments ----------
  const crumbs = (items) => `<div class="crumbs">${items.map(([t, h]) => (h ? `<a href="${h}">${e(t)}</a>` : e(t))).join(' &nbsp;/&nbsp; ')}</div>`;
  const SITE = 'Global Cancer Research Hub';
  // When the site's static content was last checked against its sources.
  const VERIFIED = { guidance: '2026-12-23', support: '2026-12-23', chromosomes: '2026-11-20', citations: '2026-10-04', countryLinks: '2026-12-23', stats: '2026-10-05', registries: '2026-10-04' };
  const longDate = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const stamp = () => new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const retrieved = (src) => `Retrieved live from ${src} on ${stamp()}.`;
  const SETTINGS = [
    ['', 'Any'],
    ['newly', 'Newly diagnosed / untreated', '("newly diagnosed" OR "previously untreated" OR untreated OR "first-line")'],
    ['relapsed', 'Relapsed or refractory', '(relapsed OR refractory)'],
    ['maintenance', 'Maintenance', '(maintenance)'],
    ['mrd', 'MRD-positive / residual disease', '("measurable residual disease" OR "minimal residual disease" OR MRD)']
  ];
  const BIOMARKERS = window.BIOMARKERS || {};
  const CHROMOSOMES = window.CHROMOSOME_CHANGES || {};
  const rootOfTerm = (term) => ROOTS.find((r) => r.term === term || flatten(r.children || []).some((t) => t.term === term));
  const pageHead = (title, sub, trail) => { document.title = `${title} | ${SITE}`; return headHtml(title, sub, trail); };
  const headHtml = (title, sub, trail) => `<div class="page-head"><div class="wrap">${trail ? crumbs(trail) : ''}<h1>${e(title)}</h1>${sub ? `<p>${e(sub)}</p>` : ''}</div></div>`;
  const trialsHref = (q) => '#/trials?' + new URLSearchParams(Object.entries(q).filter(([, v]) => v)).toString();
  const reviewNotice = '<p class="source-note">Draft text. The summaries on this page have not yet been reviewed by a medical board or matched to citations.</p>';

  // Cancer picker: one bold, ruled-off group per cancer, with its types and indented subtypes beneath.
  function typeOptions(selected) {
    const opt = (value, label) => `<option value="${e(value)}"${value === selected ? ' selected' : ''}>${label}</option>`;
    return opt('Cancer', 'Any cancer') + ROOTS.map((root) => `<hr><optgroup label="${e(root.name)}">${opt(root.term, `All ${e(root.name.toLowerCase())}`)}${flatten(root.children || []).map((t) => opt(t.term, '\u00a0\u00a0'.repeat(t.depth) + e(t.name))).join('')}</optgroup>`).join('');
  }
  const ALL_COUNTRIES = [...new Set([...COUNTRIES.map((c) => c.name), 'Austria', 'Bangladesh', 'Belgium', 'Bulgaria', 'Chile', 'Colombia', 'Croatia', 'Cuba', 'Czechia', 'Denmark', 'Ethiopia', 'Finland', 'Ghana', 'Greece', 'Hong Kong', 'Hungary', 'Indonesia', 'Ireland', 'Jordan', 'Kenya', 'Kuwait', 'Lebanon', 'Malaysia', 'Morocco', 'New Zealand', 'Norway', 'Pakistan', 'Peru', 'Philippines', 'Poland', 'Portugal', 'Qatar', 'Romania', 'Serbia', 'Singapore', 'Sri Lanka', 'Sweden', 'Switzerland', 'Taiwan', 'Tanzania', 'Tunisia', 'Uganda', 'Ukraine', 'United Arab Emirates', 'Vietnam'])].sort((a, b) => a.localeCompare(b));

  // Country picker: opens the full scrollable list on every focus/click; typing narrows it.
  // Follows the ARIA combobox pattern: the highlighted option is announced through aria-activedescendant.
  function bindCountryPicker() {
    const input = document.getElementById('f-country'), menu = document.getElementById('country-menu');
    if (!input || !menu) return;
    let active = -1, filtering = false;
    const options = () => [...menu.querySelectorAll('li[data-v]')];
    const setActive = (i) => {
      const items = options();
      active = i;
      items.forEach((li, n) => { li.classList.toggle('act', n === i); li.setAttribute('aria-selected', n === i ? 'true' : 'false'); });
      if (items[i]) { input.setAttribute('aria-activedescendant', items[i].id); items[i].scrollIntoView({ block: 'nearest' }); } else input.removeAttribute('aria-activedescendant');
    };
    const close = () => { menu.hidden = true; filtering = false; active = -1; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); };
    const pick = (li) => { input.value = li.dataset.v; close(); };
    const draw = () => {
      const q = filtering ? input.value.trim().toLowerCase() : '';
      const names = ALL_COUNTRIES.filter((n) => !q || n.toLowerCase().includes(q));
      const rows = (q ? [] : [['', 'Any country']]).concat(names.map((n) => [n, n]));
      menu.innerHTML = rows.map(([v, label], i) => `<li role="option" id="country-opt-${i}" data-v="${e(v)}" aria-selected="false"${v && v === input.value ? ' class="sel"' : ''}>${e(label)}</li>`).join('') || '<li class="none" role="presentation">No matching country</li>';
      menu.hidden = false; active = -1;
      input.setAttribute('aria-expanded', 'true');
      const sel = menu.querySelector('.sel');
      if (sel && !filtering) menu.scrollTop = sel.offsetTop - 80;
    };
    input.addEventListener('focus', draw);
    input.addEventListener('click', draw);
    input.addEventListener('input', () => { filtering = true; draw(); });
    input.addEventListener('blur', close);
    menu.addEventListener('mousedown', (ev) => { ev.preventDefault(); const li = ev.target.closest('li[data-v]'); if (li) pick(li); });
    input.addEventListener('keydown', (ev) => {
      const items = options();
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        if (menu.hidden) return draw();
        setActive(Math.max(0, Math.min(items.length - 1, active + (ev.key === 'ArrowDown' ? 1 : -1))));
      } else if (ev.key === 'Enter' && !menu.hidden && active >= 0) { ev.preventDefault(); pick(items[active]); }
      else if (ev.key === 'Escape') close();
    });
  }

  const RADII = [25, 50, 100, 250, 500];
  function finderForm(q, compact) {
    const ph = (q.phases || '').split(',');
    const place = `<div class="field${compact ? '' : ' wide'}"><label for="f-near">City or postcode <span class="opt">optional</span></label><div class="near"><input id="f-near" name="near" autocomplete="off" placeholder="e.g. Lyon, Chicago, SW1A 1AA" value="${e(q.near || '')}"><select name="radius" aria-label="Distance">${RADII.map((r) => `<option value="${r}"${String(q.radius || 100) === String(r) ? ' selected' : ''}>within ${r} km</option>`).join('')}</select></div></div>`;
    return `<form class="filters" id="finder">
      <label class="field wide">Cancer type<select name="cond">${typeOptions(q.cond || DEFAULT_COND)}</select></label>
      <div class="field combo${compact ? '' : ' wide'}"><label for="f-country">Country</label><input id="f-country" name="country" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="country-menu" aria-autocomplete="list" placeholder="Any country" value="${e(q.country || '')}"><ul id="country-menu" class="combo-menu" role="listbox" aria-label="Countries" hidden></ul></div>
      ${place}
      <label class="field">Patient age<input name="age" type="number" min="0" max="120" placeholder="Years" value="${e(q.age || '')}"></label>
      ${compact ? '' : `
      <label class="field">Sex<select name="sex"><option value="">Any</option><option value="FEMALE"${q.sex === 'FEMALE' ? ' selected' : ''}>Female</option><option value="MALE"${q.sex === 'MALE' ? ' selected' : ''}>Male</option></select></label>
      <label class="field">Status<select name="status"><option value="">Recruiting now</option><option value="all-open"${q.status === 'all-open' ? ' selected' : ''}>Recruiting + opening soon</option></select></label>
      <label class="field wide">Keyword (drug, sponsor…) <input name="term" placeholder="e.g. venetoclax, CAR-T" value="${e(q.term || '')}"></label>
      <label class="field">Disease setting<select name="setting">${SETTINGS.map(([v, l]) => `<option value="${v}"${q.setting === v ? ' selected' : ''}>${e(l)}</option>`).join('')}</select></label>
      <label class="field">Eligibility text mentions<input name="elig" placeholder="e.g. venetoclax, transplant" value="${e(q.elig || '')}" title="Searches the trial's eligibility criteria for this word or phrase, whether it is required or excluded"></label>
      <fieldset class="field group" id="bio-field"><legend>Gene mutation or cell marker <span class="opt">optional: fine to leave blank if you are not sure</span></legend>
        <div class="checks" id="bio-checks">${markerChecks('bio', BIOMARKERS, q.cond || DEFAULT_COND, q.bio)}</div>
        <div class="checks match-mode" role="radiogroup" aria-label="How ticked markers are combined"><label><input type="radio" name="mm" value=""${q.mm === 'all' ? '' : ' checked'}> Trials mentioning <strong>any</strong> ticked item</label><label><input type="radio" name="mm" value="all"${q.mm === 'all' ? ' checked' : ''}> Trials mentioning <strong>all</strong> ticked items</label></div>
      </fieldset>
      <details id="adv" class="adv" style="grid-column:1/-1"${q.chr ? ' open' : ''}><summary>Advanced filters${q.chr ? ` <span class="tag navy">${q.chr.split(',').length} selected</span>` : ''}</summary><div class="inner">
        <fieldset class="field group" id="chr-field"><legend>Chromosome change <span class="opt">optional</span></legend><div class="checks" id="chr-checks">${markerChecks('chr', CHROMOSOMES, q.cond || DEFAULT_COND, q.chr)}</div><span class="source-note" style="font-weight:400">Changes to whole chromosomes or large pieces of them, found by chromosome testing. The number is how many recruiting trials for the selected cancer type mention each one. Ticked chromosome changes are combined with ticked markers above.</span></fieldset>
      </div></details>
      <fieldset class="field group"><legend>Phase <span class="opt">optional</span></legend><div class="checks">${[['EARLY_PHASE1', 'Early 1'], ['PHASE1', '1'], ['PHASE2', '2'], ['PHASE3', '3'], ['PHASE4', '4']].map(([v, l]) => `<label><input type="checkbox" name="phase" value="${v}"${ph.includes(v) ? ' checked' : ''}> Phase ${l}</label>`).join('')}</div></fieldset>`}
      <div class="form-actions"><button class="btn btn-orange" type="submit">Search trials</button>${compact ? '' : ' <button class="btn btn-outline btn-sm" type="button" id="forget">Forget my details</button>'}</div>
    </form>`;
  }
  function markerChecks(name, source, cond, selected) {
    const root = rootOfTerm(cond);
    const list = root ? source[root.slug] || [] : [];
    const on = labelsOf(selected);
    if (!list.length) return '<span class="source-note">Choose a cancer type to see these options.</span>';
    return list.map((m) => { const label = typeof m === 'string' ? m : m.label; return `<label><input type="checkbox" name="${name}" value="${e(label)}"${on.includes(label) ? ' checked' : ''}> ${e(label)}${name === 'chr' ? ` <span class="source-note" data-chr-count="${e(label)}"></span>` : ''}</label>`; }).join('');
  }
  // Live count of recruiting trials mentioning each chromosome change, for the selected cancer type.
  function loadChrCounts(cond) {
    const token = renderToken;
    pool([...document.querySelectorAll('[data-chr-count]')], 3, async (el) => {
      const n = await countTrials({ cond, chr: el.dataset.chrCount }).catch(() => null);
      if (token === renderToken && el.isConnected) el.textContent = n == null ? '' : `(${fmt(n)})`;
    });
  }
  let scrollToResults = false;
  function bindFinder() {
    const form = document.getElementById('finder');
    if (!form) return;
    bindCountryPicker();
    const condSel = form.querySelector('select[name=cond]');
    const ticked = (name) => [...form.querySelectorAll(`input[name=${name}]:checked`)].map((x) => x.value).join(',');
    condSel.addEventListener('change', (ev) => {
      const box = document.getElementById('bio-checks');
      if (box) box.innerHTML = markerChecks('bio', BIOMARKERS, ev.target.value, ticked('bio'));
      const chrBox = document.getElementById('chr-checks');
      if (chrBox) { chrBox.innerHTML = markerChecks('chr', CHROMOSOMES, ev.target.value, ticked('chr')); if (adv?.open) loadChrCounts(ev.target.value); }
    });
    // Counts are only fetched once the advanced section is opened.
    const adv = document.getElementById('adv');
    if (adv) { adv.addEventListener('toggle', () => { if (adv.open) loadChrCounts(condSel.value); }); if (adv.open) loadChrCounts(condSel.value); }
    document.getElementById('forget')?.addEventListener('click', (ev) => {
      forgetDetails();
      form.querySelectorAll('input[name=age], input[name=country], input[name=near]').forEach((x) => { x.value = ''; });
      form.querySelector('select[name=sex]').value = '';
      ev.currentTarget.textContent = 'Details forgotten';
    });
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      const q = { cond: fd.get('cond'), country: canonCountry(fd.get('country')), near: (fd.get('near') || '').trim(), age: fd.get('age'), sex: fd.get('sex'), status: fd.get('status'), term: (fd.get('term') || '').trim(), phases: fd.getAll('phase').join(','), setting: fd.get('setting') || '', bio: fd.getAll('bio').join(','), chr: fd.getAll('chr').join(','), mm: fd.get('mm') || '', elig: (fd.get('elig') || '').trim() };
      if (q.near) q.radius = fd.get('radius');
      if (labelsOf(q.bio).length + labelsOf(q.chr).length < 2) q.mm = '';
      profile.set({ ...profile.get(), ...(q.age ? { age: q.age } : {}), ...(q.sex ? { sex: q.sex } : {}), ...(q.country ? { country: q.country } : {}) });
      scrollToResults = true;
      const next = trialsHref(q);
      if (location.hash === next) route(); else location.hash = next;
    });
  }
  function forgetDetails() {
    try { localStorage.removeItem('gcrh-profile'); localStorage.removeItem('gcrh-shortlist'); Object.keys(sessionStorage).filter((k) => k.startsWith('gcrh-')).forEach((k) => sessionStorage.removeItem(k)); } catch { /* storage unavailable */ }
  }

  // Saved trials ("my list"), kept only in this browser.
  const shortlist = {
    get() { try { return JSON.parse(localStorage.getItem('gcrh-shortlist') || '{}'); } catch { return {}; } },
    toggle(id, title) { const s = this.get(); if (s[id]) delete s[id]; else s[id] = { title, added: new Date().toISOString().slice(0, 10) }; try { localStorage.setItem('gcrh-shortlist', JSON.stringify(s)); } catch { /* storage unavailable */ } return !!s[id]; }
  };
  const saveButton = (id, title) => `<button type="button" class="btn btn-outline btn-sm" data-save="${e(id)}" data-title="${e(title)}" aria-pressed="${shortlist.get()[id] ? 'true' : 'false'}">${shortlist.get()[id] ? 'Saved to my list ✓' : 'Save to my list'}</button>`;
  document.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-save]');
    if (!b) return;
    const on = shortlist.toggle(b.dataset.save, b.dataset.title);
    b.textContent = on ? 'Saved to my list ✓' : 'Save to my list';
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });

  // Why a trial matched a filter: where the phrase appears in its record.
  const reEscape = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const phrasesOf = (expr) => [...expr.matchAll(/"([^"]+)"|([^\s()"]+)/g)].map((m) => m[1] || m[2]).filter((t) => !/^(OR|AND|NOT)$/.test(t));
  function whyMatched(p, concepts) {
    if (!concepts.length) return '';
    const crit = p.eligibilityModule?.eligibilityCriteria || '';
    const cut = crit.search(/exclusion criteria/i);
    const inc = cut < 0 ? crit : crit.slice(0, cut), exc = cut < 0 ? '' : crit.slice(cut);
    const head = [p.identificationModule?.briefTitle, ...(p.conditionsModule?.conditions || []), ...(p.conditionsModule?.keywords || [])].join(' · ');
    const rows = concepts.map((c) => {
      const re = new RegExp(`(^|[^A-Za-z0-9])(${phrasesOf(c.expr).map(reEscape).join('|')})(?![A-Za-z0-9])`, 'i');
      const inInc = re.exec(inc), inExc = re.exec(exc), inHead = re.test(head);
      const snip = (text, m) => { const i = m.index, s = text.slice(Math.max(0, i - 70), i + 110).replace(/\s+/g, ' ').trim(); return `<span class="snip">“…${e(s)}…”</span>`; };
      let where, cls = '';
      if (inInc && inExc) { where = `appears under both inclusion and exclusion criteria ${snip(inc, inInc)}`; cls = 'unk'; }
      else if (inInc) { where = `listed under inclusion criteria ${snip(inc, inInc)}`; cls = 'yes'; }
      else if (inExc) { where = `listed under <strong>exclusion</strong> criteria, so it may rule a patient out ${snip(exc, inExc)}`; cls = 'no'; }
      else if (inHead) { where = 'named in the trial\'s title, conditions or keywords'; cls = 'yes'; }
      else { where = 'mentioned elsewhere in the registry record'; cls = 'unk'; }
      return `<li class="${cls}"><strong>${e(c.label)}</strong>: ${where}</li>`;
    });
    return `<div class="why"><b>Why this matched</b><ul class="check-list">${rows.join('')}</ul></div>`;
  }

  // ctx: { q, concepts, geo } from the search that produced this card (all optional).
  function trialCard(s, ctx = {}) {
    const p = s.protocolSection || {};
    const id = p.identificationModule?.nctId;
    const title = p.identificationModule?.briefTitle || '';
    const el = p.eligibilityModule || {};
    const locs = p.contactsLocationsModule?.locations || [];
    const countries = [...new Set(locs.map((l) => l.country).filter(Boolean))];
    const phases = (p.designModule?.phases || []).map((x) => x.replace('PHASE', 'Phase ').replace('EARLY_', 'Early ').replace('NA', 'N/A'));
    const drugs = (p.armsInterventionsModule?.interventions || []).map((i) => i.name);
    const ages = [el.minimumAge, el.maximumAge].some(Boolean) ? `${el.minimumAge || 'No minimum'} – ${el.maximumAge || 'no maximum'}` : 'No age limit stated';
    const q = ctx.q || {};
    let local = '';
    if (q.country) {
      const here = locs.filter((l) => (l.country || '').toLowerCase() === q.country.toLowerCase());
      const open = here.filter((l) => l.status === 'RECRUITING');
      const soon = here.filter((l) => l.status === 'NOT_YET_RECRUITING' || l.status === 'ENROLLING_BY_INVITATION');
      const cities = [...new Set((open.length ? open : soon.length ? soon : here).map((l) => l.city).filter(Boolean))];
      const state = open.length ? `${open.length} of ${here.length} site${here.length === 1 ? '' : 's'} recruiting` : soon.length ? `${soon.length} site${soon.length === 1 ? '' : 's'} opening soon, none recruiting yet` : 'no site recruiting right now';
      local = `<div style="grid-column:1/-1"><b>In ${e(q.country)}</b><span class="tag ${open.length ? 'green' : 'orange'}">${e(state)}</span> ${e(cities.slice(0, 5).join(', '))}${cities.length > 5 ? ` +${cities.length - 5} more` : ''}</div>`;
    }
    let near = '';
    if (ctx.geo) {
      const withPoint = locs.filter((l) => l.geoPoint).map((l) => ({ l, d: km(ctx.geo, { lat: l.geoPoint.lat, lon: l.geoPoint.lon }) })).sort((a, b) => a.d - b.d);
      const best = withPoint.find((x) => x.l.status === 'RECRUITING') || withPoint[0];
      if (best) near = `<div style="grid-column:1/-1"><b>Nearest ${best.l.status === 'RECRUITING' ? 'recruiting ' : ''}site</b>${e([best.l.facility, best.l.city, best.l.country].filter(Boolean).join(', '))} · about ${fmt(Math.round(best.d))} km away${best.l.status && best.l.status !== 'RECRUITING' ? ` <span class="tag orange">${e(titleCase(best.l.status))}</span>` : ''}</div>`;
    }
    return `<article class="card trial">
      <div class="tags"><span class="tag green">${e(titleCase(p.statusModule?.overallStatus))}</span>${phases.map((x) => `<span class="tag navy">${e(x)}</span>`).join('')}<span class="tag navy">${e(titleCase(p.designModule?.studyType || ''))}</span><span class="tag">Registry record · ClinicalTrials.gov ${e(id)}</span></div>
      <h3><a href="#/trial/${e(id)}">${e(title)}</a></h3>
      <div class="trial-meta">
        ${near}${local}
        <div><b>Sponsor</b>${e(p.sponsorCollaboratorsModule?.leadSponsor?.name || '—')}</div>
        <div><b>Age / sex</b>${e(ages)} · ${e(titleCase(el.sex || 'All'))}</div>
        <div><b>Countries (${countries.length})</b>${e(countries.slice(0, 6).join(', ') || 'Not listed')}${countries.length > 6 ? ` +${countries.length - 6} more` : ''}</div>
        <div style="grid-column:1/-1"><b>Treatments studied</b>${e(drugs.slice(0, 6).join(', ') || '—')}${drugs.length > 6 ? '…' : ''}</div>
        <div style="grid-column:1/-1"><b>Registry record last updated</b>${e(p.statusModule?.lastUpdatePostDateStruct?.date || 'not stated')} · verified against ClinicalTrials.gov ${e(stamp())}</div>
      </div>
      ${whyMatched(p, ctx.concepts || [])}
      <p style="margin-top:12px"><a class="btn btn-outline btn-sm" href="#/trial/${e(id)}">Eligibility, sites &amp; how to enroll</a> ${saveButton(id, title)}</p>
    </article>`;
  }

  // Numbered references for a page: T(x) renders a statement (plain string or {text, cites}) with its reference links.
  function makeRefs() {
    const refs = [];
    const ref = (c) => { let i = refs.findIndex((r) => r.url === c.url); if (i < 0) i = refs.push(c) - 1; return `<sup><a href="#ref-${i + 1}" aria-label="Reference ${i + 1}">[${i + 1}]</a></sup>`; };
    const T = (x) => (typeof x === 'string' ? e(x) : e(x.text) + (x.cites || []).map(ref).join(''));
    const list = () => (refs.length ? `<ol class="refs">${refs.map((r, i) => `<li id="ref-${i + 1}">${ext(r.url, r.label)}</li>`).join('')}</ol>` : '');
    return { refs, ref, T, list };
  }
  const GUIDE = window.GUIDANCE || null;
  const PUBLISHER = (window.SITE_CONFIG || {}).publisher || null;
  const REVIEW = (window.SITE_CONFIG || {}).review || null;
  const reviewLine = () => (REVIEW && REVIEW.name
    ? `<p class="reviewed">Medically reviewed by ${e(REVIEW.name)}${REVIEW.credentials ? `, ${e(REVIEW.credentials)}` : ''}${REVIEW.date ? `, on ${longDate(REVIEW.date)}` : ''}.</p>`
    : '<p class="reviewed" style="border-color:var(--warn-line)">Not yet reviewed by a clinician. Each statement links to the source that supports it.</p>');
  function urgentBox(T, pathKey) {
    if (!GUIDE) return '';
    const u = GUIDE.urgent, extra = u.extra?.[pathKey];
    return `<div class="urgent" role="note" aria-labelledby="urgent-h"><h3 id="urgent-h">When to get urgent help</h3>
      ${extra ? `<p>${T(extra)}</p>` : ''}
      <p>During leukemia or its treatment, contact your care team the same day, or emergency services, if you have:</p>
      <ul>${u.bullets.map((b) => `<li>${T(b)}</li>`).join('')}</ul>
      <p>${T(u.closing)}</p>
      <p class="source-note" style="margin:0">Drawn from the sources cited. This wording has not yet been approved by a clinician reviewing this site. <a href="#/living">More on living with treatment</a></p></div>`;
  }
  const OUTLOOK_RE = /poor (outcome|response|prognosis)|worse outcome|adverse[- ]risk|respond poorly|poorly to|outcomes[^.]*are poor|harder to treat/i;

  // ----- glossary: tap-to-define terms in running text -----
  const GLOSSARY = (window.PATIENT || {}).glossary || [];
  const TERM_RE = (() => {
    const all = GLOSSARY.flatMap((g, i) => g.match.map((m) => [m, i])).sort((a, b) => b[0].length - a[0].length);
    return all.length ? { re: new RegExp(`(^|[^A-Za-z0-9])(${all.map(([m]) => reEscape(m)).join('|')})(?![A-Za-z0-9])`, 'i'), index: new Map(all.map(([m, i]) => [m.toLowerCase(), i])) } : null;
  })();
  // Marks the first use of each glossary term inside the given element. Skips links, headings, buttons and form controls.
  function annotateTerms(rootEl) {
    if (!TERM_RE || !rootEl) return;
    const seen = new Set();
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement.closest('a, button, h1, h2, h3, h4, sup, abbr, select, label, legend, .tags, .tag, .refs, table') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (let node of nodes) {
      for (let guard = 0; guard < 6; guard++) {
        const m = TERM_RE.re.exec(node.nodeValue);
        if (!m) break;
        const i = TERM_RE.index.get(m[2].toLowerCase());
        const start = m.index + m[1].length;
        const after = node.splitText(start).splitText(m[2].length);
        const word = after.previousSibling;
        if (!seen.has(i)) {
          seen.add(i);
          const el = document.createElement('abbr');
          el.className = 'term'; el.tabIndex = 0; el.dataset.term = i; el.setAttribute('role', 'button'); el.setAttribute('aria-label', `${word.nodeValue}: show definition`);
          word.replaceWith(el); el.textContent = m[2];
        }
        node = after;
      }
    }
  }
  let termPop = null;
  const closeTerm = () => { if (termPop) { termPop.remove(); termPop = null; } };
  function openTerm(el) {
    closeTerm();
    const g = GLOSSARY[+el.dataset.term];
    if (!g) return;
    termPop = document.createElement('div');
    termPop.className = 'term-pop'; termPop.setAttribute('role', 'tooltip');
    termPop.innerHTML = `<b>${e(g.term)}</b>${e(g.definition)} <a href="#/glossary">Glossary</a>`;
    document.body.appendChild(termPop);
    const r = el.getBoundingClientRect();
    termPop.style.top = `${r.bottom + scrollY + 6}px`;
    termPop.style.left = `${Math.max(8, Math.min(r.left + scrollX, scrollX + innerWidth - termPop.offsetWidth - 8))}px`;
  }
  document.addEventListener('click', (ev) => { const t = ev.target.closest('abbr.term'); if (t) openTerm(t); else if (!ev.target.closest('.term-pop')) closeTerm(); });
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeTerm(); else if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches?.('abbr.term')) { ev.preventDefault(); openTerm(ev.target); } });
  window.addEventListener('hashchange', closeTerm);

  function glossaryPage() {
    main.innerHTML = pageHead('Glossary', 'Plain-language meanings of the medical terms used on this site.', [['Home', '#/'], ['Glossary']]) + `
      <section class="band"><div class="wrap">
        <p class="source-note">On other pages, terms with a dotted underline can be tapped to show their meaning. Definitions are written for this site and each links to the source it was checked against (last checked ${longDate(VERIFIED.guidance)}). Not yet approved by a clinician.</p>
        <dl class="glossary">${GLOSSARY.map((g) => `<dt id="term-${e(g.term.toLowerCase().replace(/[^a-z0-9]+/g, '-'))}">${e(g.term)}</dt><dd>${e(g.definition)} <span class="source-note">${ext(g.source.url, g.source.label)}</span></dd>`).join('')}</dl>
        <p class="no-print" style="margin-top:20px"><button type="button" class="btn btn-outline btn-sm" onclick="window.print()">Print the glossary</button></p>
      </div></section>`;
  }

  function newlyDiagnosedPage() {
    const R = makeRefs();
    const sections = (window.PATIENT || {}).newly || [];
    main.innerHTML = pageHead('Newly diagnosed with leukemia', 'First steps, questions to ask, how to read test results, and where to find practical help.', [['Home', '#/'], ['Newly diagnosed']]) + `
      <section class="band"><div class="wrap two-col"><div id="guide">
        ${reviewLine()}
        ${sections.map((sec) => `<h2 style="margin-top:28px">${e(sec.heading)}</h2><ul class="facts">${sec.items.map((x) => `<li>${R.T(x)}</li>`).join('')}</ul>`).join('')}
        <h3 style="margin-top:1.6em">References</h3>${R.list()}
        <p class="source-note">Statements were checked against their sources on ${longDate(VERIFIED.guidance)}.</p>
      </div><aside class="stack">
        <div class="card no-print"><h3>Take this with you</h3><p>Print this page and write your own questions on it before an appointment.</p><button type="button" class="btn btn-cta btn-sm" onclick="window.print()">Print this guide</button></div>
        <div class="card"><h3>Next steps</h3><p><a href="#/cancers/leukemia">Choose your type of leukemia</a></p><p><a href="#/living">Living with treatment, and when to get urgent help</a></p><p><a href="#/trials">Find clinical trials</a></p><p><a href="#/glossary">Glossary of terms</a></p></div>
        ${helpCard(profile.get().country)}
      </aside></div></section>`;
    annotateTerms(document.getElementById('guide'));
  }

  function livingPage() {
    const R = makeRefs();
    main.innerHTML = pageHead('Living with treatment', 'What to watch for during leukemia treatment, and when to get help quickly.', [['Home', '#/'], ['Living with treatment']]) + `
      <section class="band"><div class="wrap two-col"><div>
        ${reviewLine()}
        ${urgentBox(R.T, '')}
        <h2>Common effects of leukemia and its treatment</h2>
        <ul class="facts">${(GUIDE?.living || []).map((x) => `<li>${R.T(x)}</li>`).join('')}</ul>
        <h3 style="margin-top:1.6em">References</h3>${R.list()}
        <p class="source-note">Statements were checked against their sources on ${longDate(VERIFIED.guidance)}.</p>
      </div><aside class="stack">
        ${helpCard(profile.get().country)}
        <div class="card no-print"><button type="button" class="btn btn-outline btn-sm" onclick="window.print()">Print this page</button></div>
        <div class="card"><h3>More for patients and families</h3><p><a href="#/newly-diagnosed">Newly diagnosed: first steps</a></p><p><a href="#/glossary">Glossary of terms</a></p><p><a href="#/enroll">How to join a clinical trial</a></p></div>
      </aside></div></section>`;
  }

  // ---------- pages ----------
  const world = (slug) => STATS[slug]?.WORLD;
  const cancerCard = (c) => `<a class="card" href="#/cancers/${c.slug}"><h3>${e(c.name)}</h3>${world(c.slug) ? `<p>${fmt(world(c.slug).cases)} new cases worldwide in ${e(WORLD.year)}</p>` : ''}<span class="more">${c.children.length} types</span></a>`;

  function home() {
    document.title = SITE;
    const subject = FOCUS ? FOCUS.name.toLowerCase() : 'cancer';
    const fw = FOCUS && world(FOCUS.slug);
    const typesHref = FOCUS ? `#/cancers/${FOCUS.slug}` : '#/cancers';
    main.innerHTML = `
      <section class="hero"><div class="wrap" style="padding-top:48px;padding-bottom:48px">
        <h1>Understand ${e(subject)}, treatments and open trials</h1>
        <p>Plain-language information with every statement linked to its source, and a tool for finding clinical trials that are recruiting near you.</p>
        <div class="entry-cards">
          <a class="card" href="#/newly-diagnosed"><h3>Just diagnosed</h3><p>First steps, questions to ask your care team, and how to read your test results.</p></a>
          <a class="card" href="${typesHref}"><h3>Choose your type</h3><p>${FOCUS ? e(FOCUS.children.filter((c) => !c.group).map((c) => c.abbr || c.name).join(', ')) + ' and rarer types: what each one is and how it is treated.' : 'Find your cancer and its types.'}</p></a>
          <a class="card" href="#/trials"><h3>Find trials near you</h3><p>Search open trials by city, country, age and type, then see how to contact the study team.</p></a>
        </div>
      </div></section>

      ${FOCUS ? `<section class="band"><div class="wrap">
        <div class="band-title"><h2>Types of ${e(subject)}</h2><a href="${typesHref}">All types and rarer forms</a></div>
        <div class="grid c4">${FOCUS.children.filter((c) => !c.group).map((c) => `<a class="card" href="#/cancers/${FOCUS.slug}/${c.slug}">${c.abbr ? `<span class="tag green">${e(c.abbr)}</span>` : ''}<h3 style="margin-top:8px">${e(c.name)}</h3>${c.tagline ? `<p>${e(c.tagline)}</p>` : ''}</a>`).join('')}</div>
      </div></section>` : `<section class="band"><div class="wrap">
        <div class="band-title"><h2>Explore by cancer</h2></div>
        <div class="grid c4">${ROOTS.map(cancerCard).join('')}</div>
      </div></section>`}

      <section class="band alt"><div class="wrap two-col">
        <div><h2>Find an open clinical trial</h2>
          <p class="lead">A tool for discovering trials to discuss with your care team. Only a study team can confirm that someone is eligible.</p>
          <div class="card">${finderForm(profile.get(), true)}</div>
          <p class="source-note" style="margin-top:10px"><span data-trials="${e(DEFAULT_COND)}">…</span> ${e(subject)} trials are recruiting worldwide right now (ClinicalTrials.gov, live). <a href="#/enroll">How joining a trial works</a></p>
        </div>
        <aside class="stack">
          ${GUIDE ? `<div class="urgent" style="margin:0"><h3>In treatment and feeling unwell?</h3><p style="margin:0">A fever of 38°C (100.4°F) or higher, bleeding that will not stop, or sudden trouble breathing need help the same day. <a href="#/living">When to get urgent help</a></p></div>` : ''}
          ${helpCard(profile.get().country)}
        </aside>
      </div></section>

      <section class="band"><div class="wrap">
        <div class="band-title"><h2>${FOCUS ? e(FOCUS.name) : 'Cancer'} around the world</h2><a href="#/countries">All ${COUNTRIES.length} countries</a></div>
        <p class="lead">Study groups, trial registries, regulators and patient organisations in each country, with the trials open there and what its researchers are publishing.</p>
        <div class="chips">${COUNTRIES.map((c) => `<a class="chip" href="#/countries/${c.code.toLowerCase()}">${e(c.name)}</a>`).join('')}</div>
        ${fw ? `<p class="source-note" style="margin-top:16px">Worldwide in ${e(WORLD.year)}, an estimated ${fmt(fw.cases)} people were diagnosed with ${e(subject)} and ${fmt(fw.deaths)} died from it. Source: ${statsSource}. Country figures are on each country page.</p>` : ''}
        <p style="margin-top:14px"><a class="btn btn-outline btn-sm" href="#/updates">What's new in ${e(subject)} research</a> <a class="btn btn-outline btn-sm" href="#/pipeline">Drugs in open trials</a></p>
      </div></section>`;
    bindFinder();
    const token = renderToken;
    pool([...main.querySelectorAll('[data-trials]')], 4, async (el) => {
      const n = await countTrials({ cond: el.dataset.trials }).catch(() => null);
      if (token === renderToken) el.textContent = n == null ? 'Many' : fmt(n);
    });
  }

  // Plain-language guides from other organisations for this page (data/patient.js).
  function patientLinks(pathKey) {
    const links = (window.PATIENT_LINKS || {})[pathKey] || [];
    return links.length ? `<div class="card"><h3>Plain-language guides</h3><p class="source-note">Written for patients by other organisations.</p>${links.map((l) => `<p style="margin:.3em 0">${ext(l.url, l.label)}</p>`).join('')}</div>` : '';
  }

  function cancerList() {
    main.innerHTML = pageHead('Cancer types', 'Choose a cancer, then drill down into its types and subtypes.', [['Home', '#/'], ['Cancer types']]) + `
      <section class="band"><div class="wrap"><div class="grid c3">${ROOTS.map((c) => `<a class="card" href="#/cancers/${c.slug}"><h3>${e(c.name)}</h3>${world(c.slug) ? `<p>${fmt(world(c.slug).cases)} new cases worldwide in ${e(WORLD.year)}</p>` : ''}<div class="tags">${c.children.map((k) => `<span class="tag">${e(k.abbr || k.name)}</span>`).join('')}</div></a>`).join('')}</div></div></section>`;
  }

  function nodePage(slugs) {
    const found = findNode(slugs);
    if (!found || found.node.soon) return notFound();
    const { node, path } = found;
    const trail = [['Home', '#/'], ['Cancer types', '#/cancers'], ...path.map((n, i) => [n.name, i < path.length - 1 ? nodeHref(path.slice(0, i + 1)) : null])];
    const kids = node.children || [];
    const short = node.abbr || node.name;
    const root = path[0], isRoot = path.length === 1;
    const st = isRoot ? STATS[root.slug] : null;
    const sub = node.tagline || (st ? `About ${fmt(st.WORLD.cases)} new cases and ${fmt(st.WORLD.deaths)} deaths worldwide in ${WORLD.year}, by IARC estimates.` : `${root.name}: open trials and research worldwide.`);
    // Statements may be plain strings or {text, cites:[{label,url}]}; cited ones get numbered reference links.
    const { refs, ref, T } = makeRefs();
    let treatHtml = '';
    const pathKey = path.map((n) => n.slug).join('/');
    const chromo = (window.CHROMOSOME_INFO || {})[pathKey];
    const plan = GUIDE?.plans?.[pathKey];
    const written = !!node.overview?.length;
    const outlook = written && [...(node.overview || []), ...(node.facts || []), ...(chromo?.items || [])].some((x) => OUTLOOK_RE.test(typeof x === 'string' ? x : x.text));
    const planList = (items) => `<ul class="plan">${items.map((x) => `<li><strong>${e(x.name)}</strong><br><span class="source-note">${e(x.note)}</span></li>`).join('')}</ul>`;
    main.innerHTML = pageHead(node.abbr ? `${node.name} (${node.abbr})` : node.name, sub, trail) + `
      <section class="band"><div class="wrap two-col">
        <div>
          ${st ? `<div class="stats" style="grid-template-columns:repeat(2,1fr);margin-bottom:10px"><div class="stat"><b>${fmt(st.WORLD.cases)}</b><span>new cases worldwide (${e(WORLD.year)})</span></div><div class="stat"><b>${fmt(st.WORLD.deaths)}</b><span>deaths worldwide (${e(WORLD.year)})</span></div></div><p class="source-note" style="margin-bottom:22px">${statsSource}</p>` : ''}
          ${written ? reviewLine() + urgentBox(T, pathKey) : ''}
          ${node.overview?.length || node.group ? '' : `<div class="notice info">A written summary of ${e(node.name.toLowerCase())} has not been published on this site yet. Everything on this page is live data: open trials, activity by country and recent research.</div>`}
          ${(node.overview || []).map((p) => `<p>${T(p)}</p>`).join('')}
          ${node.facts?.length ? `<h3 style="margin-top:1.4em">Key facts</h3><ul class="facts">${node.facts.map((f) => `<li>${T(f)}</li>`).join('')}</ul>` : ''}
          ${chromo ? `<h3 style="margin-top:1.6em" id="chromosomes">Chromosome changes</h3>${(chromo.intro || []).map((p) => `<p>${T(p)}</p>`).join('')}${chromo.items?.length ? `<ul class="facts">${chromo.items.map((x) => `<li><strong>${e(x.name)}.</strong> ${T(x)}${x.filter ? ` <a class="source-note" href="${trialsHref({ cond: node.term, chr: x.filter })}">Find trials</a>` : ''}</li>`).join('')}</ul>` : ''}${isRoot ? '<p class="source-note">Each leukemia type page lists the chromosome changes that matter most for that type.</p>' : ''}` : ''}
          ${outlook && GUIDE ? `<p class="source-note" style="margin-top:14px"><strong>About statements on outlook.</strong> ${T(GUIDE.outcomeContext)}</p>` : ''}
          ${node.global ? `<div class="notice info" style="margin-top:22px"><strong>Around the world.</strong> ${T(node.global)}</div>` : ''}
          ${treatHtml = plan ? `<div class="card"><h3>Treatments</h3><h4>Usually first</h4>${planList(plan.first)}<h4 style="margin-top:1em">If it comes back or stops responding</h4>${planList(plan.later)}<p class="source-note" style="margin-top:8px">Which of these apply depends on the person and the leukemia's features. Sources ${plan.cites.map(ref).join(' ')}</p></div>` : node.treatments?.length ? `<div class="card"><h3>Treatment approaches</h3><div class="tags">${node.treatments.map((t) => `<span class="tag navy">${e(t)}</span>`).join('')}</div>${(node.treatmentCites || []).length ? `<p class="source-note" style="margin-top:8px">Sources ${node.treatmentCites.map(ref).join(' ')}</p>` : ''}</div>` : '', ''}
          ${refs.length ? `<h3 style="margin-top:1.6em">References</h3><ol class="refs">${refs.map((r, i) => `<li id="ref-${i + 1}">${ext(r.url, r.label)}</li>`).join('')}</ol><p class="source-note">Each statement above links to the source that supports it; citations were last checked on ${longDate(VERIFIED.citations)}${chromo ? `, and those for chromosome changes on ${longDate(VERIFIED.chromosomes)}` : ''}. Many references are written for health professionals; the "Plain-language guides" box links versions written for patients. The text has not yet been reviewed by a clinician.</p>` : (node.overview?.length ? reviewNotice : '')}
        </div>
        <aside class="stack">
          ${isRoot ? `<div class="card" id="whats-new"><h3>What's new</h3><p class="loading">Loading the daily snapshot…</p></div>` : ''}
          ${node.group ? '' : `<div class="card"><h3>Open ${e(short)} trials</h3><p><span class="count loading" id="node-count">…</span><br><span class="source-note">recruiting worldwide right now</span></p><a class="btn btn-orange" href="${trialsHref({ cond: node.term })}">Find a trial</a></div>`}
          ${treatHtml}
          ${written ? '<div class="card"><h3>For patients and families</h3><p><a href="#/newly-diagnosed">Newly diagnosed: first steps</a></p><p><a href="#/living">Living with treatment</a></p><p><a href="#/help">Talk to a person</a></p><p><a href="#/glossary">Glossary of terms</a></p><p class="no-print"><button type="button" class="btn btn-outline btn-sm" onclick="window.print()">Print this page</button></p></div>' : ''}
          ${patientLinks(pathKey)}
          ${node.sources?.length ? `<div class="card"><h3>For health professionals</h3>${node.sources.map(([t, u]) => `<p style="margin:.3em 0">${ext(u, t)}</p>`).join('')}</div>` : ''}
        </aside>
      </div></section>

      ${kids.length ? `<section class="band alt"><div class="wrap">
        <div class="band-title"><h2>${path.length === 1 ? `Types of ${e(node.name.toLowerCase())}` : 'Subtypes'}</h2></div>
        <div class="grid c3">${kids.map((k) => `<a class="card" href="${nodeHref([...path, k])}">${k.abbr ? `<span class="tag green">${e(k.abbr)}</span>` : ''}<h3 style="margin-top:8px">${e(k.name)}</h3>${k.tagline ? `<p>${e(k.tagline)}</p>` : ''}${k.children?.length ? `<span class="more">${k.children.length} subtypes</span>` : '<span class="more">Details &amp; trials</span>'}</a>`).join('')}</div>
      </div></section>` : ''}

      ${node.group ? '' : `<section class="band"><div class="wrap">
        <div class="band-title"><h2>Open ${e(short)} trials by country</h2><span class="source-note">Live counts · select a country to see its trials</span></div>
        <div class="table-scroll"><table class="data"><thead><tr><th>Country</th><th>Region</th>${st ? '<th class="num">New cases / year</th><th class="num">Deaths / year</th>' : ''}<th class="num">Recruiting trials</th><th class="num">Research papers</th><th>National registry</th><th></th></tr></thead>
        <tbody>${COUNTRIES.map((c) => `<tr><td><a href="#/countries/${c.code.toLowerCase()}">${e(c.name)}</a></td><td>${e(c.region)}</td>${st ? `<td class="num">${fmt(st[c.code]?.cases)}</td><td class="num">${fmt(st[c.code]?.deaths)}</td>` : ''}<td class="num" data-count="${e(c.name)}"><span class="loading">…</span></td><td class="num" data-papers="${e(c.code)}"><span class="loading">…</span></td><td>${c.registry ? ext(c.registry.url, c.registry.name) : '—'}</td><td><a href="${trialsHref({ cond: node.term, country: c.name })}">View trials</a></td></tr>`).join('')}</tbody></table></div>
        <p class="source-note" style="margin-top:10px">Counts come from ClinicalTrials.gov, which lists studies in most countries but does not include every trial registered only in a national registry. Use the registry links to search those directly. Trial counts: ${retrieved('ClinicalTrials.gov')} Research papers: all-time count of scholarly works with "${e(node.term)}" in the title and an author institution in that country (OpenAlex).${st ? ` New cases and deaths: ${statsSource}.` : ''}</p>
      </div></section>

      <section class="band alt"><div class="wrap">
        <div class="band-title"><h2>Latest ${e(short)} research, country by country</h2></div>
        <div class="chips" id="region-chips">${['All regions', ...REGIONS].map((r, i) => `<button type="button" class="chip${i === 0 ? ' active' : ''}" aria-pressed="${i === 0}" data-region="${i === 0 ? '' : e(r)}">${e(r)}</button>`).join('')}</div>
        <div class="grid c3" id="pub-grid" style="margin-top:20px"></div>
        <p class="source-note" style="margin-top:10px">Most recent peer-reviewed papers with "${e(node.term)}" in the title and at least one author affiliated with an institution in that country. Stage and source labels are assigned automatically from the index's article type and subject headings, and can be wrong; the linked record is authoritative.</p>
        <h3 style="margin-top:28px">Search regional research indexes</h3>
        <p class="source-note">Much research from China, Latin America, Africa, Japan and Russia is published in national-language journals that international indexes miss. These open each index's own search for ${e(short)}.</p>
        <div class="chips">${LIT.filter((l) => l.search).map((l) => `<a class="chip" href="${e(l.search.replace('{q}', encodeURIComponent(node.term)))}" target="_blank" rel="noopener noreferrer" title="${e(l.covers)}">${e(l.name)}</a>`).join('')}</div>
      </div></section>`}`;

    annotateTerms(main.querySelector('.two-col > div'));
    if (node.group) return;
    const token = renderToken;
    if (isRoot) snapshot('feed', root.slug).then((feed) => {
      const card = token === renderToken && document.getElementById('whats-new');
      if (!card) return;
      const n = (t) => feed.events.filter((ev) => ev.type === t).length;
      card.innerHTML = `<h3>What's new</h3><p class="source-note">Last 90 days, snapshot ${e(feed.date)}</p><ul class="facts" style="font-size:.95rem"><li>${fmt(n('new'))} new trials registered</li><li>${fmt(n('status'))} status changes</li><li>${fmt(n('results'))} trials posted results</li><li>${fmt(n('approval'))} FDA approvals</li></ul><p style="margin-top:12px"><a class="btn btn-outline btn-sm" href="#/updates/${root.slug}">Updates feed</a> <a class="btn btn-outline btn-sm" href="#/pipeline/${root.slug}">Drugs in trials</a></p>`;
    }).catch(() => { const card = document.getElementById('whats-new'); if (card) card.innerHTML = '<h3>What\'s new</h3><p class="source-note">No daily snapshot available yet.</p>'; });
    countTrials({ cond: node.term }).then((n) => { const el = document.getElementById('node-count'); if (el && token === renderToken) { el.textContent = fmt(n); el.classList.remove('loading'); } }).catch(() => {});
    whenVisible(main.querySelector('[data-count]')?.closest('section'), () => {
    pool(COUNTRIES, 4, async (c) => {
      const n = await countTrials({ cond: node.term, country: c.name }).catch(() => null);
      const cell = token === renderToken && main.querySelector(`[data-count="${CSS.escape(c.name)}"]`);
      if (cell) cell.textContent = n == null ? '—' : fmt(n);
    });
    paperCounts(node.term).then((counts) => {
      if (token !== renderToken) return;
      main.querySelectorAll('[data-papers]').forEach((cell) => { cell.textContent = fmt(counts[cell.dataset.papers] || 0); });
    }).catch(() => { main.querySelectorAll('[data-papers]').forEach((cell) => { cell.textContent = '—'; }); });
    });
    const grid = document.getElementById('pub-grid');
    const drawPubs = (region) => {
      const list = COUNTRIES.filter((c) => !region || c.region === region);
      grid.innerHTML = list.map((c) => `<div class="card country-card"><h3><a href="#/countries/${c.code.toLowerCase()}">${e(c.name)}</a></h3><div data-pubs="${e(c.code)}"><p class="loading">Loading…</p></div></div>`).join('');
      pool(list, 3, async (c) => {
        let html;
        try { html = pubList(await publications(node.term, c, 3)); } catch { html = '<p class="error">Could not load publications.</p>'; }
        const box = token === renderToken && grid.querySelector(`[data-pubs="${c.code}"]`);
        if (box) box.innerHTML = html;
      });
    };
    document.getElementById('region-chips').addEventListener('click', (ev) => {
      const a = ev.target.closest('[data-region]');
      if (!a) return;
      ev.preventDefault();
      document.querySelectorAll('#region-chips .chip').forEach((x) => { x.classList.toggle('active', x === a); x.setAttribute('aria-pressed', x === a); });
      drawPubs(a.dataset.region);
    });
    whenVisible(grid, () => drawPubs(''));
  }

  function pubList(res) {
    if (!res.items.length) return '<p class="source-note">No recent indexed papers found.</p>';
    return `<p class="source-note" style="margin:0">${fmt(res.total)} papers indexed · retrieved ${e(res.retrieved)}</p><ul class="pubs">${res.items.map((p) => `<li>${ext(p.url, String(p.title || '').replace(/<[^>]+>/g, ''))}<small>${e(p.journal || '')}${p.date ? ' · published ' + e(p.date) : ''}</small><small>${e((p.authors || '').slice(0, 90))}${(p.authors || '').length > 90 ? '…' : ''}</small><span class="tags" style="margin:5px 0 0"><span class="tag navy">${e(p.stage)}</span><span class="tag">${e(p.source)}</span></span></li>`).join('')}</ul>`;
  }

  async function trialsPage(q) {
    if (!q.cond) q = { ...q, cond: DEFAULT_COND };
    if (q.country) q = { ...q, country: canonCountry(q.country) };
    // Filters arriving via a shared link also feed the pre-screen on trial pages.
    if (q.age || q.sex || q.country) profile.set({ ...profile.get(), ...(q.age ? { age: q.age } : {}), ...(q.sex ? { sex: q.sex } : {}), ...(q.country ? { country: q.country } : {}) });
    const concepts = conceptsOf(q);
    const sub = SUBTYPE[q.cond];
    const jump = scrollToResults;
    scrollToResults = false;
    main.innerHTML = pageHead('Find a clinical trial', 'A tool for discovering trials to discuss with your care team. It can check age, sex and location, but only a study team can confirm that someone is eligible.', [['Home', '#/'], ['Find a clinical trial']]) + `
      <section class="band"><div class="wrap">
        <div class="card">${finderForm(q)}</div>
        ${q.intr ? `<div class="notice info" style="margin-top:14px">Showing trials whose interventions include <strong>${e(q.intr.replace(/"/g, ''))}</strong>. Changing the filters above drops this drug filter.</div>` : ''}
        ${sub ? `<div class="notice info" style="margin-top:14px">Showing ${e(sub.cond.toLowerCase())} trials that name this subtype anywhere in their record. Trials open to every ${e(sub.cond.toLowerCase())} patient often do not name a subtype, so also check <a href="${trialsHref({ ...q, cond: sub.cond, lat: '', lon: '' })}">all ${e(sub.cond.toLowerCase())} trials with the same filters</a>.</div>` : ''}
        ${q.setting || q.bio || q.chr || q.elig ? '<div class="notice" style="margin-top:14px">Disease setting, marker, chromosome and eligibility-text filters search the wording of each registry record, including its eligibility criteria. They can miss trials that use different wording. Each result shows where the term was found, including when it appears as an exclusion.</div>' : ''}
        <div id="geo-note"></div>
        <div class="results-bar" id="results-top"><h2 id="result-count" style="margin:0" class="loading" aria-live="polite" tabindex="-1">Searching…</h2><span class="source-note" id="ct-stamp">Sorted by most recently updated</span></div>
        <div class="stack" id="results"></div>
        <div id="more-error"></div>
        <p style="text-align:center;margin-top:22px"><button class="btn btn-outline" id="more" hidden>Load more trials</button></p>
        <p class="source-note">Trial data: ClinicalTrials.gov, U.S. National Library of Medicine. This site reformats labels, shortens long text and adds the "why this matched" and site-status summaries; the registry record is the authority. ClinicalTrials.gov does not endorse this site.</p>
        <div class="results-bar"><h2 style="margin:0">Also recruiting: ISRCTN registry</h2><span class="source-note" id="isrctn-stamp">UK-based international registry · live</span></div>
        <p class="source-note">ISRCTN results use only the cancer type, country, age and sex filters. Status, phase, distance, disease setting, marker, chromosome and keyword filters are not applied to them.</p>
        <div class="stack" id="isrctn"><p class="loading">Searching ISRCTN…</p></div>
      </div></section>
      <section class="band alt"><div class="wrap">
        <div class="band-title"><h2>Search national registries directly</h2></div>
        <p class="lead">Many trials, particularly in Asia, Latin America, Africa and the Middle East, are registered only in a national or regional registry. These links open each registry's own search for your selected cancer type.</p>
        <div class="table-scroll"><table class="data"><thead><tr><th>Registry</th><th>Covers</th><th></th></tr></thead><tbody>
        ${[...REGISTRIES].sort((a, b) => (matchesCountry(b, q.country) - matchesCountry(a, q.country))).map((r) => `<tr><td><strong>${e(r.name)}</strong>${r.note ? `<br><span class="source-note">${e(r.note)}</span>` : ''}</td><td>${e(r.covers)}</td><td>${ext(registryLink(r, sub ? sub.cond : q.cond), r.search ? `Search for ${shortTerm(sub ? sub.cond : q.cond)}` : 'Open registry')}</td></tr>`).join('')}
        </tbody></table></div>
      </div></section>`;
    bindFinder();
    const results = document.getElementById('results'), more = document.getElementById('more'), count = document.getElementById('result-count'), moreError = document.getElementById('more-error');
    const token = renderToken;
    if (jump) { document.getElementById('results-top').scrollIntoView({ block: 'start' }); count.focus({ preventScroll: true }); }

    // Optional "near me": turn the typed place into coordinates first.
    let geo = null;
    if (q.near) {
      const note = document.getElementById('geo-note');
      try { geo = await geocode(q.near, q.country); } catch { geo = null; }
      if (token !== renderToken) return;
      note.innerHTML = geo
        ? `<p class="source-note" style="margin-top:12px">Showing trials with a study site within ${e(q.radius || 100)} km of <strong>${e(geo.label)}</strong>. Place lookup © OpenStreetMap contributors.</p>`
        : `<div class="notice" style="margin-top:14px">Could not find "${e(q.near)}". Results below are not limited by distance. Try a larger town nearby, or add the country.</div>`;
      if (geo) q = { ...q, lat: geo.lat, lon: geo.lon };
    }
    const ctx = { q, concepts, geo };

    const load = async (pageToken) => {
      more.disabled = true;
      moreError.innerHTML = '';
      if (!pageToken) { count.className = 'loading'; count.textContent = 'Searching…'; }
      try {
        const d = await searchTrials(q, pageToken);
        if (token !== renderToken) return;
        if (!pageToken) {
          count.className = '';
          count.textContent = `${fmt(d.totalCount)} open trial${d.totalCount === 1 ? '' : 's'} found`;
          document.getElementById('ct-stamp').textContent = `Sorted by most recently updated · ${retrieved('ClinicalTrials.gov')}`;
          results.innerHTML = d.totalCount ? '' : '<div class="notice">No trials on ClinicalTrials.gov match these filters. Try removing the distance, country or marker filters, or search the national registries listed below.</div>';
        }
        results.insertAdjacentHTML('beforeend', (d.studies || []).map((s) => trialCard(s, ctx)).join(''));
        more.hidden = !d.nextPageToken;
        more.onclick = () => load(d.nextPageToken);
      } catch (err) {
        if (token !== renderToken) return;
        // Keep whatever is already on screen; offer a retry for the part that failed.
        const retry = `<div class="notice">The trial registry did not respond (${e(err.message)}). <button type="button" class="btn btn-outline btn-sm" id="retry">Try again</button></div>`;
        if (pageToken) moreError.innerHTML = retry;
        else { count.className = 'error'; count.textContent = 'Could not load trials'; results.innerHTML = retry; }
        document.getElementById('retry').onclick = () => load(pageToken);
      }
      more.disabled = false;
    };
    load();
    isrctnTrials(q.cond || DEFAULT_COND, q.country).then(({ trials, dropped }) => {
      if (token !== renderToken) return;
      const age = parseFloat(q.age);
      const list = trials.filter((t) => {
        const lo = parseAge(t.minAge), hi = parseAge(t.maxAge);
        const ageOk = isNaN(age) || ((lo == null || age >= lo) && (hi == null || age <= hi));
        const sexOk = !q.sex || !t.sex || /^(all|both)$/i.test(t.sex) || t.sex.toUpperCase() === q.sex;
        return ageOk && sexOk;
      });
      document.getElementById('isrctn-stamp').textContent = retrieved('ISRCTN');
      const note = dropped ? `<p class="source-note">${fmt(dropped)} ISRCTN record${dropped === 1 ? ' is' : 's are'} also registered on ClinicalTrials.gov and ${dropped === 1 ? 'is' : 'are'} left out here to avoid showing the same trial twice.</p>` : '';
      document.getElementById('isrctn').innerHTML = (list.length ? list.map((t) => `<article class="card trial">
        <div class="tags"><span class="tag green">Recruiting</span>${t.phase && t.phase !== 'Not Applicable' ? `<span class="tag navy">${e(t.phase)}</span>` : ''}<span class="tag">Registry record · ISRCTN ${e(t.id.replace('ISRCTN', ''))}</span>${t.updated ? `<span class="tag">Record updated ${e(t.updated)}</span>` : ''}</div>
        <h3>${ext(`https://www.isrctn.com/${t.id}`, t.title)}</h3>
        <div class="trial-meta"><div><b>Condition</b>${e(t.condition.slice(0, 120))}</div><div><b>Age / sex</b>${e(t.minAge || 'No minimum')} – ${e(t.maxAge || 'no maximum')} · ${e(t.sex || 'All')}</div><div><b>Countries</b>${e(t.countries.slice(0, 6).join(', ') || 'Not listed')}</div></div>
        <p style="margin-top:12px">${ext(`https://www.isrctn.com/${t.id}`, 'Full record, eligibility & contacts on ISRCTN')}</p>
      </article>`).join('') : '<p class="source-note">No additional recruiting trials found on ISRCTN for these filters.</p>') + note;
    }).catch(() => { if (token === renderToken) document.getElementById('isrctn').innerHTML = '<p class="source-note">ISRCTN could not be reached right now. <a href="https://www.isrctn.com/" target="_blank" rel="noopener noreferrer">Search ISRCTN directly</a>.</p>'; });
  }
  const matchesCountry = (r, name) => (name && (r.countries || []).some((c) => c.toLowerCase() === name.toLowerCase()) ? 1 : 0);
  const shortTerm = (t) => e((t || 'cancer').toLowerCase());

  function parseAge(s) {
    const m = /([\d.]+)\s*(year|month|week|day|hour|minute)/i.exec(s || '');
    if (!m) return null;
    return parseFloat(m[1]) / { year: 1, month: 12, week: 52, day: 365, hour: 8760, minute: 525600 }[m[2].toLowerCase()];
  }
  function formatCriteria(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => (
      /^(key\s+)?(inclusion|exclusion)\s+criteria\s*:?$/i.test(l) ? `<h4>${e(l.replace(/:$/, ''))}</h4>` : `<p>${e(l.replace(/^[*\-•]\s*/, '• '))}</p>`
    )).join('');
  }
  function contactLine(c, nct) {
    const bits = [];
    if (c.name) bits.push(`<strong>${e(c.name)}</strong>`);
    if (c.phone) bits.push(`<a href="tel:${e(c.phone.replace(/[^\d+]/g, ''))}">${e(c.phone)}</a>`);
    if (c.email) bits.push(`<a href="mailto:${e(c.email)}?subject=${encodeURIComponent('Question about clinical trial ' + nct)}">${e(c.email)}</a>`);
    return bits.join(' · ');
  }

  // "Talk to a person": free helplines and trial-navigation services for the visitor's country (data/support.js).
  function helpCard(countryName) {
    const all = window.SUPPORT_SERVICES || [];
    const code = (COUNTRIES.find((c) => c.name.toLowerCase() === String(countryName || '').toLowerCase()) || {}).code;
    const mine = all.filter((x) => x.country === code);
    if (!all.length) return '';
    const row = (x) => `<p style="margin:.6em 0"><strong>${ext(x.url, x.name)}</strong>${x.org && x.org !== x.name ? `<br><span class="source-note">${e(x.org)}</span>` : ''}<br>${e(x.offers)}${x.phone ? `<br><a href="tel:${e(x.phone.replace(/[^\d+]/g, ''))}">${e(x.phone)}</a>` : ''}</p>`;
    return `<div class="card"><h3>Talk to a person</h3>${mine.length ? `<p class="source-note">Free services in ${e(countryName)}:</p>${mine.map(row).join('')}` : `<p class="source-note">${countryName ? `No helpline is listed for ${e(countryName)} yet.` : 'Choose your country in the trial finder to see services near you.'}</p>`}<p><a href="#/help">Helplines in other countries</a></p></div>`;
  }

  async function trialPage(id) {
    if (!/^NCT\d{8}$/.test(id)) return notFound();
    main.innerHTML = pageHead('Loading trial…', id, [['Home', '#/'], ['Find a clinical trial', '#/trials'], [id]]);
    const token = renderToken;
    let s;
    try { s = await getJSON(`${CT}/${id}`); } catch (err) {
      if (token === renderToken) main.innerHTML = pageHead('Trial not available', id) + `<section class="band"><div class="wrap"><div class="notice">Could not load this trial (${e(err.message)}).</div></div></section>`;
      return;
    }
    if (token !== renderToken) return;
    const p = s.protocolSection || {};
    const el = p.eligibilityModule || {}, cl = p.contactsLocationsModule || {}, d = p.designModule || {};
    const me = profile.get();
    const byCountry = {};
    for (const l of cl.locations || []) (byCountry[l.country || 'Unknown'] ||= []).push(l);
    const mine = (me.country || '').toLowerCase();
    const countryNames = Object.keys(byCountry).sort((a, b) => (b.toLowerCase() === mine) - (a.toLowerCase() === mine) || byCountry[b].length - byCountry[a].length);

    // Pre-screen against the visitor's saved age / sex / country.
    const checks = [];
    const age = parseFloat(me.age), lo = parseAge(el.minimumAge), hi = parseAge(el.maximumAge);
    if (!isNaN(age)) {
      const ok = (lo == null || age >= lo) && (hi == null || age <= hi);
      checks.push([ok ? 'yes' : 'no', `Age ${e(me.age)}: trial accepts ${e(el.minimumAge || 'no minimum')} to ${e(el.maximumAge || 'no maximum')}`]);
    }
    if (me.sex) checks.push([!el.sex || el.sex === 'ALL' || el.sex === me.sex ? 'yes' : 'no', `Sex: trial accepts ${e(titleCase(el.sex || 'all'))}`]);
    if (me.country) {
      const sites = byCountry[countryNames.find((c) => c.toLowerCase() === mine)] || [];
      const open = sites.filter((l) => l.status === 'RECRUITING').length;
      checks.push([sites.length ? 'yes' : 'no', sites.length ? `${sites.length} study site${sites.length > 1 ? 's' : ''} in ${e(me.country)}${open ? ` (${open} recruiting now)` : ''}` : `No study sites listed in ${e(me.country)}`]);
    }
    checks.push(['unk', 'Medical criteria (diagnosis, prior treatment, test results) must be confirmed by the study team']);

    const phases = (d.phases || []).map((x) => x.replace('PHASE', 'Phase ').replace('EARLY_', 'Early ').replace('NA', 'N/A'));
    const title = p.identificationModule?.briefTitle;
    const status = p.statusModule?.overallStatus || '';
    const enrolling = OPEN_STATUSES.includes(status);
    const closedNote = { ACTIVE_NOT_RECRUITING: 'This study is still running but is no longer taking new participants.', COMPLETED: 'This study has finished.', TERMINATED: 'This study was stopped early.', WITHDRAWN: 'This study was withdrawn before anyone took part.', SUSPENDED: 'This study is paused and is not taking new participants at the moment.' }[status] || 'This study is not taking new participants.';
    const resultsCard = `<div class="card" style="border-top:4px solid var(--navy)"><h3>${enrolling ? 'Results' : 'Not enrolling'}</h3>${enrolling ? '' : `<p>${e(closedNote)}</p>`}
      ${s.hasResults ? `<p>Results have been posted on the registry${p.statusModule?.resultsFirstPostDateStruct?.date ? ` (first posted ${e(p.statusModule.resultsFirstPostDateStruct.date)})` : ''}.</p><p>${ext(`https://clinicaltrials.gov/study/${id}?tab=results`, 'Read the posted results on ClinicalTrials.gov')}</p>` : `<p class="source-note">No results have been posted on the registry${enrolling ? ' yet; that is normal while a study is still recruiting' : ' yet'}.</p>`}
      ${enrolling ? '' : `<p><a href="${trialsHref({ cond: (p.conditionsModule?.conditions || [])[0] || DEFAULT_COND })}">Look for trials that are open now</a></p>`}</div>`;
    main.innerHTML = pageHead(title, p.identificationModule?.officialTitle !== title ? p.identificationModule?.officialTitle : '', [['Home', '#/'], ['Find a clinical trial', '#/trials'], [id]]) + `
      <section class="band"><div class="wrap two-col">
        <div>
          <div class="tags"><span class="tag ${enrolling ? 'green' : 'orange'}">${e(titleCase(status))}</span>${phases.map((x) => `<span class="tag navy">${e(x)}</span>`).join('')}<span class="tag">${e(titleCase(d.studyType))}</span><span class="tag">${e(id)}</span></div>
          ${enrolling ? '' : `<div class="notice" style="margin-top:14px"><strong>${e(closedNote)}</strong> It is shown here for reference${s.hasResults ? ' and for its results' : ''}; it is not open to join.</div>`}
          <h2 style="margin-top:18px">What this study is about</h2>
          ${String(p.descriptionModule?.briefSummary || '').split('\n').filter((x) => x.trim()).map((x) => `<p>${e(x)}</p>`).join('')}
          <div class="trial-meta" style="margin:18px 0 28px">
            <div><b>Sponsor</b>${e(p.sponsorCollaboratorsModule?.leadSponsor?.name || '—')}</div>
            <div><b>Planned participants</b>${fmt(d.enrollmentInfo?.count)}</div>
            <div><b>Last updated</b>${e(p.statusModule?.lastUpdatePostDateStruct?.date || '—')}</div>
            <div><b>Conditions</b>${e((p.conditionsModule?.conditions || []).join(', '))}</div>
            <div><b>Started</b>${e(p.statusModule?.startDateStruct?.date || '—')}</div>
            <div><b>Est. completion</b>${e(p.statusModule?.primaryCompletionDateStruct?.date || '—')}</div>
          </div>

          <h2>Treatments being studied</h2>
          <ul class="facts">${(p.armsInterventionsModule?.interventions || []).map((i) => `<li><strong>${e(i.name)}</strong> <span class="tag">${e(titleCase(i.type))}</span>${i.description ? `<br><span class="source-note">${e(i.description.slice(0, 320))}${i.description.length > 320 ? '…' : ''}</span>` : ''}</li>`).join('') || '<li>Not listed</li>'}</ul>

          <h2 style="margin-top:32px">${enrolling ? 'Who can take part' : 'Who could take part'}</h2>
          <div class="trial-meta" style="margin-bottom:10px">
            <div><b>Age</b>${e(el.minimumAge || 'No minimum')} – ${e(el.maximumAge || 'no maximum')}</div>
            <div><b>Sex</b>${e(titleCase(el.sex || 'All'))}</div>
            <div><b>Healthy volunteers</b>${el.healthyVolunteers ? 'Accepted' : 'No'}</div>
          </div>
          <div class="card criteria">${formatCriteria(el.eligibilityCriteria) || '<p>No criteria published.</p>'}</div>

          <h2 style="margin-top:32px" id="sites">${enrolling ? 'Study sites' : 'Study sites (not enrolling)'} (${(cl.locations || []).length}) in ${countryNames.length} countr${countryNames.length === 1 ? 'y' : 'ies'}</h2>
          ${countryNames.map((c) => `<details${c.toLowerCase() === mine ? ' open' : ''}><summary>${e(c)} (${byCountry[c].length} site${byCountry[c].length > 1 ? 's' : ''})</summary><div class="inner">${byCountry[c].map((l) => `<div class="site"><strong>${e(l.facility || 'Study site')}</strong> ${l.status ? `<span class="tag${l.status === 'RECRUITING' ? ' green' : ''}">${e(titleCase(l.status))}</span>` : ''}<br>${e([l.city, l.state, l.zip].filter(Boolean).join(', '))}${(l.contacts || []).filter((x) => x.role === 'CONTACT').map((x) => `<br>${contactLine(x, id)}`).join('')}</div>`).join('')}</div></details>`).join('') || '<p>No sites listed yet.</p>'}
        </div>

        <aside class="stack">
          ${enrolling ? `<div class="card"><h3>Your quick pre-screen</h3>
            ${checks.length > 1 ? '' : '<p class="source-note">Enter your age, sex and country in the <a href="#/trials">trial finder</a> to check them against this study.</p>'}
            <ul class="check-list">${checks.map(([k, t]) => `<li class="${k}">${t}</li>`).join('')}</ul>
            <p class="source-note" style="margin-top:10px">This is only a first check of basic requirements. It cannot tell you whether you are eligible.</p>
          </div>
          <div class="card" style="border-top:4px solid var(--orange)"><h3>How to enroll</h3>
            <ol class="steps">
              <li>Share this study (${e(id)}) with your hematologist or oncologist and ask whether it fits your situation.</li>
              <li>Contact the study team through the central contact below or the site nearest you.</li>
              <li>The team will review your records and arrange a screening visit to confirm eligibility.</li>
              <li>If eligible, you review and sign an informed consent form before anything starts. You can withdraw at any time.</li>
            </ol>
            ${(cl.centralContacts || []).length ? `<h4>Central study contact</h4>${cl.centralContacts.map((c) => `<p style="margin:.3em 0">${contactLine(c, id)}</p>`).join('')}` : '<p class="source-note">No central contact is listed. Contact a study site directly.</p>'}
            ${(cl.overallOfficials || []).length ? `<h4 style="margin-top:1em">Lead investigators</h4>${cl.overallOfficials.map((o) => `<p style="margin:.3em 0"><strong>${e(o.name)}</strong><br><span class="source-note">${e(o.affiliation || '')}</span></p>`).join('')}` : ''}
            <p style="margin-top:14px"><a class="btn btn-orange btn-sm" href="#sites">See study sites</a> ${saveButton(id, title)}</p>
            <p><a href="#/enroll">More about joining a trial</a></p>
          </div>` : ''}
          ${enrolling && !s.hasResults ? '' : resultsCard}
          ${helpCard(me.country)}
          <div class="card"><h3>Official record</h3><p>${ext(`https://clinicaltrials.gov/study/${id}`, `${id} on ClinicalTrials.gov`)}</p>${(p.identificationModule?.secondaryIdInfos || p.identificationModule?.secondaryIdInfo || []).length ? `<p class="source-note">Other IDs: ${(p.identificationModule.secondaryIdInfos || p.identificationModule.secondaryIdInfo).map((x) => e(x.id)).join(', ')}</p>` : ''}<p class="source-note">Information shown here is maintained by the study sponsor. ${retrieved('ClinicalTrials.gov')}</p><p class="source-note">This page is information, not medical advice. Decisions about joining a study belong with you and your care team.</p></div>
        </aside>
      </div></section>`;
  }

  function countriesPage() {
    main.innerHTML = pageHead('Research by country', 'Cancer burden, open trials, research groups and national registries, region by region.', [['Home', '#/'], ['Research by country']]) +
      REGIONS.map((r, i) => {
        const list = COUNTRIES.filter((c) => c.region === r);
        return list.length ? `<section class="band${i % 2 ? ' alt' : ''}"><div class="wrap"><div class="band-title"><h2>${e(r)}</h2></div><div class="grid c3">${list.map((c) => `<a class="card country-card" href="#/countries/${c.code.toLowerCase()}"><h3>${e(c.name)}</h3><p>${e((c.groups || []).slice(0, 3).map((g) => g.short || g.name).join(' · '))}</p><span class="more">Statistics, trials &amp; research groups</span></a>`).join('')}</div></div></section>` : '';
      }).join('');
  }

  function countryPage(code) {
    const c = country(code);
    if (!c) return notFound();
    const leuk = CANCERS.find((x) => x.slug === 'leukemia');
    const link = (o) => (o ? (o.url ? ext(o.url, o.name) : e(o.name)) : '—');
    const regs = REGISTRIES.filter((r) => r.id === 'ictrp' || (r.countries || []).includes(c.name));
    const first = FOCUS || ROOTS[0];
    main.innerHTML = pageHead(c.name, `Cancer research, trials and resources in ${c.name}.`, [['Home', '#/'], ['Research by country', '#/countries'], [c.name]]) + `
      <section class="band"><div class="wrap two-col">
        <div>
          <h2>${ROOTS.length === 1 ? e(ROOTS[0].name) : 'Cancer'} in ${e(c.name)}</h2>
          <div class="table-scroll"><table class="data"><thead><tr><th>Cancer</th><th class="num">New cases / year</th><th class="num">Deaths / year</th><th class="num">Recruiting trials</th><th></th></tr></thead><tbody>
          ${ROOTS.map((t) => `<tr><td><a href="#/cancers/${t.slug}">${e(t.name)}</a></td><td class="num">${fmt(STATS[t.slug]?.[c.code]?.cases)}</td><td class="num">${fmt(STATS[t.slug]?.[c.code]?.deaths)}</td><td class="num" data-type="${e(t.term)}"><span class="loading">…</span></td><td><a href="${trialsHref({ cond: t.term, country: c.name })}">View trials</a></td></tr>`).join('')}
          </tbody></table></div>
          <p class="source-note" style="margin-top:8px">New cases and deaths: ${statsSource}. ${c.statsNote ? e(c.statsNote) + ' ' : ''}Trial counts: ${retrieved('ClinicalTrials.gov')} ${c.registry ? `For trials registered only nationally, search ${ext(c.registry.url, c.registry.name)}.` : ''}</p>
          ${regs.length ? `<h3 style="margin-top:22px">Registries covering ${e(c.name)}</h3><div class="chips">${regs.map((r) => `<a class="chip" href="${e(registryLink(r, 'cancer'))}" target="_blank" rel="noopener noreferrer">${e(r.name)}</a>`).join('')}</div>` : ''}

          ${leuk ? `<h2 style="margin-top:34px">Leukemia trials by type</h2>
          <div class="table-scroll"><table class="data"><thead><tr><th>Leukemia type</th><th class="num">Recruiting trials</th><th></th></tr></thead><tbody>
          ${leuk.children.filter((k) => !k.group).map((t) => `<tr><td>${e(t.name)}</td><td class="num" data-type="${e(t.term)}"><span class="loading">…</span></td><td><a href="${trialsHref({ cond: t.term, country: c.name })}">View trials</a></td></tr>`).join('')}
          </tbody></table></div>` : ''}

          <h2 style="margin-top:34px">Leukemia research groups and centers</h2>
          <p class="source-note">Research groups for the other cancers have not been added yet. Group descriptions and their source links were last checked on ${longDate(VERIFIED.countryLinks)}.</p>
          <div class="stack">${(c.groups || []).map((g) => `<div class="card"><h3>${g.url ? ext(g.url, g.name) : e(g.name)}</h3>${g.city ? `<span class="tag">${e(g.city)}</span>` : ''}<p style="margin-top:8px">${e(g.note || '')}</p>${(g.src || []).length ? `<p class="source-note">Source: ${g.src.map(([t, u]) => ext(u, t)).join(' · ')}</p>` : ''}</div>`).join('') || '<p>No groups listed yet.</p>'}</div>

          <h2 style="margin-top:34px">Latest research from ${e(c.name)}</h2>
          <div class="chips" id="pub-cancer"${ROOTS.length === 1 ? ' hidden' : ''}>${ROOTS.map((t) => `<button type="button" class="chip${t === first ? ' active' : ''}" aria-pressed="${t === first}" data-term="${e(t.term)}">${e(t.name)}</button>`).join('')}</div>
          <div id="country-pubs" style="margin-top:14px"><p class="loading">Loading…</p></div>
        </div>
        <aside class="stack">
          <div class="card"><h3>National resources</h3>
            <p><b class="source-note">Trial registry</b><br>${link(c.registry)}</p>
            <p><b class="source-note">Medicines regulator</b><br>${link(c.regulator)}</p>
            <p><b class="source-note">Clinical guidelines</b><br>${link(c.guideline)}</p>
            <p><b class="source-note">Patient organization</b><br>${link(c.patientOrg)}</p>
          </div>
        </aside>
      </div></section>`;
    const token = renderToken;
    pool([...main.querySelectorAll('[data-type]')], 3, async (cell) => {
      const n = await countTrials({ cond: cell.dataset.type, country: c.name }).catch(() => null);
      if (token === renderToken) cell.textContent = n == null ? '—' : fmt(n);
    });
    const box = document.getElementById('country-pubs');
    const loadPubs = (term) => {
      box.innerHTML = '<p class="loading">Loading…</p>';
      publications(term, c, 8).then((r) => { if (token === renderToken) box.innerHTML = pubList(r); })
        .catch(() => { if (token === renderToken) box.innerHTML = '<p class="error">Could not load publications.</p>'; });
    };
    document.getElementById('pub-cancer').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-term]');
      if (!b) return;
      document.querySelectorAll('#pub-cancer .chip').forEach((x) => { x.classList.toggle('active', x === b); x.setAttribute('aria-pressed', x === b); });
      loadPubs(b.dataset.term);
    });
    loadPubs(first.term);
  }

  function enrollPage() {
    main.innerHTML = pageHead('How to join a clinical trial', 'What trials are, how eligibility works, and the steps from finding a study to enrolling.', [['Home', '#/'], ['How to join a trial']]) + `
      <section class="band"><div class="wrap two-col">
        <div>
          <h2>The steps</h2>
          <ol class="steps">
            <li><strong>Know your diagnosis in detail.</strong> Trials are written for specific situations: the exact cancer type, its genetic features, and whether it is newly diagnosed, in remission, or has come back. Ask your doctor for these details and copies of your key test reports.</li>
            <li><strong>Search for open trials.</strong> Use the <a href="#/trials">trial finder</a> with your cancer type, country and age. Also check your national registry, because some trials are listed only there.</li>
            <li><strong>Read the eligibility criteria.</strong> Every trial lists inclusion criteria (what you must have) and exclusion criteria (what rules you out). Our pre-screen checks the basics; the medical criteria need your doctor.</li>
            <li><strong>Talk with your own doctor.</strong> Bring the trial's registry number. Your hematologist or oncologist can judge whether it is a reasonable option and can often refer you directly.</li>
            <li><strong>Contact the study team.</strong> Each trial page lists a central contact and site contacts. You, a family member or your doctor can call or email. Give the registry number and a short summary of your diagnosis.</li>
            <li><strong>Screening.</strong> The team reviews your records and performs tests to confirm you meet every criterion. Not everyone who is screened can enroll.</li>
            <li><strong>Informed consent.</strong> Before anything begins you receive a written explanation of the study's purpose, procedures, risks and possible benefits, in your language. Take time, ask questions. Signing is voluntary, and you can leave the study at any time without affecting your regular care.</li>
          </ol>
          <h2 style="margin-top:28px">Understanding trial phases</h2>
          <ul class="facts">
            <li><strong>Phase 1</strong> tests a new treatment in a small group to find a safe dose and identify side effects.</li>
            <li><strong>Phase 2</strong> studies how well the treatment works in a specific cancer, and continues to assess safety.</li>
            <li><strong>Phase 3</strong> compares the new treatment with the current standard, usually in hundreds of patients assigned at random.</li>
            <li><strong>Phase 4</strong> follows an approved treatment in wider use to learn about long-term effects.</li>
          </ul>
          <h2 style="margin-top:28px">Joining a trial in another country</h2>
          <p>Most trials enroll patients who live near a study site and can attend frequent visits. Joining a trial abroad is sometimes possible but depends on the sponsor, the site, visa and insurance rules, and your ability to stay near the hospital. Ask the study team directly, and ask whether a site is planned in your own country.</p>
        </div>
        <aside class="stack">
          <div class="card"><h3>Questions to ask the study team</h3><ul class="facts">
            <li>What is the purpose of this study?</li><li>What treatments or tests are involved, and how often?</li><li>How could this compare with my standard treatment options?</li><li>What are the known risks and side effects?</li><li>Who pays for study treatment, tests, travel and lodging?</li><li>How long will I be in the study, and what follow-up is needed?</li><li>Can I continue the treatment after the study ends if it helps me?</li>
          </ul></div>
          <div class="card"><h3>Official guidance</h3>
            <p style="margin:.3em 0">${ext('https://www.cancer.gov/research/participate/clinical-trials-search/steps', 'NCI: Steps to find a clinical trial')}</p>
            <p style="margin:.3em 0">${ext('https://www.fda.gov/patients/drug-development-process/step-3-clinical-research', 'FDA: Clinical research phases')}</p>
            <p style="margin:.3em 0">${ext('https://www.cancer.gov/research/participate/clinical-trials/paying', 'NCI: Paying for clinical trials')}</p>
          </div>
          <div class="notice">This site does not enroll patients and cannot determine eligibility. Only the study team can do that.</div>
          <a class="btn btn-orange" href="#/trials">Search open trials</a>
        </aside>
      </div></section>`;
  }

  function aboutPage() {
    const lit = window.LITERATURE_SOURCES || [];
    main.innerHTML = pageHead('About the data', 'Where the information on this site comes from, how current it is, and what its limits are.', [['Home', '#/'], ['About the data']]) + `
      <section class="band"><div class="wrap">
        <div class="notice"><strong>Proof of concept.</strong> The site currently covers leukemia only; other cancers will be added. Disease summaries and research-group descriptions are draft text that has not yet been reviewed by a medical board or matched line by line to citations. Coverage of national registries is still being expanded.</div>
        <h2>Who runs this site</h2>
        ${PUBLISHER?.name ? `<p>${e(PUBLISHER.name)} publishes this site${PUBLISHER.about ? `. ${e(PUBLISHER.about)}` : '.'}</p>${PUBLISHER.funding ? `<p><strong>Funding.</strong> ${e(PUBLISHER.funding)}</p>` : ''}${PUBLISHER.conflicts ? `<p><strong>Conflicts of interest.</strong> ${e(PUBLISHER.conflicts)}</p>` : ''}${PUBLISHER.contact ? `<p><strong>Contact and corrections.</strong> Write to ${e(PUBLISHER.contact)}. If you report an error, it is checked against the cited source and corrected, and the page's "last checked" date is updated.</p>` : ''}` : '<p>This is a proof of concept that has not been opened to the public. The publisher\'s name, funding statement, conflicts-of-interest statement and a contact address for corrections will be published here before it is.</p>'}
        <p>It is a non-commercial project: it carries no advertising or sponsorship, and it does not sell or collect visitor data (see <a href="#/privacy">Privacy</a>).</p>
        <h2 style="margin-top:34px">Medical review</h2>
        <p>${REVIEW?.name ? `Medical content is reviewed by ${e(REVIEW.name)}${REVIEW.credentials ? `, ${e(REVIEW.credentials)}` : ''}.` : 'No clinician has reviewed this site yet, and each page says so. A named haematologist reviewer and review dates will be shown on every page before public launch.'}</p>
        <h2 style="margin-top:34px">How AI is used</h2>
        <p>The site's code and the first drafts of its written text were produced with an AI assistant (Claude, made by Anthropic). Each medical statement was then checked against the source it cites in separate AI-run fact-checks, which reworded or removed statements the sources did not support. In November 2026 a panel of independent AI reviewers examined the site and its findings were acted on. None of this replaces review by a clinician. Trial listings, drug approval status and research-paper lists are not written by AI: they are pulled automatically from the registries and agencies listed below.</p>
        <h2 style="margin-top:34px">Clinical trial registries</h2>
        <p class="lead">Trials are registered in many different registries worldwide. We show live results where a registry offers open data access, and link directly to the registry's own search where it does not.</p>
        <div class="table-scroll"><table class="data"><thead><tr><th>Registry</th><th>Covers</th><th>How we use it</th></tr></thead><tbody>
        ${REGISTRIES.map((r) => `<tr><td>${ext(r.url, r.name)}</td><td>${e(r.covers)}</td><td>${e(r.access || 'Direct link to registry search')}</td></tr>`).join('')}
        </tbody></table></div>
        ${lit.length ? `<h2 style="margin-top:34px">Research literature and statistics</h2><div class="table-scroll"><table class="data"><thead><tr><th>Source</th><th>Covers</th><th>How we use it</th></tr></thead><tbody>${lit.map((r) => `<tr><td>${ext(r.url, r.name)}</td><td>${e(r.covers)}</td><td>${e(r.access)}</td></tr>`).join('')}</tbody></table></div>` : ''}
        <h2 style="margin-top:34px">How current is each part of the site</h2>
        <div class="table-scroll"><table class="data"><thead><tr><th>Content</th><th>Updated</th><th>Last verified</th></tr></thead><tbody>
          <tr><td>Trial listings, counts and trial pages</td><td>Live, each time a page loads</td><td>Shown on each item as "retrieved live" with the time; the registry's own "record last updated" date is shown as well</td></tr>
          <tr><td>Updates feed, drugs in open trials, drug approval status</td><td>Once a day by a scheduled job (requested for 05:20 UTC; the hosting service often starts it some hours later). The job publishes only if its checks pass.</td><td>Snapshot date shown on each page</td></tr>
          <tr><td>Research papers and their stage/source labels</td><td>Live, each time a page loads</td><td>Shown with each list; labels are automatic</td></tr>
          <tr><td>Incidence and mortality statistics</td><td>IARC GLOBOCAN 2024 estimates</td><td>${longDate(VERIFIED.stats)}</td></tr>
          <tr><td>Disease summaries and their citations</td><td>Written October 2026</td><td>${longDate(VERIFIED.citations)}</td></tr>
          <tr><td>Chromosome-change information and its citations</td><td>Written November 2026</td><td>${longDate(VERIFIED.chromosomes)}</td></tr>
          <tr><td>Country research groups, registries, regulators and patient organizations</td><td>October 2026</td><td>${longDate(VERIFIED.countryLinks)}</td></tr>
          <tr><td>Registry access notes</td><td>October 2026</td><td>${longDate(VERIFIED.registries)}</td></tr>
        </tbody></table></div>
        <h2 style="margin-top:34px">Evidence stage and source labels</h2>
        <p>Each trial shows its phase and whether it is an interventional or observational study, and is marked as a registry record with its registry name. Each research paper is labelled by evidence stage (Phase 1–4 trial, clinical trial, systematic review, review, guideline, case report, observational study, lab study, or patient data) and by source type (journal article or preprint). The paper labels come from the article type and subject headings in Europe PMC and are assigned automatically, so they are a guide, not a judgement of quality.</p>
        <h2 style="margin-top:34px">Attribution</h2>
        <ul class="facts">
          <li><strong>ClinicalTrials.gov</strong> (U.S. National Library of Medicine). Data is retrieved live and each list shows when. This site reformats labels, shortens long text and adds its own summaries ("why this matched", site status, pre-screen); the registry record is the authority. ClinicalTrials.gov does not endorse this site.</li>
          <li><strong>FDA and openFDA.</strong> Approval headlines come from the FDA's list of oncology approvals; label text comes from openFDA, which states that its data is not validated for clinical use.</li>
          <li><strong>European Medicines Agency.</strong> EU authorisation status comes from the EMA's published medicines data.</li>
          <li><strong>IARC Global Cancer Observatory</strong> for incidence and mortality estimates, cited on each table.</li>
          <li><strong>Europe PMC and OpenAlex</strong> for research papers; <strong>ISRCTN</strong> for UK-registered trials; place lookup © OpenStreetMap contributors.</li>
        </ul>
        <h2 style="margin-top:34px">Known limits</h2>
        <ul class="facts">
          <li>Trial records are written and updated by sponsors. A trial shown as recruiting may have paused or filled at a particular site, so always confirm with the study team.</li>
          <li>A trial can appear in more than one registry under different identifiers.</li>
          <li>Publication lists are matched by author affiliation and title keywords; they show recent activity, not a ranking of importance or quality.</li>
          <li>Nothing here is medical advice. Decisions about treatment and trials should be made with a qualified doctor.</li>
        </ul>
      </div></section>`;
  }

  // ---------- daily snapshot: updates feed, pipeline, drug pages ----------
  const snapshot = (kind, slug) => getJSON(`data/snapshot/${kind}/${slug}.json`);
  const PHASE_LABEL = { PHASE4: 'Phase 4', PHASE3: 'Phase 3', PHASE2: 'Phase 2', PHASE1: 'Phase 1', EARLY_PHASE1: 'Early phase 1', NA: 'No phase (not a drug trial)' };
  const phaseLabel = (p) => PHASE_LABEL[p] || (p ? titleCase(p) : 'Phase not stated');
  const EVENT_LABEL = { new: 'New trial', status: 'Status change', results: 'Results posted', approval: 'FDA approval' };
  const cancerChips = (base, active) => `<div class="chips">${ROOTS.map((r) => `<a class="chip${r.slug === active ? ' active' : ''}" href="#/${base}/${r.slug}">${e(r.name)}</a>`).join('')}</div>`;
  // Full type name: case-insensitive, in the title or conditions. Abbreviation ("ALL"): capitals only, conditions only,
  // so the ordinary word "all" in a title never counts.
  const typeMatcher = (node) => {
    const words = node.name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim().replace(/\s+/g, '\\s+');
    const byName = new RegExp(`\\b${words}\\b`, 'i');
    const abbr = node.abbr ? new RegExp(`(^|[^A-Za-z0-9])${reEscape(node.abbr)}(?![A-Za-z0-9])`) : null;
    return (ev) => byName.test(`${ev.title || ''} ${(ev.cond || []).join(' ')}`) || (abbr ? (ev.cond || []).some((c) => abbr.test(c)) : false);
  };

  async function updatesPage(slug, q) {
    const root = ROOTS.find((r) => r.slug === slug) || FOCUS || ROOTS[0];
    main.innerHTML = pageHead(`What's new in ${root.name.toLowerCase()} research`, 'New trials, status changes, posted results and United States approvals from the last 90 days, refreshed once a day.', [['Home', '#/'], ['Updates']]) + `
      <section class="band"><div class="wrap">
        ${ROOTS.length > 1 ? cancerChips('updates', root.slug) : ''}
        <div id="feed" style="margin-top:20px"><p class="loading">Loading the latest snapshot…</p></div>
      </div></section>`;
    const token = renderToken;
    let feed;
    try { feed = await snapshot('feed', root.slug); } catch { if (token === renderToken) document.getElementById('feed').innerHTML = '<div class="notice">No snapshot has been published for this cancer yet.</div>'; return; }
    if (token !== renderToken) return;
    const types = (root.children || []).filter((k) => !k.group);
    const box = document.getElementById('feed');
    const draw = (typeSlug) => {
      const node = types.find((t) => t.slug === typeSlug);
      const events = node ? feed.events.filter(typeMatcher(node)) : feed.events;
      const groups = ['approval', 'new', 'status', 'results'].map((t) => [t, events.filter((ev) => ev.type === t)]);
      box.innerHTML = `
        <div class="stats" style="grid-template-columns:repeat(4,1fr)">${groups.map(([t, list]) => `<div class="stat"><b>${fmt(list.length)}</b><span>${e(EVENT_LABEL[t])}${t === 'approval' ? ' (US)' : ''}${t === 'new' ? ' registered' : ''}</span></div>`).join('')}</div>
        <p class="source-note" style="margin-top:10px">Snapshot taken ${e(feed.date)}, covering ${e(feed.since)} to ${e(feed.date)}. ${feed.previous ? `Status changes are detected by comparing with the previous snapshot (${e(feed.previous)}).` : 'Status changes appear once a second daily snapshot exists to compare against.'} ${fmt(feed.open)} open ${e(root.name.toLowerCase())} trials were tracked. Sources: ClinicalTrials.gov for trials. Approvals cover the United States only and come from ${feed.approvalsSource === 'openfda' ? 'the FDA\'s data service (openFDA): a drug is listed when it is first approved for this cancer, or when the part of its label that changed is about this cancer. Cell therapies are regulated separately and may be missing' : 'the FDA\'s list of oncology approvals, matched on the FDA\'s own headline'}${feed.approvalsAsOf ? ` (checked ${e(feed.approvalsAsOf)}${feed.approvalsAsOf !== feed.date ? '; it could not be refreshed since, so recent approvals may be missing' : ''})` : ''}.</p>
        ${types.length ? `<div class="chips" style="margin-top:16px" id="type-chips"><button type="button" class="chip${!node ? ' active' : ''}" data-type="">All ${e(root.name.toLowerCase())}</button>${types.map((t) => `<button type="button" class="chip${t === node ? ' active' : ''}" data-type="${t.slug}">${e(t.abbr || t.name)}</button>`).join('')}</div>` : ''}
        ${groups.map(([t, list]) => list.length ? `<h2 style="margin-top:30px">${e(EVENT_LABEL[t])}${t === 'approval' ? ' (United States)' : ''} <span class="source-note">(${fmt(list.length)})</span></h2><ul class="facts">${list.slice(0, 60).map((ev) => eventItem(ev)).join('')}${list.length > 60 ? `<li class="source-note">${fmt(list.length - 60)} more not shown.</li>` : ''}</ul>` : '').join('')}
        ${!events.length ? '<p>No events in this window.</p>' : ''}`;
      box.querySelector('#type-chips')?.addEventListener('click', (ev) => { const b = ev.target.closest('[data-type]'); if (b) draw(b.dataset.type); });
    };
    draw(q.type || '');
  }
  function eventItem(ev) {
    const date = `<span class="tag">${e(ev.date)}</span>`;
    if (ev.type === 'approval') return `<li>${date} <strong>${ext(ev.url, ev.kind)}</strong><br><span class="source-note">${e([ev.drug, ev.generic ? `(${ev.generic})` : '', ev.sponsor].filter(Boolean).join(' '))} · ${ev.src === 'openfda' ? 'from FDA label-change data (openFDA); open the FDA record for the exact wording' : 'headline and date from the FDA\'s list of oncology approvals'}${ev.generic ? ` · <a href="#/drug/${encodeURIComponent(ev.generic)}">drug page</a>` : ''}</span></li>`;
    const extra = ev.type === 'status' ? ` · ${e(titleCase(ev.from))} → <strong>${e(titleCase(ev.to))}</strong>` : ev.type === 'new' && ev.status ? ` · ${e(titleCase(ev.status))}` : '';
    return `<li>${date} <span class="tag navy">${e(phaseLabel(ev.phase))}</span> <a href="#/trial/${e(ev.id)}">${e(ev.title)}</a>${extra}<br><span class="source-note">${e((ev.cond || []).join(', '))}</span></li>`;
  }

  const STATUS_TEXT = {
    fda: { leukemia: ['green', 'Approved for leukemia'], other: ['', 'Approved for other conditions'], none: ['', 'No approved label found'], unchecked: ['', 'Not checked yet'] },
    ema: { leukemia: ['green', 'Authorised for leukemia'], other: ['', 'Authorised for other conditions'], none: ['', 'Not authorised'], unchecked: ['', 'Not checked yet'] }
  };
  const statusTag = (kind, v) => { const [cls, text] = STATUS_TEXT[kind][v || 'unchecked']; return `<span class="tag ${cls}">${e(text)}</span>`; };
  const GROUPS = [['approved', 'Approved for leukemia'], ['experimental', 'Experimental'], ['supportive', 'Supportive care']];

  async function pipelinePage(slug, q = {}) {
    const root = ROOTS.find((r) => r.slug === slug) || FOCUS || ROOTS[0];
    main.innerHTML = pageHead(`Drugs in open ${root.name.toLowerCase()} trials`, 'Every drug and biologic named in an open trial, grouped by whether it is already approved for leukemia, still experimental, or supportive care. Refreshed daily.', [['Home', '#/'], ['Drugs in open trials']]) + `
      <section class="band"><div class="wrap">
        ${ROOTS.length > 1 ? cancerChips('pipeline', root.slug) : ''}
        <div id="pipe" style="margin-top:20px"><p class="loading">Loading the latest snapshot…</p></div>
      </div></section>`;
    const token = renderToken;
    let data;
    try { data = await snapshot('pipeline', root.slug); } catch { if (token === renderToken) document.getElementById('pipe').innerHTML = '<div class="notice">No snapshot has been published for this cancer yet.</div>'; return; }
    if (token !== renderToken) return;
    const box = document.getElementById('pipe');
    const draw = (group) => {
      const rows = data.drugs.filter((d) => (d.group || 'experimental') === group);
      box.innerHTML = `
        <div class="chips" id="group-chips" role="tablist">${GROUPS.map(([g, label]) => `<button type="button" role="tab" aria-selected="${g === group}" class="chip${g === group ? ' active' : ''}" data-group="${g}">${e(label)} (${fmt(data.drugs.filter((d) => (d.group || 'experimental') === g).length)})</button>`).join('')}</div>
        <p class="source-note" style="margin:12px 0">${{
          approved: 'Drugs whose United States label (FDA) or European Union authorisation (EMA) includes a leukemia. Many are long-established treatments that trials combine with newer drugs. Approval for one kind of leukemia does not mean approval for another: open the drug for the exact approved uses.',
          experimental: 'Drugs with no leukemia approval found in the United States or the European Union. Some are approved for other conditions (marked). Being in a trial does not mean a drug works or will be approved.',
          supportive: 'Medicines used alongside leukemia treatment, for example to prevent infection, protect organs, support a transplant or manage side effects. They are not treatments for the leukemia itself.'
        }[group]}</p>
        <div class="table-scroll"><table class="data"><thead><tr><th>Drug</th><th>United States (FDA)</th><th>European Union (EMA)</th><th>Highest phase in open trials</th><th class="num">Open trials</th><th></th></tr></thead><tbody>
        ${rows.map((d) => `<tr><td><a href="#/drug/${encodeURIComponent(d.name)}?from=${root.slug}"><strong>${e(d.name)}</strong></a>${d.discontinued ? ' <span class="tag orange">Development reported stopped</span>' : ''}${d.category === 'unreviewed' ? ' <span class="tag" title="This name has not been checked by hand, so it may duplicate another entry">name not reviewed</span>' : ''}</td><td>${statusTag('fda', d.fda)}</td><td>${statusTag('ema', d.ema)}</td><td><span class="tag navy">${e(phaseLabel(d.top))}</span></td><td class="num">${fmt(d.trials)}</td><td><a href="${trialsHref({ cond: root.term, intr: intrExpr(d) })}">Trials</a></td></tr>`).join('') || '<tr><td colspan="6">None in this group.</td></tr>'}
        </tbody></table></div>
        <p class="source-note" style="margin-top:12px">Snapshot taken ${e(data.date)} from ${fmt(data.open)} open interventional ${e(root.name.toLowerCase())} trials on ClinicalTrials.gov. Brand names, code names and spellings of the same drug are merged using a hand-checked name list; names marked "not reviewed" have not been checked and appear in at least two trials. "Highest phase" is the most advanced open trial listing the drug. Approval status: openFDA drug labels and the EMA medicines list, checked for the word leukemia in the approved uses. Regulators outside the US and EU are not covered. This table is information, not medical advice.</p>`;
      box.querySelector('#group-chips').addEventListener('click', (ev) => { const b = ev.target.closest('[data-group]'); if (b) draw(b.dataset.group); });
    };
    draw(GROUPS.some(([g]) => g === q.group) ? q.group : 'approved');
  }
  // Search expression covering a drug's generic name, brand names and code names.
  const intrExpr = (d) => { const names = d.search && d.search.length ? d.search : [d.name]; return names.length > 1 ? names.map((n) => `"${n}"`).join(' OR ') : names[0]; };

  async function drugPage(name, q) {
    const from = ROOTS.find((r) => r.slug === q.from) || FOCUS || ROOTS[0];
    main.innerHTML = pageHead(name, 'Open trials, approval status and recent research for this drug.', [['Home', '#/'], ['Drugs in open trials', `#/pipeline/${from.slug}`], [name]]) + `
      <section class="band"><div class="wrap two-col">
        <div>
          <p class="source-note" id="aka"></p>
          <h2>Open ${e(from.name.toLowerCase())} trials studying ${e(name)}</h2>
          <p class="source-note" id="drug-count" aria-live="polite">Searching…</p>
          <div class="stack" id="drug-trials"></div>
          <p style="margin-top:14px" id="drug-all"></p>
          <h2 style="margin-top:34px">Recent research papers</h2>
          <div id="drug-pubs"><p class="loading">Loading…</p></div>
        </div>
        <aside class="stack">
          <div class="card" id="pipe-card"><h3>In open ${e(from.name.toLowerCase())} trials</h3><p class="loading">Loading…</p></div>
          <div class="card" id="fda"><h3>United States: FDA</h3><p class="loading">Checking…</p></div>
          <div class="card" id="ema"><h3>European Union: EMA</h3><p class="loading">Checking…</p></div>
          <div class="card"><h3>Other regulators</h3><p class="source-note">Approval status outside the US and EU is not pulled in. These open each regulator's own search.</p>
            <p style="margin:.3em 0">${ext('https://health-products.canada.ca/dpd-bdpp/index-eng.jsp', 'Health Canada Drug Product Database')}</p>
            <p style="margin:.3em 0">${ext('https://www.pmda.go.jp/english/review-services/reviews/approved-information/drugs/0002.html', 'Japan PMDA approved drugs')}</p>
            <p style="margin:.3em 0">${ext(`https://www.tga.gov.au/resources/artg?search_api_views_fulltext=${encodeURIComponent(name)}`, 'Australia TGA register')}</p>
            <p style="margin:.3em 0">${ext('https://english.nmpa.gov.cn/', 'China NMPA')}</p>
          </div>
          <p class="source-note">This page is information, not medical advice. Whether a drug is suitable is a decision for a patient and their care team.</p>
        </aside>
      </div></section>`;
    const token = renderToken;
    const alive = () => token === renderToken;
    const [pipe, statusFile] = await Promise.all([snapshot('pipeline', from.slug).catch(() => null), getJSON('data/snapshot/drugs.json').catch(() => null)]);
    if (!alive()) return;
    const lower = name.toLowerCase();
    const row = pipe?.drugs.find((x) => x.name.toLowerCase() === lower || (x.search || []).some((n) => n.toLowerCase() === lower));
    const canonical = row ? row.name : name;
    const names = row?.search?.length ? row.search : [canonical];
    const st = statusFile?.drugs?.[canonical] || null;
    const others = names.filter((n) => n.toLowerCase() !== lower);
    document.getElementById('aka').textContent = others.length ? `Also searched as: ${others.join(', ')}.` : '';
    document.getElementById('pipe-card').innerHTML = `<h3>In open ${e(from.name.toLowerCase())} trials</h3>${row ? `<p><span class="count">${fmt(row.trials)}</span><br><span class="source-note">open trials · highest phase ${e(phaseLabel(row.top))} · ${fmt(row.sponsors)} sponsor${row.sponsors === 1 ? '' : 's'} (snapshot ${e(pipe.date)})</span></p>${row.category === 'supportive' ? '<p><span class="tag">Supportive care</span> Used alongside leukemia treatment, not as a treatment for the leukemia itself.</p>' : ''}${row.discontinued ? '<p><span class="tag orange">Development reported stopped</span></p>' : ''}` : '<p class="source-note">Not found in the current snapshot of open trials.</p>'}`;

    const intr = row ? intrExpr(row) : name;
    document.getElementById('drug-all').innerHTML = `<a class="btn btn-outline btn-sm" href="${trialsHref({ cond: from.term, intr })}">All ${e(from.name.toLowerCase())} trials of ${e(canonical)}</a>`;
    const countEl = document.getElementById('drug-count'), list = document.getElementById('drug-trials');
    searchTrials({ cond: from.term, intr }).then((d) => {
      if (!alive()) return;
      countEl.textContent = `${fmt(d.totalCount)} recruiting trial${d.totalCount === 1 ? '' : 's'} list this drug as an intervention. ${retrieved('ClinicalTrials.gov')}`;
      list.innerHTML = (d.studies || []).map((x) => trialCard(x)).join('') || '<p>No recruiting trials found.</p>';
    }).catch(() => { if (alive()) countEl.textContent = 'Could not load trials.'; });
    publications(canonical, null, 6).then((r) => { if (alive()) document.getElementById('drug-pubs').innerHTML = pubList(r); })
      .catch(() => { if (alive()) document.getElementById('drug-pubs').innerHTML = '<p class="error">Could not load publications.</p>'; });

    const fda = st?.fda || await fdaLive(names).catch(() => null);
    if (!alive()) return;
    document.getElementById('fda').innerHTML = `<h3>United States: FDA</h3>${fdaCard(fda, st?.checked)}`;
    const ema = st?.ema;
    document.getElementById('ema').innerHTML = `<h3>European Union: EMA</h3>${!ema ? '<p class="source-note">EU status has not been checked for this drug yet.</p>' : !ema.listed ? `<p><span class="tag">Not in the EMA medicines list</span></p><p class="source-note">No centrally authorised medicine with this name was found. Older medicines are often authorised country by country and do not appear in this list. Checked ${e(statusFile.emaAsOf || '')}.</p>` : `
      <p><span class="tag ${ema.status === 'Authorised' && ema.leukemia ? 'green' : ''}">${e(ema.status === 'Authorised' ? (ema.leukemia ? 'Authorised for leukemia' : 'Authorised for other conditions, not leukemia') : `Status: ${ema.status || 'not authorised'}`)}</span></p>
      <p><strong>${e(ema.name)}</strong><br><span class="source-note">${e(ema.holder || '')}${ema.date ? ` · authorised ${e(ema.date)}` : ''}</span></p>
      ${ema.indications ? `<p class="source-note"><b>Authorised uses (from EMA)</b><br>${e(ema.indications.slice(0, 600))}${ema.indications.length > 600 ? '…' : ''}</p>` : ''}
      <p class="source-note">${ema.url ? ext(ema.url, 'EMA record') + ' · ' : ''}Checked ${e(statusFile.emaAsOf || '')}.</p>`}`;
  }
  function fdaCard(f, checked) {
    if (!f) return '<p class="source-note">openFDA could not be reached.</p>';
    if (!f.label) return `<p><span class="tag">No approved label found</span></p><p class="source-note">No United States prescribing label was found under this drug's generic, brand or code names. That usually means it is investigational in the US. ${checked ? `Checked ${e(checked)}.` : retrieved('openFDA')}</p>`;
    return `<p><span class="tag ${f.leukemia ? 'green' : ''}">${f.leukemia ? 'FDA-approved for leukemia' : 'FDA-approved for other conditions, not leukemia'}</span></p>
      <p><strong>${e(f.brand || '')}</strong><br><span class="source-note">${e(f.developer || f.maker || '')}${f.first ? ` · first approved ${e(f.first)}` : ''}${f.revised ? ` · label revised ${e(f.revised)}` : ''}</span></p>
      ${(f.classes || []).length ? `<p class="source-note"><b>Drug class</b><br>${e(f.classes.join('; '))}</p>` : ''}
      <p class="source-note"><b>Approved uses (from the label)</b><br>${e((f.indications || '').slice(0, 600))}${(f.indications || '').length > 600 ? '…' : ''}</p>
      <p class="source-note">${f.app ? ext(`https://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&ApplNo=${f.app.replace(/\D/g, '')}`, 'Drugs@FDA record') + ' · ' : ''}${f.setid ? ext(`https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${f.setid}`, 'Full label on DailyMed') + ' · ' : ''}${checked ? `Checked ${e(checked)}.` : retrieved('openFDA')}</p>`;
  }
  // Live fallback for drugs not yet in the daily status file. Prefers the original application over generic copies.
  async function fdaLive(names) {
    const [generic, ...others] = names;
    for (const q of [...others.map((b) => `openfda.brand_name:"${b}"`), `openfda.generic_name:"${generic.replace(/"/g, '')}"`, ...others.map((b) => `"${b}"`)]) {
      const d = await getJSON(`https://api.fda.gov/drug/label.json?search=${encodeURIComponent(q)}&limit=5`).catch(() => null);
      const results = d?.results || [];
      const label = results.find((r) => /^(NDA|BLA)/.test(r.openfda?.application_number?.[0] || '')) || results[0];
      if (!label) continue;
      const indic = (label.indications_and_usage || []).join(' ').replace(/^\s*1\s+INDICATIONS AND USAGE\s*/i, '').replace(/\(\s*\d+(\.\d+)?\s*\)/g, '').replace(/\s+/g, ' ').trim();
      const o = label.openfda || {};
      const eff = label.effective_time || '';
      return { label: true, leukemia: /leuk(a)?emia/i.test(indic), brand: (o.brand_name || [])[0] || '', maker: (o.manufacturer_name || [])[0] || '', app: (o.application_number || [])[0] || '', classes: (o.pharm_class_epc || []).map((x) => x.replace(/\s*\[EPC\]/, '')), indications: indic, setid: (o.spl_set_id || [])[0] || '', revised: eff ? `${eff.slice(0, 4)}-${eff.slice(4, 6)}-${eff.slice(6, 8)}` : '' };
    }
    return { label: false };
  }

  function privacyPage() {
    main.innerHTML = pageHead('Privacy', 'What this site stores, what it sends, and to whom.', [['Home', '#/'], ['Privacy']]) + `
      <section class="band"><div class="wrap two-col"><div>
        <h2>In short</h2>
        <ul class="facts">
          <li>No accounts, no cookies, no advertising and no analytics or tracking scripts.</li>
          <li>Nothing you type is sent to the people who run this site. There is no server behind it that could receive it.</li>
          <li>Details you enter in the trial finder stay in your own browser until you remove them.</li>
        </ul>
        <h2 style="margin-top:28px">What is kept in your browser</h2>
        <ul class="facts">
          <li><strong>Age, sex and country</strong> you enter in the trial finder, so the form is pre-filled and each trial page can check them against the trial's basic requirements.</li>
          <li><strong>Your saved trials</strong> ("My list"), if you use it.</li>
          <li><strong>Short-lived lookups</strong> such as the coordinates of a town you searched near, kept only until you close the tab.</li>
        </ul>
        <p>This information is stored on your device only, with no expiry date, and is not readable by other websites. On a shared computer, other people using the same browser could see it.</p>
        <p><button type="button" class="btn btn-cta" id="forget-all">Forget my details</button> <span class="source-note" id="forget-done" aria-live="polite"></span></p>
        <h2 style="margin-top:28px">What is sent to other services</h2>
        <p>The pages load live data straight from public sources. When that happens, your browser contacts the source directly, so it sees your internet (IP) address and the query, as any website you visit does.</p>
        <div class="table-scroll"><table class="data"><thead><tr><th>Service</th><th>When</th><th>What it receives</th></tr></thead><tbody>
          <tr><td>${ext('https://clinicaltrials.gov/', 'ClinicalTrials.gov')} (U.S. National Library of Medicine)</td><td>Trial searches, counts and trial pages</td><td>The cancer type and filters chosen, including age, sex, country and coordinates for a "near me" search</td></tr>
          <tr><td>${ext('https://www.isrctn.com/', 'ISRCTN registry')}</td><td>Trial searches</td><td>The cancer type</td></tr>
          <tr><td>${ext('https://www.openstreetmap.org/copyright', 'OpenStreetMap Nominatim')}</td><td>Only when you type a city or postcode</td><td>The place you typed and, if chosen, the country</td></tr>
          <tr><td>${ext('https://europepmc.org/', 'Europe PMC')} and ${ext('https://openalex.org/', 'OpenAlex')}</td><td>Research paper lists and counts</td><td>The cancer type or drug name and a country name</td></tr>
          <tr><td>${ext('https://open.fda.gov/', 'openFDA')}</td><td>Some drug pages</td><td>The drug name</td></tr>
          <tr><td>${ext('https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement', 'GitHub Pages')} (hosts this site)</td><td>Every page load</td><td>Your IP address and the file requested, as with any web host</td></tr>
        </tbody></table></div>
        <p class="source-note" style="margin-top:10px">Fonts, styles and scripts are served from this site itself; nothing is loaded from advertising or social-media networks.</p>
        <h2 style="margin-top:28px">Health information</h2>
        <p>This site never asks for your name, contact details or medical records. Please do not type personal details into the keyword box. Before any feature is added that would hold personal or health information, this notice will be rewritten and reviewed.</p>
      </div><aside class="stack">
        <div class="card"><h3>Questions</h3><p class="source-note">${PUBLISHER?.contact ? `Write to ${e(PUBLISHER.contact)}.` : 'A contact address will be added here before the site opens to the public.'}</p><p class="source-note">Last updated ${longDate('2026-12-23')}.</p></div>
      </aside></div></section>`;
    document.getElementById('forget-all').addEventListener('click', () => { forgetDetails(); document.getElementById('forget-done').textContent = 'Done. Your age, sex, country and saved trials have been removed from this browser.'; });
  }

  function helpPage() {
    const all = window.SUPPORT_SERVICES || [];
    const mine = profile.get().country;
    main.innerHTML = pageHead('Talk to a person', 'Free helplines and services where you can speak with someone about leukemia, treatment options or clinical trials.', [['Home', '#/'], ['Talk to a person']]) + `
      <section class="band"><div class="wrap">
        <div class="notice info">These services are run by the organisations named, not by this site. Opening hours, languages and what each can help with are set by them.</div>
        ${all.length ? COUNTRIES.filter((c) => all.some((x) => x.country === c.code)).sort((a, b) => (b.name === mine) - (a.name === mine)).map((c) => `<h2 style="margin-top:28px">${e(c.name)}</h2><div class="grid c2">${all.filter((x) => x.country === c.code).map((x) => `<div class="card"><h3>${ext(x.url, x.name)}</h3>${x.org && x.org !== x.name ? `<p class="source-note">${e(x.org)}</p>` : ''}<p>${e(x.offers)}</p>${x.phone ? `<p><a href="tel:${e(x.phone.replace(/[^\d+]/g, ''))}">${e(x.phone)}</a></p>` : ''}${x.languages ? `<p class="source-note">${e(x.languages)}</p>` : ''}</div>`).join('')}</div>`).join('') : '<p>Helplines are being added.</p>'}
        <p class="source-note" style="margin-top:24px">Each service was checked on its own website on ${longDate(VERIFIED.support)}. Countries not listed have no verified service yet; the patient organisation on each <a href="#/countries">country page</a> is the next best place to ask.</p>
      </div></section>`;
  }

  function shortlistPage() {
    const list = Object.entries(shortlist.get());
    main.innerHTML = pageHead('My list', 'Trials you have saved, kept only in this browser. Print the list or take it to your next appointment.', [['Home', '#/'], ['My list']]) + `
      <section class="band"><div class="wrap">
        ${list.length ? `<ul class="facts">${list.map(([id, x]) => `<li><a href="#/trial/${e(id)}">${e(x.title || id)}</a><br><span class="source-note">${e(id)} · saved ${e(x.added || '')} · ${ext(`https://clinicaltrials.gov/study/${id}`, 'official record')}</span> <button type="button" class="btn btn-outline btn-sm no-print" data-save="${e(id)}" data-title="${e(x.title || '')}" aria-pressed="true">Saved to my list ✓</button></li>`).join('')}</ul>
        <p class="no-print" style="margin-top:20px"><button type="button" class="btn btn-cta" onclick="window.print()">Print this list</button> <button type="button" class="btn btn-outline" id="clear-list">Clear my list</button></p>
        <p class="source-note">Saved trials are stored on this device only and are never sent anywhere. Status can change; check each record before your appointment.</p>` : '<p>You have not saved any trials yet. Use "Save to my list" on any trial in the <a href="#/trials">trial finder</a>.</p>'}
      </div></section>`;
    document.getElementById('clear-list')?.addEventListener('click', () => { try { localStorage.removeItem('gcrh-shortlist'); } catch { /* ignore */ } shortlistPage(); });
  }

  function notFound() {
    main.innerHTML = pageHead('Page not found', 'That page does not exist.') + '<section class="band"><div class="wrap"><a class="btn btn-cta" href="#/">Back to home</a></div></section>';
  }

  // ---------- router ----------
  let renderToken = 0;
  function route() {
    renderToken++;
    const toResults = scrollToResults;
    const [pathPart, queryPart] = location.hash.replace(/^#\/?/, '').split('?');
    const parts = pathPart.split('/').filter(Boolean).map(decodeURIComponent);
    const q = Object.fromEntries(new URLSearchParams(queryPart || ''));
    const [top, ...rest] = parts;
    document.querySelectorAll('.nav a[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === (top === 'trial' ? 'trials' : top === 'pipeline' || top === 'drug' ? 'updates' : top)));
    document.getElementById('nav').classList.remove('open');
    document.querySelector('.nav-toggle').setAttribute('aria-expanded', 'false');
    if (!top) home();
    else if (top === 'cancers') (rest.length ? nodePage(rest) : cancerList());
    else if (top === 'trials') trialsPage(q);
    else if (top === 'trial' && rest[0]) trialPage(rest[0]);
    else if (top === 'countries') (rest[0] ? countryPage(rest[0]) : countriesPage());
    else if (top === 'enroll') enrollPage();
    else if (top === 'about') aboutPage();
    else if (top === 'updates') updatesPage(rest[0], q);
    else if (top === 'pipeline') pipelinePage(rest[0], q);
    else if (top === 'drug' && rest[0]) drugPage(rest[0], q);
    else if (top === 'help') helpPage();
    else if (top === 'living' || top === 'urgent') livingPage();
    else if (top === 'glossary') glossaryPage();
    else if (top === 'privacy') privacyPage();
    else if (top === 'newly-diagnosed') newlyDiagnosedPage();
    else if (top === 'shortlist') shortlistPage();
    else notFound();
    // After a search, the results page has already scrolled to (and focused) its results; otherwise start at the top
    // and move keyboard and screen-reader focus to the new page's heading.
    if (!toResults) {
      window.scrollTo(0, 0);
      if (navigated) { const h = main.querySelector('h1'); if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); } }
    }
    navigated = true;
  }
  let navigated = false;
  if (ROOTS.length !== 1) { const a = document.querySelector('.nav a[data-nav="cancers"]'); if (a) { a.textContent = 'Cancer types'; a.setAttribute('href', '#/cancers'); } }
  window.addEventListener('hashchange', route);
  document.querySelector('.nav-toggle').addEventListener('click', (ev) => {
    const open = document.getElementById('nav').classList.toggle('open');
    ev.currentTarget.setAttribute('aria-expanded', open);
  });
  // In-page anchors (e.g. #sites) must not be treated as routes.
  document.addEventListener('click', (ev) => {
    const a = ev.target.closest('a[href^="#"]');
    if (a && !a.getAttribute('href').startsWith('#/') && a.getAttribute('href').length > 1) {
      ev.preventDefault();
      const target = document.getElementById(a.getAttribute('href').slice(1));
      if (target) { target.scrollIntoView(); if (!target.hasAttribute('tabindex')) target.tabIndex = -1; target.focus({ preventScroll: true }); }
    }
  });
  route();
})();
