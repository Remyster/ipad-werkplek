---
name: pwa-oplever
description: Vaste afronding van elke wijziging aan Remy's web-apps (AI Hub, iPad Werkplek, WerkHub). Gebruik dit ALTIJD vanzelf zodra je iets aan zo'n app veranderd hebt en klaar bent, vóór je commit, ook als Remy er niet om vraagt. Hij vergeet dit soort stappen (ADHD), dus het moet automatisch.
---

# PWA opleveren

Remy hoeft dit niet te vragen. Ben je klaar met een wijziging aan een van de web-apps
(`ai-hub-remy`, `ipad-werkplek`, `solo-leveling`), loop dan deze stappen af, in deze volgorde.

## 1. Cachenaam ophogen
Anders blijft de oude versie hangen op zijn telefoon en iPad.

```bash
node .claude/skills/pwa-oplever/bump-sw.mjs
```
Het script hoogt het nummer in de cachenaam in `sw.js` met 1 op en zegt welk nummer het werd.
Heb je in dit gesprek al opgehoogd en is die versie nog niet gepusht? Dan niet nog eens.
Nieuw bestand toegevoegd dat offline moet werken? Zet het ook in de precache-lijst in `sw.js`.

## 2. Testen
- De syntax-hook checkt elke bewerking al vanzelf.
- Raakt de wijziging iets wat je kunt zien of aanklikken: draai de skill **pwa-test**.
- Lukt iets niet of heb je het niet kunnen testen (echt account, echte iPad), schrijf dat op.
  Nooit "getest" zeggen als het niet getest is.

## 3. Opschrijven
- Alleen `ai-hub-remy`: changelog-stuk bovenaan `CHANGELOG.md` (sinds 15 december daar, niet meer in `CLAUDE.md`), met datum, wat er
  veranderd is en waarom, wat getest is en wat **Niet getest** is.
- Bij een nieuwe vaste regel of valkuil in een andere repo: één regel in die `CLAUDE.md`.

## 4. Commit en push naar de werktak
- Commit met een korte Nederlandse titel (wat het oplevert voor Remy) en de attributieregels.
- Push naar de werktak `claude/<sessietak>`, **niet** naar main.

## 5. Vragen of het live mag
Sluit af met: wat er nu anders is (in gewone taal), wat niet getest is, en de vraag of het naar
main mag. Pas pushen naar main als Remy dat in dit gesprek zegt ("push naar main", "push").
De push-hook vraagt dan nog één keer om bevestiging.

## Regels die altijd gelden
- Nooit gegevens van Remy wissen of inkorten (localStorage, Supabase, de woordenlijst).
- Werkdocumenten en werkmail nooit in een publieke repo of bucket. `ipad-werkplek` is publiek.
- Nieuwe tabel in Supabase project B: `eigenaar_only` voor `authenticated`. Laat migraties
  eerst nakijken door de agent **supabase-poortwachter**.
