/**
 * Canonical 73-book table for the 1592 Clementine Vulgata, in authentic
 * Clementine canonical order (46 Old Testament + 27 New Testament).
 *
 * Book IDs use a compact Latin Vulgate hybrid abbreviation scheme (ASCII, no
 * spaces or dots; `Idc` for Judges vs `Iud` for Jude avoids any collision).
 * Numbering follows the traditional Clementine Vulgate (`1Rg`–`4Rg` for
 * 1–2 Samuel / 1–2 Kings, `1Esd`–`2Esd` for Ezra / Nehemiah — distinct from
 * Nova Vulgata, where `1Rg` means Hebrew 1 Kings). Display titles use
 * classical `I` (`Iosue`, `Ieremias`, `Ioannes`), while the 1592 Clementine
 * verse text itself preserves traditional `J`.
 *
 * Note on Psalm numbering: the Clementine Vulgata uses Vulgate / Gallican
 * (LXX) Psalm numbering (e.g. `Ps 22` is *Dominus regit me*, Hebrew/English
 * Psalm 23; `Ps 23` is *Domini est terra*).
 */

export interface BiblicalBook {
  /** USFM 3-character book code from `vulgata_clementina_verses.tsv`. */
  readonly usfm: string;
  /** Canonical Latin Vulgate ASCII abbreviation used in page/section IDs. */
  readonly code: string;
  /** Clementine Latin display title. */
  readonly title: string;
  /** Whether the book has only a single chapter (`Abd`, `Phlm`, `2Io`, `3Io`, `Iud`). */
  readonly singleChapter?: boolean;
}

export const BIBLICAL_BOOKS: readonly BiblicalBook[] = [
  // Old Testament (46)
  { usfm: "GEN", code: "Gen", title: "Genesis" },
  { usfm: "EXO", code: "Ex", title: "Exodus" },
  { usfm: "LEV", code: "Lev", title: "Leviticus" },
  { usfm: "NUM", code: "Num", title: "Numeri" },
  { usfm: "DEU", code: "Deut", title: "Deuteronomium" },
  { usfm: "JOS", code: "Ios", title: "Iosue" },
  { usfm: "JDG", code: "Idc", title: "Iudices" },
  { usfm: "RUT", code: "Ruth", title: "Ruth" },
  { usfm: "1SA", code: "1Rg", title: "I Regum (I Samuelis)" },
  { usfm: "2SA", code: "2Rg", title: "II Regum (II Samuelis)" },
  { usfm: "1KI", code: "3Rg", title: "III Regum" },
  { usfm: "2KI", code: "4Rg", title: "IV Regum" },
  { usfm: "1CH", code: "1Par", title: "I Paralipomenon" },
  { usfm: "2CH", code: "2Par", title: "II Paralipomenon" },
  { usfm: "EZR", code: "1Esd", title: "I Esdrae" },
  { usfm: "NEH", code: "2Esd", title: "II Esdrae (Nehemiae)" },
  { usfm: "TOB", code: "Tob", title: "Tobias" },
  { usfm: "JDT", code: "Idt", title: "Iudith" },
  { usfm: "EST", code: "Est", title: "Esther" },
  { usfm: "JOB", code: "Iob", title: "Iob" },
  { usfm: "PSA", code: "Ps", title: "Psalmi" },
  { usfm: "PRO", code: "Prov", title: "Proverbia" },
  { usfm: "ECC", code: "Eccl", title: "Ecclesiastes" },
  { usfm: "SNG", code: "Cant", title: "Canticum Canticorum" },
  { usfm: "WIS", code: "Sap", title: "Sapientia" },
  { usfm: "SIR", code: "Sir", title: "Ecclesiasticus (Sirach)" },
  { usfm: "ISA", code: "Is", title: "Isaias" },
  { usfm: "JER", code: "Ier", title: "Ieremias" },
  { usfm: "LAM", code: "Lam", title: "Lamentationes" },
  { usfm: "BAR", code: "Bar", title: "Baruch" },
  { usfm: "EZK", code: "Ez", title: "Ezechiel" },
  { usfm: "DAN", code: "Dan", title: "Daniel" },
  { usfm: "HOS", code: "Os", title: "Osee" },
  { usfm: "JOL", code: "Ioel", title: "Ioel" },
  { usfm: "AMO", code: "Am", title: "Amos" },
  { usfm: "OBA", code: "Abd", title: "Abdias", singleChapter: true },
  { usfm: "JON", code: "Ion", title: "Ionas" },
  { usfm: "MIC", code: "Mich", title: "Michaeas" },
  { usfm: "NAM", code: "Nah", title: "Nahum" },
  { usfm: "HAB", code: "Hab", title: "Habacuc" },
  { usfm: "ZEP", code: "Soph", title: "Sophonias" },
  { usfm: "HAG", code: "Agg", title: "Aggaeus" },
  { usfm: "ZEC", code: "Zach", title: "Zacharias" },
  { usfm: "MAL", code: "Mal", title: "Malachias" },
  { usfm: "1MA", code: "1Mac", title: "I Machabaeorum" },
  { usfm: "2MA", code: "2Mac", title: "II Machabaeorum" },
  // New Testament (27)
  { usfm: "MAT", code: "Mt", title: "Matthaeus" },
  { usfm: "MRK", code: "Mc", title: "Marcus" },
  { usfm: "LUK", code: "Lc", title: "Lucas" },
  { usfm: "JHN", code: "Io", title: "Ioannes" },
  { usfm: "ACT", code: "Act", title: "Actus Apostolorum" },
  { usfm: "ROM", code: "Rom", title: "Ad Romanos" },
  { usfm: "1CO", code: "1Cor", title: "I ad Corinthios" },
  { usfm: "2CO", code: "2Cor", title: "II ad Corinthios" },
  { usfm: "GAL", code: "Gal", title: "Ad Galatas" },
  { usfm: "EPH", code: "Eph", title: "Ad Ephesios" },
  { usfm: "PHP", code: "Phil", title: "Ad Philippenses" },
  { usfm: "COL", code: "Col", title: "Ad Colossenses" },
  { usfm: "1TH", code: "1Th", title: "I ad Thessalonicenses" },
  { usfm: "2TH", code: "2Th", title: "II ad Thessalonicenses" },
  { usfm: "1TI", code: "1Tim", title: "I ad Timotheum" },
  { usfm: "2TI", code: "2Tim", title: "II ad Timotheum" },
  { usfm: "TIT", code: "Tit", title: "Ad Titum" },
  { usfm: "PHM", code: "Phlm", title: "Ad Philemonem", singleChapter: true },
  { usfm: "HEB", code: "Heb", title: "Ad Hebraeos" },
  { usfm: "JAS", code: "Iac", title: "Iacobi" },
  { usfm: "1PE", code: "1Pt", title: "I Petri" },
  { usfm: "2PE", code: "2Pt", title: "II Petri" },
  { usfm: "1JN", code: "1Io", title: "I Ioannis" },
  { usfm: "2JN", code: "2Io", title: "II Ioannis", singleChapter: true },
  { usfm: "3JN", code: "3Io", title: "III Ioannis", singleChapter: true },
  { usfm: "JUD", code: "Iud", title: "Iudae", singleChapter: true },
  { usfm: "REV", code: "Apoc", title: "Apocalypsis" },
];

let cachedBookByUsfm: Map<string, BiblicalBook> | undefined;
let cachedTitleByCode: Map<string, string> | undefined;

/** Looks up a canonical book entry by its 3-character USFM code (e.g. `"GEN"`). */
export function biblicalBookByUsfm(usfm: string): BiblicalBook | undefined {
  if (!cachedBookByUsfm) {
    cachedBookByUsfm = new Map(BIBLICAL_BOOKS.map((b) => [b.usfm, b]));
  }
  return cachedBookByUsfm.get(usfm);
}

/**
 * Returns the Clementine Latin display title for a canonical book code
 * (case-insensitive, e.g. `"Gen"` -> `"Genesis"`, `"Io"` -> `"Ioannes"`).
 */
export function formatBiblicalBookTitle(code: string): string | undefined {
  if (!cachedTitleByCode) {
    cachedTitleByCode = new Map(
      BIBLICAL_BOOKS.map((b) => [b.code.toLowerCase(), b.title])
    );
  }
  return cachedTitleByCode.get(code.toLowerCase());
}
