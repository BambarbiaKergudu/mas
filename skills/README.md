# skills

Loaded **only** for the Clarify session (`claude --plugin-dir ~/Development/mas/skills`), as the
plugin `mas`: you invoke them as `/mas:grill-me` and `/mas:grill-with-docs` (CONCEPT.md section 11).

| Skill | What it does |
|---|---|
| `grill-me` | relentless interview in rounds until there is a shared understanding (runs `grilling`) |
| `grill-with-docs` | the same, plus `domain-modeling`: keeps `GLOSSARY.md` and ADRs in `docs/adr/` up to date |
| `grilling`, `domain-modeling` | the building blocks the two above call |

## Source

Copied from [mattpocock/skills](https://github.com/mattpocock/skills) at commit
`4ae2317ddb22b046e26455e4f9c9b3aaaf62212d` (MIT, see `LICENSE`). Changes:

- `grill-me`, `grill-with-docs`: skill references are namespaced (`grilling` → `mas:grilling`,
  `domain-modeling` → `mas:domain-modeling`), because plugin skills are named `mas:<skill>`.

To update: copy the newer files from upstream, re-apply the changes above, and update the commit here.
