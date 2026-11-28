/**
 * Biblical book alias resolver and citation expander for the 1592 Clementine
 * Vulgata (`citationStyle === "biblical"`), used by server-side jump resolution
 * (`section_labels.ts` -> `reader_resolve.server.ts`).
 *
 * Canonical book IDs use a compact Latin Vulgate hybrid scheme with
 * traditional Clementine `1Rg`–`4Rg` (Regum) and `1Esd`–`2Esd` (Esdrae)
 * numbering (distinct from Nova Vulgata, where `1Rg` means Hebrew 1 Kings).
 *
 * Explicit alias disambiguation choices:
 * - English `1 Kings` / `2 Kings` map to `3Rg` / `4Rg` (USFM `1KI` / `2KI`),
 *   while `1 Samuel` / `2 Samuel` map to `1Rg` / `2Rg` (USFM `1SA` / `2SA`).
 *   Latin `1 Regum`..`4 Regum` map to `1Rg`..`4Rg`.
 * - `Ezra` maps to `1Esd` and `Nehemiah` to `2Esd`. Ambiguous `1 Esdras`
 *   (apocryphal 3 Esdras, absent from the 73-book canon) is intentionally omitted.
 * - `Ez` / `Ezek` map to `Ez` (Ezechiel), not Ezra.
 * - `Jo` is intentionally omitted (ambiguous between Joshua, John, and Job).
 */

/** Single-chapter canonical book codes (shorthand `Phlm 5` -> `Phlm.1.5`). */
export const SINGLE_CHAPTER_BIBLICAL_BOOKS: ReadonlySet<string> = new Set([
  "Abd",
  "Phlm",
  "2Io",
  "3Io",
  "Iud",
]);

/**
 * Compact alias table: `"CanonicalCode:alias1,alias2,..."` entries separated by `|`.
 * Each entry automatically registers the canonical code itself (lowercased)
 * plus every listed Latin (Clementine/Douay + Nova Vulgata), English, and USFM alias.
 */
const ALIAS_TABLE =
  "Gen:genesis,gn|Ex:exo,exod,exodus|Lev:lv,levit,leviticus|Num:nm,nb,numeri,numbers|" +
  "Deut:deu,dt,deuteronomium,deuteronomy|Ios:jos,josh,iosue,josue,joshua|" +
  "Idc:jdg,judg,iudic,judic,iudices,judices,judges|Ruth:rut,rth,rt|" +
  "1Rg:1sa,1sam,1sm,1samuel,1samuelis,1reg,1regum|" +
  "2Rg:2sa,2sam,2sm,2samuel,2samuelis,2reg,2regum|" +
  "3Rg:1ki,1kgs,1kg,1k,1kings,3reg,3regum|" +
  "4Rg:2ki,2kgs,2kg,2k,2kings,4reg,4regum|" +
  "1Par:1ch,1chr,1chron,1chronicles,1paralipomenon|" +
  "2Par:2ch,2chr,2chron,2chronicles,2paralipomenon|" +
  "1Esd:ezr,ezra,esdras,1esdr,1esdrae|2Esd:neh,ne,nehemia,nehemiae,nehemiah,2esdr,2esdrae|" +
  "Tob:tb,tobias,tobit|Idt:jdt,iudith,judith|Est:esth,esther|Iob:job,jb|" +
  "Ps:psa,pss,psalm,psalms,psalmi,psalmus|Prov:pro,prv,pr,proverbia,proverbs|" +
  "Eccl:ecc,eccle,eccles,qoh,qoheleth,ecclesiastes|" +
  "Cant:sng,song,sos,ct,canticum,canticumcanticorum,canticles,songofsongs,songofsolomon|" +
  "Sap:wis,ws,sapientia,wisdom|Sir:eccli,ecclus,sirach,ecclesiasticus|" +
  "Is:isa,isaias,isaiah|Ier:jer,jr,ieremias,jeremias,jeremiah|" +
  "Lam:lm,thren,lamentationes,lamentations|Bar:baruch|" +
  "Ez:ezk,ezek,ezech,ezechiel,ezekiel|Dan:dn,daniel|Os:hos,osee,hosea|" +
  "Ioel:jol,jl,joel|Am:amo,amos|Abd:oba,obad,ob,abdias,obadiah|" +
  "Ion:jon,jnh,ionas,jonas,jonah|Mich:mic,mi,michaea,michaeas,micah|" +
  "Nah:nam,na,nahum|Hab:hb,habacuc,habakkuk|Soph:zep,zeph,zp,sophonias,zephaniah|" +
  "Agg:hag,hg,aggaeus,haggai|Zach:zec,zech,zc,zac,zacharias,zechariah|" +
  "Mal:ml,malachias,malachi|" +
  "1Mac:1ma,1mc,1macc,1mach,1machabaeorum,1maccabees|" +
  "2Mac:2ma,2mc,2macc,2mach,2machabaeorum,2maccabees|" +
  "Mt:mat,matt,matth,matthaeus,matthew|Mc:mrk,mk,marc,marcus,mark|Lc:luk,lk,luc,lucas,luke|" +
  "Io:jhn,jn,ioh,joh,ioan,joan,ioannes,iohannes,joannes,johannes,john|" +
  "Act:acts,actus,actusapostolorum|Rom:rm,romans,adromanos|" +
  "1Cor:1co,1corinthians,1adcorinthios|2Cor:2co,2corinthians,2adcorinthios|" +
  "Gal:ga,galatians,adgalatas|Eph:ephesians,adephesios|" +
  "Phil:php,philippians,adphilippenses|Col:colossians,adcolossenses|" +
  "1Th:1thess,1thes,1thessalonians,1adthessalonicenses|" +
  "2Th:2thess,2thes,2thessalonians,2adthessalonicenses|" +
  "1Tim:1ti,1tm,1timothy,1adtimotheum|2Tim:2ti,2tm,2timothy,2adtimotheum|" +
  "Tit:ti,titus,adtitum|Phlm:phm,philem,philemon,adphilemonem|" +
  "Heb:hebr,hebrews,adhebraeos|Iac:jas,jm,jac,iacobi,jacobi,james|" +
  "1Pt:1pe,1pet,1petr,1petri,1peter|2Pt:2pe,2pet,2petr,2petri,2peter|" +
  "1Io:1jn,1joh,1ioh,1ioan,1joan,1ioannis,1joannis,1john|" +
  "2Io:2jn,2joh,2ioh,2ioan,2joan,2ioannis,2joannis,2john|" +
  "3Io:3jn,3joh,3ioh,3ioan,3joan,3ioannis,3joannis,3john|" +
  "Iud:jud,jude,iudae,judae|Apoc:rev,ap,apocalypsis,apocalypse,revelation";

let cachedAliasMap: Map<string, string> | undefined;

function getAliasMap(): Map<string, string> {
  if (cachedAliasMap) return cachedAliasMap;
  const map = new Map<string, string>();
  for (const row of ALIAS_TABLE.split("|")) {
    const colon = row.indexOf(":");
    const code = row.slice(0, colon);
    map.set(code.toLowerCase(), code);
    for (const alias of row.slice(colon + 1).split(",")) {
      if (alias) map.set(alias, code);
    }
  }
  cachedAliasMap = map;
  return map;
}

function normalizeBookKey(raw: string): string {
  return raw
    .replace(/[æÆ]/g, "ae")
    .replace(/[œŒ]/g, "oe")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\s.]+/g, "");
}

/**
 * Resolves a Latin, English, or USFM book name/abbreviation (case-insensitive)
 * to its canonical book code (e.g. `"john"` -> `"Io"`, `"1cor"` -> `"1Cor"`,
 * `"1 kings"` -> `"3Rg"`), or `undefined` if unrecognized.
 */
export function resolveBiblicalBookCode(rawBook: string): string | undefined {
  const key = normalizeBookKey(rawBook);
  if (!key) return undefined;
  return getAliasMap().get(key);
}

const ROMAN_BOOK_ORDINAL: Readonly<Record<string, string>> = {
  i: "1",
  ii: "2",
  iii: "3",
  iv: "4",
};

const BIBLICAL_QUERY_RE =
  /^([1-4]?[\s.]*[a-zA-ZæÆœŒëË]+(?:[\s.]+[a-zA-ZæÆœŒëË]+)*)(?:[\s.:,]+(\d+(?:[\s.:,]+\d+)*)(?:\s*[-–]\s*\d+)?)?[\s.:,]*$/;

/**
 * Expands a user citation query for biblical works (`citationStyle === "biblical"`)
 * into canonical dot-separated citations with exact canonical book casing:
 * - Normalizes case (`gen.1.5` -> `Gen.1.5`, `1cor.13.4` -> `1Cor.13.4`, `PS 22` -> `Ps.22`).
 * - Resolves Latin, English, and USFM book names/abbreviations (`John 3:16` -> `Io.3.16`,
 *   `1 Cor 13:4` / `I Cor 13:4` -> `1Cor.13.4`, `1 Kings 8:41` -> `3Rg.8.41`).
 * - Accepts comma separators (`Io 3,16` -> `Io.3.16`) and verse ranges (`Io 3:16-18` -> `Io.3.16`),
 *   clamping coordinates to `chapter.verse`.
 * - Expands single-chapter shorthand (`Phlm 5` -> `Phlm.1.5`, `Jude 9` -> `Iud.1.9`).
 * - Expands bare book queries (`John`, `Io`, `Ps`) to `<Book>.1`.
 *
 * Returns `[]` if the query does not match a known biblical book.
 */
export function expandBiblicalCitationAliases(rawQuery: string): string[] {
  let cleaned = rawQuery.replace(/^[§\s]+/, "").trim();
  if (!cleaned) return [];

  const romanMatch = /^(IV|III|II|I)[\s.]+(.+)$/i.exec(cleaned);
  if (romanMatch !== null) {
    cleaned = `${ROMAN_BOOK_ORDINAL[romanMatch[1].toLowerCase()]} ${
      romanMatch[2]
    }`;
  }

  const match = BIBLICAL_QUERY_RE.exec(cleaned);
  if (match === null) return [];

  const bookCode = resolveBiblicalBookCode(match[1]);
  if (bookCode === undefined) return [];

  const coordPart = match[2];
  if (!coordPart) {
    return [`${bookCode}.1`];
  }

  const coords = coordPart
    .split(/[\s.:,]+/)
    .filter((c) => c.length > 0)
    .slice(0, 2);
  if (coords.length === 0) {
    return [`${bookCode}.1`];
  }

  if (coords.length === 1 && SINGLE_CHAPTER_BIBLICAL_BOOKS.has(bookCode)) {
    return [`${bookCode}.1.${coords[0]}`];
  }

  return [`${bookCode}.${coords.join(".")}`];
}
