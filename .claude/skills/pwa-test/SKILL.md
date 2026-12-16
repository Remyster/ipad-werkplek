---
name: pwa-test
description: Laadt een van Remy's web-apps (AI Hub, iPad Werkplek, WerkHub) in een echte browser met nagebootste database en login, op telefoon-, iPad- en desktopbreedte, en meldt paginafouten en horizontaal scrollen. Gebruik na elke zichtbare wijziging aan zo'n app, in plaats van een eigen Playwright-script te schrijven.
---

# PWA testen

```bash
node .claude/skills/pwa-test/test-pwa.mjs [opties]
```

Draai het vanuit de repo-map. Het script:
- start zelf een webserver op poort 8837 als die er niet is (vanuit de map boven de repo,
  dus de app staat op `http://localhost:8837/<repo>/`);
- beantwoordt elk `https://`-verzoek met `[]` (geen echte database, geen echte API-kosten);
- zet een nep-login klaar (AI Hub `hub_sessie_v1`, WerkHub/Werkplek `werkhub_auth`) en zet
  het slot van de Werkplek open;
- laadt de pagina op 390, 820 en 1280 px breed;
- meldt per breedte: paginafouten, console-fouten en of er horizontaal te scrollen valt.

## Opties
- `--pagina=index.html` andere pagina
- `--breed=390,1180` eigen breedtes
- `--klik="#knop-id"` eerst op dit element klikken (mag vaker)
- `--wacht=2000` milliseconden wachten na laden (standaard 1500)
- `--foto` schermafbeeldingen in de scratchpad, om zelf te bekijken
- `--data=tabel:pad.json` nepdata voor één Supabase-tabel in plaats van `[]` (mag vaker)

Exitcode 1 als er fouten of horizontaal scrollen zijn.

Wil je iets testen wat dit script niet kan (flows met meerdere stappen, een nagebootste klok),
neem het script dan als basis in plaats van opnieuw te beginnen.

**Zeg eerlijk wat dit níét test:** de echte database, de echte login en een echt toestel.
