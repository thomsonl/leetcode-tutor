# Company problem lists

A daily snapshot of which LeetCode problems are asked at which companies, used by the MyLeet extension.
It is rebuilt once a day by `.github/workflows/company-data.yml` on the default branch.
Do not edit these files by hand, the next run replaces them.

The data comes from [leetbot.org](https://leetbot.org/), published with the permission of its operator.
Frequency is a percentage relative to the company's most asked problem.

Files:
- `index.json` lists the companies and how many problems each has.
- `<company>.json` holds one company's problems as `[id, slug, title, difficulty, frequency]` rows per timeframe.
