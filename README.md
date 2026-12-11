# Company problem lists

A daily snapshot of which LeetCode problems are asked at which companies, used by the MyLeet extension.
It is rebuilt once a day by `.github/workflows/company-data.yml` on the default branch.
Do not edit these files by hand, the next run replaces them.

Frequency is a percentage relative to the company's most asked problem.

Files:
- `version.json` holds only the snapshot's date (`generatedAt`), which changes only when some list changed.
  The extension fetches it when its Companies tab opens and downloads `companies.json` only when the date is newer than its own copy.
- `companies.json` holds every company and every list in one file.
- `index.json` lists the companies and how many problems each has.
- `<company>.json` holds one company's problems as `[id, slug, title, difficulty, frequency]` rows per timeframe.
