// Gyldige numre lages mens testen kjører. Feilmeldingene skjuler sifrene, så en
// rød test skriver aldri et nummer ut.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { BIN, DNR, FNR, HNR, lagNummer } from "./hjelpere.mjs";
import { finnIRad } from "../src/kjerne.mjs";
import { finnNumre, hentNokkel, kjorMasker, maskerStrom, maskerTekst } from "../src/masker.mjs";

const TNR = lagNummer("158385");
const FNR2 = lagNummer("010190");
const skjul = (s) => String(s).replace(/[0-9]/g, "d");
const TOKEN = /‹fnr:k[0-9a-f]{6}›/;

function lik(faktisk, forventet) {
  if (faktisk !== forventet) assert.fail(`ulik (sifre skjult)\nfaktisk:   ${skjul(faktisk)}\nforventet: ${skjul(forventet)}`);
}
function har(tekst, del, hva = "teksten") {
  if (!tekst.includes(del)) assert.fail(`${hva} mangler forventet del (sifre skjult): ${skjul(tekst).slice(0, 400)}`);
}
function harIkke(tekst, del, hva = "teksten") {
  if (tekst.includes(del)) assert.fail(`${hva} inneholder et nummer eller navn som skulle vært maskert: ${skjul(tekst).slice(0, 400)}`);
}

const MB = 1024 * 1024;
const nyHjem = () => mkdtempSync(join(tmpdir(), "fnr-guard-hjem-"));

function masker(input, { hjem = nyHjem(), args = [] } = {}) {
  const r = spawnSync(process.execPath, [BIN, "masker", ...args], { input, encoding: "utf8", maxBuffer: 64 * MB, env: { ...process.env, FNR_GUARD_HJEM: hjem } });
  return { ...r, hjem };
}

test("fødsels- og D-numre blir token, H- og T-numre vises", () => {
  const r = masker(`a ${FNR} b ${DNR} c ${HNR} d ${TNR}\n`);
  assert.equal(r.status, 0, skjul(r.stderr));
  harIkke(r.stdout, FNR);
  harIkke(r.stdout, DNR);
  har(r.stdout, HNR);
  har(r.stdout, TNR);
  assert.equal(r.stdout.match(/‹fnr:k[0-9a-f]{6}›/g)?.length, 2);
});

test("samme nummer gir samme token i neste kjøring, ulike numre ulike token", () => {
  const hjem = nyHjem();
  const a = masker(`${FNR} ${FNR2}`, { hjem }).stdout;
  const b = masker(`x ${FNR}`, { hjem }).stdout;
  const [t1, t2] = a.split(" ");
  assert.match(t1, TOKEN);
  assert.notEqual(t1, t2);
  lik(b, `x ${t1}`);
});

test("en annen nøkkel gir et annet token", () => {
  assert.notEqual(masker(FNR).stdout, masker(FNR).stdout);
});

test("opptil 6 skilletegn mellom siffergruppene, også i skrivemåter som ddddd-ddd....ddd", () => {
  const f = FNR;
  const former = [
    `${f.slice(0, 6)} ${f.slice(6)}`,
    `${f.slice(0, 6)}-${f.slice(6)}`,
    `${f.slice(0, 2)}.${f.slice(2, 4)}.${f.slice(4, 6)} ${f.slice(6)}`,
    `${f.slice(0, 5)}-${f.slice(5, 8)}....${f.slice(8)}`,
    `${f.slice(0, 6)}\t\t${f.slice(6)}`,
    `${f.slice(0, 6)}______${f.slice(6)}`,
    `id${f}x`,
  ];
  for (const form of former) {
    const ut = masker(`<${form}>`).stdout;
    harIkke(ut, f.slice(6), "maskert form");
    assert.match(ut, /^<?.*‹fnr:k[0-9a-f]{6}›/, skjul(ut));
  }
});

test("7 skilletegn, linjeskift, 12 siffer og feil kontrollsiffer er ikke treff", () => {
  const f = FNR;
  const feilSjekk = f.slice(0, 10) + ((Number(f[10]) + 1) % 10);
  for (const tekst of [`${f.slice(0, 6)}-------${f.slice(6)}`, `${f.slice(0, 6)}\n${f.slice(6)}`, `1${f}`, `${f}0`, feilSjekk]) {
    lik(masker(tekst).stdout, tekst);
  }
});

test("hvert treff kjernen blokkerer, maskeres også", () => {
  const rad = `${FNR} og ${DNR.slice(0, 6)}.${DNR.slice(6)} og ${FNR2.slice(0, 6)}-${FNR2.slice(6)}`;
  const kjerne = finnIRad(rad).map((x) => x.nummer).sort();
  const her = finnNumre(rad).map((x) => x.nummer).sort();
  assert.ok(kjerne.length === 3 && JSON.stringify(kjerne) === JSON.stringify(her), "ulike treff");
});

test("maskert tekst maskeres likt en gang til", () => {
  const hjem = nyHjem();
  const en = masker(`{"fnr": "${FNR}", "fornavn": "Ola"}`, { hjem }).stdout;
  lik(masker(en, { hjem }).stdout, en);
});

test("navnefeltene blir ‹navn› når teksten har et nummer", () => {
  const tekst = [
    `{"ident": "${FNR}", "fornavn": "Ola", "mellomnavn": null, "etternavn": "Nord\\"mann",`,
    ` "forkortetNavn": "Nordmann Ola", 'navn': 'Kari', "adressenavn": "Storgata", "brukernavn": "z123"}`,
    `Person(fornavn = "Jens", etternavn = "")`,
    `builder.fornavn("Lise").etternavn( "Hansen" )`,
    `<ns2:etternavn>Berg</ns2:etternavn><navn type="x">Pål</navn>`,
    `  fornavn: Anne Marie`,
    `  etternavn: String,`,
  ].join("\n");
  const ut = masker(tekst).stdout;
  for (const navn of ["Ola", "Nord", "Nordmann Ola", "Kari", "Storgata", "Jens", "Lise", "Hansen", "Berg", "Pål", "Anne Marie"]) harIkke(ut, navn, `navnet ${navn}`);
  har(ut, `"mellomnavn": null`);
  har(ut, `"brukernavn": "z123"`);
  har(ut, `etternavn = ""`);
  har(ut, `etternavn: String,`);
  har(ut, `"fornavn": "‹navn›"`);
  har(ut, `<ns2:etternavn>‹navn›</ns2:etternavn>`);
});

test("navnefeltene står urørt når teksten ikke har et nummer", () => {
  const tekst = `{"fornavn": "Ola", "etternavn": "Nordmann", "id": "${HNR}"}`;
  lik(masker(tekst).stdout, tekst);
});

test("navn.txt maskeres alltid, uten nummer, uansett store og små bokstaver, bare hele ord", () => {
  const hjem = nyHjem();
  writeFileSync(join(hjem, "navn.txt"), "# kommentar\nØrjan Ås\nTRIVIELL\nx\n");
  const ut = masker("hei ørjan ås og ØRJAN ÅS og Ørjan Ås, triviell og Trivielle og xylofon\n", { hjem }).stdout;
  lik(ut, "hei ‹navn› og ‹navn› og ‹navn›, ‹navn› og Trivielle og xylofon\n");
});

test("--linje masker numre og navn.txt linje for linje, uten navnefeltene", () => {
  const hjem = nyHjem();
  writeFileSync(join(hjem, "navn.txt"), "Kari\n");
  const ut = masker(`{"fnr": "${FNR}", "fornavn": "Ola"}\nKari\n`, { hjem, args: ["--linje"] }).stdout;
  harIkke(ut, FNR);
  har(ut, `"fornavn": "Ola"`);
  harIkke(ut, "Kari");
});

test("et token alene slår ikke på navnefeltene: tekst om token står urørt", () => {
  const tekst = `Tokenet ‹fnr:N27› står for et nummer, for eksempel {"fornavn": "Ola"}\n`;
  lik(masker(tekst).stdout, tekst);
});

test("--navnefelt maskerer navnefeltene uten nummer", () => {
  const hjem = nyHjem();
  const rå = `{"fnr": "${FNR}", "fornavn": "Ola"}\n`;
  const linje = masker(rå, { hjem, args: ["--linje"] }).stdout;
  har(linje, `"fornavn": "Ola"`);
  const r = masker(linje, { hjem, args: ["--navnefelt"] });
  assert.equal(r.status, 0, "exit");
  lik(r.stdout, masker(rå, { hjem }).stdout);
  lik(masker(`{"etternavn": "Berg"}`, { hjem, args: ["--navnefelt"] }).stdout, `{"etternavn": "‹navn›"}`);
});

test("--linje og --navnefelt sammen, eller et ekstra argument, gir exit 2 uten utdata", () => {
  for (const args of [["--linje", "--navnefelt"], ["--navnefelt", "--linje"], ["--linje", "x"], ["--navnefelt", "--navnefelt"]]) {
    const r = masker(`{"fornavn": "Ola"} ${FNR}\n`, { args });
    assert.equal(r.status, 2, args.join(" "));
    lik(r.stdout, "");
    harIkke(r.stderr, FNR, "stderr");
  }
});

test("binære data og UTF-8 går byte for byte uendret gjennom", () => {
  const alle = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const input = Buffer.concat([alle, Buffer.from(" æøå ‹x› \r\n"), alle]);
  const r = spawnSync(process.execPath, [BIN, "masker"], { input, env: { ...process.env, FNR_GUARD_HJEM: nyHjem() } });
  assert.equal(r.status, 0);
  assert.ok(Buffer.compare(r.stdout, input) === 0, "utdata er ulik inndata");
});

test("en tekst uten treff rører ikke hvelvet", () => {
  const hjem = join(nyHjem(), "ikke-laget");
  const r = masker("ingen numre her\n", { hjem });
  assert.equal(r.status, 0);
  assert.throws(() => statSync(hjem));
});

test("nøkkel og hvelv har mode 600, mappa 700", () => {
  const { hjem } = masker(FNR);
  assert.equal(statSync(hjem).mode & 0o777, 0o700);
  for (const f of ["nokkel", "hvelv.tsv"]) assert.equal(statSync(join(hjem, f)).mode & 0o777, 0o600, f);
});

test("feil stenger: ingen utdata, og feilmeldingen har ikke nummeret", () => {
  const fil = join(nyHjem(), "fil");
  writeFileSync(fil, "");
  const r = masker(`${FNR}\n`, { hjem: fil });
  assert.equal(r.status, 2);
  lik(r.stdout, "");
  harIkke(r.stderr, FNR, "stderr");
});

test("kollisjon på 6 hex-tegn gir det nye nummeret et lengre token", () => {
  const hjem = nyHjem();
  const nokkel = "ab".repeat(32);
  writeFileSync(join(hjem, "nokkel"), nokkel + "\n", { mode: 0o600 });
  const prefiks = createHmac("sha256", Buffer.from(nokkel, "hex")).update(FNR).digest("hex").slice(0, 8);
  writeFileSync(join(hjem, "hvelv.tsv"), `tok\tk${prefiks.slice(0, 6)}\t${FNR2}\n`, { mode: 0o600 });
  lik(masker(FNR, { hjem }).stdout, `‹fnr:k${prefiks}›`);
  // FNR2 står med et token fra en tidligere nøkkel og beholder det.
  lik(masker(FNR2, { hjem }).stdout, `‹fnr:k${prefiks.slice(0, 6)}›`);
});

test("importer gir N-ID-token og skriver bare antall", () => {
  const hjem = nyHjem();
  const hash = createHash("sha256").update(FNR).digest("hex").slice(0, 10);
  const fra = join(hjem, "navn.json");
  writeFileSync(fra, JSON.stringify({ [hash]: "N27", ugyldig: "N3", abcdef0123: "ikke-N" }));
  const r = spawnSync(process.execPath, [BIN, "masker", "importer", "--fra", fra], { encoding: "utf8", env: { ...process.env, FNR_GUARD_HJEM: hjem } });
  assert.equal(r.status, 0, skjul(r.stderr));
  lik(r.stdout, "importerte 1 nye N-ID-er, 0 fantes fra før, 0 i konflikt, 2 hoppet over\n");
  lik(masker(`${FNR} ${FNR2}`, { hjem }).stdout.split(" ")[0], "‹fnr:N27›");
});

test("importer av ugyldig JSON siterer ikke innholdet", () => {
  const hjem = nyHjem();
  const fra = join(hjem, "x.json");
  writeFileSync(fra, `{"a": ${FNR.slice(0, 5)}-${FNR.slice(5, 8)}....${FNR.slice(8)} oops`);
  const r = spawnSync(process.execPath, [BIN, "masker", "importer", "--fra", fra], { encoding: "utf8", env: { ...process.env, FNR_GUARD_HJEM: hjem } });
  assert.equal(r.status, 2);
  harIkke(r.stderr.replace(/[^0-9]/g, ""), FNR, "stderr");
});

test("importer og oppslag viser hjelp for --help og avviser andre argumenter uten å røre hvelvet", () => {
  const hjem = join(nyHjem(), "hjem");
  // En gyldig standardfil: faller importer tilbake til den, lages hvelvet.
  const tmp = nyHjem();
  mkdirSync(join(tmp, "opencode"));
  writeFileSync(join(tmp, "opencode", "fnr-navn.json"), "{}");
  const kjor = (args, input = "") =>
    spawnSync(process.execPath, [BIN, "masker", ...args], { input, cwd: tmp, encoding: "utf8", env: { ...process.env, FNR_GUARD_HJEM: hjem, TMPDIR: tmp } });
  for (const args of [["--help"], ["-h"], ["help"], ["importer", "--help"], ["importer", "-h"], ["importer", "help"], ["oppslag", "--help"], ["oppslag", "-h"], ["oppslag", "help"]]) {
    const r = kjor(args);
    assert.equal(r.status, 0, args.join(" "));
    har(r.stdout, "fnr-guard masker importer [--fra <fil>]");
    assert.throws(() => statSync(hjem), args.join(" "));
  }
  const fra = join(nyHjem(), "navn.json");
  writeFileSync(fra, "{}");
  const til = join(nyHjem(), "ut");
  for (const args of [
    ["importer", "--fra"],
    ["importer", "--fra", fra, "x"],
    ["importer", "x"],
    ["importer", "--fra", fra, "--help"],
    ["oppslag", "--help", "--til", til],
    ["importer", "-h", "--fra", fra],
    ["importer", "--fra", "--help"],
    ["importer", "--til", fra],
    ["oppslag", "--fra", til],
    ["oppslag", "--til", til, "x"],
    ["oppslag", "x", "--til", til],
    ["oppslag", "--til", "-"],
    // Bare --help, -h og help er hjelp.
    ["importer", "hjelp"],
    ["oppslag", "hello"],
    ["importer", "h"],
    ["oppslag", "--h"],
    ["importer", "-help"],
  ]) {
    const r = kjor(args, `${FNR}\n`);
    assert.equal(r.status, 2, args.join(" "));
    lik(r.stdout, "");
    harIkke(r.stderr, FNR, "stderr");
    assert.throws(() => statSync(til), args.join(" "));
    assert.throws(() => statSync(join(tmp, "-")), args.join(" "));
    assert.throws(() => statSync(hjem), args.join(" "));
  }
  // Uten argumenter leser importer standardfila.
  const r = kjor(["importer"]);
  assert.equal(r.status, 0, skjul(r.stderr));
  statSync(hjem);
});

test("en feilmelding som siterer argumentet, viser ikke et nummer i eller rundt en escape-kode", () => {
  const ESC = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)|\x1b[()*+][0-9A-Za-z]|\x1b[78=>@-Z\\^_]/g;
  // Sifrene i stderr, både med og uten escape-kodene: et nummer delt av en kode
  // vises bare uten koden, et nummer inne i en kode bare med den.
  const sifre = (s) => [s.replace(/[^0-9]/g, ""), s.replace(ESC, "").replace(/[^0-9]/g, "")].join(" ");
  const former = (n) => {
    const [a, b] = [n.slice(0, 6), n.slice(6)];
    return [
      ...["\x1b[0m", "\x1b[m", "\x1b[31m", "\x1b[K", "\x1b[?25h", "\x1b7", "\x1b(0", "\x1b]8;;https://x\x07"].map((k) => a + k + b),
      `\x1b]8;;https://x/${a}/${b}\x07lenke\x1b]8;;\x07`,
      `\x1b]8;;https://x/${a}:${b}\x1b\\lenke\x1b]8;;\x1b\\`,
      `\x1b[${a};${b}m`,
    ];
  };
  const kjor = (args) => spawnSync(process.execPath, [BIN, "masker", ...args], { input: "", encoding: "utf8", env: { ...process.env, FNR_GUARD_HJEM: nyHjem() } });
  for (const form of former(FNR)) {
    for (const args of [[form], ["--linje", form], ["importer", form]]) {
      const r = kjor(args);
      assert.equal(r.status, 2, args.length);
      harIkke(sifre(r.stderr), FNR, `stderr ${args.length} ${JSON.stringify(form.replace(/[0-9]/g, "d"))}`);
    }
  }
  // To numre i samme melding.
  const [f1, f2] = [former(FNR), former(FNR2)];
  for (let i = 0; i < f1.length; i++) {
    const r = kjor(["--linje", f1[i], f2[i]]);
    assert.equal(r.status, 2);
    for (const n of [FNR, FNR2]) harIkke(sifre(r.stderr), n, `to numre ${i}`);
  }
});

function oppslag(input, args, hjem) {
  return spawnSync(process.execPath, [BIN, "masker", "oppslag", ...args], { input, encoding: "utf8", env: { ...process.env, FNR_GUARD_HJEM: hjem } });
}

test("oppslag bytter token tilbake og skriver bare til fila, med mode 600", () => {
  const hjem = nyHjem();
  const maskert = masker(`${FNR}==>${FNR2}\n`, { hjem }).stdout;
  const til = join(hjem, "uttrykk.txt");
  writeFileSync(til, "gammelt", { mode: 0o644 });
  const r = oppslag(maskert, ["--til", til], hjem);
  assert.equal(r.status, 0, skjul(r.stderr));
  lik(r.stdout, "");
  harIkke(r.stderr, FNR, "stderr");
  lik(readFileSync(til, "utf8"), `${FNR}==>${FNR2}\n`);
  assert.equal(statSync(til).mode & 0o777, 0o600);
});

test("oppslag med ukjent token gir exit 1 og lar tokenet stå", () => {
  const hjem = nyHjem();
  const til = join(hjem, "ut.txt");
  const r = oppslag("‹fnr:kabcdef› ‹fnr:N99›", ["--til", til], hjem);
  assert.equal(r.status, 1);
  lik(readFileSync(til, "utf8"), "‹fnr:kabcdef› ‹fnr:N99›");
});

test("oppslag nekter å skrive til stdout", () => {
  const hjem = nyHjem();
  const maskert = masker(FNR, { hjem }).stdout;
  for (const args of [[], ["--til"], ["--til", "-"], ["--til", "/dev/stdout"], ["--til", "/dev/fd/1"], ["--til", "/dev/../dev/stderr"]]) {
    const r = oppslag(maskert, args, hjem);
    assert.equal(r.status, 2, args.join(" "));
    lik(r.stdout, "");
    harIkke(r.stderr, FNR, "stderr");
  }
});

test("over grensen maskeres resten linje for linje, med en advarsel", async () => {
  const hjem = nyHjem();
  const deler = [`"fornavn": "Ola" ${FNR}\n`, "x".repeat(50) + "\n", `${FNR.slice(0, 6)} `, `${FNR.slice(6)}\n`];
  const ut = [];
  const advarsler = [];
  const mottak = new Writable({ write: (c, _e, cb) => (ut.push(c), cb()) });
  await maskerStrom(Readable.from(deler.map((d) => Buffer.from(d))), mottak, { hjem, maks: 40, advar: (a) => advarsler.push(a) });
  const tekst = Buffer.concat(ut).toString("utf8");
  harIkke(tekst, FNR.slice(6));
  har(tekst, `"fornavn": "Ola"`);
  assert.equal(advarsler.length, 1);
});


async function strom(deler, { hjem = nyHjem(), linje = true } = {}) {
  const ut = [];
  const mottak = new Writable({ write: (c, _e, cb) => (ut.push(c), cb()) });
  await maskerStrom(Readable.from(deler.map((d) => Buffer.from(d))), mottak, { hjem, linje, advar: () => {} });
  return Buffer.concat(ut).toString("utf8");
}

test("--linje: et nummer delt over to biter i en lang linje uten bokstaver maskeres", async () => {
  const ut = await strom([",".repeat(MB + 100) + FNR.slice(0, 6), "-" + FNR.slice(6) + "\n"]);
  harIkke(ut.replace(/[^0-9]/g, ""), FNR, "sifrene i utdata");
  assert.match(ut, TOKEN);
});

test("--linje: et navn fra navn.txt delt over to biter i en lang linje maskeres", async () => {
  const hjem = nyHjem();
  writeFileSync(join(hjem, "navn.txt"), "Kariq Nordmannq\n");
  const ut = await strom(["a ".repeat(MB / 2 + 100) + "Kariq ", "Nordmannq b\n"], { hjem });
  harIkke(ut, "Nordmannq");
  har(ut, "‹navn› b");
});

test("fargekoder (ANSI) mellom siffergruppene hindrer ikke maskering", () => {
  const f = FNR;
  const farget = `\x1b[01;31m\x1b[K${f.slice(0, 4)}\x1b[m\x1b[K${f.slice(4)}\n`;
  const ut = masker(farget).stdout;
  harIkke(ut.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/[^0-9]/g, ""), f, "sifrene i utdata");
});

test("navn.txt maskeres også ved siden av «», ’, „“ og hardt mellomrom", () => {
  const hjem = nyHjem();
  writeFileSync(join(hjem, "navn.txt"), "Kari\n");
  const ut = masker("«Kari» Kari’s Kari x „Kari“ Karianne Kåri\n", { hjem }).stdout;
  lik(ut, "«‹navn›» ‹navn›’s ‹navn› x „‹navn›“ Karianne Kåri\n");
});

test("navn.txt er uavhengig av store og små bokstaver også for æøå, og av NFC/NFD", () => {
  const hjem = nyHjem();
  writeFileSync(join(hjem, "navn.txt"), "Ørjan Ås\n");
  const ut = masker(`ØRJAN ås / ørjan Ås / ${"Ørjan Ås".normalize("NFD")} / Ørjan Ås / Ørjan Åsen\n`, { hjem }).stdout;
  lik(ut, "‹navn› / ‹navn› / ‹navn› / ‹navn› / Ørjan Åsen\n");
});

test("navnefelt i JSON inne i JSON og med store bokstaver maskeres", () => {
  const tekst = [
    `{"payload":"{\\"ident\\":\\"${FNR}\\",\\"fornavn\\":\\"Ola\\"}"}`,
    `UPDATE PERSON SET FORNAVN = 'Lise' WHERE X = 1;`,
    `kopi(fornavn=fornavn, etternavn=it.etternavn, mellomnavn=null)`,
  ].join("\n");
  const ut = masker(tekst).stdout;
  for (const navn of ["Ola", "Lise"]) harIkke(ut, navn, `navnet ${navn}`);
  har(ut, `kopi(fornavn=fornavn, etternavn=it.etternavn, mellomnavn=null)`);
});

test("en nøkkel som en annen prosess ennå ikke har skrevet, ventes på", async () => {
  const hjem = nyHjem();
  writeFileSync(join(hjem, "nokkel"), "", { mode: 0o600 });
  const barn = spawn(process.execPath, [BIN, "masker"], { env: { ...process.env, FNR_GUARD_HJEM: hjem } });
  let ut = "";
  barn.stdout.on("data", (d) => (ut += d));
  barn.stdin.end(FNR);
  setTimeout(() => writeFileSync(join(hjem, "nokkel"), "cd".repeat(32) + "\n"), 500);
  const kode = await new Promise((r) => barn.on("close", r));
  assert.equal(kode, 0);
  assert.match(ut, TOKEN);
});

test("to numre som deler et token fra to samtidige prosesser, får hvert sitt token", () => {
  const hjem = nyHjem();
  const nokkel = "ab".repeat(32);
  writeFileSync(join(hjem, "nokkel"), nokkel + "\n", { mode: 0o600 });
  const kort = createHmac("sha256", Buffer.from(nokkel, "hex")).update(FNR).digest("hex").slice(0, 6);
  writeFileSync(join(hjem, "hvelv.tsv"), `tok\tk${kort}\t${FNR}\ntok\tk${kort}\t${FNR2}\n`, { mode: 0o600 });
  const [a, b] = masker(`${FNR} ${FNR2}`, { hjem }).stdout.split(" ");
  assert.notEqual(a, b);
  const til = join(hjem, "ut.txt");
  assert.equal(oppslag(`${a} ${b}`, ["--til", til], hjem).status, 0);
  lik(readFileSync(til, "utf8"), `${FNR} ${FNR2}`);
});

test("--linje: en lang linje med minifisert JSON maskeres helt, i lineær tid", { timeout: 20_000 }, async () => {
  const linje = '{"a":1,"b":22},'.repeat(Math.ceil((17 * MB) / 15)) + "\n";
  const deler = [];
  for (let i = 0; i < linje.length; i += 64 * 1024) deler.push(linje.slice(i, i + 64 * 1024));
  const start = Date.now();
  const ut = await strom(deler);
  assert.ok(Date.now() - start < 10_000, `brukte ${Date.now() - start} ms`);
  assert.ok(ut === linje, "utdata er ulik inndata");
});

test("--linje: et nummer delt av et skilletegn og 21 fargekoder over en bit-grense maskeres", async () => {
  const f = FNR;
  const ut = await strom(["x".repeat(MB + 10) + " " + f.slice(0, 4) + "-" + "\x1b[m".repeat(21), f.slice(4) + "\n"]);
  harIkke(ut.replace(/[^0-9]/g, ""), f, "sifrene i utdata");
});

test("--linje: en linje over grensen gir feil, ikke rå utdata", async () => {
  const ut = [];
  const mottak = new Writable({ write: (c, _e, cb) => (ut.push(c), cb()) });
  const deler = ["a".repeat(300) + FNR + "a".repeat(300), "b".repeat(600), "c\n"].map((d) => Buffer.from(d));
  await assert.rejects(maskerStrom(Readable.from(deler), mottak, { hjem: nyHjem(), linje: true, maksLinje: 1000, advar: () => {} }));
  harIkke(Buffer.concat(ut).toString("latin1"), FNR, "utdata");
});

const utenEscape = (s) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]/g, "");

test("escape-koder med sifre, tput, kolon-farger og OSC-lenker mellom siffergruppene hindrer ikke maskering", () => {
  const f = FNR;
  const former = [
    `${f.slice(0, 2)}\x1b[01;31m\x1b[K${f.slice(2, 6)}\x1b[m\x1b[K${f.slice(6)}`,
    `${f.slice(0, 6)}\x1b[01;31m\x1b[K${f.slice(6)}\x1b[m\x1b[K`,
    `${f.slice(0, 6)}\x1b[0m${f.slice(6)}`,
    `${f.slice(0, 6)}\x1b(B\x1b[m${f.slice(6)}`,
    `${f.slice(0, 6)}\x1b[38:5:196m${f.slice(6)}`,
    `\x1b]8;;https://x.y/1\x07${f.slice(0, 6)}\x1b]8;;\x07 ${f.slice(6)}`,
  ];
  for (const form of former) {
    const ut = masker(`a ${form} b\n`).stdout;
    harIkke(utenEscape(ut).replace(/[^0-9]/g, ""), f, "sifrene i utdata");
    assert.match(ut, TOKEN);
  }
});

test("samme nummer får samme token etter at nøkkelen er laget på nytt", () => {
  const hjem = nyHjem();
  const før = masker(FNR, { hjem }).stdout;
  rmSync(join(hjem, "nokkel"));
  lik(masker(FNR, { hjem }).stdout, før);
});

test("navnefeltene bruker lineær tid på lange rekker med mellomrom", () => {
  const tekst = `${FNR}\nPerson(fornavn=A${" ".repeat(100_000)}x)\n  fornavn: A${" ".repeat(100_000)}x\n`;
  const start = Date.now();
  const r = masker(tekst);
  assert.equal(r.status, 0);
  assert.ok(Date.now() - start < 2000, `brukte ${Date.now() - start} ms`);
});

test("kode ved siden av et nummer blir ikke maskert som navn", () => {
  const kode = [
    `val ident = "${FNR}"`,
    `Person(navn=Konstanter.NAVN, x=1)`,
    `kopi(navn=it?.navn, fornavn=person!!.fornavn)`,
    `log.info { "navn=\${person.navn}" }`,
    `const val NAVN = "melosys-api"`,
    `val navn: String = hent()`,
  ].join("\n");
  const ut = masker(kode).stdout;
  lik(ut.replace(/‹fnr:k[0-9a-f]{6}›/, "T"), kode.replace(FNR, "T"));
});

// Fanger kvadratisk tid (minutter), ikke vanlig støy: lokalt ~0,7 s, på GitHub-runnere 0,8–5,2 s for samme kode.
test("navn.txt med 1000 navn masker 1 MB på under 10 sekunder", () => {
  const hjem = nyHjem();
  const bokstaver = "abcdefghijklmnopqrstuvwxyzæøå";
  const ord = (i, n) => {
    let s = "";
    for (let k = 0; k < n; k++) s += bokstaver[(i * 7 + k * 13 + Math.floor(i / 29) * k) % bokstaver.length];
    return s[0].toUpperCase() + s.slice(1);
  };
  const navn = Array.from({ length: 1000 }, (_, i) => (i % 2 ? `${ord(i, 6)} ${ord(i + 500, 8)}` : ord(i, 7)));
  writeFileSync(join(hjem, "navn.txt"), navn.join("\n") + "\n");
  const prosa = "Dette er en vanlig setning med æøå og «sitater», tall 12 34 og ord.\n".repeat(Math.ceil(MB / 70));
  const start = Date.now();
  const r = masker(prosa + navn[1] + "\n", { hjem });
  assert.equal(r.status, 0);
  assert.ok(Date.now() - start < 10000, `brukte ${Date.now() - start} ms`);
  harIkke(r.stdout, navn[1]);
});

test("en hjemmemappe som ikke kan skrives til, går når nøkkelen finnes", () => {
  const hjem = nyHjem();
  const før = masker(FNR, { hjem }).stdout;
  chmodSync(hjem, 0o500);
  try {
    const r = masker(FNR, { hjem });
    assert.equal(r.status, 0, skjul(r.stderr));
    lik(r.stdout, før);
  } finally {
    chmodSync(hjem, 0o700);
  }
});

test("et filsystem uten harde lenker får likevel en nøkkel, og samme nøkkel neste gang", () => {
  const hjem = nyHjem();
  const ingenLenker = () => {
    throw Object.assign(new Error("lenker støttes ikke"), { code: "ENOTSUP" });
  };
  const a = hentNokkel(hjem, { lenk: ingenLenker });
  const b = hentNokkel(hjem, { lenk: ingenLenker });
  assert.equal(a.length, 32);
  assert.ok(a.equals(b), "ulik nøkkel");
});

// Klassesjekk: escape-koder ved siden av sifre. Én test per tilstand.
const D7 = lagNummer("710385");

test("escape: to numre som bare en fargekode skiller (git diff --color-words), maskeres begge", () => {
  const ut = masker(`fnr: \x1b[31m${FNR}\x1b[m\x1b[32m${FNR2}\x1b[m\n`).stdout;
  harIkke(ut, FNR);
  harIkke(ut, FNR2);
  assert.equal(ut.match(/‹fnr:k[0-9a-f]{6}›/g)?.length, 2);
});

test("escape: et siffer før en fargekode slår seg ikke sammen med nummeret etter", () => {
  const ut = masker(`5\x1b[0m${FNR}\n`).stdout;
  harIkke(ut, FNR.slice(1));
  assert.match(ut, TOKEN);
});

test("escape: en ESC eller et tegnsett-valg rett før et nummer spiser ikke det første sifferet", () => {
  for (const tekst of [`x \x1b${D7}\n`, `x \x1b(${FNR}\n`, `x \x1b7${FNR}\n`]) {
    const ut = masker(tekst).stdout;
    harIkke(ut, D7.slice(1));
    harIkke(ut, FNR.slice(1));
    assert.match(ut, TOKEN);
  }
});

test("escape: en uavsluttet OSC skjuler ikke tekst på senere linjer", () => {
  const ut = masker(`\x1b]0;tittel ${FNR}\nneste linje\n\x07slutt\n`).stdout;
  harIkke(ut, FNR);
  har(ut, "neste linje\n");
});

test("escape: bytes utenfor et nummer er uendret, også escape-kodene", () => {
  const uten = Buffer.concat([Buffer.from("\x1b[31mrød\x1b[0m og \x1b(B\x1b[m \x1b]8;;u\x07lenke\x1b]8;;\x07\n"), Buffer.from([0x1b, 0x37, 0x1b, 0x5b, 0x00, 0xff])]);
  const r = spawnSync(process.execPath, [BIN, "masker"], { input: uten, env: { ...process.env, FNR_GUARD_HJEM: nyHjem() } });
  assert.ok(Buffer.compare(r.stdout, uten) === 0, "utdata uten nummer er ulik inndata");
  const med = masker(`\x1b[31mA: ${FNR}\x1b[0m\n`).stdout;
  lik(med.replace(/‹fnr:k[0-9a-f]{6}›/, "T"), "\x1b[31mA: T\x1b[0m\n");
});

// Verdier i siterte felt og YAML etter et navnefelt.
test("navneverdi: alle forbokstaver og æøå i siterte verdier og YAML maskeres", () => {
  const tekst = [`ident=${FNR}`, `UPDATE P SET FORNAVN = 'Łucja';`, `{"FORNAVN": "Żaneta"}`, `  mellomnavn: Lorà`, `  etternavn: Nordmann\u00a0`].join("\n");
  const ut = masker(tekst).stdout;
  for (const navn of ["Łucja", "Żaneta", "Lorà", "Nordmann"]) harIkke(ut, navn, `navnet ${navn}`);
});

test("navneverdi: typer og kode etter et navnefelt står urørt", () => {
  const kode = [
    `val ident = "${FNR}"`,
    `Person(navn=Navn<String>())`,
    `  navn: string;`,
    `  navn: Navn;`,
    `  navn: string | null;`,
    `  fornavn: Scalars['String']['output'];`,
    `    navn: String`,
    `    fornavn: String?`,
    `    etternavn: LocalDate`,
  ].join("\n");
  const ut = masker(kode).stdout;
  lik(ut.replace(/‹fnr:k[0-9a-f]{6}›/, "T"), kode.replace(FNR, "T"));
});

// Klassesjekk: store og små bokstaver i navn.txt for alle bokstaver med samme lengde i UTF-8.
test("navn.txt: Ł, Š, Ž, Ő, gresk og kyrillisk følger store og små bokstaver", () => {
  const hjem = nyHjem();
  writeFileSync(join(hjem, "navn.txt"), "Šimon\nŁUKASZ\nИван\nŐrs\n");
  const ut = masker("šimon ŠIMON łukasz Łukasz иван ИВАН őrs ŐRS Šimonsen Иванов\n", { hjem }).stdout;
  lik(ut, "‹navn› ‹navn› ‹navn› ‹navn› ‹navn› ‹navn› ‹navn› ‹navn› Šimonsen Иванов\n");
});

test("verdier uten anførselstegn står urørt, og token og anførselstegn etter dem beholdes", () => {
  const tekst = [
    `Person(fornavn=Ola, etternavn=Nordmann)`,
    `fornavn=Kari ${FNR}`,
    `assertThat(s).contains("fornavn=Lise")`,
  ].join("\n");
  const ut = masker(tekst).stdout;
  lik(ut.replace(/‹fnr:k[0-9a-f]{6}›/, "T"), tekst.replace(FNR, "T"));
});

test("med store bokstaver i feltnavnet står formatstrenger og kode urørt, navn med punktum maskeres", () => {
  const ut = masker(`${FNR}\nWHERE NAVN = '%s'\nWHERE NAVN = '?'\nETTERNAVN = ':etternavn'\nNAVN = "#{person.navn}"\nconst val NAVN = "melosys-api"\nETTERNAVN = 'St.Clair'\n`).stdout;
  har(ut, "WHERE NAVN = '%s'");
  har(ut, "WHERE NAVN = '?'");
  har(ut, "ETTERNAVN = ':etternavn'");
  har(ut, `NAVN = "#{person.navn}"`);
  har(ut, `const val NAVN = "melosys-api"`);
  harIkke(ut, "St.Clair");
});

// Copilot på navikt/fnr-guard#6.
test("--navnefelt: doble apostrofer i SQL og YAML er en del av navnet", () => {
  const r = masker(`FORNAVN = 'O''Brien'\nfornavn: 'D''Angelo'\n`, { args: ["--navnefelt"] });
  lik(r.stdout, `FORNAVN = '‹navn›'\nfornavn: '‹navn›'\n`);
});

test("JSON inne i JSON: et escapet anførselstegn i navnet avslutter ikke verdien", () => {
  const tekst = `{"payload":"{\\"ident\\":\\"${FNR}\\",\\"fornavn\\":\\"Ola \\\\\\"Kalle\\\\\\" Nordmann\\",\\"x\\":1}"}`;
  const ut = masker(tekst).stdout;
  lik(ut.replace(TOKEN, "T"), `{"payload":"{\\"ident\\":\\"T\\",\\"fornavn\\":\\"‹navn›\\",\\"x\\":1}"}`);
});

test("en verdi som slutter på en escapet skråstrek, avslutter verdien der", () => {
  const r = masker(`{"fornavn": "Ola\\\\", "etternavn": "Berg", "x": "y"}`, { args: ["--navnefelt"] });
  lik(r.stdout, `{"fornavn": "‹navn›", "etternavn": "‹navn›", "x": "y"}`);
});

test("--navnefelt: XML-verdier over flere linjer maskeres, tomme og nestede står urørt", () => {
  const tekst = `<fornavn>\nOla\n</fornavn>\n<ns:etternavn a="1">\n  Nordmann Berg\n</ns:etternavn>\n<navn>\n</navn>\n<navn>\n  <fornavn>Kari</fornavn>\n</navn>\n`;
  const r = masker(tekst, { args: ["--navnefelt"] });
  lik(r.stdout, `<fornavn>\n‹navn›\n</fornavn>\n<ns:etternavn a="1">\n  ‹navn›\n</ns:etternavn>\n<navn>\n</navn>\n<navn>\n  <fornavn>‹navn›</fornavn>\n</navn>\n`);
});

test("--navnefelt: YAML-verdier med anførselstegn over flere linjer maskeres", () => {
  const tekst = `fornavn: "Ola\n  Nordmann"\netternavn: 'O''Brien\n  Berg'\nperson:\n  - mellomnavn: "Ola \\\n    Berg"\n  - navn: "Kari\n\n    Nordmann"\nadresse: x\n`;
  const r = masker(tekst, { args: ["--navnefelt"] });
  lik(r.stdout, `fornavn: "‹navn›"\netternavn: '‹navn›'\nperson:\n  - mellomnavn: "‹navn›"\n  - navn: "‹navn›"\nadresse: x\n`);
});

test("--navnefelt: et navnefelt i en streng i kode, tredoble anførselstegn og plassholdere leses ikke videre på neste linje", () => {
  const tekst = `log("fornavn: " + x)\nfoo("bar")\n  fornavn = "a" + \n "b"\nfornavn: '''\nOla\n'''\nFORNAVN: "?\n x"\n`;
  lik(masker(tekst, { args: ["--navnefelt"] }).stdout, tekst.replace('"a"', '"‹navn›"'));
});

test("--navnefelt: en YAML-verdi som ikke er avsluttet på linja, tar ikke med seg neste felt", () => {
  const tekst = `navn: "Kari (linja er kuttet\netternavn: "Nordmann"\nnavn: 'C:\\data\\'\netternavn: 'Berg'\n`;
  const r = masker(tekst, { args: ["--navnefelt"] });
  lik(r.stdout, `navn: "Kari (linja er kuttet\netternavn: "‹navn›"\nnavn: 'C:\\data\\'\netternavn: '‹navn›'\n`);
});

test("--navnefelt: YAML over flere linjer med escapet anførselstegn, kommentar etter og \\ i apostrofer", () => {
  const tekst = `fornavn: "O\\"la\n  Nordmann" # kommentar\netternavn: 'C:\\\n  Berg'\n`;
  lik(masker(tekst, { args: ["--navnefelt"] }).stdout, `fornavn: "‹navn›" # kommentar\netternavn: '‹navn›'\n`);
});

test("--navnefelt: YAML over flere linjer stopper etter 20 linjer", () => {
  const innenfor = `fornavn: "Ola${"\n x".repeat(19)}"\n`;
  lik(masker(innenfor, { args: ["--navnefelt"] }).stdout, `fornavn: "‹navn›"\n`);
  const utenfor = `fornavn: "Ola${"\n x".repeat(20)}"\n`;
  lik(masker(utenfor, { args: ["--navnefelt"] }).stdout, utenfor);
});

test("--navnefelt: navn i XML-CDATA maskeres, også blandet med tekst; tom CDATA står urørt", () => {
  const tekst = `<fornavn><![CDATA[Ola Nordmann]]></fornavn>\n<mellomnavn>a <![CDATA[<b>]]> c</mellomnavn>\n<etternavn>O <![CDATA[Bri<en]]]></etternavn>\n<navn>\n  <![CDATA[Kari]]>\n</navn>\n<fornavn><![CDATA[]]></fornavn>\n<fornavn> <![CDATA[ ]]> </fornavn>\n<navn><![CDATA[a]]><x/></navn>\n`;
  const r = masker(tekst, { args: ["--navnefelt"] });
  lik(r.stdout, `<fornavn>‹navn›</fornavn>\n<mellomnavn>‹navn›</mellomnavn>\n<etternavn>‹navn›</etternavn>\n<navn>\n  ‹navn›\n</navn>\n<fornavn><![CDATA[]]></fornavn>\n<fornavn> <![CDATA[ ]]> </fornavn>\n<navn><![CDATA[a]]><x/></navn>\n`);
});

test("--navnefelt: CDATA over 4096 byte står urørt, og mange uavsluttede CDATA går i lineær tid", () => {
  const lang = `<fornavn><![CDATA[${"a".repeat(4097)}]]></fornavn>\n`;
  lik(masker(lang, { args: ["--navnefelt"] }).stdout, lang);
  const tekst = "<fornavn><![CDATA[x ".repeat(100_000);
  const start = Date.now();
  lik(maskerTekst(tekst, fastToken, { navnefelt: "alltid" }), tekst);
  assert.ok(Date.now() - start < 3000, `brukte ${Date.now() - start} ms`);
});

test("navn.txt: store og små bokstaver på tre byte (vietnamesisk) følger hverandre", () => {
  const hjem = nyHjem();
  writeFileSync(join(hjem, "navn.txt"), "Nguyễn\nĐẶNG\n");
  const ut = masker("NGUYỄN nguyễn Nguyễn đặng Đặng Nguyễnsen\n", { hjem }).stdout;
  lik(ut, "‹navn› ‹navn› ‹navn› ‹navn› ‹navn› Nguyễnsen\n");
});

test("--linje: en ferdig linje over grensen gir feil også når den slutter i samme bit", async () => {
  const mottak = () => new Writable({ write: (_c, _e, cb) => cb() });
  const kjør = (deler) => maskerStrom(Readable.from(deler.map((d) => Buffer.from(d))), mottak(), { hjem: nyHjem(), linje: true, maksLinje: 1000, advar: () => {} });
  await assert.rejects(kjør(["a".repeat(1001) + "\nb\n"]), /over/);
  await assert.rejects(kjør(["a".repeat(600), "a".repeat(401) + "\nb\n"]), /over/);
  await assert.rejects(kjør(["x\n" + "a".repeat(1001) + "\nb\n"]), /over/);
  await kjør(["a".repeat(1000) + "\n" + "b".repeat(1000) + "\n"]);
});

test("--linje: venter på en treg mottaker i stedet for å samle utdata i minnet", async () => {
  const mottak = new Writable({ highWaterMark: 1024, write: (_c, _e, cb) => setImmediate(cb) });
  const deler = Array.from({ length: 200 }, () => Buffer.from("x".repeat(4095) + "\n"));
  // En tabell gir bitene uten å slippe til hendelsesløkka, slik en rask kilde gjør.
  await maskerStrom(deler, mottak, { hjem: nyHjem(), linje: true, advar: () => {} });
  assert.ok(mottak.writableLength <= 2 * 4096, `mottakeren hadde ${mottak.writableLength} byte i kø`);
});

test("en annen skrivefeil enn EPIPE gir exit 2, EPIPE gir 0", async () => {
  const feilende = (kode, senere = false) =>
    new Writable({
      write(_c, _e, cb) {
        const e = new Error(`skrivefeil ${kode}`);
        e.code = kode;
        senere ? setTimeout(() => cb(e), 20) : cb(e);
      },
    });
  const meldinger = [];
  const feil = { write: (s) => meldinger.push(s) };
  const kjør = (kode, senere) => kjorMasker([], { inn: Readable.from([Buffer.from("hei\n")]), ut: feilende(kode, senere), feil, env: { ...process.env, FNR_GUARD_HJEM: nyHjem() } });
  assert.equal(await kjør("ENOSPC"), 2);
  assert.equal(await kjør("ENOSPC", true), 2, "en skrivefeil som kommer etter det siste write-kallet");
  assert.ok(meldinger.some((m) => m.includes("ENOSPC")), "meldingen om skrivefeilen");
  assert.equal(await kjør("EPIPE"), 0);
});

test("--navnefelt: XML-verdier som slutter på byte 0xA0 i UTF-8 (à, 张), mister ikke en del av tegnet", () => {
  const r = masker(`<etternavn>Nicolà</etternavn>\n<navn>王张</navn>\n<fornavn>\n  Kà\n</fornavn>\n<fornavn> Ola </fornavn>\n`, { args: ["--navnefelt"] });
  lik(r.stdout, `<etternavn>‹navn›</etternavn>\n<navn>‹navn›</navn>\n<fornavn>\n  ‹navn›\n</fornavn>\n<fornavn> ‹navn› </fornavn>\n`);
});

test("JSON inne i JSON: en lang rekke skråstreker etter et navnefelt tar lineær tid", () => {
  const r = spawnSync(process.execPath, [BIN, "masker", "--navnefelt"], { input: `\\"fornavn\\":\\"${"\\".repeat(200)}x\n`, encoding: "utf8", timeout: 3000, env: { ...process.env, FNR_GUARD_HJEM: nyHjem() } });
  assert.equal(r.status, 0, `status ${r.status}, signal ${r.signal}`);
});

test("--navnefelt: tredoble apostrofer og en tom verdi i dem står urørt", () => {
  const tekst = `navn = '''Ola Nordmann'''\nnavn = ''''''\n`;
  lik(masker(tekst, { args: ["--navnefelt"] }).stdout, tekst);
});

// Klassesjekk (runde 3 på navnefeltene): hele tilstandsrommet for korte verdier.
const latin1 = (s) => Buffer.from(s, "utf8").toString("latin1");
const utf8 = (s) => Buffer.from(s, "latin1").toString("utf8");
const ingenNumre = { tokenId: () => assert.fail("ingen numre i teksten") };
const maskerNavn = (s) => utf8(maskerTekst(latin1(s), ingenNumre, { navnefelt: "alltid" }));
function* verdier(alfabet, maks) {
  let lag = [""];
  for (let n = 1; n <= maks; n++) {
    lag = lag.flatMap((v) => [...alfabet].map((t) => v + t));
    yield* lag;
  }
}

test("klassesjekk: JSON inne i JSON maskerer hver verdi av a, \\, \", ' og linjeskift opptil 5 tegn, og feltet etter", () => {
  const feil = [];
  for (const v of verdier(`a\\"'\n`, 5)) {
    const tekst = JSON.stringify({ p: JSON.stringify({ fornavn: v, etternavn: "Berg", x: "y" }) });
    const forventet = JSON.stringify({ p: JSON.stringify({ fornavn: "‹navn›", etternavn: "‹navn›", x: "y" }) });
    if (maskerNavn(tekst) !== forventet) feil.push(JSON.stringify(v));
  }
  assert.deepEqual(feil.slice(0, 10), [], `${feil.length} verdier feilet`);
});

test("klassesjekk: SQL med apostrofer maskerer hver verdi av a og ' opptil 7 tegn, unntatt '''…'''", () => {
  const feil = [];
  for (const v of verdier("a'", 7)) {
    const literal = `'${v.replaceAll("'", "''")}'`;
    const tekst = `navn = ${literal} AND etternavn = 'Berg'`;
    // En verdi som begynner og slutter med en apostrof, står som '''…''': urørt (Python, Groovy).
    const tredobbel = v.startsWith("'") && v.endsWith("'");
    const forventet = `navn = ${tredobbel ? literal : "'‹navn›'"} AND etternavn = '‹navn›'`;
    if (maskerNavn(tekst) !== forventet) feil.push(JSON.stringify(v));
  }
  assert.deepEqual(feil.slice(0, 10), [], `${feil.length} verdier feilet`);
});

test("--navnefelt: navn som begynner med en apostrof ('t Hooft) maskeres i SQL og YAML", () => {
  const r = masker(`etternavn: '''s-Gravesande'\nnavn = '''t Hooft'\n`, { args: ["--navnefelt"] });
  lik(r.stdout, `etternavn: '‹navn›'\nnavn = '‹navn›'\n`);
});

test("--navnefelt: mellomrom før en XML-verdi er bare ASCII", () => {
  lik(masker(`<navn>\fOla</navn>\n`, { args: ["--navnefelt"] }).stdout, `<navn>‹navn›</navn>\n`);
});

test("klassesjekk: vanlig JSON maskerer hver verdi av a, \\, \", ' og linjeskift opptil 5 tegn, og feltet etter", () => {
  const feil = [];
  for (const v of verdier(`a\\"'\n`, 5)) {
    const tekst = JSON.stringify({ fornavn: v, etternavn: "Berg", x: "y" });
    if (maskerNavn(tekst) !== JSON.stringify({ fornavn: "‹navn›", etternavn: "‹navn›", x: "y" })) feil.push(JSON.stringify(v));
  }
  assert.deepEqual(feil.slice(0, 10), [], `${feil.length} verdier feilet`);
});

test("navn.txt: en stor bokstav med et annet antall byte enn den lille (ẞ → ß, Ⱥ → ⱥ) flytter ikke maskeringen", () => {
  const hjem = nyHjem();
  writeFileSync(join(hjem, "navn.txt"), "Kari\n");
  lik(masker("ẞẞẞ Kari Nordmann\n", { hjem }).stdout, "ẞẞẞ ‹navn› Nordmann\n");
  // Og motsatt vei: Ⱥ har to byte, ⱥ tre.
  lik(masker("ȺȺȺ Kari Nordmann\n", { hjem }).stdout, "ȺȺȺ ‹navn› Nordmann\n");
});

test("--linje: lengden nullstilles ved hvert linjeskift, også inne i samme bit", async () => {
  const ut = [];
  const mottak = new Writable({ write: (c, _e, cb) => (ut.push(c), cb()) });
  await maskerStrom(Readable.from(["a".repeat(15), "b\n" + "c".repeat(18) + "\n"].map((d) => Buffer.from(d))), mottak, { hjem: nyHjem(), linje: true, maksLinje: 20, advar: () => {} });
  lik(Buffer.concat(ut).toString("latin1"), "a".repeat(15) + "b\n" + "c".repeat(18) + "\n");
});

test("--linje: en siste linje uten linjeskift over grensen gir feil og skrives ikke", async () => {
  const ut = [];
  const mottak = new Writable({ write: (c, _e, cb) => (ut.push(c), cb()) });
  await assert.rejects(maskerStrom(Readable.from(["ok\n", "a".repeat(600), "a".repeat(401)].map((d) => Buffer.from(d))), mottak, { hjem: nyHjem(), linje: true, maksLinje: 1000, advar: () => {} }), /over/);
  lik(Buffer.concat(ut).toString("latin1"), "ok\n");
});

test("--linje: ingenting fra en bit med en for lang linje skrives før feilen", async () => {
  const ut = [];
  const mottak = new Writable({ write: (c, _e, cb) => (ut.push(c), cb()) });
  await assert.rejects(maskerStrom(Readable.from(["ok\n", "kort\n" + "a".repeat(1001) + "\n"].map((d) => Buffer.from(d))), mottak, { hjem: nyHjem(), linje: true, maksLinje: 1000, advar: () => {} }), /over/);
  lik(Buffer.concat(ut).toString("latin1"), "ok\n");
});

test("--linje: en mottaker som feiler mens maskeren venter på drain, henger ikke", async () => {
  const mottak = new Writable({ highWaterMark: 1, write: () => {} });
  mottak.on("error", () => {});
  setTimeout(() => mottak.destroy(Object.assign(new Error("EIO"), { code: "EIO" })), 50);
  const deler = [Buffer.from("a\n"), Buffer.from("b\n")];
  const tidsfrist = new Promise((_, avvis) => setTimeout(() => avvis(new Error("maskeren hang")), 2000).unref());
  await Promise.race([maskerStrom(deler, mottak, { hjem: nyHjem(), linje: true, advar: () => {} }), tidsfrist]);
});

test("over grensen venter også linje-for-linje-delen på en treg mottaker", async () => {
  const mottak = new Writable({ highWaterMark: 1024, write: (_c, _e, cb) => setImmediate(cb) });
  const deler = Array.from({ length: 200 }, () => Buffer.from("x".repeat(4095) + "\n"));
  await maskerStrom(deler, mottak, { hjem: nyHjem(), maks: 8192, advar: () => {} });
  assert.ok(mottak.writableLength <= 4 * 4096, `mottakeren hadde ${mottak.writableLength} byte i kø`);
});

// Copilot på #6: hver kode som slutter på et siffer (ESC 7, ESC 8, ESC ( 0), kan være en
// kode eller en løs ESC foran et siffer i nummeret, uavhengig av de andre.
const TVETYDIG = /\x1b(?:[78]|[()*+][0-9])/g;
const ANDRE_KODER = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\n]*(?:\x07|\x1b\\)|[()*+][A-Za-z]|[=>@-Z\\^_])/g;
/** Sant når nummeret står i sifrene i teksten med en eller annen tolkning av hver tvetydig kode. */
function kanLesesUt(tekst, nummer) {
  const koder = [...tekst.matchAll(TVETYDIG)];
  for (let maske = 0; maske < 1 << koder.length; maske++) {
    let t = "";
    let pos = 0;
    koder.forEach((m, i) => {
      // Biten satt: hele koden er en escape-kode. Ellers står sifferet, og ESC er et skilletegn.
      t += tekst.slice(pos, m.index) + (maske & (1 << i) ? "" : m[0].slice(-1));
      pos = m.index + m[0].length;
    });
    t += tekst.slice(pos);
    if (t.replace(ANDRE_KODER, "").replace(/[^0-9]/g, "").includes(nummer)) return true;
  }
  return false;
}
const fastToken = { tokenId: () => "kaaaaaa" };

test("tvetydige escape-koder tolkes hver for seg: ESC foran et D-nummer som begynner på 7, og ESC 7 inne i det", () => {
  const tekst = `x \x1b${D7.slice(0, 6)}\x1b7${D7.slice(6)}\n`;
  assert.ok(kanLesesUt(tekst, D7));
  const ut = maskerTekst(tekst, fastToken);
  assert.ok(!kanLesesUt(ut, D7), `nummeret kan leses ut: ${skjul(ut)}`);
});

test("klassesjekk: hver plassering av to tvetydige escape-koder i og rundt et nummer maskeres", () => {
  const koder = ["\x1b7", "\x1b8", "\x1b(0", "\x1b)1", "\x1b(5", "\x1b"];
  const feil = [];
  let prøvd = 0;
  for (const nummer of [D7, FNR, DNR, lagNummer("080385")]) {
    for (let a = 0; a <= 11; a++)
      for (let b = a; b <= 11; b++)
        for (const ka of koder)
          for (const kb of koder) {
            const tekst = `x ${nummer.slice(0, a)}${ka}${nummer.slice(a, b)}${kb}${nummer.slice(b)} y\n`;
            if (!kanLesesUt(tekst, nummer)) continue;
            prøvd++;
            const ut = maskerTekst(tekst, fastToken);
            if (kanLesesUt(ut, nummer)) feil.push(`${a},${b},${JSON.stringify(ka)},${JSON.stringify(kb)}`);
          }
  }
  assert.ok(prøvd > 5000, `bare ${prøvd} tekster`);
  assert.deepEqual(feil.slice(0, 5), [], `${feil.length} av ${prøvd} plasseringer lekket`);
});

test("klassesjekk: tre til fem tvetydige escape-koder på tilfeldige plasser i og rundt et nummer maskeres", () => {
  const koder = ["\x1b7", "\x1b8", "\x1b(0", "\x1b)1", "\x1b(4", "\x1b", "\x1b", "\x1b(", "\x1b[0m", " "];
  let frø = 12345;
  // mulberry32
  const tilfeldig = (n) => {
    frø = (frø + 0x6d2b79f5) | 0;
    let t = Math.imul(frø ^ (frø >>> 15), 1 | frø);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const feil = [];
  let prøvd = 0;
  for (let i = 0; i < 6000; i++) {
    const nummer = [D7, FNR, DNR, lagNummer("080385")][i % 4];
    const plasser = Array.from({ length: 3 + tilfeldig(3) }, () => tilfeldig(12)).sort((x, y) => x - y);
    let tekst = "x ";
    let pos = 0;
    for (const p of plasser) {
      tekst += nummer.slice(pos, p) + koder[tilfeldig(koder.length)];
      pos = p;
    }
    tekst += nummer.slice(pos) + " y\n";
    if (!kanLesesUt(tekst, nummer)) continue;
    prøvd++;
    const ut = maskerTekst(tekst, fastToken);
    if (kanLesesUt(ut, nummer)) feil.push(JSON.stringify(skjul(tekst)));
  }
  assert.ok(prøvd > 3000, `bare ${prøvd} tekster`);
  assert.deepEqual(feil.slice(0, 5), [], `${feil.length} av ${prøvd} tekster lekket`);
});

test("tvetydig kode som første siffer, og fem mellomrom pluss to koder rett etter hverandre som skilletegn", () => {
  const tekst = `x \x1b7${D7.slice(1, 6)}     \x1b[0m\x1b[1m${D7.slice(6)} y\n`;
  assert.ok(kanLesesUt(tekst, D7));
  const ut = maskerTekst(tekst, fastToken);
  assert.ok(!kanLesesUt(ut, D7), `nummeret kan leses ut: ${skjul(ut)}`);
});

test("lagre og hente markøren rundt en spinner, tidsstempler og tegnsett-valg uten nummer står urørt", () => {
  for (const tekst of [
    `${"\x1b7\x1b[1;80H | \x1b8".repeat(12)}\n`,
    `${"\x1b7\x1b8".repeat(6)}\n`,
    `${"\x1b7 laster 42 %\x1b8".repeat(20)}\n`,
    `${"\x1b7\x1b[2K2026-11-30 11:42:03\x1b8 ok ".repeat(20)}\n`,
    `\x1b(0lqqqk\x1b(B 12 34 56 78 90 12 34\n`,
    // Feil kontrollsiffer og et H-nummer, med og uten en tvetydig kode foran.
    `a \x1b(${FNR.slice(0, 10)}${(Number(FNR[10]) + 1) % 10} b \x1b7${HNR} c\n`,
    `a \x1b(${FNR.slice(1, 10)}${(Number(FNR[10]) + 1) % 10} b\n`.replace("\x1b(", `\x1b(${FNR[0]}`),
  ])
    lik(maskerTekst(tekst, { tokenId: () => assert.fail("ingen numre") }), tekst);
});

test("tvetydige escape-koder: numre med dag og måned i hver ende av intervallet maskeres", () => {
  // Dag 01, 31, 41 og 71, måned 01 og 12. ESC ( foran nummeret gir koden ESC ( + første siffer.
  for (const dato of ["010185", "311285", "410185", "711285", "311200", "010100"]) {
    const nummer = lagNummer(dato);
    for (const tekst of [`x \x1b(${nummer} y\n`, `x \x1b${nummer.slice(0, 4)}\x1b8${nummer.slice(4)} y\n`.replace("\x1b" + nummer[0], "\x1b(" + nummer[0])]) {
      assert.ok(kanLesesUt(tekst, nummer));
      const ut = maskerTekst(tekst, fastToken);
      assert.ok(!kanLesesUt(ut, nummer), `${dato.slice(0, 4)}: nummeret kan leses ut: ${skjul(ut)}`);
    }
  }
});

test("tvetydige escape-koder: to tolkninger med de samme sifrene maskerer det korteste spennet", () => {
  // FNR2 begynner på 0. Både den første og den andre ESC ( 0 kan gi det første sifferet.
  const tekst = `x \x1b(0-\x1b(0${FNR2.slice(1)} y\n`;
  lik(maskerTekst(tekst, fastToken), `x \x1b(0-\x1b(${latin1("‹fnr:kaaaaaa›")} y\n`);
});

test("høyst 3 siffer i et nummer kan komme fra tvetydige koder (ESC ( d)", () => {
  // De siste sifrene står hver i sin ESC ( d, med mellomrom mellom.
  const tekst = (k) => `x ${FNR.slice(0, 11 - k)} ${[...FNR.slice(11 - k)].map((d) => `\x1b(${d}`).join(" ")} y\n`;
  for (const k of [1, 2, 3]) assert.ok(!kanLesesUt(maskerTekst(tekst(k), fastToken), FNR), `${k} siffer fra koder ble ikke maskert`);
  lik(maskerTekst(tekst(4), { tokenId: () => assert.fail("4 siffer fra koder") }), tekst(4));
});

test("rekker av ESC 7, ESC 8 og ESC ( 0 uten vanlige siffer står urørt, uansett lengde", () => {
  for (const enhet of ["\x1b7\x1b(0 \x1b8", "\x1b7\x1b(0\x1b[1;1H\x1b(B\x1b8", "\x1b(0 \x1b7 ", "\x1b8\x1b(0\x1b7"])
    for (let n = 1; n <= 40; n++) {
      const tekst = enhet.repeat(n) + "\n";
      lik(maskerTekst(tekst, { tokenId: () => assert.fail(`ingen numre (${n})`) }), tekst);
    }
});

test("en spinner med strektegning over 1000 bilder går raskt og uendret gjennom", () => {
  const tekst = Array.from({ length: 1000 }, (_, i) => `\x1b7\x1b[1;80H\x1b(0${"|/-\\"[i % 4]}\x1b(B\x1b8`).join("") + "\n";
  const start = Date.now();
  const r = masker(tekst);
  assert.equal(r.status, 0, skjul(r.stderr));
  lik(r.stdout, tekst);
  assert.ok(Date.now() - start < 3000, `brukte ${Date.now() - start} ms`);
});

test("bare sifrene i nummeret maskeres når en tvetydig kode står rett før eller etter det", () => {
  lik(maskerTekst(`a \x1b7${FNR} b\n`, fastToken), `a \x1b7${latin1("‹fnr:kaaaaaa›")} b\n`);
  lik(maskerTekst(`a ${FNR}\x1b8 b\n`, fastToken), `a ${latin1("‹fnr:kaaaaaa›")}\x1b8 b\n`);
});

test("mange tvetydige escape-koder går i lineær tid", () => {
  for (const linje of ["\x1b7\x1b[2K2026-11-30 11:42:03\x1b8 build step ok\n", `${"\x1b7\x1b8".repeat(5)} 2026-11-30 11:42 ok\n`, `${"\x1b7".repeat(50)} 12 34\n`]) {
    const tekst = linje.repeat(Math.ceil((2 * MB) / linje.length));
    const start = Date.now();
    lik(maskerTekst(tekst, { tokenId: () => assert.fail("ingen numre") }), tekst);
    assert.ok(Date.now() - start < 3000, `brukte ${Date.now() - start} ms på ${JSON.stringify(linje.slice(0, 20))}`);
  }
});

// Seks vanlige siffer med 20 ulike ESC ( d etter hvert: over 20 000 mulige numre i én kjede.
const MANGE_TILSTANDER = ["0", "1", "0", "1", "8", "5"].map((d, j) => d + Array.from({ length: 20 }, (_, i) => `\x1b(${((i + j * 20) * 7 + 3) % 10}`).join("")).join("");

test("for mange mulige numre i én kjede med tvetydige koder gir exit 2 uten utdata", () => {
  const tekst = `x ${MANGE_TILSTANDER}\n`;
  assert.throws(() => maskerTekst(tekst, fastToken), /tvetydige/);
  const r = masker(tekst);
  assert.equal(r.status, 2, skjul(r.stderr));
  lik(r.stdout, "");
});

test("en feilmelding som siterer mange tvetydige escape-koder, gir én melding uten sifre og exit 2", () => {
  const mappe = join(nyHjem(), "finnes-ikke", MANGE_TILSTANDER, "x");
  const r = spawnSync(process.execPath, [BIN, "masker", "oppslag", "--til", mappe], { input: "", encoding: "latin1", env: { ...process.env, FNR_GUARD_HJEM: nyHjem() } });
  assert.equal(r.status, 2, skjul(r.stderr));
  assert.equal(r.stderr.trim().split("\n").length, 1, skjul(r.stderr));
  assert.match(r.stderr, /^fnr-guard masker:/);
  assert.doesNotMatch(r.stderr, /[0-9]/, skjul(r.stderr));
});
