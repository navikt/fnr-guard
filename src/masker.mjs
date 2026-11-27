// 🔴 Rød sone: avgjør hva en AI-agent får se av fødselsnumre og navn.
//
// `fnr-guard masker` leser stdin og skriver stdout. Gyldige fødsels- og
// D-numre blir et stabilt token, ‹fnr:N27› for et nummer med N-ID og
// ‹fnr:k1a2b3c› (HMAC med en lokal nøkkel) for de andre. H- og T-numre vises.
// Når teksten har minst ett nummer, blir verdiene i PDL-navnefeltene ‹navn›.
// Strengene i navn.txt maskeres alltid.
//
// Teksten behandles byte for byte (latin1), så binære data og UTF-8 går
// uendret gjennom. Et skilletegn er en byte som ikke er en ASCII-bokstav, et
// siffer eller linjeskift. Søket etter skrivemåter i omskrivingene
// (`LC_ALL=C grep -aoE`) leste også linje for linje og telte byte.
//
// Hvelvet (hvelv.tsv) holder N-ID-ene fra `masker importer` (som sha256-prefiks,
// uten nummer) og hvert nummer maskeren har gitt et token, slik at
// `masker oppslag` kan bytte tokenet tilbake. Ingen kommando her skriver et
// nummer til stdout eller stderr.

import { createHash, createHmac, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { blokkertType, masker as stjerner } from "./kjerne.mjs";

export const MAKS_BYTE = 50 * 1024 * 1024;
const MAKS_SKILLETEGN = 6;

export const hjemmappe = (env = process.env) => env.FNR_GUARD_HJEM || join(homedir(), ".config", "fnr-guard");

// UTF-8-tekst skrevet som byte-tegn, slik teksten vi masker er lest.
const b = (s) => Buffer.from(s, "utf8").toString("latin1");
const VENSTRE = b("‹");
const HOYRE = b("›");
const NAVN = b("‹navn›");

const SIFFERGRUPPE = /[0-9]+/g;
const BARE_SKILLETEGN = /^[^0-9a-zA-Z\r\n]+$/;
// Terminal-escape-koder (farger fra `grep --color=always` og `git diff --color-words`,
// `tput`, OSC-lenker). En OSC krysser aldri et linjeskift.
const ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)|\x1b[()*+][0-9A-Za-z]|\x1b[78=>@-Z\\^_]/g;

/** Siffergruppene i teksten, samlet i kjeder der hver gruppe kan høre til samme nummer. */
function* kjeder(tekst) {
  let kjede = [];
  for (const m of tekst.matchAll(SIFFERGRUPPE)) {
    const gruppe = { start: m.index, slutt: m.index + m[0].length, siffer: m[0] };
    const forrige = kjede.at(-1);
    if (forrige) {
      const lengde = gruppe.start - forrige.slutt;
      if (lengde > MAKS_SKILLETEGN || !BARE_SKILLETEGN.test(tekst.slice(forrige.slutt, gruppe.start))) {
        yield kjede;
        kjede = [];
      }
    }
    kjede.push(gruppe);
  }
  if (kjede.length > 0) yield kjede;
}

/**
 * Alle fødsels- og D-numre i teksten som { start, slutt, nummer }. Et nummer
 * er 11 siffer i én eller flere siffergrupper med opptil 6 skilletegn mellom
 * hver gruppe, uten siffer rett før eller etter.
 */
export function finnNumre(tekst) {
  const funn = [];
  for (const kjede of kjeder(tekst)) {
    let i = 0;
    while (i < kjede.length) {
      let siffer = "";
      let j = i;
      while (j < kjede.length && siffer.length < 11) siffer += kjede[j++].siffer;
      if (siffer.length === 11 && blokkertType(siffer)) {
        funn.push({ start: kjede[i].start, slutt: kjede[j - 1].slutt, nummer: siffer });
        i = j;
      } else i++;
    }
  }
  return funn;
}

/**
 * Numrene i teksten når den kan ha escape-koder. Numrene finnes i en kopi der
 * hver escape-kode er ett skilletegn, og posisjonene regnes tilbake til teksten,
 * så alt utenfor et nummer står uendret. En kode som slutter på et siffer
 * (ESC 7, ESC ( 0) kan også være en løs ESC foran et nummer: da søkes det i
 * begge tolkninger, og alle treff maskeres.
 */
function finnNumreMedEscape(tekst) {
  if (!tekst.includes("\x1b")) return finnNumre(tekst);
  const koder = [...tekst.matchAll(ESCAPE)].map((m) => ({ start: m.index, slutt: m.index + m[0].length, siffer: /[0-9]$/.test(m[0]) }));
  if (koder.length === 0) return finnNumre(tekst);
  const funn = finnIKopi(tekst, koder);
  if (koder.some((k) => k.siffer)) funn.push(...finnIKopi(tekst, koder.filter((k) => !k.siffer)));
  funn.sort((x, y) => x.start - y.start);
  const samlet = [];
  for (const f of funn) {
    const forrige = samlet.at(-1);
    if (forrige && f.start < forrige.slutt) forrige.slutt = Math.max(forrige.slutt, f.slutt);
    else samlet.push({ ...f });
  }
  return samlet;
}

function finnIKopi(tekst, koder) {
  const deler = [];
  const kart = []; // [start i kopien, start i teksten] for hver bit uten kode
  let pos = 0;
  let lengde = 0;
  for (const k of koder) {
    // Koder rett etter hverandre er ett skilletegn.
    if (k.start === pos && deler.length > 0) {
      pos = k.slutt;
      continue;
    }
    deler.push(tekst.slice(pos, k.start), "\x00");
    kart.push([lengde, pos]);
    lengde += k.start - pos + 1;
    pos = k.slutt;
  }
  deler.push(tekst.slice(pos));
  kart.push([lengde, pos]);
  const tilTekst = (i) => {
    let lav = 0;
    let hoy = kart.length - 1;
    while (lav < hoy) {
      const midt = (lav + hoy + 1) >> 1;
      if (kart[midt][0] <= i) lav = midt;
      else hoy = midt - 1;
    }
    return kart[lav][1] + (i - kart[lav][0]);
  };
  return finnNumre(deler.join("")).map((f) => ({ start: tilTekst(f.start), slutt: tilTekst(f.slutt - 1) + 1, nummer: f.nummer }));
}

// ---------- hvelvet ----------

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

const vent = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Leser nøkkelen, og lager den hvis den mangler. En ny nøkkel skrives til en
 * egen fil og lenkes på plass, så ingen prosess ser den halvskrevet. På et
 * filsystem uten harde lenker skrives den direkte, og da kan en annen prosess
 * se fila tom et øyeblikk: en tom fil ventes på i opptil 2 sekunder.
 * `lenk` kan byttes ut i tester.
 */
export function hentNokkel(hjem, { lenk = linkSync } = {}) {
  const fil = join(hjem, "nokkel");
  const les = () => {
    try {
      return readFileSync(fil, "utf8").trim();
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  };
  let nokkel = les();
  if (nokkel === null) {
    const ny = randomBytes(32).toString("hex") + "\n";
    const tmp = `${fil}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, ny, { mode: 0o600, flag: "wx" });
    try {
      lenk(tmp, fil);
    } catch (e) {
      if (e.code !== "EEXIST") {
        try {
          writeFileSync(fil, ny, { mode: 0o600, flag: "wx" });
        } catch (e2) {
          if (e2.code !== "EEXIST") throw e2;
        }
      }
    } finally {
      try {
        unlinkSync(tmp);
      } catch {}
    }
    nokkel = les();
  }
  for (let forsok = 0; nokkel === "" && forsok < 40; forsok++) {
    vent(50);
    nokkel = les();
  }
  if (!/^[0-9a-f]{64}$/.test(nokkel ?? "")) throw new Error(`${fil} har feil form (skal være 64 hex-tegn)`);
  return Buffer.from(nokkel, "hex");
}

/**
 * Åpner hvelvet i `hjem` (lages med mode 700 ved første bruk). Linjene i
 * hvelv.tsv er `nid <sha256-prefiks> <N-ID>` og `tok <token-id> <nummer>`.
 */
export function aapneHvelv(hjem = hjemmappe()) {
  mkdirSync(hjem, { recursive: true, mode: 0o700 });
  const fil = join(hjem, "hvelv.tsv");
  const nokkel = hentNokkel(hjem);
  const nidPerPrefiks = new Map(); // prefikslengde → Map(prefiks → N-ID)
  const tilNummer = new Map(); // token-id → nummer, null når to numre har samme id
  const kIder = new Map(); // nummer → k-id-ene det er registrert med
  const advarsler = [];

  const husk = (id, nummer) => {
    const har = tilNummer.get(id);
    if (har === undefined) tilNummer.set(id, nummer);
    else if (har !== nummer) tilNummer.set(id, null);
    if (id.startsWith("k")) kIder.set(nummer, [...(kIder.get(nummer) ?? []), id]);
  };
  const huskNid = (prefiks, id) => {
    if (!nidPerPrefiks.has(prefiks.length)) nidPerPrefiks.set(prefiks.length, new Map());
    nidPerPrefiks.get(prefiks.length).set(prefiks, id);
  };

  let innhold = "";
  try {
    innhold = readFileSync(fil, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  for (const linje of innhold.split("\n")) {
    const [art, a, c] = linje.split("\t");
    if (art === "nid" && /^[0-9a-f]{8,64}$/.test(a ?? "") && /^N\d+$/.test(c ?? "")) huskNid(a, c);
    else if (art === "tok" && /^(N\d+|k[0-9a-f]{6,64})$/.test(a ?? "") && /^\d{11}$/.test(c ?? "")) husk(a, c);
  }

  const skriv = (linje) => {
    try {
      appendFileSync(fil, linje, { mode: 0o600 });
      return true;
    } catch (e) {
      if (advarsler.length === 0) advarsler.push(`kunne ikke skrive til ${fil} (${e.code ?? e.message}); oppslag finner ikke nye token`);
      return false;
    }
  };
  const registrer = (id, nummer) => {
    if (tilNummer.get(id) === nummer) return;
    skriv(`tok\t${id}\t${nummer}\n`);
    husk(id, nummer);
  };

  const finnNid = (nummer) => {
    if (nidPerPrefiks.size === 0) return null;
    const h = sha256(nummer);
    for (const [lengde, prefikser] of nidPerPrefiks) {
      const id = prefikser.get(h.slice(0, lengde));
      if (id) return id;
    }
    return null;
  };

  return {
    advarsler,
    /** Token-id-en for et nummer: N-ID-en hvis den finnes, ellers k + HMAC-prefiks. */
    tokenId(nummer) {
      const nid = finnNid(nummer);
      if (nid) {
        registrer(nid, nummer);
        return nid;
      }
      // Et token nummeret allerede har, gjelder også etter at nøkkelen er laget på nytt.
      const kjent = kIder.get(nummer)?.find((id) => tilNummer.get(id) === nummer);
      if (kjent) return kjent;
      const hmac = createHmac("sha256", nokkel).update(nummer).digest("hex");
      // 6 hex-tegn er nok til at to numre sjelden kolliderer. Er prefikset tatt
      // av et annet nummer, eller av to (samtidige prosesser), brukes et lengre.
      for (let lengde = 6; lengde <= 64; lengde += 2) {
        const id = "k" + hmac.slice(0, lengde);
        const eier = tilNummer.get(id);
        if (eier === undefined || eier === nummer) {
          registrer(id, nummer);
          return id;
        }
      }
      throw new Error("fant ikke et ledig token");
    },
    /** Nummeret bak en token-id, eller null når det er ukjent eller tvetydig. */
    nummer(id) {
      return tilNummer.get(id) ?? null;
    },
    /** Legger inn en N-ID. Returnerer "ny", "fantes" eller "konflikt". */
    leggInnNid(prefiks, id) {
      const har = nidPerPrefiks.get(prefiks.length)?.get(prefiks);
      if (har === id) return "fantes";
      if (har) return "konflikt";
      if (!skriv(`nid\t${prefiks}\t${id}\n`)) throw new Error(advarsler[0]);
      huskNid(prefiks, id);
      return "ny";
    },
  };
}

/** Hvelvet åpnes først når teksten har et nummer, så en tekst uten treff ikke rører disken. */
function latHvelv(hjem) {
  let hvelv = null;
  return {
    get advarsler() {
      return hvelv?.advarsler ?? [];
    },
    tokenId: (nummer) => (hvelv ??= aapneHvelv(hjem)).tokenId(nummer),
  };
}

// ---------- navn ----------

// Feltnavnene skrevet nøyaktig som i PDL (camelCase) eller med bare store bokstaver (SQL).
const FELT_PDL = "fornavn|mellomnavn|etternavn|forkortetNavn|navn|adressenavn";
const FELT = `${FELT_PDL}|${FELT_PDL.toUpperCase()}`;
const FOR = String.raw`(?<![A-Za-z0-9_\x80-\xff])`;
// "fornavn": "Ola", fornavn = "Ola", 'fornavn': 'Ola', \"fornavn\":\"Ola\" (JSON inne i JSON), FORNAVN = 'Ola'
const SITERT = new RegExp(String.raw`${FOR}(\\?["']?)(${FELT})\1(\s*[:=]\s*)(\\?["'])((?:(?!\4)(?:[^\\\n]|\\.))+)\4`, "g");
// .fornavn("Ola")
const KALL = new RegExp(String.raw`${FOR}(${FELT})(\(\s*)(["'])((?:(?!\3)(?:[^\\\n]|\\.))+)\3(?=\s*\))`, "g");
// <fornavn>Ola</fornavn>, også med navnerom
const XML = new RegExp(String.raw`(<(?:[\w.-]+:)?(${FELT})(?:\s[^>]*)?>)([^<\n]+)(</(?:[\w.-]+:)?\2>)`, "g");
// YAML: fornavn: Ola  (verdien til linjeslutt eller kommentar)
const YAML = new RegExp(String.raw`^([ \t]*(?:-[ \t]+)?(?:${FELT}):[ \t]+)([^ \t\r\n"'#|>{\[&*!](?:[^\n#]*[^ \t\r\n#])?)([ \t]*(?:#[^\n]*)?\r?)$`, "gm");
// Uten anførselstegn (toString, logfmt, URL): felt= og verdien fram til , ; ) ] } & = ( <,
// linjeslutt eller neste «ord=».
const LIK_START = new RegExp(String.raw`${FOR}(?:${FELT})=`, "g");
const VERDI_SLUTT = new Set([..."\n\r,;)]}&=(<"]);
const NESTE_FELT = /[A-Za-z_][\w.-]*=/y;

// Når en verdi uten anførselstegn er et navn og når den er kode. Et navn begynner
// med en stor ASCII-bokstav, % (URL-koding) eller en byte over 0x7f (Ł, Æ, à).
// Kode: liten forbokstav, $, siffer, Konstanter.NAVN, it?.navn, person!!.navn,
// ${…}, Navn::class, Navn(…) og Navn<…>.
const KAN_VAERE_NAVN = /^[A-Z%\x80-\xff]/;
const KODE_I_VERDI = /[A-Za-z_]\.[A-Za-z_]|\?\.|!!|\$\{|::|->/;
// Etter `felt:` i Kotlin og TypeScript: typer, ikke navn.
const TYPER = new Set(["String", "Int", "Long", "Short", "Byte", "Boolean", "Double", "Float", "Char", "CharSequence", "Any", "Unit", "Number", "LocalDate", "LocalDateTime", "ZonedDateTime", "OffsetDateTime", "Instant", "BigDecimal", "UUID", "Navn"]);
const erKode = (verdi) => !KAN_VAERE_NAVN.test(verdi) || KODE_I_VERDI.test(verdi);
const erYamlKode = (verdi) =>
  /^(null|~|true|false)$/.test(verdi) || /[,(){}=<|[\]]|[;?]$/.test(verdi) || /^[a-z]/.test(verdi) || TYPER.has(verdi);

const erStoreBokstaver = (felt) => felt === felt.toUpperCase();

function maskerLik(tekst) {
  const deler = [];
  let pos = 0;
  for (const m of tekst.matchAll(LIK_START)) {
    const start = m.index + m[0].length;
    if (start < pos) continue;
    let slutt = start;
    while (slutt < tekst.length && !VERDI_SLUTT.has(tekst[slutt])) {
      if (tekst[slutt] !== " " && tekst[slutt] !== "\t") {
        slutt++;
        continue;
      }
      let etter = slutt;
      while (etter < tekst.length && (tekst[etter] === " " || tekst[etter] === "\t")) etter++;
      NESTE_FELT.lastIndex = etter;
      if (NESTE_FELT.test(tekst)) break;
      slutt = etter;
    }
    while (slutt > start && (tekst[slutt - 1] === " " || tekst[slutt - 1] === "\t")) slutt--;
    const verdi = tekst.slice(start, slutt);
    const rettEtter = tekst[start + verdi.length];
    if (verdi === "" || erKode(verdi) || rettEtter === "(" || rettEtter === "<") continue;
    deler.push(tekst.slice(pos, start), NAVN);
    pos = start + verdi.length;
  }
  if (deler.length === 0) return tekst;
  deler.push(tekst.slice(pos));
  return deler.join("");
}

function maskerNavnefelt(tekst) {
  return maskerLik(
    tekst
      .replace(SITERT, (hele, q, felt, mellom, s, verdi) =>
        erStoreBokstaver(felt) && erKode(verdi) ? hele : `${q}${felt}${q}${mellom}${s}${NAVN}${s}`,
      )
      .replace(KALL, (_, felt, mellom, s) => `${felt}${mellom}${s}${NAVN}${s}`)
      .replace(XML, (_, start, _felt, _verdi, slutt) => `${start}${NAVN}${slutt}`)
      .replace(YAML, (hele, start, verdi, slutt) => (erYamlKode(verdi) ? hele : `${start}${NAVN}${slutt}`)),
  );
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Et navn i navn.txt står alene når nabotegnet ikke er en bokstav. I UTF-8 regnes
// førstebyte C3–DF (U+00C0–U+07FF: latinske, greske og kyrilliske bokstaver,
// kombinerende tegn, også × og ÷) som bokstaver. C2 («, », ’ og hardt mellomrom) gjør ikke.
const NAVN_FOR = String.raw`(?<![A-Za-z0-9_]|[\xc3-\xdf][\x80-\xbf])`;
const NAVN_ETTER = String.raw`(?![A-Za-z0-9_\xc3-\xdf])`;

// Navnene sammenlignes med en kopi av teksten med små bokstaver og samme lengde i
// byte: A–Z, og hver bokstav på to byte (U+00C0–U+07FF) der den lille bokstaven
// også er én bokstav på to byte. Hardt mellomrom blir to mellomrom og tab ett.
// Bokstaver der store og små har ulik lengde (İ, ß), må stå i navn.txt i begge former.
const SMÅ_TO_BYTE = new Map();
for (let kode = 0xc0; kode < 0x800; kode++) {
  const tegn = String.fromCodePoint(kode);
  const liten = tegn.toLowerCase();
  const l = liten.codePointAt(0);
  if (liten !== tegn && liten.length === 1 && l >= 0x80 && l < 0x800) SMÅ_TO_BYTE.set(b(tegn), b(liten));
}
const FOLDES = /[A-Z]|[\xc3-\xdf][\x80-\xbf]|\xc2\xa0|\t/g;
function fold(tekst) {
  return tekst.replace(FOLDES, (t) => {
    if (t === "\t") return " ";
    if (t === "\xc2\xa0") return "  ";
    if (t.length === 1) return t.toLowerCase();
    return SMÅ_TO_BYTE.get(t) ?? t;
  });
}
const foldNavn = (s) => [...s].map((t) => (/[A-Z]/.test(t) || SMÅ_TO_BYTE.has(b(t)) ? t.toLowerCase() : t)).join("");

/** Regex for strengene i navn.txt (én per linje, # er kommentar), eller null. Både NFC- og NFD-form. */
export function lesNavneliste(hjem = hjemmappe()) {
  let innhold;
  try {
    innhold = readFileSync(join(hjem, "navn.txt"), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const monstre = new Map();
  for (const rå of innhold.split(/\r?\n/)) {
    const navn = rå.trim();
    if (navn.length < 2 || navn.startsWith("#")) continue;
    for (const form of new Set([navn.normalize("NFC"), navn.normalize("NFD")])) {
      const deler = foldNavn(form).split(/\s+/u).map((d) => escape(b(d)));
      monstre.set(deler.join(" {1,6}"), Buffer.byteLength(form));
    }
  }
  if (monstre.size === 0) return null;
  const sortert = [...monstre].sort((x, y) => y[1] - x[1]).map(([m]) => m);
  return new RegExp(`${NAVN_FOR}(?:${sortert.join("|")})${NAVN_ETTER}`, "g");
}

function maskerNavneliste(tekst, navneliste) {
  const deler = [];
  let pos = 0;
  for (const m of fold(tekst).matchAll(navneliste)) {
    deler.push(tekst.slice(pos, m.index), NAVN);
    pos = m.index + m[0].length;
  }
  if (deler.length === 0) return tekst;
  deler.push(tekst.slice(pos));
  return deler.join("");
}

// ---------- maskering ----------

/** Masker en tekst i byte-form. Navnefeltene tas bare med `navnefelt` og når teksten har et nummer. */
export function maskerTekst(tekst, hvelv, { navnefelt = true, navneliste = null } = {}) {
  const funn = finnNumreMedEscape(tekst);
  let ut = tekst;
  if (funn.length > 0) {
    const deler = [];
    let pos = 0;
    for (const f of funn) {
      deler.push(tekst.slice(pos, f.start), `${VENSTRE}fnr:${hvelv.tokenId(f.nummer)}${HOYRE}`);
      pos = f.slutt;
    }
    deler.push(tekst.slice(pos));
    ut = deler.join("");
    if (navnefelt) ut = maskerNavnefelt(ut);
  }
  if (navneliste) ut = maskerNavneliste(ut, navneliste);
  return ut;
}

/**
 * Linje for linje: hver ferdige linje skrives med en gang. En linje deles
 * aldri, så et nummer eller navn kan ikke havne på hver sin side av et kutt.
 * En linje over `maksLinje` byte gir feil.
 */
function linjeMaskerer(skriv, hvelv, navneliste, maksLinje) {
  let deler = [];
  let lengde = 0;
  const masker = (tekst) => skriv(maskerTekst(tekst, hvelv, { navnefelt: false, navneliste }));
  return {
    legg(tekst) {
      const slutt = tekst.lastIndexOf("\n");
      if (slutt >= 0) {
        deler.push(tekst.slice(0, slutt + 1));
        masker(deler.join(""));
        deler = [tekst.slice(slutt + 1)];
        lengde = deler[0].length;
      } else {
        deler.push(tekst);
        lengde += tekst.length;
      }
      if (lengde > maksLinje) throw new Error(`en linje er over ${Math.round(maksLinje / 1024 / 1024)} MB`);
    },
    ferdig() {
      const rest = deler.join("");
      if (rest) masker(rest);
      deler = [];
      lengde = 0;
    },
  };
}

/**
 * Masker `inn` til `ut`. Uten `linje` leses alt (opptil `maks` byte) før noe
 * skrives, så navnefeltene kan maskeres. Over grensen går resten linje for
 * linje uten navnefeltene, med en advarsel.
 */
export async function maskerStrom(inn, ut, { hjem = hjemmappe(), linje = false, maks = MAKS_BYTE, maksLinje = MAKS_BYTE, advar = () => {} } = {}) {
  const hvelv = latHvelv(hjem);
  const navneliste = lesNavneliste(hjem);
  const skriv = (tekst) => {
    if (tekst) ut.write(Buffer.from(tekst, "latin1"));
  };
  let linjer = linje ? linjeMaskerer(skriv, hvelv, navneliste, maksLinje) : null;
  const buffer = [];
  let lest = 0;
  for await (const del of inn) {
    const bit = typeof del === "string" ? Buffer.from(del) : del;
    if (linjer) {
      linjer.legg(bit.toString("latin1"));
      continue;
    }
    buffer.push(bit);
    lest += bit.length;
    if (lest > maks) {
      advar(`over ${Math.round(maks / 1024 / 1024)} MB: resten maskeres linje for linje, uten navnefeltene`);
      linjer = linjeMaskerer(skriv, hvelv, navneliste, maksLinje);
      linjer.legg(Buffer.concat(buffer).toString("latin1"));
      buffer.length = 0;
    }
  }
  if (linjer) linjer.ferdig();
  else skriv(maskerTekst(Buffer.concat(buffer).toString("latin1"), hvelv, { navneliste }));
  for (const a of hvelv.advarsler) advar(a);
}

// ---------- oppslag og import ----------

const TOKEN = new RegExp(`${VENSTRE}fnr:(N\\d+|k[0-9a-f]{6,64})${HOYRE}`, "g");

async function lesAlt(inn) {
  const deler = [];
  for await (const del of inn) deler.push(typeof del === "string" ? Buffer.from(del) : del);
  return Buffer.concat(deler);
}

/** Bytter token med numrene og skriver resultatet til `til` med mode 600. */
export async function oppslag(inn, til, { hjem = hjemmappe() } = {}) {
  const tekst = (await lesAlt(inn)).toString("latin1");
  const hvelv = aapneHvelv(hjem);
  let byttet = 0;
  let ukjente = 0;
  const ut = tekst.replace(TOKEN, (hele, id) => {
    const nummer = hvelv.nummer(id);
    if (!nummer) {
      ukjente++;
      return hele;
    }
    byttet++;
    return nummer;
  });
  const mal = resolve(til);
  const tmp = join(dirname(mal), `.${basename(mal)}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, Buffer.from(ut, "latin1"), { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, mal);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
  return { byttet, ukjente, fil: mal };
}

export const STANDARD_IMPORT = () => join(tmpdir(), "opencode", "fnr-navn.json");

/** Leser { "<sha256-prefiks>": "N27", … } inn i hvelvet. Returnerer bare antall. */
export function importer(fra, { hjem = hjemmappe() } = {}) {
  let data;
  try {
    data = JSON.parse(readFileSync(fra, "utf8"));
  } catch (e) {
    // Meldingen fra JSON.parse kan sitere innholdet.
    throw new Error(e.code ? `kunne ikke lese ${fra} (${e.code})` : `${fra} er ikke gyldig JSON`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`${fra} er ikke et JSON-objekt`);
  const hvelv = aapneHvelv(hjem);
  const antall = { ny: 0, fantes: 0, konflikt: 0, hoppetOver: 0 };
  for (const [prefiks, id] of Object.entries(data)) {
    if (!/^[0-9a-f]{8,64}$/.test(prefiks) || typeof id !== "string" || !/^N\d+$/.test(id)) {
      antall.hoppetOver++;
      continue;
    }
    antall[hvelv.leggInnNid(prefiks, id)]++;
  }
  return antall;
}

// ---------- kommandolinje ----------

export const HJELP_MASKER = `fnr-guard masker: masker fødselsnumre, D-numre og navn i tekst til en AI-agent

Bruk:
  fnr-guard masker [--linje]                  stdin → stdout, numre blir ‹fnr:…›, navn ‹navn›
  fnr-guard masker oppslag --til <fil>        bytt token tilbake til numrene, skriv til <fil> (mode 600)
  fnr-guard masker importer [--fra <fil>]     les N-ID-er inn i hvelvet (standard: $TMPDIR/opencode/fnr-navn.json)

--linje masker linje for linje uten navnefeltene (for kommandoer i bakgrunnen).
Hvelvet, nøkkelen og navn.txt ligger i ~/.config/fnr-guard (FNR_GUARD_HJEM overstyrer).
Exit-kode: 0 = ok, 1 = ukjente token ved oppslag, 2 = feil.`;

function verdi(args, flagg) {
  const i = args.indexOf(flagg);
  return i >= 0 ? args[i + 1] : undefined;
}

const ULOVLIG_MAL = /^(\/dev|\/proc)(\/|$)/;

/** Feilmeldinger kan sitere input: skjul alt som ligner et identnummer. */
function skjulNumre(tekst) {
  let ut = stjerner(String(tekst));
  for (const f of finnNumre(ut).reverse()) ut = ut.slice(0, f.start) + "*".repeat(f.slutt - f.start) + ut.slice(f.slutt);
  return ut;
}

export async function kjorMasker(args, { inn = process.stdin, ut = process.stdout, feil = process.stderr, env = process.env } = {}) {
  const hjem = hjemmappe(env);
  const melding = (tekst) => feil.write(`fnr-guard masker: ${skjulNumre(tekst)}\n`);
  // Mottakeren kan lukke røret tidlig (| head). Det er ikke en feil.
  ut.on?.("error", (e) => {
    if (e.code !== "EPIPE") melding(e.message);
  });
  try {
    const [under, ...rest] = args;
    if (under === "--help" || under === "-h" || under === "help") {
      ut.write(HJELP_MASKER + "\n");
      return 0;
    }
    if (under === "oppslag") {
      const til = verdi(rest, "--til");
      if (!til || til === "-" || til.startsWith("--") || ULOVLIG_MAL.test(resolve(til))) {
        melding("oppslag krever --til <fil>, og skriver aldri til stdout");
        return 2;
      }
      const r = await oppslag(inn, til, { hjem });
      melding(`byttet ${r.byttet} token, ${r.ukjente} ukjente, skrev ${r.fil}`);
      return r.ukjente > 0 ? 1 : 0;
    }
    if (under === "importer") {
      const fra = verdi(rest, "--fra") ?? STANDARD_IMPORT();
      const a = importer(fra, { hjem });
      ut.write(`importerte ${a.ny} nye N-ID-er, ${a.fantes} fantes fra før, ${a.konflikt} i konflikt, ${a.hoppetOver} hoppet over\n`);
      return a.konflikt > 0 ? 1 : 0;
    }
    if (under !== undefined && under !== "--linje") {
      melding(`ukjent valg «${under}»\n\n${HJELP_MASKER}`);
      return 2;
    }
    await maskerStrom(inn, ut, { hjem, linje: under === "--linje", advar: melding });
    return 0;
  } catch (e) {
    melding(e.message);
    return 2;
  }
}
