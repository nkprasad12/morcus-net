# PHI 5.3 Extractor, JSON v2 Schema & `process_phi_json.ts` Design

**Status:** Finalized (`[LGTM]` from `@design-reviewer` Opus 5.5 High; ready for Phase 0B–0C implementation upon approval)
**Scope:** Designing the clean v2 JSON contract between `nkprasad12/pybycus` (running offline against the physical PHI 5.3 CD-ROM), `nkprasad12/phi-public-domain-json` (`$PHI_JSON_ROOT`), and Morcus's TypeScript ingestion pipeline (`process_phi_json.ts`, `process_work.ts`, `work_preprocessor.ts`) to cleanly onboard up to **404 net-new public-domain PHI CD works (`866,349` words; `394` strictly `<= 1930` [`839,588` w] + `10` `PD_REPRINT` pending verification [`26,761` w]; excluding inline-quoted `1017.017`)** plus regenerate the **2 already-onboarded PHI works** (`lat1348.001` Suetonius _De Vita Caesarum_ & `lat1017.016` Seneca _Naturales Quaestiones_) — **`396` works (`394 + 2`) on the initial `--strict-only` extraction** (`397` if including `1017.017`), and up to `406`–`407` across **32 distinct `.IDT` schemes** if the 10 reprints are later verified.
**Companion docs:** [PHI_PARITY_PLAN.md](PHI_PARITY_PLAN.md), [PHI_CANON_SURVEY.md](PHI_CANON_SURVEY.md), [OUTPUT_MODEL.md](OUTPUT_MODEL.md)

---

## 1. Core Architectural Decisions

### 1.1 Do We Need Backwards Compatibility with v1 `RawPhiJson`? **No.**

Legacy `RawPhiJson` (`src/common/library/process_phi_json.ts:12–21`) currently serves **only 2 files** in `nkprasad12/phi-public-domain-json` (neither of which is in the 405 missing-work allowlist):

- `lat1348.001.json` — Suetonius, _De Vita Caesarum_ (Ihm 1908; `.IDT`: `life/chapter/section/line`, the 32nd scheme)
- `lat1017.016.json` — Seneca, _Naturales Quaestiones_ (Oltramare 1929; `.IDT`: `book/chapter/section/line`)

Both files have **live Greek corruption bugs** from pre-fix `pybycus` (e.g., `*)ορέστησ`, `τυραννίδοσ`, `*)ενοσίχθονα`) and encode citation IDs using a brittle 4-tuple permutation (`[w, z, y, x]` → `[id[0], id[3], id[2]]`) with hardcoded `textParts = ["Book", "Chapter", "Section"]`.

Because we own both the physical PHI 5.3 CD-ROM and the upstream commit pin in `upstream_sources.lock.json`, we **regenerate those 2 works cleanly in v2** and **delete the v1 codepath entirely** in the same pin-bump PR. Zero dual-schema complexity, zero legacy `[w, z, y, x]` permutation debt.

### 1.2 Where Should the Python / TypeScript Boundary Sit? (`raw/` → `works/` Split)

Two constraints shape the architecture:

1. **The physical PHI 5.3 CD-ROM lives offline on a personal machine**, while `morcus-net` development and CI builds happen on Cloudtop without the disc (and without Python in `morcus-net` build/CI).
2. **True losslessness requires keeping raw Beta Code and `.IDT` descriptor levels (`0xe3`, `0xfa`, `0xe4`, `0xec`)** until escape decoding (`%1`, `#11xx`, `@8`, `<>`) and semantic mapping (`{0}`/`{1}`/`{43}`) are fully verified — without bloating every work JSON consumed by TypeScript with duplicated raw + decoded text.

**Decision: Mirror `nkprasad12/TheLatinLibrary`'s `raw/` → `works/` two-layer repository layout inside `nkprasad12/phi-public-domain-json`:**

```text
phi-public-domain-json/
  README.md
  manifest.json                 # extraction timestamp, pybycus commit SHA, allowlist & escape stats
  raw/                          # Stage 1 (extracted ONCE on personal machine from CD; strictly <= 1930 PD only!)
    lat0002.001.json            #   lossless: raw Beta Code lines + .IDT-sliced IDs + descriptor dict (0xe3/0xfa/etc.)
    ...
    lat1348.001.json
    lat1017.016.json
  works/                        # Stage 2 (generated deterministically on Cloudtop from raw/ via pybycus; read by TS!)
    lat0002.001.json            #   clean NFC Unicode + structural scope/font spans (no raw Beta Code bloat)
    ...
```

**Why this beats every single-layer alternative:**

- **1 single personal-machine CD extraction ever**: Stage 1 (`extract_phi_raw.py --strict-only` = `396` strictly `<= 1930` PD works: `394` net-new + `2` regenerated, excluding `1017.017` and the `10` `PD_REPRINT` works until verified) requires **zero** finalized escape tables or semantic policies — it adds a raw non-decoding read path (`read_raw_string()` / `decode=False`) in `pybycus` (`File.read_string` / `read_nstring`), hard-filters against `phi_cd_pd_allowlist.json`, asserts `distinct == 1` before dropping any constant out-of-`desc` ID level, dumps lossless `raw/latXXXX.YYY.json`, and also dumps the matching raw `LAT9999.TXT` bibliography lines (`rawBib`) so `%19` en-dash decoding can be verified/redone on Cloudtop without the CD.
- **100% Cloudtop iteration for both `pybycus` decoding and Morcus TS ingestion**: Once `raw/` is pushed to GitHub (100% public-domain `<= 1930` texts), Stage 2 replays `BetaCode` state in order per work (starting from `reset()` — alphabet, quote polarity, scopes, fonts) to generate `works/*.json` deterministically. `manifest.json` records the `pybycus` commit SHA, and each pin bump runs a regenerate-and-diff reproducibility check.
- **Zero Python in `morcus-net` builds and zero `walkDir` root-JSON trap**: `processPhiJson()` reads exclusively from `path.join(root, "works")` (sorted deterministically, throwing if missing), matching `process_thelatinlibrary.ts:241–260`.
- **No noisy per-file timestamps**: `extractedAt` and `pybycusCommit` live once in `manifest.json`, keeping `git diff` across `raw/` and `works/` completely clean.

---

## 2. Clean v2 Schemas (`raw/` and `works/`)

### 2.1 Stage 1: Lossless Raw PD Dump (`raw/latXXXX.YYY.json`)

```ts
export interface PhiEditionInfo {
  publishedTitle: string;
  editor: string;
  publishedYear: number;
  /** Raw undecoded Beta Code bibliography line from `LAT9999.TXT` (present in `raw/` so `%19` can be decoded on Cloudtop). */
  rawBib?: string;
  /** Clean Unicode bibliography string (dashes preserved; `%19` decoded in Stage 2). */
  sourceEdition: string;
  pdStatus: "PD_STRICT" | "PD_REPRINT";
}

/**
 * Lossless line record dumped directly from the PHI 5.3 CD-ROM by `extract_phi_raw.py`.
 * Optional 3rd tuple element carries active descriptor levels (>= 0xe0, e.g. `"0xe3"`, `"0xfa"`)
 * only when present/changed so no CD metadata is ever discarded.
 */
export type PhiRawBetaLine =
  | [id: string[], rawBeta: string]
  | [id: string[], rawBeta: string, desc: Record<string, string>];

export interface PhiRawDumpJson {
  schemaVersion: 2;
  layer: "raw";
  workId: string; // e.g. "phi-json-lat0684.001"
  authorCode: string; // 4-digit, e.g. "0684"
  workCode: string; // 3-digit, e.g. "001"
  author: string;
  title: string;
  edition: PhiEditionInfo;
  /** `.IDT` `desc` citation level names ordered largest -> smallest, e.g. ["book", "chapter", "line"]. */
  idtLevels: string[];
  /** Whether `.IDT` marks this work as document-type (level 0 -> 0xd). */
  isDocument?: true;
  lines: PhiRawBetaLine[];
}
```

### 2.2 Stage 2: Decoded Work JSON (`works/latXXXX.YYY.json`, Consumed by `process_phi_json.ts`)

Rather than baking Morcus-specific semantic booleans (`editorial`, `serviusAuctus`) into Python, Stage 2 emits **pure structural PHI scope/font codes** (`scopes`, `font`) and lets TypeScript map those codes to Morcus policy (`kind="editorial"`, `kind="servius-auctus"`, `rend="..."`):

```ts
/** Structural PHI Beta Code brace scope numbers (0 = bare {}/{0}, 1 = {1}, 43 = {43} Servius Auctus). */
export type PhiScopeCode = 0 | 1 | 43;

/** Structural PHI Beta Code font/style codes (1 = &1 bold, 3 = &3 italic, 7 = &7 smallcaps, "overline" = <0>). */
export type PhiFontCode = 1 | 3 | 7 | "overline";

/**
 * Decoded inline text segment carrying structural PHI scope/font state.
 * Orthogonal fields preserve arbitrary nesting (e.g., `&7` lemma inside `{43}` Servius Auctus).
 */
export interface PhiDecodedSpan {
  text: string;
  /** Active enclosing `{N` ... `}N` scope numbers, sorted ascending (e.g. `[43]`, `[1]`, `[1, 43]`). */
  scopes?: PhiScopeCode[];
  /** Active font/style codes (e.g. `[7]`, `[1]`, `["overline"]`). */
  fonts?: PhiFontCode[];
}

/** Fast path: plain string when no scopes/fonts are active on a line (>90% of lines). */
export type PhiLineContent = string | (string | PhiDecodedSpan)[];

export type PhiDecodedLine =
  | [id: string[], content: PhiLineContent]
  | [id: string[], content: PhiLineContent, desc: Record<string, string>];

export interface PhiWorkJson {
  schemaVersion: 2;
  layer: "work";
  workId: string;
  authorCode: string;
  workCode: string;
  author: string;
  title: string;
  edition: PhiEditionInfo;
  idtLevels: string[];
  lines: PhiDecodedLine[];
}
```

### Why Structural Codes in `works/` + Policy in TS Is Superior

1. **Zero policy lock-in in Python**: If we later decide `{0}` (marginalia) should render differently from `{1}` (witness attributions) — or inspect `desc["0xe3"]` / `desc["0xfa"]` for fragment sources — we change 3 lines in `process_phi_json.ts` without even regenerating `works/`!
2. **Exact raw IDs preserved**: Python keeps raw PHI IDs (including `t`, `t1`, `<N>t`, `10-11`) and fails fast on any non-numeric ID tag not in an explicit audited allowlist (`t\d*`, `\d+t`, `pr`, `ar\d*`, `dub`, `sa`, `inc`, ranges, suffixes, named divisions).
3. **Zero pagination policy in JSON**: Pagination (`cardStarts`, `pageDepth`), `boundaryCarry`, `textParts` overrides (e.g., Suetonius `"Life"` → `"Book"` to preserve existing labels), and the 2 non-contiguous ID resolutions live in `PHI_WORK_CONFIG` in `process_phi_json.ts`.

---

## 3. Complete Beta Code Escape Decoder Specification (Stage 2 in `pybycus`)

Across all **405 allowlisted PD works** (`morcus-labs/data/phi-cd-metadata.json`), the escape inventory is closed and finite. Stage 2 runs on Cloudtop over `raw/*.json` (so every verification item below can be inspected directly on Cloudtop once `raw/` is pushed!).

### 3.1 Stateful Block/Font Escapes (Tracked Across Lines, Reset per Work & Validated per Top-Level Division)

| Escape                  |        Occurrences (405 PD wks) | Structural Stage 2 Output                          | TypeScript Morcus Policy                                                                                                                             | Corpus Indexed? |
| :---------------------- | ------------------------------: | :------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------: |
| `{43` … `}43`           | `7,878` pairs (3 Servius works) | `scopes: [..., 43]`                                | `<span kind="servius-auctus">`                                                                                                                       |     **Yes**     |
| `{1` … `}1`             |       `1,943` pairs (355 works) | `scopes: [..., 1]`                                 | `<span kind="editorial">`                                                                                                                            |     **No**      |
| `{` / `{0` … `}` / `}0` |          `105` pairs (12 works) | `scopes: [..., 0]`                                 | `<span kind="editorial">`                                                                                                                            |     **No**      |
| `&` / `&0`              |           `25,959×` (104 works) | Switch to Roman Latin (clears `fonts` `1`/`3`/`7`) | plain text                                                                                                                                           |       Yes       |
| `&7`                    |            `21,562×` (49 works) | `fonts: [..., 7]`                                  | `<span rend="smallcaps">`                                                                                                                            |     **Yes**     |
| `&1`                    |             `3,543×` (27 works) | `fonts: [..., 1]`                                  | `<span rend="bold">`                                                                                                                                 |     **Yes**     |
| `&3`                    |                            `1×` | `fonts: [..., 3]`                                  | `<span rend="italic">`                                                                                                                               |     **Yes**     |
| `<0` … `>0`             |           `29` pairs (12 works) | `fonts: [..., "overline"]`                         | `<span rend="overline">`                                                                                                                             |     **Yes**     |
| `"`                     |            `12,640×` (12 works) | Balanced typographic quotes                        | Reset & warn/validate quote polarity at top-level division boundaries (book/poem) so one unbalanced `"` in Servius can't invert the rest of the work |       Yes       |

- Switching to Greek (`$`) clears active Latin font styles (`1`/`3`/`7`) so Greek quotations inside small-caps lemmas don't inherit Latin `smallcaps`.
- Track `{N` scopes in a stack/set keyed by scope number; assert/log any unclosed scope at work end.

### 3.2 Inline Symbol & Diacritic Escapes (`%`, `#`, `@`, `[`/`]`)

| Escape                                                                                                       |                                               Occurrences | Target Unicode / Behavior                                     | Verification Action (on Cloudtop over `raw/`)                                                                                                                 |
| :----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------: | :------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `%1`                                                                                                         | `1,792×` (Festus `1,025`, _Vidularia_ `523`, Asper `163`) | `\u0323` (Combining Dot Below, underdot for uncertain letter) | Verified in Stage 2 (`raw/lat1236.001.json` & `raw/lat0119.021.json`)                                                                                         |
| `%` / `%0`                                                                                                   |                                        `1,063×` (103 wks) | `†` (`U+2020`, obelus/crux)                                   | Spot-check in `raw/`                                                                                                                                          |
| `%19`                                                                                                        |                                             `LAT9999.TXT` | `–` (`U+2013`, en-dash; fixes `"Vols. 12"` / `"18781884"`)    | Verify against `LAT9999.TXT`                                                                                                                                  |
| `%40` / `%41`                                                                                                |      `417×` / `335×` (Lucilius `605`, Terentianus Maurus) | `⏑` (`U+23D1`) / `–` (`U+2013`)                               | Spot-check Lucilius scansion                                                                                                                                  |
| `%146`                                                                                                       |                `101×` (_Vidularia_ `89`, Varro _LL_ `10`) | `·` (`U+00B7`, middle dot)                                    | Spot-check _Vidularia_                                                                                                                                        |
| `%27` / `%26`                                                                                                |                                             `15×` / `10×` | Combining breve `\u0306` / combining macron `\u0304` (NFC)    | Verify char ordering                                                                                                                                          |
| Rare `%` (`%150` `9×`, `%46` `7×`, `%145` `7×`, `%45` `3×`, `%149` `3×`, `%42` `2×`, `%3` `1×`, `%160` `1×`) |                                               `33×` total | `\|`, `⏔`, `–́`, `⏓`, `\u0328`, `⏕`, `/`, verify `%160`        | Inspect `%3` & `%160` in `raw/`                                                                                                                               |
| `#1100`–`#1136`                                                                                              |       `145×` (Maecianus `110`, Celsus `12`, Servius `12`) | Latin metrological/fractional signs                           | Verify exact mapping against `raw/lat1285.001.json` & 1908 scan                                                                                               |
| `#150` / `#2` / `#209`                                                                                       |                                       `12×` / `6×` / `1×` | `∞` (`U+221E`) / `ϛ` / `☾` (`U+263E`)                         | Spot-check Hyginus Grom. `#2`                                                                                                                                 |
| `@` / `@1` / `@8` / `@6`                                                                                     |                           `58,467` / `4,950` / `70` / `1` | Strip `@`/`@1`; emit space on `@8`/`@6` if separating tokens  | Spot-check `raw/lat1285.001.json` `@8`                                                                                                                        |
| `[` / `]`, `[2` / `]2`                                                                                       |                                       `13,728` / `14,000` | Already mapped (`[`/`]`, `\u27E8`/`\u27E9`)                   | **Also fix pre-existing `pybycus` typos** `ESCAPE_LSQUARE[13]` (`"$3"`) & `ESCAPE_RSQUARE[10]` (`"["`), and fail fast on any `[N`/`]N` other than `0` and `2` |

---

## 4. TypeScript Pipeline Design (`process_phi_json.ts`, `process_work.ts`, `work_preprocessor.ts`)

### 4.1 `.IDT` → Morcus `textParts` Mapping (Single-Pass Rule on Raw Leaf)

Morcus's V2 reader (`work_preprocessor.ts:806–819`) and `divideWork` (`process_work.ts:1758`) detect verse via `textParts.at(-1).toLowerCase() === "line"` (note: `isLineOnly` and `divideWork` currently compare case-sensitively to `"line"` — normalize both to `.toLowerCase() === "line"`). PHI `.IDT` uses the opposite terminology (`"line"` = physical prose line, `"verse"` = poetic verse).

Apply **exactly one rule** based on the **raw `.IDT` leaf** (never cascade rules, so `book/verse/line` in Servius becomes `["Book", "Verse"]` prose and does NOT re-trigger the verse rule!):

| Raw PHI `.IDT` `idtLevels`                                                                                          |   Work Count (405 PD + 2 legacy) | Morcus `textParts`                                                                                                           | Mode                              | Row / Leaf Handling                                                                                                                                                           |
| :------------------------------------------------------------------------------------------------------------------ | -------------------------------: | :--------------------------------------------------------------------------------------------------------------------------- | :-------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Depth `>= 2`, raw leaf `"line"` (e.g. `book/chapter/section/line`, `page/line`, `fragment/line`, `book/verse/line`) |    **203** (+2 legacy = **205**) | Title-cased prefix without `"line"` (e.g. `["Book", "Chapter", "Section"]`, `["Book", "Verse"]`, `["Page"]`, `["Fragment"]`) | **Prose** (`isVerseWork = false`) | Drop leaf `"line"`, group & merge prose lines, apply configured `boundaryCarry`                                                                                               |
| Depth `1`, `["line"]` (`10` tiny prose works + `1512.007` Porphyrio _Vita_)                                         |                           **11** | `["Section"]` _(NOT `"line"`)_                                                                                               | **Prose** (`isVerseWork = false`) | **Collapse each contiguous run between headings into one prose paragraph row** whose ID is its first line ID (avoids 1-paragraph-per-printed-line & broken hyphenated words!) |
| Depth `>= 1`, raw leaf `"verse"` (`108` `["verse"]` + `83` nested `*/verse`)                                        | **191** _(190 excl. `1017.017`)_ | Title-cased prefix + lowercase **`"line"`** (e.g. `["line"]`, `["Fragment", "line"]`)                                        | **Verse** (`isVerseWork = true`)  | Keep leaf ID, preserve line breaks, apply **word-only carry** on hyphenated line ends (fixes prosimetric prose inside Varro _Menippeae_ `92` & Ennius _Varia_ `28`!)          |

- **Suetonius override (`PHI_WORK_CONFIG`)**: Keep `textParts: ["Book", "Chapter", "Section"]` override for `phi-json-lat1348.001` so existing labels (`Book` rather than `Life`) don't regress.
- **Future cleanup (out of scope for Phase 0C)**: Longer term, consider an explicit `layout: "verse" | "prose"` field on `ProcessedWork2` rather than inferring layout from `textParts` naming.

### 4.2 Range-Page Pagination & Chunking (Required Small Updates to `divideWork` & `work_preprocessor.ts`)

Grouping 1-level works (`108` `["line"]`, `116` `["Fragment"]`, `19` `["Argument"]`, `43` `["Page"]`, `11` `["Section"]`) and sparse 2-level fragment works (`75` `["Fragment", "line"]`) cannot rely on a bare `page.id = ["1"]` without `work_preprocessor.ts` tweaks (otherwise `formatPageTitle` displays `"Fragment 1"` for a 30-fragment page, and mobile `.cite-prefix` hiding makes fragment 2 line 3 display as `"3"`).

**Unified "Range Pages" design (small, clean generalizations):**

1. **Generalize `divideWork` `cardStarts` (`process_work.ts:1758`)** so `cardStarts` works for **any** `textParts` scheme (not just `n === 1 && textParts[0] === "line"`), never crossing a parent boundary in multi-level schemes, and ensuring every row (including opening/interleaved headings) is covered contiguously.
2. **Page ID = the page-depth prefix of the chunk's first row** so `?jump=<id>` (`reader_resolve.server.ts:136–167`) resolves exact jumps with zero new URL routing logic.
3. **Local citation gutter (`work_preprocessor.ts:161–166`, `section_labels.ts`)**: When a row's ID does not start with `page.id` (i.e., a range page spanning multiple fragments/pages like `Fragments 1–30`), display the **full citation ID** in `localId` so mobile and desktop citations stay unambiguous.
4. **Page titles & TOC labels (`work_preprocessor.ts:35, 819, 934`)**: Generalize `formatLineRangeTitle` and `tocLabels` to format range titles for any chunked page (e.g., `"Fragments 1–30"`, `"Pages 1–20"`, `"Lines 1–150"`).
5. **Default chunking policy in `process_phi_json.ts`**:
   - Short 1-level works (`<= 250` rows / `<= 3,000` words): single range page covering the entire work.
   - Long 1-level works (e.g., Terentianus Maurus `1518.001`, _Ilias Latina_ `0890.001`, Festus `1236.001`): `cardStarts` chunking (~150 verses or ~15–20 Lindsay pages per chunk), aligned on heading rows where present.
   - Multi-level mega-commentaries (Servius _Aen._ `2349.005`, `288k` w): book-scoped verse chunks (~200 Aeneid verses per page) via `PHI_WORK_CONFIG`.

### 4.3 Title Tags (`t`, `t1`–`t9`, `<N>t`), Headings & Corpus Indexing

Two critical invariants caught in review:

1. **`<head>` rows ARE indexed by the corpus** (`corpus_library_utils.ts:66, 136–137`; `hasIndexedText` does not exclude `<head>`). Therefore:
   - Any `{1}`/`{0}` content inside a `<head>` row MUST be wrapped in `<span kind="editorial">` so editor-supplied rubrics stay out of corpus search.
   - No heading row may be left off-page (enforce strict full-coverage check mirroring `validatePageCoverage` in `process_thelatinlibrary.ts:182–196`).
2. **Two title-tag positions across ~180 works**:
   - **Position A (title tag at the fragment/top level, e.g., `0448.007` `{z: 1, y: "t"}`)**: Truncating to `[]` mid-work would cause `divideWork` (`process_work.ts:1823–1835`) to leave the heading off-page and fail `assertOutputInvariants`! **Fix:** Range-page chunking covers all rows contiguously, AND gate mid-work top-level heading attachment in `divideWork` behind an explicit opt-in flag (`attachMidWorkTopHeadings: true`, passed only by `process_phi_json.ts`) so Perseus/TEI pagination (`process_work.ts:1828–1831`) is completely untouched.
   - **Position B (title tag at the stripped `"line"` level, e.g., `1348.005` `{z: "t", y: "109"}`)**: Truncating leaves `id = ["109"]`, which equals the full-depth citable row ID, causing `work_preprocessor.ts:858–864, 917` to emit a **duplicate `id="sec-109"`** and a numbered gutter on the `<h3>`! **Fix:** Update `work_preprocessor.ts:858` using a narrow heading check (`node.name !== "head" && node.getAttr("sectionHead") !== "1"` — NOT `isHeadingOrSpacerRow`, which also matches TEI drama `speaker`/`stage` rows!) so TEI drama gutters are untouched.
3. **One `<head>` per physical title line**: Do NOT merge consecutive `t` lines into a single `<h3>` (e.g., Seneca _Naturales Quaestiones_ has consecutive `t` lines `"[LIBER PRIMVS]"` / `"LIBER QVINTVS"` / `"DE IGNIBVS..."` which are distinct headings). Record all heading row indices in `headingRows` and editorial-only heading indices in `editorialRows` when calling `assertOutputInvariants`.

### 4.4 Citation ID Normalization & Validation

- **Range IDs (`10-11` → `10_11`)**: Normalize hyphenated range IDs to `_` so `parseLineNumber` (`work_preprocessor.ts:66–76`) recognizes them for every-fifth-line verse numbering.
- **HTML-safe ID charset assertion**: Because `id="sec-${dotId}"` (`work_preprocessor.ts:909, 917`) is not HTML-attribute-escaped and PHI IDs contain parentheses/commas (`18(20)`, `246(252R)`, `9,10`), assert every ID part matches `^[A-Za-z0-9()_,\-]+$` (rejecting `"`, `'`, `<`, `>`, `&`, `.`, whitespace).
- **Author URL slugs**: Audit and add `AUTHOR_TO_URL_LOOKUP` entries in `src/common/library/library_slugs.ts` for the ~150 newly introduced PHI author names as each phase lands.

### 4.5 Prose Merging, De-Hyphenation & Boundary Carry-Over Policy

1. **Per-work `boundaryCarry` policy in `PHI_WORK_CONFIG`** (`"clause" | "word" | "none"`):
   - **Why not word-only everywhere?** In Suetonius `lat1348.001` (Ihm 1908), `Jul. 1.2` starts at `"quare"`, so legacy clause carry-over placed `"tore Sulla ullo modo potuit."` in the **right** section (`1.1`); switching to word-only would regress all `202` hyphenated boundaries in Suetonius! Furthermore, PHI assigns lines straddling a section boundary to the new section even _without_ a hyphen (`437` more boundaries in Suetonius, e.g., `Jul. 3.1 → 4.1`), whereas Seneca _NQ_ (Budé) has `0` hyphenated and only `26` unpunctuated boundaries.
   - **Defaults keyed off the raw `.IDT` leaf/parent level name (not the Morcus `textParts` label)**:
     - `"clause"` when raw `.IDT` ends in `["section", "line"]` or `["chapter", "line"]` — triggers on trailing hyphen (`"-‐‑"` — note `pybycus` emits `U+2010`!).
     - Optional per-work `carryUnpunctuated: true` (opt-in after inspecting the build-time carry-over stats report, which must list every prose work's unpunctuated-boundary ratio as a candidate list — e.g., Teubner-style ~35% vs. _NQ_ ~3%). **Condition:** Opt `lat1348.001` (Suetonius) in within the same PR as v2 regeneration so it gains the 437 fixes cleanly without drift!
     - `"word"` when raw `.IDT` is `["page", "line"]`, 1-level `["line"]`, or ends in `"verse"` (fixes prosimetric prose inside Varro _Menippeae_ `92` hyphenated line ends and Ennius _Varia_ `28`, preserving both verse IDs!).
     - `"none"` across independent fragments (raw `.IDT` parent is `fragment`, `argument`, `sententia`, `dictum`, `lemma`).
   - **Robustness**: Skip `editorial` spans when computing carry-over; never assert on `carryOverBreak === -1` (carry the whole single-word continuation line if no space/clause-end exists); reset carry-over state across headings and lacuna rows; emit a build-time summary log of carry-over counts per work.
2. **Non-letter line handling**:
   - Skip empty `""`.
   - Emit `<gap/>` for true lacuna markers (`"*"`, `"* * *"`, `". . ."`).
   - Do **not** treat `"."` or `"* * *'"` blindly as `<gap/>` — inspect them in `raw/` (in `0890.001`, `"* * *'"` carries a closing quote `'`, which should be preserved after `<gap/>`).
   - Keep a fail-fast assertion for any unexpected non-letter line.

### 4.6 Nested XML Emission (Solving `needsWordBreak`, `KIND_HTML`, and Corpus Uppercasing)

Flat sibling `<span>` nodes break three Morcus invariants:

1. `needsWordBreak` (`work_preprocessor.ts:320–345`) and `assembleRowText` (`corpus_library_utils.ts:120–127`) insert a space between **any** two adjacent `XmlNode` siblings (so `<span kind="servius-auctus">LEMMA</span><span kind="servius-auctus">,</span>` renders as `LEMMA ,`).
2. `KIND_HTML` (`work_preprocessor.ts:453–464`) returns early _before_ `rendClasses` (`smallcaps`, `bold`, `italic`, `overline`) are applied.
3. `corpus_library_utils.ts:130` uppercases small-caps text only on an exact `rend === "smallcaps"` match.

**Fix — build a nested XML tree in `process_phi_json.ts` (outside → inside):**

```text
Row <span>
  ├── plain string text
  ├── <span kind="editorial">                (outermost if scope 0 or 1 active -> skipped by corpus & lookup)
  │     └── <span rend="smallcaps">...</span>
  └── <span kind="servius-auctus">           (if scope 43 active -> indexed by corpus; 1 new KIND_HTML entry)
        ├── plain string text ("…")
        ├── <span rend="smallcaps">LEMMA</span>
        └── ", plain string continuation…"   (plain string after <span> -> NO spurious space before comma!)
```

- Adjacent runs sharing an outer scope (`editorial` or `servius-auctus`) are grouped inside **one** outer wrapper node, with plain text strings directly between inner `rend` spans.
- Because `rend` sits on its own inner `<span rend="smallcaps">`, `KIND_HTML`'s early return never drops `rend` AND `corpus_library_utils.ts:130`'s exact `rend === "smallcaps"` check continues to work identically.
- When `editorial` text meets adjacent non-editorial text with no source whitespace, insert a single plain `" "` separator at the seam if both sides are word characters (avoids visual gluing since `needsWordBreak` ignores string→node seams).
- Also fix `needsWordBreak` / corpus rule 3 hyphen checks to recognize Unicode `U+2010` (`‐`) alongside ASCII `-` (or normalize intra-word hyphens cleanly during de-hyphenation).

### 4.7 Handling the 4 Audited Non-Contiguous ID Collisions (`2349.007`, `1512.006`, `0890.001`, `1363.002`)

Across all 396 extracted Stage 2 works, 4 works contain non-contiguous ID collisions:

- **`2349.007`** (Servius _Georg._, `book/verse/line`): citable row ID `1.72` appears before and after `1.71` — resolved explicitly in `PHI_WORK_CONFIG` (`occurrence: 2 -> "72b"`).
- **`1512.006`** (Porphyrio _Epist._, `book/poem/lemma/line`): citable row ID `1.19.47` appears before and after `1.19.46` — resolved explicitly in `PHI_WORK_CONFIG` (`occurrence: 2 -> "47b"`).
- **`0890.001`** (_Ilias Latina_, `verse`): citable row ID `874` appears bracketed before `873` and again in place after `873` — resolved explicitly in `PHI_WORK_CONFIG` (`occurrence: 1 -> "874a"`).
- **`1363.002`** (Ps.-Probus _In Verg._, `page/line`): raw line ID `535.17` recurs after `535.18`, which resolves automatically when stripping leaf `"line"` (`rowId = ["535"]`).

- Do **not** add a generic automatic `_2` suffixer (which would hide real extraction bugs elsewhere).
- Every explicit entry in `PHI_WORK_CONFIG.nonContiguousIdResolutions` asserts an exact match count of `1` so any silent upstream change fails the build.

### 4.8 Build-Time Invariants

Call both `assertOutputInvariants({ rows, pages, textParts }, { headingRows, editorialRows })` and a strict contiguous full-page coverage check (matching `validatePageCoverage` in `process_thelatinlibrary.ts:182–196`) inside `convertRawPhi()` on every work.
