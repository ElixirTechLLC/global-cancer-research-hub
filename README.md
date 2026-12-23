# Global Cancer Research Hub

A non-commercial proof of concept: plain-language leukemia information with every statement linked to its source, a finder
for open clinical trials worldwide, and country pages listing study groups, registries and regulators.

Live site: https://elixirtechllc.github.io/global-cancer-research-hub/

**Status: not ready for patients.** No clinician has reviewed the content yet, and the site says so on every page.

## How it works

A static site (no build step, no server). `index.html` loads the data files in `data/` and `app.js`, which renders pages
and fetches live data in the visitor's browser.

| Path | What it holds |
|---|---|
| `data/cancers.js` | Site settings (`SITE_CONFIG`), the cancer → type → subtype tree, search-filter definitions |
| `data/citations.js`, `data/chromosomes.js`, `data/guidance.js`, `data/patient.js` | Fact-checked statements with their citations |
| `data/countries.js`, `data/registries.js`, `data/support.js` | Country profiles, trial registries, helplines |
| `data/drug-names.json` | Hand-checked drug names: aliases merged, supportive-care drugs marked |
| `data/snapshot/` | Output of the daily job (updates feed, drugs in open trials, drug approval status) |
| `scripts/snapshot.mjs` | The daily job |
| `scripts/check-data.mjs` | Consistency checks on the data files |

## Run it locally

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000. To check the data files or rebuild the snapshot:

```bash
node scripts/check-data.mjs
```

```bash
node scripts/snapshot.mjs
```

## Daily job

`.github/workflows/snapshot.yml` runs once a day. It checks the data files, rebuilds the snapshot, and publishes only if the
checks pass. If a non-critical source fails (for example the FDA approvals list), the last good data stays, the site shows
when it was last refreshed, and the workflow is marked failed so the repository owner is emailed.

## Before public launch

- Fill in `publisher` and `review` in `SITE_CONFIG` (`data/cancers.js`): publisher, funding, conflicts, contact, named clinician.
- Choose a licence for the code and the written content.
- Have the privacy notice and terms of use reviewed by a lawyer.
- Remove the search-engine block (`robots.txt` and the `noindex` tag in `index.html`).

## Sources

ClinicalTrials.gov, ISRCTN, FDA and openFDA, European Medicines Agency, IARC Global Cancer Observatory, Europe PMC,
OpenAlex, OpenStreetMap Nominatim. See the site's About page for how each is used.
