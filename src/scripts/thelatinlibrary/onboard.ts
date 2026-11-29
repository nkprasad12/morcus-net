/* istanbul ignore file */

/**
 * Onboards works from thelatinlibrary.com into $THELATINLIBRARY_ROOT:
 *
 *   raw/<page>         the HTML exactly as fetched (+ <page>.meta.json)
 *   works/<id>.json    the converted work (read by process_thelatinlibrary.ts)
 *   manifest.json      source URL, retrieval date, hash and checks per page
 *
 * Usage:
 *   npm run tsnp src/scripts/thelatinlibrary/onboard.ts -- [--refetch] [--cltk <dir>] [workId...]
 *
 * Without --refetch, an existing raw/<page> is reused so conversion is
 * reproducible offline. --cltk points at a clone of cltk/lat_text_latin_library
 * for an independent cross-check of the extracted text.
 */

import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { envVar } from "@/common/env_vars";
import { toAuthorCode } from "@/common/library/corpus/corpus_library_utils";
import type { CitationStyle } from "@/common/library/library_types";
import {
  convertTheLatinLibraryWork,
  THE_LATIN_LIBRARY_ROOT_ENV,
  type TheLatinLibraryWork,
} from "@/common/library/process_thelatinlibrary";
import { decodeLatinLibraryHtmlBytes } from "@/common/thelatinlibrary/encoding";
import { convertBoldRomanChapters } from "@/scripts/thelatinlibrary/converters/bold_roman_chapters";
import { convertBracketedChapters } from "@/scripts/thelatinlibrary/converters/bracketed_chapters";
import { convertDeclamation } from "@/scripts/thelatinlibrary/converters/declamation";
import { convertDigestBook } from "@/scripts/thelatinlibrary/converters/digest";
import { convertGaiusCommentary } from "@/scripts/thelatinlibrary/converters/gaius";
import { convertIntegerChapters } from "@/scripts/thelatinlibrary/converters/integer_chapters";
import {
  convertParagraphSections,
  convertSlicedFragments,
} from "@/scripts/thelatinlibrary/converters/simple_prose";
import { convertVersePage } from "@/scripts/thelatinlibrary/converters/verse";
import {
  AMPELIUS_PATCHES,
  APULEIUS_DE_DEO_SOCRATIS_PATCHES,
  APULEIUS_DE_MUNDO_PATCHES,
  FRONTINUS_AQUA_PATCHES,
  FRONTINUS_AQUA_REPLACE_ALL,
  HYGINUS_ASTRONOMIA_PATCHES,
  MANILIUS_PATCHES,
  PLINY_PANEGYRICUS_PATCHES,
  PROBUS_VITA_PERSII_PATCHES,
  PSEUDO_SALLUST_PATCHES,
  type RepeatPatch,
  type SinglePatch,
} from "@/scripts/thelatinlibrary/onboard_patches";
import {
  convertJustinBook,
  convertJustinPraefatio,
  convertTrogusPrologi,
} from "@/scripts/thelatinlibrary/converters/justin";
import {
  crossCheck,
  findProvenanceStatements,
} from "@/scripts/thelatinlibrary/converters/checks";
import type { PageConversion } from "@/scripts/thelatinlibrary/converters/page";

interface PageSpec {
  /** Path on thelatinlibrary.com, e.g. `justin/11.html`. */
  page: string;
  convert: (html: string) => PageConversion;
  /** Path of the same text in the CLTK dump, for the cross-check. */
  cltkPath?: string;
  /**
   * Exact-string fixes applied to the raw HTML before conversion, for
   * typos on the site. Each `from` must occur exactly once.
   */
  patches?: SinglePatch[];
  /**
   * Repeated exact-string fixes applied before `patches` (e.g. legacy
   * Symbol-font bytes or corrupted entities). Each `from` must occur
   * `expectedCount` times.
   */
  replaceAll?: RepeatPatch[];
  /**
   * How to decode raw HTML bytes (`"utf8"` default for legacy works; `"auto"`
   * uses `decodeLatinLibraryHtmlBytes` for Latin-1/Windows-1252 pages).
   */
  encoding?: "utf8" | "auto";
  /**
   * True when this page is a multi-work composite (e.g. `appvergcomp.html`)
   * shared with other works, so onboarding does not stamp a single `workId`
   * onto `manifest[page]`.
   */
  sharedPage?: boolean;
}

interface WorkSpec {
  workId: string;
  author: string;
  title: string;
  /**
   * The page on thelatinlibrary.com that the work is cited from: the text
   * itself for a single-page work, the author's or work's index page for a
   * multi-page one.
   */
  sourceUrl: string;
  textParts: string[];
  citationStyle?: CitationStyle;
  /** Reader page depth, when not one level above the leaf. */
  pageDepth?: number;
  pages: PageSpec[];
}

const BASE_URL = "https://www.thelatinlibrary.com/";
const MIN_CROSS_CHECK = 0.95;
/** Politeness delay between page fetches, to keep the load on the site light. */
const FETCH_DELAY_MS = 2000;

/** Declamationes Maiores on the site: 1-19 except 3, which is lost there. */
const DECLAMATIONS = Array.from({ length: 19 }, (_, i) => i + 1).filter(
  (n) => n !== 3
);
const JUSTIN_BOOKS = Array.from({ length: 44 }, (_, i) => i + 1);
const DIGEST_PATCHES: Record<number, [string, string, string][]> = {
  5: [
    [
      "Dig. 5.3.40.3\n</P>\n\n<p>\nPaulus  ad ed.",
      "Dig. 5.3.40.3\n</P>\n\n<p>\nPaulus 20 ad ed.",
      "book number missing from a repeat of the inscription of 5.3.40",
    ],
  ],
  48: [
    [
      "<B>Dig. 48.1.0. De publicis iudiciis.</B>\n</P>\n\n<P>\n Macer",
      "<B>Dig. 48.1.0. De publicis iudiciis.</B>\n</P>\n\n<P>Dig. 48.1.1</P>\n\n<P>\n Macer",
      "citation of 48.1.1 missing before its inscription",
    ],
  ],
  50: [
    [
      "<B>Dig. 50.1.0. Ad municipalem et de incolis.</B>\n</P>\n\n<P>\nUlpianus",
      "<B>Dig. 50.1.0. Ad municipalem et de incolis.</B>\n</P>\n\n<P>Dig. 50.1.1pr.</P>\n\n<P>\nUlpianus",
      "citation of 50.1.1pr missing before its inscription (50.1.1.1 follows)",
    ],
  ],
};
const DECLAMATION_PATCHES: Record<number, [string, string, string][]> = {
  10: [
    [
      "patri&#151;ignosce deceptae &#152;confessa sum",
      "patri&#151;ignosce deceptae&#151;confessa sum",
      "closing dash typed as &#152; (tilde) instead of &#151;",
    ],
  ],
};
const GAIUS_PATCHES: Record<number, [string, string, string][]> = {
  1: [
    [
      "quasi spor\ufffddhn concepti",
      "quasi sporadhn concepti",
      "corrupted byte in transliterated Greek sporadhn",
    ],
  ],
  3: [
    [
      '"d\ufffdseis; d\ufffds\ufffd, homologeis; homolog\ufffd, pistei keleueis; pistei keleu\ufffd, poi\ufffdseis; poi\ufffds\ufffd"',
      '"doseis; doso, homologeis; homologo, pistei keleueis; pistei keleuo, poieseis; poieso"',
      "corrupted bytes for transliterated Greek ē and ō in 3.93",
    ],
    [
      "\"enthen ar' oinizonto kar\ufffdkomo\ufffdntes Achaioi, alloi men chalk\ufffdi, alloi d' aith\ufffdni sid\ufffdr\ufffdi, alloi de rhinois, alloi d' aut\ufffdisi boessin,\"",
      "\"enthen ar' oinizonto karekomoontes Achaioi, alloi men chalkoi, alloi d' aithoni sideroi, alloi de rhinois, alloi d' auteisi boessin,\"",
      "corrupted bytes for transliterated Greek ē and ō in Il. 7.472-475 (3.141)",
    ],
  ],
};
const JUSTIN_PATCHES: Record<number, [string, string, string][]> = {
  9: [
    [
      "tumulum ei e\ufffddem fecit",
      "tumulum ei eodem fecit",
      "corrupted byte for o in eodem",
    ],
    [
      "a qua p\ufffdlsa Philippi",
      "a qua pulsa Philippi",
      "corrupted byte for u in pulsa",
    ],
  ],
  12: [
    [
      "in Macedoniam divu]garetur",
      "in Macedoniam divulgaretur",
      "] for l in divulgaretur",
    ],
    [
      "Respondit \ufffddignissimum.",
      "Respondit dignissimum.",
      "stray corrupted byte before dignissimum",
    ],
  ],
  13: [
    ["putares; I1 quippe", "putares; 11 quippe", "section number typed as I1"],
    [
      "quod civit\ufffdtem in eiusdem",
      "quod civitatem in eiusdem",
      "corrupted byte for a in civitatem",
    ],
    [
      "Sta\ufffdim igitur exercitu",
      "Statim igitur exercitu",
      "corrupted byte for t in Statim",
    ],
  ],
  14: [
    [
      "duces absumpsistis \ufffd.",
      "duces absumpsistis.",
      "stray corrupted byte after absumpsistis",
    ],
  ],
  18: [
    [
      "patris inludat\ufffd.",
      "patris inludat.",
      "stray corrupted byte after inludat",
    ],
  ],
  21: [
    [
      "<FONT SIZE=2>l0</FONT>",
      "<FONT SIZE=2>10</FONT>",
      "section number typed as l0",
    ],
  ],
  23: [
    [
      "inde Romanis peric\ufffdlosum",
      "inde Romanis periculosum",
      "corrupted byte for u in periculosum",
    ],
  ],
  24: [
    [
      "convenere. 8, Prius",
      "convenere. 8 Prius",
      "stray comma after a section number",
    ],
    [
      "quasi bella non diff\ufffdcilius",
      "quasi bella non difficilius",
      "corrupted byte for i in difficilius",
    ],
  ],
  28: [
    [
      "supervenit<FONT size=2>8</FONT>",
      "supervenit <FONT size=2>8</FONT>",
      "no space before a section number",
    ],
  ],
  29: [
    [
      "rex I1lyriorum",
      "rex Illyriorum",
      "digit 1 for the letter l in Illyriorum",
    ],
  ],
  31: [
    [
      "decernunt ducemqu\ufffd praetorem",
      "decernunt ducemque praetorem",
      "corrupted byte for e in ducemque",
    ],
  ],
  43: [
    [
      "quas Graeci \ufffdsceptra dixere",
      "quas Graeci sceptra dixere",
      "stray corrupted byte before sceptra",
    ],
  ],
  44: [["LIBER XIVL", "LIBER XLIV", "book number misprinted as XIVL"]],
};

const WORKS: WorkSpec[] = [
  {
    workId: "thelatinlibrary-augustus-resgestae",
    author: "Augustus",
    title: "Res Gestae Divi Augusti",
    sourceUrl: BASE_URL + "resgestae.html",
    textParts: ["chapter"],
    pages: [
      {
        page: "resgestae.html",
        convert: convertBracketedChapters,
        cltkPath: "resgestae.txt",
      },
    ],
  },
  {
    workId: "thelatinlibrary-quintilian-declamationesmaiores",
    // Grouped with the Institutio Oratoria; the attribution is ancient but
    // doubtful, as the title page of every edition notes.
    author: "Quintilian",
    title: "Declamationes Maiores",
    sourceUrl: BASE_URL + "quintilian.html",
    textParts: ["declamation", "section"],
    pages: DECLAMATIONS.map((n) => ({
      page: `quintilian/quintilian.decl.mai${n}.shtml`,
      convert: (html: string) => convertDeclamation(html, n),
      cltkPath: `quintilian/quintilian.decl.mai${n}.txt`,
      patches: DECLAMATION_PATCHES[n],
    })),
  },
  {
    workId: "thelatinlibrary-justin-epitoma",
    author: "Justin",
    title: "Epitoma Historiarum Philippicarum Pompei Trogi",
    sourceUrl: BASE_URL + "justin.html",
    // Sections are not used: the site's section numbers are missing from
    // books 1-7 and 13 and inconsistent elsewhere (see justin.ts).
    textParts: ["book", "chapter"],
    pages: [
      {
        page: "justin/praefatio.html",
        convert: convertJustinPraefatio,
        cltkPath: "justin/praefatio.txt",
      },
      ...JUSTIN_BOOKS.map((n) => ({
        page: `justin/${n}.html`,
        convert: (html: string) => convertJustinBook(html, n),
        cltkPath: `justin/${n}.txt`,
        patches: JUSTIN_PATCHES[n],
      })),
    ],
  },
  {
    workId: "thelatinlibrary-gaius-institutiones",
    author: "Gaius",
    title: "Institutiones",
    sourceUrl: BASE_URL + "gaius.html",
    textParts: ["commentarius", "section"],
    citationStyle: "roman_law",
    pages: [1, 2, 3, 4].map((n) => ({
      page: `gaius${n}.html`,
      convert: (html: string) => convertGaiusCommentary(html, n),
      cltkPath: `gaius${n}.txt`,
      patches: GAIUS_PATCHES[n],
    })),
  },
  {
    workId: "thelatinlibrary-justinian-digesta",
    author: "Justinian",
    title: "Digesta",
    sourceUrl: BASE_URL + "justinian.html",
    textParts: ["book", "title", "lex", "paragraph"],
    citationStyle: "roman_law",
    // One reader page per title, not per law (about 9,000 laws).
    pageDepth: 2,
    pages: Array.from({ length: 50 }, (_, i) => i + 1).map((n) => ({
      page: `justinian/digest${n}.shtml`,
      convert: (html: string) => convertDigestBook(html, n),
      cltkPath: `justinian/digest${n}.txt`,
      patches: DIGEST_PATCHES[n],
    })),
  },
  {
    workId: "thelatinlibrary-trogus-prologi",
    author: "Pompeius Trogus",
    title: "Prologi Historiarum Philippicarum",
    sourceUrl: BASE_URL + "justin/prologi.html",
    textParts: ["book"],
    pages: [
      {
        page: "justin/prologi.html",
        convert: convertTrogusPrologi,
        cltkPath: "justin/prologi.txt",
      },
    ],
  },
  // Verified pre-1931 edition: C. H. Weise (Leipzig, Otto Holtze, 1843).
  {
    workId: "thelatinlibrary-pliny-panegyricus",
    author: "Pliny the Younger",
    title: "Panegyricus",
    sourceUrl: BASE_URL + "pliny.panegyricus.html",
    textParts: ["chapter"],
    pages: [
      {
        page: "pliny.panegyricus.html",
        convert: (html: string) =>
          convertBoldRomanChapters(html, { label: "Panegyricus" }),
        patches: PLINY_PANEGYRICUS_PATCHES,
      },
    ],
  },
  // Verified pre-1931 edition: F. Krohn (Leipzig, Teubner, 1922).
  {
    workId: "thelatinlibrary-frontinus-deaquaeductu",
    author: "Frontinus",
    title: "De Aquaeductu Urbis Romae",
    sourceUrl: BASE_URL + "frontinus.html",
    textParts: ["chapter"],
    pages: [
      {
        page: "frontinus/aqua1.shtml",
        encoding: "auto",
        convert: (html: string) =>
          convertIntegerChapters(html, {
            startChapter: 1,
            label: "De Aquaeductu I",
            trailingLegendHeading: "SIGNORUM CONSPECTUS:",
          }),
        replaceAll: FRONTINUS_AQUA_REPLACE_ALL[1],
        patches: FRONTINUS_AQUA_PATCHES[1],
      },
      {
        page: "frontinus/aqua2.shtml",
        encoding: "auto",
        convert: (html: string) =>
          convertIntegerChapters(html, {
            startChapter: 64,
            label: "De Aquaeductu II",
          }),
        replaceAll: FRONTINUS_AQUA_REPLACE_ALL[2],
        patches: FRONTINUS_AQUA_PATCHES[2],
      },
    ],
  },
  // Verified pre-1931 edition: B. Bunte (Leipzig, Teubner, 1875).
  {
    workId: "thelatinlibrary-hyginus-deastronomia",
    author: "Hyginus",
    title: "De Astronomia",
    sourceUrl: BASE_URL + "hyginus.html",
    textParts: ["book", "chapter"],
    pages: [1, 2, 3, 4].map((n) => ({
      page: `hyginus/hyginus${n}.shtml`,
      convert: (html: string) =>
        convertBoldRomanChapters(html, {
          book: n,
          allowLeadingPr: n === 1 || n === 2,
        }),
      patches: HYGINUS_ASTRONOMIA_PATCHES[n],
    })),
  },
  // Verified pre-1931 edition: P. Thomas (Leipzig, Teubner, 1908).
  {
    workId: "thelatinlibrary-apuleius-dedeosocratis",
    author: "Apuleius",
    title: "De Deo Socratis",
    sourceUrl: BASE_URL + "apuleius/apuleius.deosocratis.shtml",
    textParts: ["chapter"],
    pages: [
      {
        page: "apuleius/apuleius.deosocratis.shtml",
        convert: (html: string) =>
          convertBoldRomanChapters(html, { label: "De Deo Socratis" }),
        patches: APULEIUS_DE_DEO_SOCRATIS_PATCHES,
      },
    ],
  },
  // Verified pre-1931 edition: P. Thomas (Leipzig, Teubner, 1908).
  {
    workId: "thelatinlibrary-apuleius-demundo",
    author: "Apuleius",
    title: "De Mundo",
    sourceUrl: BASE_URL + "apuleius/apuleius.mundo.shtml",
    textParts: ["chapter"],
    pages: [
      {
        page: "apuleius/apuleius.mundo.shtml",
        convert: (html: string) =>
          convertBoldRomanChapters(html, {
            label: "De Mundo",
            allowLeadingPr: true,
          }),
        patches: APULEIUS_DE_MUNDO_PATCHES,
      },
    ],
  },
  // Verified pre-1931 editions: Book 1 I. van Wageningen (Teubner, 1915);
  // Books 2–5 A. E. Housman editio maior (1912, 1916, 1920, 1930).
  {
    workId: "thelatinlibrary-manilius-astronomica",
    author: "Marcus Manilius",
    title: "Astronomica",
    sourceUrl: BASE_URL + "manilius.html",
    textParts: ["book", "line"],
    pages: [1, 2, 3, 4, 5].map((n) => ({
      page: `manilius${n}.html`,
      convert: (html: string) =>
        convertVersePage(html, {
          book: n,
          lineNumbering: n === 1 ? "inline_brackets" : "marginal_font",
          // Source marks transposed [724] on phys 722, but omits [721] (phys 724)
          // and [726] (phys 727) where sequential numbering resumes.
          ...(n === 1 ? { lineIdOverrides: { 724: "721", 727: "726" } } : {}),
        }),
      patches: MANILIUS_PATCHES[n],
    })),
  },
  // Verified pre-1931 edition: E. Wölfflin (Leipzig, Teubner, 1854/1873).
  {
    workId: "thelatinlibrary-ampelius-libermemorialis",
    author: "Lucius Ampelius",
    title: "Liber Memorialis",
    sourceUrl: BASE_URL + "ampelius.shtml",
    textParts: ["chapter"],
    pages: [
      {
        page: "ampelius.shtml",
        convert: (html: string) =>
          convertBoldRomanChapters(html, {
            label: "Liber Memorialis",
            allowLeadingPr: true,
            allowBracketedRoman: true,
          }),
        patches: AMPELIUS_PATCHES,
      },
    ],
  },
  // Verified pre-1931 19th-century archaizing edition (pre-Kurfess).
  // Preserves TheLatinLibrary's traditional manuscript order: Epistola I
  // (sall.ep1.html, 13 chs.) then Epistola II (sall.ep2.html, 8 chs.).
  {
    workId: "thelatinlibrary-pseudosallust-epistulaeadcaesarem",
    author: "Pseudo-Sallust",
    title: "Epistulae ad Caesarem",
    sourceUrl: BASE_URL + "sall.html",
    textParts: ["letter", "chapter"],
    pages: [
      {
        page: "sall.ep1.html",
        encoding: "auto",
        convert: (html: string) =>
          convertBoldRomanChapters(html, {
            book: 1,
            label: "Epistula I",
            allowPlainRoman: true,
          }),
        patches: PSEUDO_SALLUST_PATCHES[1],
      },
      {
        page: "sall.ep2.html",
        convert: (html: string) =>
          convertBoldRomanChapters(html, {
            book: 2,
            label: "Epistula II",
            allowPlainRoman: true,
          }),
        patches: PSEUDO_SALLUST_PATCHES[2],
      },
    ],
  },
  // Verified pre-1931 Appendix Vergiliana / Poetae Latini Minores anthology.
  {
    workId: "thelatinlibrary-appendixvergiliana-aetna",
    author: "Appendix Vergiliana",
    title: "Aetna",
    sourceUrl: BASE_URL + "appvergcomp.html",
    textParts: ["line"],
    pages: [
      {
        page: "appvergcomp.html",
        sharedPage: true,
        convert: (html: string) =>
          convertVersePage(html, { sectionHeading: "AETNA" }),
      },
    ],
  },
  // Verified pre-1931 Appendix Vergiliana / Poetae Latini Minores anthology.
  {
    workId: "thelatinlibrary-appendixvergiliana-derosisnascentibus",
    author: "Appendix Vergiliana",
    title: "De Rosis Nascentibus",
    sourceUrl: BASE_URL + "appvergcomp.html",
    textParts: ["line"],
    pages: [
      {
        page: "appvergcomp.html",
        sharedPage: true,
        convert: (html: string) =>
          convertVersePage(html, { sectionHeading: "DE ROSIS NASCENTIBVS" }),
      },
    ],
  },
  // Verified pre-1931 Appendix Vergiliana / Poetae Latini Minores anthology.
  {
    workId: "thelatinlibrary-appendixvergiliana-priapeumquidhocnoviest",
    author: "Appendix Vergiliana",
    title: "Priapeum 'Quid Hoc Novi Est?'",
    sourceUrl: BASE_URL + "appvergcomp.html",
    textParts: ["line"],
    pages: [
      {
        page: "appvergcomp.html",
        sharedPage: true,
        convert: (html: string) =>
          convertVersePage(html, {
            sectionHeading: "PRIAPEVM 'QVID HOC NOVI EST?'",
          }),
      },
    ],
  },
  // Verified pre-1931 Nepos fragments text (Part I only; excludes Part II).
  {
    workId: "thelatinlibrary-cornelia-epistula",
    author: "Cornelia",
    title: "Epistula",
    sourceUrl: BASE_URL + "nepos/nepos.fragmenta.shtml",
    textParts: ["fragment"],
    pages: [
      {
        page: "nepos/nepos.fragmenta.shtml",
        sharedPage: true,
        convert: (html: string) =>
          convertSlicedFragments(html, {
            label: "Cornelia Epistula",
            startHeadingPrefix: "I. Verba ex epistula Corneliae",
            stopHeadingPrefix: "II. ",
          }),
      },
    ],
  },
  // Verified pre-1931 edition: F. Bücheler (1893) / C. L. Roth (Teubner, 1904).
  {
    workId: "thelatinlibrary-probus-vitapersii",
    author: "Marcus Valerius Probus",
    title: "Vita Persii",
    sourceUrl: BASE_URL + "suetonius/suet.persius.html",
    textParts: ["chapter", "section"],
    pages: [
      {
        page: "suetonius/suet.persius.html",
        convert: (html: string) =>
          convertParagraphSections(html, {
            prefixId: "1",
            label: "Vita Persii",
          }),
        patches: PROBUS_VITA_PERSII_PATCHES,
      },
    ],
  },
];

interface ManifestEntry {
  url: string;
  retrieved: string;
  sha256: string;
  workId: string;
  provenance: "noStatement" | "statementFound";
  provenanceStatements: string[];
  checks: string[];
}

/** Retrieval record written next to each raw page when it is fetched. */
interface RawMeta {
  url: string;
  retrieved: string;
}

async function loadRaw(root: string, page: string, refetch: boolean) {
  const rawPath = path.join(root, "raw", page);
  const metaPath = `${rawPath}.meta.json`;
  if (!refetch && fs.existsSync(rawPath) && fs.existsSync(metaPath)) {
    const meta: RawMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    return { bytes: fs.readFileSync(rawPath), retrieved: meta.retrieved };
  }
  const url = BASE_URL + page;
  console.log(`Fetching ${url}`);
  await new Promise((r) => setTimeout(r, FETCH_DELAY_MS));
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`GET ${url} failed: ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const meta: RawMeta = {
    url,
    retrieved: new Date().toISOString().slice(0, 10),
  };
  fs.mkdirSync(path.dirname(rawPath), { recursive: true });
  fs.writeFileSync(rawPath, bytes);
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
  return { bytes, retrieved: meta.retrieved };
}

async function onboard(
  root: string,
  spec: WorkSpec,
  refetch: boolean,
  cltkDir?: string
) {
  const rows: TheLatinLibraryWork["rows"] = [];
  const manifestUpdates: Record<string, ManifestEntry> = {};
  const retrievedDates = new Set<string>();
  const workHash = createHash("sha256");
  for (const pageSpec of spec.pages) {
    const { bytes, retrieved } = await loadRaw(root, pageSpec.page, refetch);
    retrievedDates.add(retrieved);
    workHash.update(bytes);
    const label = pageSpec.page;
    let html =
      pageSpec.encoding === "auto"
        ? decodeLatinLibraryHtmlBytes(bytes)
        : bytes.toString("utf8");
    const patchChecks: string[] = [];
    for (const [from, to, expectedCount, why] of pageSpec.replaceAll ?? []) {
      const count = html.split(from).length - 1;
      if (count !== expectedCount) {
        throw new Error(
          `${label}: replaceAll '${from}' matched ${count} times (expected ${expectedCount}).`
        );
      }
      html = html.replaceAll(from, to);
      patchChecks.push(`replaceAll (${count}x): '${from}' -> '${to}' (${why})`);
    }
    for (const [from, to, why] of pageSpec.patches ?? []) {
      const count = html.split(from).length - 1;
      if (count !== 1) {
        throw new Error(`${label}: patch '${from}' matched ${count} times.`);
      }
      html = html.replace(from, to);
      patchChecks.push(`patch: '${from}' -> '${to}' (${why})`);
    }
    let result: PageConversion;
    try {
      result = pageSpec.convert(html);
    } catch (e) {
      throw new Error(`${label}: ${e instanceof Error ? e.message : e}`, {
        cause: e,
      });
    }

    const provenanceStatements = findProvenanceStatements(result.bodyText);
    if (provenanceStatements.length > 0) {
      throw new Error(
        `${label}: page names a source/edition; review before onboarding:\n  ${provenanceStatements.join(
          "\n  "
        )}`
      );
    }
    const checks = [
      ...patchChecks,
      ...result.report,
      "provenance: no edition, copyright or permission statement",
    ];
    if (cltkDir !== undefined && pageSpec.cltkPath !== undefined) {
      const reference = fs.readFileSync(
        path.join(cltkDir, pageSpec.cltkPath),
        "utf8"
      );
      const { oursInRef, refInOurs } = crossCheck(result.rows, reference);
      const line = `cltk: ${(oursInRef * 100).toFixed(
        1
      )}% of our 5-grams in CLTK, ${(refInOurs * 100).toFixed(
        1
      )}% of CLTK's in ours`;
      if (oursInRef < MIN_CROSS_CHECK) {
        throw new Error(`${label}: cross-check failed (${line})`);
      }
      checks.push(line);
    }
    rows.push(...result.rows);
    if (!pageSpec.sharedPage) {
      manifestUpdates[pageSpec.page] = {
        url: BASE_URL + pageSpec.page,
        retrieved,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        workId: spec.workId,
        provenance: "noStatement",
        provenanceStatements,
        checks,
      };
    }
  }

  const work: TheLatinLibraryWork = {
    workId: spec.workId,
    author: spec.author,
    title: spec.title,
    source: {
      url: spec.sourceUrl,
      retrieved: [...retrievedDates].sort().at(-1)!,
      sha256: workHash.digest("hex"),
      statedEdition: null,
    },
    textParts: spec.textParts,
    rows,
  };
  if (spec.citationStyle !== undefined) work.citationStyle = spec.citationStyle;
  if (spec.pageDepth !== undefined) work.pageDepth = spec.pageDepth;
  // Work-level checks (unique ids, valid depths, every row on a reader page)
  // are the processor's own; run them now so a bad conversion never lands.
  convertTheLatinLibraryWork(work);
  // The corpus needs a short code for multi-word author names.
  toAuthorCode(work.author);

  const worksDir = path.join(root, "works");
  fs.mkdirSync(worksDir, { recursive: true });
  fs.writeFileSync(
    path.join(worksDir, `${spec.workId}.json`),
    JSON.stringify(work, null, 1) + "\n"
  );
  const manifestPath = path.join(root, "manifest.json");
  const manifest: Record<string, ManifestEntry & Record<string, unknown>> =
    fs.existsSync(manifestPath)
      ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
      : {};
  for (const [page, entry] of Object.entries(manifestUpdates)) {
    manifest[page] = {
      ...manifest[page],
      ...entry,
    };
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  console.log(
    `${spec.workId}: ${spec.pages.length} page(s) -> ${work.rows.length} rows`
  );
  for (const [page, entry] of Object.entries(manifestUpdates)) {
    if (spec.pages.length <= 3) {
      console.log(`  ${page}`);
      entry.checks.forEach((c) => console.log(`    ✓ ${c}`));
    }
  }
  const reviews = Object.values(manifestUpdates).flatMap((e) =>
    e.checks.filter((c) => c.startsWith("review:"))
  );
  reviews.forEach((r) => console.log(`  ? ${r}`));
  if (spec.pages.length > 3) {
    const cltk = Object.values(manifestUpdates)
      .flatMap((e) => e.checks.filter((c) => c.startsWith("cltk:")))
      .map((c) => Number(/([\d.]+)% of our/.exec(c)?.[1]));
    console.log(
      `  ✓ all ${spec.pages.length} pages passed structure, text-loss and provenance checks`
    );
    if (cltk.length > 0) {
      console.log(
        `  ✓ cltk: min ${Math.min(...cltk).toFixed(
          1
        )}% of our 5-grams in CLTK across ${cltk.length} pages`
      );
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const refetch = args.includes("--refetch");
  const cltkIdx = args.indexOf("--cltk");
  const cltkDir = cltkIdx >= 0 ? args[cltkIdx + 1] : undefined;
  const ids = args.filter(
    (a, i) => !a.startsWith("--") && args[i - 1] !== "--cltk"
  );
  const root = envVar(THE_LATIN_LIBRARY_ROOT_ENV);
  const specs =
    ids.length === 0 ? WORKS : WORKS.filter((w) => ids.includes(w.workId));
  if (specs.length === 0) {
    throw new Error(`No known work for: ${ids.join(", ")}`);
  }
  for (const spec of specs) {
    await onboard(root, spec, refetch, cltkDir);
  }
}

void main();
