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
const MAKS_LINJE = 1024 * 1024;
const MAKS_LINJE_UTEN_KUTT = 16 * MAKS_LINJE;
const MAKS_SKILLETEGN = 6;

export const hjemmappe = (env = process.env) => env.FNR_GUARD_HJEM || join(homedir(), ".config", "fnr-guard");

// UTF-8-tekst skrevet som byte-tegn, slik teksten vi masker er lest.
const b = (s) => Buffer.from(s, "utf8").toString("latin1");
const VENSTRE = b("‹");
const HOYRE = b("›");
const NAVN = b("‹navn›");

const SIFFERGRUPPE = /[0-9]+/g;
const BARE_SKILLETEGN = /^[^0-9a-zA-Z\r\n]+$/;
// Fargekoder (`grep --color=always`) har bokstaver, men regnes ikke med i mellomrommet.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const MAKS_MELLOM_MED_ANSI = 64;

function henger(mellom) {
  if (mellom.length <= MAKS_SKILLETEGN && BARE_SKILLETEGN.test(mellom)) return true;
  if (!mellom.includes("\x1b")) return false;
  const uten = mellom.replace(ANSI, "");
  return uten.length <= MAKS_SKILLETEGN && (uten === "" || BARE_SKILLETEGN.test(uten));
}

/** Siffergruppene i teksten, samlet i kjeder der hver gruppe kan høre til samme nummer. */
function* kjeder(tekst) {
  let kjede = [];
  for (const m of tekst.matchAll(SIFFERGRUPPE)) {
    const gruppe = { start: m.index, slutt: m.index + m[0].length, siffer: m[0] };
    const forrige = kjede.at(-1);
    if (forrige) {
      const lengde = gruppe.start - forrige.slutt;
      if (lengde > MAKS_MELLOM_MED_ANSI || !henger(tekst.slice(forrige.slutt, gruppe.start))) {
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
 * Siste sted en lang linje kan deles uten å dele et mulig nummer eller et navn
 * fra navn.txt, eller 0 hvis det ikke finnes.
 */
function trygtKutt(tekst, navneliste) {
  const spenn = [];
  for (const kjede of kjeder(tekst)) spenn.push([kjede[0].start, kjede.at(-1).slutt + MAKS_MELLOM_MED_ANSI]);
  if (navneliste) for (const m of tekst.matchAll(navneliste)) spenn.push([m.index, m.index + m[0].length]);
  let kutt = tekst.length - (navneliste?.lengste ?? 0);
  spenn.sort((x, y) => y[0] - x[0]);
  for (const [start, slutt] of spenn) if (start < kutt && kutt < slutt) kutt = start;
  return Math.max(kutt, 0);
}

// ---------- hvelvet ----------

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

const vent = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Nøkkelen lages i en egen fil og lenkes på plass, så ingen prosess ser en
 * halvskrevet nøkkel. Er fila likevel tom (en prosess krasjet eller skriver
 * fortsatt), ventes det i opptil 2 sekunder.
 */
function hentNokkel(hjem) {
  const fil = join(hjem, "nokkel");
  const tmp = `${fil}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, randomBytes(32).toString("hex") + "\n", { mode: 0o600, flag: "wx" });
    try {
      linkSync(tmp, fil);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {}
  }
  for (let forsok = 0; ; forsok++) {
    const nokkel = readFileSync(fil, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(nokkel)) return Buffer.from(nokkel, "hex");
    if (forsok >= 40) throw new Error(`${fil} har feil form (skal være 64 hex-tegn)`);
    vent(50);
  }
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
  const advarsler = [];

  const husk = (id, nummer) => {
    const har = tilNummer.get(id);
    if (har === undefined) tilNummer.set(id, nummer);
    else if (har !== nummer) tilNummer.set(id, null);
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

const FELT = "fornavn|mellomnavn|etternavn|forkortetNavn|navn|adressenavn";
const FOR = String.raw`(?<![A-Za-z0-9_\x80-\xff])`;
// Feltnavnene uavhengig av store og små bokstaver (FORNAVN i SQL).
// "fornavn": "Ola", fornavn = "Ola", 'fornavn': 'Ola', \"fornavn\":\"Ola\" (JSON inne i JSON)
const SITERT = new RegExp(String.raw`${FOR}(\\?["']?)(${FELT})\1(\s*[:=]\s*)(\\?["'])((?:(?!\4)(?:[^\\\n]|\\.))+)\4`, "gi");
// .fornavn("Ola")
const KALL = new RegExp(String.raw`${FOR}(${FELT})(\(\s*)(["'])((?:(?!\3)(?:[^\\\n]|\\.))+)\3(?=\s*\))`, "gi");
// <fornavn>Ola</fornavn>, også med navnerom
const XML = new RegExp(String.raw`(<(?:[\w.-]+:)?(${FELT})(?:\s[^>]*)?>)([^<\n]+)(</(?:[\w.-]+:)?\2>)`, "gi");
// YAML: fornavn: Ola  (ikke Kotlin-parametre som `fornavn: String,`)
const YAML = new RegExp(String.raw`^([ \t]*(?:-[ \t]+)?(?:${FELT}):[ \t]+)([^\s"'#|>{\[&*!][^\n#]*?)([ \t]*\r?)$`, "gmi");
const IKKE_NAVN = /^(null|~|true|false)$|[,(){}=<]/;
// toString fra Kotlin: Person(fornavn=Ola, etternavn=Nordmann). Ikke kode som fornavn=it.fornavn.
const LIK = new RegExp(String.raw`${FOR}(${FELT})=(?![=\s"'\\])([^,)\]}\n]+?)(?=\s*[,)\]}]|[ \t]*\r?$)`, "gmi");
const IKKE_NAVN_LIK = /^(null|[a-z_$][\w.$]*)$|[(=<"']/;

function maskerNavnefelt(tekst) {
  return tekst
    .replace(SITERT, (_, q, felt, mellom, s) => `${q}${felt}${q}${mellom}${s}${NAVN}${s}`)
    .replace(KALL, (_, felt, mellom, s) => `${felt}${mellom}${s}${NAVN}${s}`)
    .replace(XML, (_, start, _felt, _verdi, slutt) => `${start}${NAVN}${slutt}`)
    .replace(YAML, (hele, start, verdi, slutt) => (IKKE_NAVN.test(verdi) ? hele : `${start}${NAVN}${slutt}`))
    .replace(LIK, (hele, felt, verdi) => (IKKE_NAVN_LIK.test(verdi) ? hele : `${felt}=${NAVN}`));
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Et navn i navn.txt står alene når nabotegnet ikke er en bokstav. I UTF-8 er
// latinske bokstaver (U+00C0–U+024F) to byte med førstebyte C3–C9, og
// kombinerende tegn (U+0300–U+036F) CC 80–CD AF. «, », ’ og hardt mellomrom er ikke bokstaver.
const NAVN_FOR = String.raw`(?<![A-Za-z0-9_]|[\xc3-\xc9][\x80-\xbf]|\xcc[\x80-\xbf]|\xcd[\x80-\xaf])`;
const NAVN_ETTER = String.raw`(?![A-Za-z0-9_\xc3-\xc9\xcc]|\xcd[\x80-\xaf])`;
const MELLOMROM = String.raw`(?:[ \t]|\xc2\xa0){1,3}`;

/** Mønster for ett navn: hvert tegn i store eller små bokstaver, mellomrom som mellomrom eller hardt mellomrom. */
function navnemonster(navn) {
  let ut = "";
  for (const del of navn.split(/(\s+)/u)) {
    if (!del) continue;
    if (/^\s+$/u.test(del)) {
      ut += MELLOMROM;
      continue;
    }
    for (const tegn of del) {
      const former = [...new Set([tegn, tegn.toLowerCase(), tegn.toUpperCase()])].map((x) => escape(b(x)));
      ut += former.length > 1 ? `(?:${former.join("|")})` : former[0];
    }
  }
  return ut;
}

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
  let lengste = 0;
  for (const rå of innhold.split(/\r?\n/)) {
    const navn = rå.trim();
    if (navn.length < 2 || navn.startsWith("#")) continue;
    for (const form of new Set([navn.normalize("NFC"), navn.normalize("NFD")])) {
      monstre.set(navnemonster(form), Buffer.byteLength(form));
      lengste = Math.max(lengste, 3 * Buffer.byteLength(form));
    }
  }
  if (monstre.size === 0) return null;
  const sortert = [...monstre].sort((x, y) => y[1] - x[1]).map(([m]) => m);
  const regex = new RegExp(`${NAVN_FOR}(?:${sortert.join("|")})${NAVN_ETTER}`, "g");
  regex.lengste = lengste;
  return regex;
}

// ---------- maskering ----------

/** Masker en tekst i byte-form. Navnefeltene tas bare med `navnefelt` og når teksten har et nummer. */
export function maskerTekst(tekst, hvelv, { navnefelt = true, navneliste = null } = {}) {
  const funn = finnNumre(tekst);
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
  if (navneliste) ut = ut.replace(navneliste, NAVN);
  return ut;
}

/** Linje for linje: hver ferdige linje skrives med en gang. */
function linjeMaskerer(skriv, hvelv, navneliste) {
  let rest = "";
  const masker = (tekst) => skriv(maskerTekst(tekst, hvelv, { navnefelt: false, navneliste }));
  return {
    legg(tekst) {
      rest += tekst;
      const slutt = rest.lastIndexOf("\n");
      if (slutt >= 0) {
        masker(rest.slice(0, slutt + 1));
        rest = rest.slice(slutt + 1);
      }
      if (rest.length > MAKS_LINJE) {
        const kutt = trygtKutt(rest, navneliste);
        if (kutt > 0) {
          masker(rest.slice(0, kutt));
          rest = rest.slice(kutt);
        } else if (rest.length > MAKS_LINJE_UTEN_KUTT) {
          throw new Error(`en linje over ${MAKS_LINJE_UTEN_KUTT / 1024 / 1024} MB uten et sted den kan deles`);
        }
      }
    },
    ferdig() {
      if (rest) masker(rest);
      rest = "";
    },
  };
}

/**
 * Masker `inn` til `ut`. Uten `linje` leses alt (opptil `maks` byte) før noe
 * skrives, så navnefeltene kan maskeres. Over grensen går resten linje for
 * linje uten navnefeltene, med en advarsel.
 */
export async function maskerStrom(inn, ut, { hjem = hjemmappe(), linje = false, maks = MAKS_BYTE, advar = () => {} } = {}) {
  const hvelv = latHvelv(hjem);
  const navneliste = lesNavneliste(hjem);
  const skriv = (tekst) => {
    if (tekst) ut.write(Buffer.from(tekst, "latin1"));
  };
  let linjer = linje ? linjeMaskerer(skriv, hvelv, navneliste) : null;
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
      linjer = linjeMaskerer(skriv, hvelv, navneliste);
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
