# fnr-guard

Stopper gyldige fødselsnumre og D-numre før de havner i git. Du kan kjøre fnr-guard som pre-commit-hook, som GitHub Action eller som engangsskanning av et repo og hele historikken.

Utskriften viser aldri selve nummeret, bare fil, linje og type.

| Type | Typisk kilde | Resultat |
|---|---|---|
| Fødselsnummer (fnr) | ekte person | 🛑 stoppes |
| D-nummer (dag + 40) | ekte person | 🛑 stoppes |
| H-nummer (måned + 40) | Dolly | ✅ slipper gjennom, med mindre du slår det på |
| T-nummer (måned + 80) | Tenor | ✅ slipper gjennom, med mindre du slår det på |
| Ugyldige tall, som `12345678901` | mock | ✅ slipper gjennom |

Krever Node 20 eller nyere. fnr-guard har ingen avhengigheter.

## Kom i gang

### Før du starter: tilgang til GitHub Packages

Pakken ligger på GitHub Packages. GitHub krever token også for å installere public pakker derfra. Lag et [classic personal access token](https://github.com/settings/tokens) med `read:packages`, aktiver SSO for navikt, og legg dette i `~/.npmrc`:

```
@navikt:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=<token>
```

GitHub Action-en trenger ikke token.

### 1. Pre-commit-hook

```sh
npm install --global @navikt/fnr-guard
cd mitt-repo
fnr-guard init       # lager .fnr-guard.json ut fra mappestrukturen
fnr-guard install    # installerer hooken
```

Sjekk inn `.fnr-guard.json`. Fra nå av stopper hooken commits med fødselsnumre.

Bruker repoet husky eller lefthook, endrer `install` ingenting og viser i stedet linjen du skal legge inn selv. Se [docs/pre-commit.md](docs/pre-commit.md).

### 2. Engangsskanning

Start med `--history` når du sjekker et repo for første gang. Da finner du også numre som er slettet fra dagens filer, men fortsatt ligger i Git-historikken.

```sh
npx @navikt/fnr-guard --history   # hver commit i hele historikken, alle brancher
npx @navikt/fnr-guard --all       # alle sporede filer nå, uten historikk
```

`--all` inkluderer ikke Git-historikken. Det skanner sporede filer slik de ligger i arbeidstreet nå, ikke innhold som bare finnes i eldre commits. Se [Første kjøring](#første-kjøring) hvis repoet ikke har config ennå.

### 3. GitHub Actions

`.github/workflows/fnr-guard.yml`:

```yaml
name: fnr-guard
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  fnr-guard:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@<sha> # v7
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: navikt/fnr-guard@<sha> # v1
```

Bytt `<sha>` med commit-SHA-en til en release. Se [docs/github-actions.md](docs/github-actions.md).

## Hooken advarer tidlig, CI håndhever

`git commit --no-verify` hopper over hooken. Derfor er det GitHub Action-en som faktisk håndhever regelen. Gjør jobben til en påkrevd sjekk med branch protection. CI leser config fra base-branchen, så en PR kan ikke svekke config og legge inn et nummer i samme endring.

## Første kjøring

Finnes det ingen `.fnr-guard.json`, lager fnr-guard en ut fra mappestrukturen og avslutter med exit-kode 1. Se over fila, sjekk den inn og kjør på nytt. Hooks og CI skriver aldri filer. Der brukes standardverdiene når config mangler.

`init` gjenkjenner:

- flere git-repoer under én mappe, for eksempel `repos/*`
- monorepo-workspaces i npm, pnpm, Gradle og Go
- mapper med generert innhold, som `node_modules`, `build` og `dist`
- eksisterende oppsett med husky, lefthook eller pre-commit

## Når et tall ser ut som et fødselsnummer, men ikke er det

Bruk helst numre fra [Dolly](https://dolly.ekstern.dev.nav.no) eller Tenor. Må tallet likevel stå, legg en markør på samme linje:

```kotlin
val id = "…" // fnr-guard-ignore: ID fra testmiljø, ikke et identnummer
```

Se [docs/unntak.md](docs/unntak.md).

## Dokumentasjon

- [Konfigurasjon](docs/konfigurasjon.md)
- [Pre-commit, husky og lefthook](docs/pre-commit.md)
- [GitHub Actions](docs/github-actions.md)
- [Unntak](docs/unntak.md)
- [Når fnr-guard finner et nummer](docs/nar-noe-blir-funnet.md)

## Kommandoer

| Kommando | Hva den gjør |
|---|---|
| `fnr-guard --staged` | Skanner endringer som er lagt til for commit |
| `fnr-guard --range A..B` | Skanner hver commit i B som ikke er i A |
| `fnr-guard --all` | Skanner alle sporede filer i alle roots slik de er nå, uten historikk |
| `fnr-guard --history` | Skanner hver commit i historikken, alle brancher |
| `fnr-guard init [--force]` | Lager `.fnr-guard.json` |
| `fnr-guard install [--force]` | Installerer hooken i alle roots |
| `fnr-guard uninstall` | Fjerner hooken |
| `fnr-guard status` | Viser om config er gyldig og hooken er aktiv |
| `fnr-guard masker [--linje]` | Masker fødselsnumre, D-numre og navn fra stdin til stdout (se under) |
| `fnr-guard masker oppslag --til <fil>` | Bytter token tilbake til numrene og skriver dem til en fil med mode 600 |
| `fnr-guard masker importer [--fra <fil>]` | Leser N-ID-er inn i hvelvet og skriver bare antall |

Exit-kode 0 betyr ingen funn, 1 betyr funn (eller at config nettopp ble laget), og 2 betyr feil.

## Slik virker det

fnr-guard finner 11 siffer på rad, også med mellomrom, bindestrek eller punktum mellom de seks første og de fem siste. Den validerer numrene med en kopi av [@navikt/fnrvalidator](https://github.com/navikt/fnrvalidator) (`src/fnrvalidator.mjs`). Filnavn skannes også. PDF-er skannes når `pdftotext` er installert (`brew install poppler`).

## Maskering for AI-agenter

`fnr-guard masker` holder fødselsnumre og navn ute av det en AI-agent (Claude Code, opencode) leser. Den er laget for å stå bak en hook som sender filer og kommandoutskrift gjennom den.

```sh
git show HEAD:testdata.json | fnr-guard masker
```

- **Numre.** Gyldige fødsels- og D-numre blir et token. Et nummer med N-ID blir `‹fnr:N27›`, de andre `‹fnr:k` + 6 hex-tegn av HMAC-SHA256 med en lokal nøkkel + `›`. Samme nummer gir samme token hver gang, og uten nøkkelen kan ingen regne seg tilbake til nummeret. H- og T-numre vises. Kontrollsifrene sjekkes, så SHA-er og tidsstempler med 11 siffer står urørt.
- **Skrivemåter.** Nummeret kan være delt i siffergrupper med opptil 6 skilletegn mellom hver gruppe (`ddddd-ddd....ddd`). Et skilletegn er en byte som ikke er en ASCII-bokstav, et siffer eller et linjeskift, og grensen telles i byte, som i søket etter skrivemåter med `LC_ALL=C grep`. Et nummer delt over to linjer maskeres ikke.
- **Escape-koder.** Farger og andre terminal-koder (`grep --color=always`, `git diff --color-words`, `tput`) teller som ett skilletegn når maskeren leter etter numre, også når flere koder står etter hverandre. Kodene står igjen i utdata, bortsett fra inne i et nummer som maskeres. Et nummer inne i en kode (en OSC-lenke eller vindustittel) og et navn rett ved en fargekode maskeres ikke, så kjør kommandoer uten farger når en agent leser utskriften.
- **Navn ved et nummer.** Har teksten minst ett maskert nummer, blir verdiene i feltene `fornavn`, `mellomnavn`, `etternavn`, `forkortetNavn`, `navn` og `adressenavn` til `‹navn›`. Feltnavnet må være skrevet som i PDL eller med bare store bokstaver (`FORNAVN`). Det gjelder JSON (også JSON inne i JSON), XML, YAML, tilordninger med anførselstegn (`fornavn = "Ola"`, `FORNAVN = 'Ola'`) og kall som `.fornavn("Ola")`. Verdier uten anførselstegn, som i Kotlin-`toString`, logfmt og URL-er (`fornavn=Ola`), maskeres ikke: der er `navn.txt` vernet. En YAML-verdi som ser ut som en type (`String`, `string;`, `String?`), og en verdi med liten forbokstav, `%` eller `$` etter et feltnavn med store bokstaver, står urørt.
- **navn.txt.** Strengene i `~/.config/fnr-guard/navn.txt` (én per linje, `#` er kommentar) maskeres alltid, som hele ord. Store og små bokstaver er likt for alle bokstaver der begge formene har like mange byte i UTF-8 (latinske, greske og kyrilliske). Skriv bokstaver som İ, ß og gresk ς i begge former (`Strauß` og `Strauss`). Mellomrom i et navn treffer også flere mellomrom, tab og hardt mellomrom.
- **Hele teksten først.** Maskeren leser alt før den skriver, opptil 50 MB, fordi navnefeltene trenger hele teksten. Over grensen maskeres resten linje for linje uten navnefeltene. `--linje` gjør det fra starten, for kommandoer som kjører i bakgrunnen. En linje deles aldri, og en linje over 50 MB gir feil.
- **Bytes inn, bytes ut.** Alt utenfor et maskert nummer eller navn går uendret gjennom, også binære data, UTF-8 og escape-koder.
- **Feil stenger.** Ved en feil avslutter maskeren med exit-kode 2. Uten `--linje` er ingenting skrevet ennå. Med `--linje` (eller over 50 MB) kan linjene før feilen være skrevet, maskert.

`fnr-guard masker oppslag --til <fil>` | Bytter token tilbake til numrene og skriver dem til en fil med mode 600 |
| `fnr-guard masker importer [--fra <fil>]` | Leser N-ID-er inn i hvelvet og skriver bare antall |

Exit-kode 0 betyr ingen funn, 1 betyr funn (eller at config nettopp ble laget), og 2 betyr feil.

## Slik virker det

fnr-guard finner 11 siffer på rad, også med mellomrom, bindestrek eller punktum mellom de seks første og de fem siste. Den validerer numrene med en kopi av [@navikt/fnrvalidator](https://github.com/navikt/fnrvalidator) (`src/fnrvalidator.mjs`). Filnavn skannes også. PDF-er skannes når `pdftotext` er installert (`brew install poppler`).

## Maskering for AI-agenter

`fnr-guard masker` holder fødselsnumre og navn ute av det en AI-agent (Claude Code, opencode) leser. Den er laget for å stå bak en hook som sender filer og kommandoutskrift gjennom den.

```sh
git show HEAD:testdata.json | fnr-guard masker
```

- **Numre.** Gyldige fødsels- og D-numre blir et token. Et nummer med N-ID blir `‹fnr:N27›`, de andre `‹fnr:k` + 6 hex-tegn av HMAC-SHA256 med en lokal nøkkel + `›`. Samme nummer gir samme token hver gang, og uten nøkkelen kan ingen regne seg tilbake til nummeret. H- og T-numre vises. Kontrollsifrene sjekkes, så SHA-er og tidsstempler med 11 siffer står urørt.
- **Skrivemåter.** Nummeret kan være delt i siffergrupper med opptil 6 skilletegn mellom hver gruppe (`ddddd-ddd....ddd`). Et skilletegn er alt annet enn en ASCII-bokstav, et siffer eller et linjeskift.
- **Navn.** Har teksten minst ett maskert nummer, blir verdiene i PDL-feltene `fornavn`, `mellomnavn`, `etternavn`, `forkortetNavn`, `navn` og `adressenavn` til `‹navn›` (JSON, Kotlin, kall som `.fornavn("…")`, XML og YAML). Strengene i `~/.config/fnr-guard/navn.txt` (én per linje, `#` er kommentar) maskeres alltid, som hele ord og uavhengig av store og små bokstaver.
- **Hele teksten først.** Maskeren leser alt før den skriver, opptil 50 MB, fordi navnefeltene trenger hele teksten. Over grensen maskeres resten linje for linje uten navnefeltene. `--linje` gjør det fra starten, for kommandoer som kjører i bakgrunnen.
- **Bytes inn, bytes ut.** Binære data og UTF-8 går uendret gjennom.
- **Feil stenger.** Ved en feil skriver maskeren ingenting til stdout og avslutter med exit-kode 2.

`fnr-guard masker oppslag --til <fil>` bytter token tilbake til de ekte numrene, for skript som trenger dem (for eksempel uttrykksfila til `git filter-repo`). Den skriver bare til fila, med mode 600, og nekter stdout og `/dev/`. Ukjente token blir stående og gir exit-kode 1.

`fnr-guard masker importer` leser N-ID-er fra et JSON-objekt der nøklene er de første hex-tegnene av SHA-256 av nummeret (`{"<sha256-prefiks>": "N27"}`). Standard er `$TMPDIR/opencode/fnr-navn.json`. Kommandoen skriver bare antall.

Nøkkelen (`nokkel`), hvelvet (`hvelv.tsv`) og `navn.txt` ligger i `~/.config/fnr-guard/`. Maskeren lager mappa med mode 700 og nøkkelen og hvelvet med mode 600. En mappe eller `navn.txt` du har laget selv, beholder sin mode. `FNR_GUARD_HJEM` overstyrer mappa. Hvelvet holder N-ID-ene og hvert nummer maskeren har gitt et token, så `oppslag` kan finne dem igjen. En AI-agent skal ikke få lese mappa.

## Utvikling

```sh
npm test
```

Testene lager gyldige numre mens de kjører. Skriv aldri et gyldig fødselsnummer rett inn i en testfil. Da stopper fnr-guard sin egen commit, og nummeret kan tilhøre en ekte person.

Ved oppdatering av `src/fnrvalidator.mjs`: sammenlign med ny versjon av `validator.ts` i fnrvalidator og kjør testene.

## Eierskap

Team Holmes eier repoet. Spørsmål og feil meldes som issue. Sikkerhetsproblemer meldes som beskrevet i [SECURITY.md](SECURITY.md).
