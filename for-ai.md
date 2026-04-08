# Thesis YAML (`project/_frontmatter.md`)

`references-title` in your YAML becomes Pandoc metadata `reference-section-title` in the
merged document (the heading above the bibliography).

`coverpage` is build-only (not sent to Pandoc): path to a PDF **relative to `project/`**
(or absolute). If set and the file exists, `pdfunite` prepends it to the body PDF for
`dist/output.pdf`. Omit or leave unset to output body only.

`toc-own-page` is implemented in **`src/pandoc-default.latex`** (Pandoc’s stock template
ignores it): when `true`, the template inserts `\\newpage` after `\\maketitle` and
before `\\tableofcontents`, so the TOC starts on its own page.

Example (all keys optional except you normally keep `title`, `author`, `date`):

```yaml
# Metadata
title: 'Valgkursus: Konspirationsteorier - kultur, politik og psykologi'
subtitle: 'Eksamensprojekt i Konspirationsteorier'
author: ['Sebastian Skov Nielsen']
date: '2026-04-07'
coverpage: 'assets/cover.pdf'
bibliography: [bach.bib]
keywords: [konspirationsteori, kultur, politik, psykologi]

# Table of contents
toc: true
toc-depth: 3
toc-own-page: true
toc-title: 'Indholdsfortegnelse'

# References
references-title: 'Literaturliste'

# Header and footer (PDF only)
header-left: 'Konspirationsteorier'
header-center: 'Eksamensprojekt'
header-right: 'Roskilde Universitet'

# footer-left: ''   # omit key for default (today); use '' for empty
# footer-center: ''
# footer-right: ''  # omit key for default (page number); use '' for empty

# Section numbering
number-sections: true
```
