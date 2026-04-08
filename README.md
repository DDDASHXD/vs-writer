# Bachelorprojekt

Bachelorprojekt i VSCODE (test)

## Struktur

```text
bachelorprojekt/
  - project/ # Afleveringsindhold: markdown, bach.bib, assets/
  - dist/ # Byggeoutput (genereres af `pnpm build`, gitignoreret)
  - src/ # Build (Pandoc), LaTeX snippets, CSL, Lua-filtre, print.css
  - other/ # Noter og idéer
  - website/ # Website kode
  - repo-collab-0.1.0.vsix # Plugin for at samarbejde i vscode
```

## Installation af plugin

1. Åben bachelorprojekt mappen i vscode eller cursor.
2. Højreklik på `repo-collab-0.1.0.vsix` filen og vælg "Install Extension VSIX"
3. Du skulle nu gerne se "RepoCollab: Connected" i statuslinjen i bunden af vscode.

![RepoCollab: Connected](./repocollab-example.png)

> ❗ Tryk IKKE på "RepoCollab: Connected" i statuslinjen i bunden af vscode. Det crasher
> vscode lige nu.

4. Åben vscode indstillinger ved at trykke på `Ctrl + ,` (Windows) eller `Cmd + ,`
   (Mac).
5. I toppen, søg efter "repo collab display name" og sæt den til dit navn.
