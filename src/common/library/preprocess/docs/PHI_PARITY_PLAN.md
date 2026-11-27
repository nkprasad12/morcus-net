# PHI Latin Canon Parity Execution Plan

**Status:** Phase 0A (`pybycus` core parser fixes) implemented & reviewed (`[LGTM]`, uncommitted in `nkprasad12/pybycus`); ready for Phase 0B–0C and Phase 1
**Baseline:** `6,473,618` built corpus words (`317` corpus works / `318` library works, covering **`74.4%`** of the `8,099,701`-word online PHI canon and **`81.0%`** of the `7,438,597`-word classical `LAT` canon)
**Target:** **`8,303,306` total Latin words** across **450 standalone, zero-overlap new works** (**`97.2%`** of the online PHI canon / **`97.0%`** of classical `LAT`), with an optional **7-work partial-overlap tail** lifting coverage to **`8,336,432` words** (**`97.6%`** / **`97.4%`**)
**Companion docs:** [PHI_CANON_SURVEY.md](PHI_CANON_SURVEY.md) (complete work-by-work inventory & CD audit), [PLAN.md](PLAN.md) (Perseus TEI V2 pipeline), [EXCLUSIONS.md](EXCLUSIONS.md) (edition provenance rules), and [`upstream_sources.lock.json`](../../../../../upstream_sources.lock.json)

---

## 1. Phased Rollout Summary

Every phase below adds **100% standalone, zero-overlap works** that are cleanly absent from `morcus-net` (excluding the `84` PD works already in Morcus and `PHI 1017.017`'s 32 words already quoted inline in Seneca _Ep._ 107.11). Works that require stitching missing sections into existing Morcus works are isolated in the **Deferred Tail**.

| Phase             | Source / Scope                                                                       | Status                      |     Added Works | Added Words | Total Morcus Words | % of PHI Online _(incl. Vulgate)_ | % of Classical `LAT` _(excl. Vulgate)_ |
| :---------------- | :----------------------------------------------------------------------------------- | :-------------------------- | --------------: | ----------: | -----------------: | --------------------------------: | -------------------------------------: |
| **Baseline**      | Current `morcus-net` corpus                                                          | Done                        |               — |           — |      **6,473,618** |                         **74.4%** |                              **81.0%** |
| **Phase 0**       | Foundation: `pybycus` fixes, escape/v2 JSON extractor, `process_phi_json.ts`         | **0A Reviewed**; 0B–0C next |               — |           — |          6,473,618 |                             74.4% |                                  81.0% |
| **Phase 1**       | Structured Prose (`3–4` level `*/line`) — PHI CD PD                                  | Not started                 |             +13 |    +158,209 |      **6,631,827** |                         **76.4%** |                              **83.1%** |
| **Phase 2**       | 2-Level Treatises (`page/line`) — PHI CD PD                                          | Not started                 |             +43 |    +128,840 |      **6,760,667** |                         **78.0%** |                              **84.9%** |
| **Phase 3**       | Verse & Poetic Fragments (`*/verse`) — PHI CD PD                                     | Not started                 |            +190 |     +98,448 |      **6,859,115** |                         **79.2%** |                              **86.2%** |
| **Phase 4**       | Prose Fragments & Short Works (`fragment/line`, `argument/line`, `line`) — PHI CD PD | Not started                 |            +148 |     +30,027 |      **6,889,142** |                         **79.5%** |                              **86.6%** |
| **Phase 5**       | Major Scholia: Servius & Porphyrio — PHI CD PD                                       | Not started                 |             +10 |    +450,825 |      **7,339,967** |                         **85.1%** |                              **92.7%** |
| **Phase 6**       | _Biblia Sacra Vulgata_ (1592 Clementine) — CC0 TSV                                   | Not started                 | +1 _(73 books)_ |    +642,303 |      **7,982,270** |                       **93.3%**\* |                              **92.7%** |
| **Phase 7**       | Standalone Open-Corpus PHI (post-1930 on PHI CD)                                     | Not started                 |             +45 |    +321,036 |      **8,303,306** |                         **97.2%** |                              **97.0%** |
| **Deferred Tail** | 7 Partial-Overlap Works (Columella 10–12 + 6 Terence _Periochae_)                    | Deferred                    |              +7 |     +33,126 |      **8,336,432** |                         **97.6%** |                              **97.4%** |

_\*Denominator for **PHI Online** is `8,099,701` exact de-hyphenated words (`7,438,597` classical `LAT` + `661,104` `CIV0004` Vulgate). Phase 6 adds the actual `642,303` Clementine Vulgate words to Morcus's total while crediting the `661,104`-word `CIV0004` canon slot (the `~18.8k`-word delta is 3–4 Esdras / Prayer of Manasses / Ps. 151 present in Weber's 76-book edition vs. 73 canonical books in the Clementine TSV)._

> [!TIP] > **Highest-leverage order:** Notice that **just 24 works** across **Phase 1 (13 works)**, **Phase 5 (10 scholia works)**, and **Phase 6 (Clementine Vulgate)** account for **`1,251,337` words** — **68.4%** of the entire standalone expansion — without having to solve tiny-fragment catalog ergonomics first. Phases 1–5 are ordered by **engineering risk ramp** (simplest structure → hardest scholia markup), while Phase 6 (Clementine Vulgate) is completely independent and can be executed in parallel at any time.

---

## 2. Pipeline Architecture

Three independent ingestion paths feed `ProcessedWork` (`src/common/library/library_types.ts`) and `CorpusInputWork`:

```mermaid
flowchart LR
    CD["PHI 5.3 CD-ROM<br/>(Local, offline)"] --> PY["nkprasad12/pybycus<br/>(Binary + Beta Code)"]
    PY -->|"404 PD works (<= 1930)<br/>allowlist-filtered"| PJ["nkprasad12/phi-public-domain-json<br/>($PHI_JSON_ROOT, v2 RawPhiJson)"]
    PJ --> P1["process_phi_json.ts<br/>(Phases 1–5)"]

    MDR["nkprasad12/modern-douay-rheims<br/>(Clementine Vulgate TSV, CC0)"] --> P6["Clementine TSV Importer<br/>(Phase 6)"]

    OC["TheLatinLibrary / PL / Tesserae<br/>(Verified PD & CC BY-SA)"] --> P7["process_thelatinlibrary.ts &<br/>TEI/Tesserae Importers (Phase 7)"]

    P1 --> PW["ProcessedWork +<br/>assertOutputInvariants()"]
    P6 --> PW
    P7 --> PW
    PW --> LIB["Morcus Library &<br/>Rust Corpus Index"]
```

---

## 3. Phase-by-Phase Execution Plan, Risks & Challenges

### Phase 0 — Engineering Foundation (Prerequisites for Phases 1–5)

**Goal:** Eliminate known `pybycus` binary/Beta Code corruption bugs, define a backward-compatible v2 `RawPhiJson` format, and generalize `process_phi_json.ts` + `process_work.ts` so all 404 PD PHI CD works can be ingested without per-work hacks.

#### 0A. `pybycus` Core Parser Fixes — _Implemented & Reviewed (`[LGTM]`, pending commit/push)_

Fixed and verified (`45/45` unit tests passing in `nkprasad12/pybycus`):

- **Work/author/document ID isolation (`file.py`)**: Clears stale `0x8..0xd` and `>= 0xe0` keys when `0x80`/`0x81` actually changes, while preserving active descriptors & decoder state across 8KB block-header repeats (`_ids_equal()` + zero-padded `_increment_id()`). Added `slice_id_for_desc(record_id, desc, document=...)`.
- **Stateful per-work Beta Code & instance-local quotes (`beta.py`)**: Persists Greek/Latin alphabet and quote polarity per work, resetting cleanly on work switches; never mutates class-level `ESCAPE_QUOTES`.
- **Greek capitals, word-final sigma, NFC, & angle brackets (`beta.py`)**: Fixes `*` + pre/post diacritics (e.g., `*)O` → `Ὀ`), bracket/hyphen-aware word-final `σ` → `ς` + explicit `S1`/`S2`/`S3`, NFC normalization, and `\u27E8`/`\u27E9` (replacing deprecated `\u2329`/`\u232A` which NFC maps to CJK brackets).
- **Raw ID strings & binary edge cases (`file.py`)**: `read_cstring()` preserves raw ASCII `-` in citation range IDs; fixed `right == 0xe` `chr()` bug, unpadded EOF `None` guards, and generalized `_increment_id()` for hyphenated/alphanumeric/parenthesized ID shapes.

#### 0B. `pybycus` Escape Handling & Local CD → JSON Extractor — _Next_

- **How we get there:**
  - Extend `pybycus` (or an extractor layer on top of it) to decode the exact escape codes observed across all 404 PD works rather than silently dropping them as `""`:
    - `{43}`/`}43` (`7,878` pairs, Servius Auctus), `{1}`/`}1` (`1,943` pairs, witness/title headers), `{0}`/`}0` (`105` pairs, editorial notes).
    - `%` (`3,766×`: `%1` `1,792×`, `%`/`%0` `†` `1,063×`, `%40`/`%41` metrical `⏑`/`–` `752×`, `%146` `·` `101×`, `%27`/`%26` combining breve/macron, plus 33 rare metrical marks).
    - `#` (`164×`: `#1100`–`#1136` Latin fractions `145×`, `#150` `∞` `12×`, `#2` `ϛ` `6×`, `#209` `☾` `1×`).
    - `&7` small caps (`21,562×`) and `&1` bold (`3,543×`) for headwords/lemmas; strip `@`/`@1`/`<0`/`>0` and handle `@6`/`@8` (`71×`).
  - Write a deterministic, allowlist-driven local extractor script (`phi_cd_pd_allowlist.json` → `nkprasad12/phi-public-domain-json`) emitting backward-compatible **v2 `RawPhiJson`**:
    - Keeps all 8 existing fields untouched so `lat1348.001.json` and `lat1017.016.json` continue working unchanged.
    - Adds optional `idtLevels?: string[]` (largest → smallest from `.IDT`), `pageDepth?: number`, and structured line payloads `string | (string | PhiSegment)[]` (`kind: "editorial" | "title" | "servius-auctus" | "lemma"`).
- **Risks & Challenges:**
  - **`%1` ambiguity (`1,792×`)**: Inspect raw Festus (`1236.001`) and Plautus _Vidularia_ (`0119.021`) lines directly on the CD before committing to `?` vs. a lacuna/damaged-letter glyph.
  - **`#1100`–`#1136` font-glyph mapping (`145×`)**: Verify the TLG/PHI metrological character table against a print scan of Volusius Maecianus (`1285.001`, 110×) so ancient _uncia_/_sextans_/_denarius_ signs decode accurately (or degrade cleanly with documented Unicode/ASCII).
  - **Copyright boundary**: The extractor MUST hard-filter strictly against `phi_cd_pd_allowlist.json` (and never copy any `> 1930` work or `CIV0004` out of the local CD).

#### 0C. `process_phi_json.ts` & `process_work.ts` Generalization — _Next_

- **How we get there:**
  - Support variable-depth `idtLevels` (31 distinct `.IDT` schemes across depths 1–4):
    - Depth `>= 2` ending in `"line"` (`203` prose works): strip leaf `"line"` and merge lines into prose paragraphs.
    - Depth `1` `["line"]` (`10` tiny works): preserve `textParts = ["line"]` (stripping it violates `assertOutputInvariants`).
    - Ending in `"verse"` (`190` works): preserve leaf `"verse"`, preserve line breaks, and disable cross-line de-hyphenation.
  - Fix `divideWork` (`process_work.ts:1758`) so 1-level `["verse"]` works don't create **1 page per verse** (single page for short poems; chunked ~100–200 verses for long ones) and add compact page grouping for 1-level `["Fragment"]` / `["Argument"]` works.
  - Broaden `PHI_TITLE_CODE` from exact `"t"` to `/^(?:t\d*|\d+t)$/`, emit `<head>`, and pass `headingRows` to `divideWork` (fixing the existing bug where top-level `[]` titles are silently dropped).
  - Map `kind: "editorial"` → `<span kind="editorial">` (excluded from corpus indexing via `UNTOKENIZED_CONTENT_KINDS`), while keeping `servius-auctus` and `lemma` as indexed styled `<span>`s.
  - Expand `SKIP_LINES` to all 6 observed non-letter line patterns (`"*"`, `"* * *"`, `". . ."`, `""`, `"* * *'"`, `"."`), guard `findCarryOverBreak === -1`, and call `assertOutputInvariants()` inside `convertRawPhi()`.
- **Exit Criteria:** Existing `lat1348.001.json` & `lat1017.016.json` pass regression tests unchanged (or cleanly upgraded), and unit tests cover every new v2 `RawPhiJson` branch.

---

### Phase 1 — Structured Prose (PHI CD PD)

- **Delta:** `+13` works, **`+158,209` words** → `6,631,827` total (**`76.4%`** PHI Online / **`83.1%`** Classical `LAT`)
- **PD Status:** `13/13` strictly `<= 1930` (`0` reprints)
- **Headline Works:**
  - **Varro**, _De Lingua Latina_ (`PHI 0684.001`, Goetz-Schoell 1910 — `42,859` w) & _Res Rusticae_ (`PHI 0684.002`, Goetz 1929 — `36,981` w)
  - **_Rhetorica ad Herennium_** (`PHI 0474.073`, Marx 1923 — `30,462` w)
  - **Seneca the Elder**, _Controversiae, excerpta_ (`PHI 1014.002`, Müller 1887 — `19,729` w)
  - **Philumenus**, _De medicina_ (`PHI 1380.001`, 1911 — `6,865` w), **Columella**, _De Arboribus_ (`PHI 0845.001`, Lundström 1897 — `6,451` w), **Rutilius Lupus** (`PHI 0425.001`, Halm 1863 — `4,353` w), **Cicero** lost speech fragments (`PHI 0474.068`, Schoell 1918 — `4,007` w)
- **How we get there:** Extract the 13 works via the Phase 0B extractor into `nkprasad12/phi-public-domain-json`, pin the new commit via `./morcus.sh upstream`, wire slugs/short titles in `library_slugs.ts`, and verify full corpus + library build.
- **Risks & Challenges:**
  - **8 distinct 3–4 level `.IDT` schemes** (`book/chapter/section/line`, `book/chapter/line`, `book/section/line`, `chapter/page/line`, `oration/fragment/line`, etc.) — first end-to-end test of variable `idtLevels` and `headingRows`.
  - **Multi-line Greek (`16` opens across 6 works, led by Varro _LL_ `12`)** and `%` obeli (`269×`), `{1}` headings (`223×`), `&7` small caps (`163×`).
  - **Slug & duplicate-source hygiene:** Multi-work authors (`Cicero`, `Varro`, `Columella`) need collision-free URLs in `library_slugs.ts`; note that `PHI 1014.002` (Seneca Elder _Contr. exc._) also exists as a deferred Perseus XML file (`phi1014.phi002.perseus-lat1` in `EXCLUSIONS.md` Group B) — onboarding from PHI CD resolves it cleanly and should mark the Perseus file as superseded so it isn't double-ingested later.
- **Exit Criteria:** `0` `assertOutputInvariants` errors, clean reader spot-check of Varro _LL_ Greek etymologies and _Rhet. ad Herennium_ book/section navigation, and `./morcus.sh test` + corpus build green.

---

### Phase 2 — 2-Level Prose Treatises (`page/line`, PHI CD PD)

- **Delta:** `+43` works, **`+128,840` words** → `6,760,667` total (**`78.0%`** PHI Online / **`84.9%`** Classical `LAT`)
- **PD Status:** `34` strictly `<= 1930` (`109,438` w) + **`9` anastatic reprints\*** (`19,402` w — Thulin 1913 _Corpus Agrimensorum_, Teubner 1971 _editio stereotypa_)
- **Headline Works:**
  - **Sextus Pompeius Festus**, _De Verborum Significatione_ (`PHI 1236.001`, Lindsay 1913 — `36,930` w)
  - **Servius**, _Commentarius in Artem Donati_ (`PHI 2349.002`, Keil 1864 — `15,593` w)
  - **Velius Longus** (`PHI 1374.001`, Keil 1880 — `7,721` w), **Remmius Palaemon** (`PHI 0963.002`, Keil 1868 — `6,515` w)
  - **Siculus Flaccus** (`PHI 1342.001`, `6,228` w) & **Hyginus Gromaticus** (`PHI 1266.004`, `5,630` w) _(Thulin reprints\*)_
  - **Asconius Pedianus**, _Pro Milone_ & _Pro Cornelio_ (`PHI 0803.003`–`004`, Clark 1907 — `9,492` w)
- **How we get there:** Enable `&1` bold headwords, `%1` decoding, and `#` symbol mappings; set sensible pagination grouping for `page/line` works.
- **Risks & Challenges:**
  - **Festus (`1236.001`) complexity:** Accounts for `1,025` of the phase's `1,188` `%1` escapes, `1,677` `&1` bold headwords, `1,316` quote escapes, and `15` multi-line Greek opens — Festus is the toughest non-scholia prose text on the disc and should be spot-checked line-by-line against Lindsay (1913).
  - **Reprint verification (`9` Thulin works, `19,402` w):** Before extracting, verify against the CD text / 1913 print edition that Teubner's 1971 _editio stereotypa_ added no post-1930 textual supplementa (if uncertain, these 9 can be held out without blocking the other 34 works).
  - **`page/line` pagination UX:** After stripping `"line"`, each treatise becomes a 1-level `["Page"]` work. Long works like Festus (~450 Lindsay pages) need clean pagination (e.g., 1 Lindsay page per Morcus page or grouped ranges) rather than either a 37k-word monolith or 450 tiny nav items.
- **Exit Criteria:** Spot-check Festus headwords/`%1`/Greek, Keil grammarians, and Asconius; verify `0` quote polarity inversions across Festus.

---

### Phase 3 — Verse & Poetic Fragments (`*/verse`, PHI CD PD)

- **Delta:** `+190` works, **`+98,448` words** → `6,859,115` total (**`79.2%`** PHI Online / **`86.2%`** Classical `LAT`)
- **PD Status:** `189` strictly `<= 1930` (`91,089` w) + **`1` anastatic reprint\*** (Varro _Menippeae_, `PHI 0684.011`, `7,359` w — Bücheler-Heraeus 1922, Weidmann 1963 printing)
- **Headline Works:**
  - **Terentianus Maurus**, _De litteris, de metris, de syllabis_ (`PHI 1518.001`, Keil 1874 — `18,632` w, 1-level `verse`)
  - **Lucilius**, _Saturarum fragmenta_ (`PHI 0097.001`, Marx 1904 — `8,821` w)
  - **Varro**, _Saturae Menippeae_ (`PHI 0684.011`, `7,359` w, reprint\*)
  - **Quintus Serenus (Sammonicus)**, _Liber Medicinalis_ (`PHI 1515.001`, Vollmer 1916 — `7,145` w)
  - **_Ilias Latina_** (`PHI 0890.001`, Vollmer 1913 — `6,624` w), **Accius** (`PHI 0400.003`, `6,031` w), **Publilius Syrus** (`PHI 0622.001`, `4,666` w), **Pacuvius** (`PHI 0116.002`, `3,594` w), plus ~165 Ribbeck _TRF_/_CRF_ and Morel _FPL_ fragmentary poets
- **How we get there:** Turn on `verse` mode in `process_phi_json.ts` (preserving line breaks & skipping cross-line de-hyphenation), deploy `divideWork` 1-level `verse` chunking, enable metrical `%40`/`%41`/`%150` decoding, and route `{1}`/`{0}` witness attributions to `<span kind="editorial">`.
- **Risks & Challenges:**
  - **107 single-level `["verse"]` works:** Without the Phase 0C `divideWork` fix, Terentianus Maurus (~3,000 verses) and _Ilias Latina_ (~1,070 verses) generate 1 page per verse. Chunk long 1-level verse works (~100–200 lines/page) while keeping short poems (<250 lines) single-page.
  - **Metrical & editorial markup:** Heavy `%40`/`%41` metrical scansion (`752×`, 605 in Lucilius), `%1` (`560×`, 523 in Plautus _Vidularia_), `{1}` (`1,066×`) & `{0}` (`104×`) witness headers/notes — must keep editorial witness prose out of Latin corpus indexing while preserving ancient verse fragments.
  - **Varro _Menippeae_ reprint check:** Confirm no post-1930 supplementa lines are appended at the end of `0684.011` (note: also has `20` multi-line Greek opens!).
  - **Library catalog UX (`+190` works):** Adding ~160 tiny fragment authors (many `< 200` words from Morel _FPL_ and Ribbeck _TRF_/_CRF_) will roughly double the author count in the Library browse list. Decide before shipping whether to group/tag fragmentary authors or display them flat with clean sort/filter behavior.
- **Exit Criteria:** Spot-check Terentianus Maurus pagination, Lucilius metrical marks, Varro _Menippeae_ Greek, _Ilias Latina_ verse rendering, and Library browse UX performance.

---

### Phase 4 — Prose Fragments & Short Works (PHI CD PD)

- **Delta:** `+148` works, **`+30,027` words** → `6,889,142` total (**`79.5%`** PHI Online / **`86.6%`** Classical `LAT`)
- **PD Status:** `148/148` strictly `<= 1930` (`0` reprints)
- **Headline Works:**
  - **Suetonius**, _Prata_ (`PHI 1348.005`, `2,238` w) & _De Poetis_ (`PHI 1348.002`, `1,646` w, Reifferscheid 1860)
  - **Volusius Maecianus**, _Assis Distributio_ (`PHI 1285.001`, Huschke-Seckel-Kübler 1908 — `2,064` w)
  - **Pseudo-Varro**, _Sententiae_ (`PHI 1041.001`, `1,665` w), **Cato the Elder**, _Origines_ (`PHI 0022.011`, Peter 1914 — `1,439` w), **Sisenna** (`1,207` w), **Claudius Quadrigarius** (`1,169` w), **Probus** (`1,130` w), plus Peter _HRR_, Funaioli _GRF_, Huschke jurists, and 19 Plautus _Argumenta_.
- **How we get there:** Enable `#1100`–`#1136` metrological signs & `@8` mid-line citations (concentrated in Maecianus), verify 1-level `["line"]` works (`10` works) keep their `"line"` level, and apply compact page grouping for the `116` `fragment/line` + `19` `argument/line` works.
- **Risks & Challenges:**
  - **1-fragment-per-page explosion:** After stripping `"line"`, `116` `fragment/line` works collapse to 1-level `["Fragment"]`. Without compact page grouping, a 50-fragment historian (averaging ~200 words total) turns into 50 one-sentence pages. Single-page small fragment collections (`< 2,000` words) and chunk larger ones.
  - **Maecianus (`1285.001`) technical symbols:** Holds `110` of the entire corpus's `145` `#1100`–`#1136` fractional symbols and `54` of `70` `@8` mid-line escapes — verify legible rendering in the reader.
  - **Editorial contamination:** `434` `{1}` witness headers across `HRR`/`GRF`/jurists must stay `<span kind="editorial">` so late-antique quoting authors' editorial rubrics don't leak into corpus search for Republican authors.
  - **Catalog scale:** Phases 3 + 4 together add `+338` mostly small/fragment works (average `380` words) — verify Library index bundle size, search dropdown speed, and author slug uniqueness (`library_slugs.ts`).
- **Exit Criteria:** Spot-check Maecianus fractions, Suetonius _Prata_ (verifying `w="Dom"` leakage from `1348.001` is gone!), Cato _Origines_ witness headers, and single-page fragment layout.

---

### Phase 5 — Major Scholia: Servius & Porphyrio (PHI CD PD)

- **Delta:** `+10` works, **`+450,825` words** → `7,339,967` total (**`85.1%`** PHI Online / **`92.7%`** Classical `LAT`)
- **PD Status:** `10/10` strictly `<= 1930` (`0` reprints) — **52.0% of all PHI CD PD words in just 10 works!**
- **Works:**
  - **Servius**: _In Vergilii Aeneidos Libros_ (`PHI 2349.005`, Thilo 1884 — `287,890` w), _In Georgicon Libros_ (`PHI 2349.007`, Thilo 1887 — `52,641` w), _In Bucolicon Librum_ (`PHI 2349.006`, Thilo 1887 — `28,750` w)
  - **Pomponius Porphyrio**: 7 Horace commentaries (`PHI 1512.001`–`007`, Holder 1894 — `81,544` w total: _Carmina_ `32.0k`, _Sermones_ `18.9k`, _Epistulae_ `18.2k`, _Epodi_ `7.9k`, _Ars Poetica_ `3.5k`, _Carmen Saeculare_ `0.9k`, _Vita_ `0.2k`)
- **How we get there:**
  - Render `{43}` _Servius Danielis (Auctus)_ spans with subtle visual differentiation in the V2 reader (e.g., distinct CSS class / left accent or brackets) while keeping them **indexed in the corpus** (they are ancient Latin scholia, not modern editorial notes).
  - Render `&7` small-caps (`20,582×`) and `&1` bold (`1,700×`) commentary lemmas cleanly (also indexed in corpus).
  - Resolve the **only 2 non-contiguous parent ID works** across all 404 PD works (`PHI 2349.007` Servius _Georg._ & `PHI 1512.006` Porphyrio _Epist._).
- **Risks & Challenges:**
  - **Extreme markup & state density:** Holds **100%** of `{43}` (`7,878` pairs), **95.5%** of `&7` (`20,582×`), **88.6%** of `"` quotes (`11,195×`), and **74.7%** of all multi-line Greek opens (`298` opens — `180` in Servius _Aen._ alone). Any subtle quote-balance or Greek-reset bug shows up here immediately — spot-check the end of Servius _Aen._ Book 12 to confirm zero state drift over 288k words.
  - **Non-contiguous parent IDs (`2349.007`, `1512.006`):** First verify whether separating `t`/`t1`/`t2` heading rows fixes both collisions automatically; if either is a genuine repeated/transposed lemma citation, append a deterministic disambiguator suffix (e.g., `b`) so `divideWork` and `assertOutputInvariants` remain strictly satisfied.
  - **Servius _Aen._ size (`287,890` w):** Second-largest single Latin work after Livy/Pliny — verify `book/verse` pagination (grouping by Aeneid book + verse ranges, not 1 page per commented verse!) and reader page render speed.
  - **Cross-check asset:** `nkprasad12/lat_text_perseus` also has Servius XML with explicit `<lemma>` tags — handy for spot-checking tricky passages or `{43}` boundaries.
  - **Future product opportunity:** Preserving target Vergil/Horace `book/verse` or `book/poem` IDs sets up direct reader cross-linking between Vergil/Horace and their ancient scholia later.
- **Exit Criteria:** Zero state drift at end of Servius _Aen._ 12, clean `{43}` visual distinction in both light/dark themes (requires visual diff review if adding new reader CSS!), and all 10 works pass `assertOutputInvariants`.

---

### Phase 6 — _Biblia Sacra Vulgata_ (1592 Clementine, CC0)

- **Delta:** `+1` work _(73 canonical books)_, **`+642,303` words** → `7,982,270` total (**`93.3%`** PHI Online / **`92.7%`** Classical `LAT`)
- **Independent of Phases 0–5:** Can be executed in parallel at any point!
- **Source:** [`nkprasad12/modern-douay-rheims`](https://github.com/nkprasad12/modern-douay-rheims) (`data-sources/Vulgata_Clementina/vulgata_clementina_verses.tsv` — CC0 / 1592 _Vulgata Clementina_, clean `book | chapter | verse | text` TSV).
  > [!CAUTION] > **Do NOT use PHI CD `CIV0004`** (Robert Weber's copyrighted 1969/1983 Stuttgart Vulgate) **or `TheLatinLibrary` `raw/bible/`** (18 of 49 OT files were copied from Weber's unpunctuated text — see [PHI_CANON_SURVEY.md §1.3](PHI_CANON_SURVEY.md)).
- **How we get there:** Pin `nkprasad12/modern-douay-rheims` in `upstream_sources.lock.json` via `./morcus.sh upstream`, add a small TSV → `ProcessedWork` preprocessor (`process_clementine_vulgate.ts`), wire slugs & metadata, and run corpus + library build.
- **Risks & Challenges:**
  - **Information architecture (1 mega-work vs. OT/NT split vs. 73 books):** A single 642k-word work (`book/chapter/verse`, ~1,330 chapters) is huge (~10% of the entire current Morcus corpus!). Decide before coding whether to expose it as:
    1. **1 work** (`Biblia Sacra Vulgata`, paginated by `book.chapter` — matches PHI `4004.001` & keeps Library browse clean),
    2. **2 works** (_Vetus Testamentum_ + _Novum Testamentum_), or
    3. **73 individual books** (clutters Library browse unless grouped).
       Option 1 or 2 with `book.chapter` pagination is likely best; test TOC payload size (~1,330 chapter entries).
  - **Corpus search balance & Morceus coverage:** Adding 642k words of Biblical/Late Latin shifts corpus frequency counts significantly (e.g., `dominus`, `dixit`, `Israel`, `Iesus`) and introduces hundreds of indeclinable Hebrew/Greek proper names. Check Morceus cruncher OOV rate and confirm whether corpus search should offer an era/genre filter (e.g., Classical vs. Biblical/Late) or default inclusion is fine.
  - **Build performance & artifact size:** Benchmark Rust corpus index build time, `latin_corpus.json` / binary posting sizes, and server memory footprint after adding `+642k` tokens.
  - **3-book delta vs. PHI `CIV0004`:** Clementine TSV has 73 canonical books (`642,303` w) vs. Weber's 76 books (`661,104` w, adding 3–4 Esdras, Prayer of Manasses, Ps. 151) — document clearly; optional follow-up if apocrypha appendix is ever wanted from a PD Clementine XML (`vulsearch`).
- **Exit Criteria:** Clean `book.chapter.verse` navigation & deep links, `assertOutputInvariants` green, acceptable corpus build time & memory delta.

---

### Phase 7 — Standalone Open-Corpus PHI Works (Post-1930 on PHI CD)

- **Delta:** `+45` works, **`+321,036` words** → `8,303,306` total (**`97.2%`** PHI Online / **`97.0%`** Classical `LAT`)
- **Breakdown by Upstream Source:**

| Upstream Source                                        |  Works |       Words | License / Provenance                                                      | Top Works                                                                                                                                                                                                                                                                              |
| :----------------------------------------------------- | -----: | ----------: | :------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`TheLatinLibrary`** (`THELATINLIBRARY_ROOT`)         |     35 |   `257,861` | Unnamed HTML — **verify PD edition per work**                             | Manilius _Astronomica_ (`27.5k`), Velleius (`26.0k`), Frontinus _Strat._ (`24.0k`) & _Aq._ (`11.1k`), Hyginus _Astr._ (`22.4k`), Pliny _Panegyricus_ (`19.3k`), Cicero _De Legibus_ (`18.8k`), Fronto letters (`~34.6k`), Mela (`16.5k`), Apuleius phil. (`~20.1k`), Ampelius (`7.5k`) |
| **`patrologia_latina-dev`** (`PATROLOGIA_LATINA_ROOT`) |      1 |    `40,239` | **CC BY-SA 4.0** (Migne _PL_ 11)                                          | Zeno of Verona _Tractatus_ (`PHI 2150.001`) — already in Experimental Texts                                                                                                                                                                                                            |
| **`Tesserae`**                                         |      2 |     `5,410` | PD / Open                                                                 | Ennius _Annales_ (`3,538` w), Ps.-Cicero _In Sallustium_ (`1,872` w)                                                                                                                                                                                                                   |
| **`digilibLT`** _(optional / `NC` decision)_           |      7 |    `17,526` | **⚠️ CC BY-NC-SA 4.0** _(NonCommercial)_                                  | _Gai Epitome_ (`6.1k` — PHI PD Jan 2036), Granius Licinianus (`4.1k`), Caesius Bassus (`3.6k`), Ps.-Probus (`1.5k` — PD 2036), Apicius excerpts (`1.3k`), Florus (`0.9k`)                                                                                                              |
| **Total Phase 7**                                      | **45** | **321,036** | _(Without the 7 `NC` works: **38 works, 303,510 w** → `97.0%` / `96.8%`)_ |                                                                                                                                                                                                                                                                                        |

- **How we get there:**
  1. Promote **Zeno of Verona** (`40.2k`) directly from `$PATROLOGIA_LATINA_ROOT` (easiest single win in Phase 7).
  2. Audit and promote the **35 `TheLatinLibrary` works** in batches via `process_thelatinlibrary.ts` (highest-value prose/poetry first: Manilius, Velleius, Frontinus, Hyginus _Astr._, Pliny _Panegyricus_, Cicero _Leg._, Fronto, Mela, Apuleius phil.).
  3. Onboard the 2 **Tesserae** works (`5.4k`) after verifying their underlying pre-1931 editions (Vahlen 1903/1928 Ennius; Kurfess/Jordan Ps.-Cicero).
  4. Make an explicit license decision on the **7 `digilibLT` (`CC BY-NC-SA`) works** (`17.5k` w).
- **Risks & Challenges:**
  - **Copyright/edition verification for unnamed `TheLatinLibrary` HTML (Highest Risk in Phase 7):** Because PHI 5.3 uses post-1930 copyrighted editions for all 35 of these works (e.g., Goold 1985 Manilius, Mynors 1964 _Panegyricus_, Hellegouarc'h 1982 Velleius, van den Hout 1954 Fronto, Ranstrand 1971 Mela), **every TLL HTML file must be spot-checked against pre-1931 print editions** (Housman, Baehrens, Shipley/Ellis, Haines, Frick, Ziegler, etc.) before promotion to rule out silent transcription from a post-1930 edition (just as happened with TLL's Vulgate).
  - **HTML & citation quality variance in `TheLatinLibrary`:** Fronto (`fronto.html`), Manilius, and Apuleius philosophical treatises have irregular HTML headings, occasional OCR typos, or non-standard citation numbers requiring per-work config in `process_thelatinlibrary.ts`.
  - **`CC BY-NC-SA` license boundary (`digilibLT`):** If Morcus avoids NonCommercial restrictions across the main library, skip the 7 `digilibLT` works (`17.5k` w — only `0.2%` of the canon); note that 2 of them (`Gai Epitome` + `Ps.-Probus`, `7.5k` w) enter the US public domain on the PHI CD on **Jan 1, 2036**.
- **Exit Criteria:** Documented pre-1931 edition spot-check note per promoted TLL work (in `EXCLUSIONS.md` / work config), clean `validatePageCoverage` + corpus build.

---

### Deferred Tail — 7 Partial-Overlap Works

- **Delta:** `+7` partial gaps, **`+33,126` words** → `8,336,432` total (**`97.6%`** PHI Online / **`97.4%`** Classical `LAT`)
- **Works:**
  - **Columella, _De Re Rustica_ Books 10–12** (`PHI 0845.002` — **`32,629` w** missing; Morcus already has Books 1–9 / `79,178` w from Perseus `phi0845.phi002.perseus-lat3`; PHI CD uses Hedberg 1958 ©; TLL has `columella/columella.rr10–12.shtml`).
  - **6 Terence _Periochae_** (`PHI 1235.001`–`006` — **`497` w** total: 12-line verse summaries of C. Sulpicius Apollinaris missing from Morcus's 6 Terence plays; PHI CD uses Kauer-Lindsay 1958 ©; TLL has `ter.*.html`).
- **Why deferred & key challenges:**
  - **Multi-source work stitching:** Unlike Phases 1–7, these cannot be dropped in as standalone works without either (a) replacing Perseus Books 1–9 entirely or (b) adding a composite/stitching stage that merges Perseus TEI-XML Books 1–9 with TLL Books 10–12 under the same `phi0845.phi002` work ID while preserving existing URLs, bookmarks, and citation continuity.
  - **Mixed verse-in-prose:** Columella Book 10 (_De cultu hortorum_) is a 436-line hexameter poem inside an otherwise prose treatise; Books 11–12 return to prose.
  - **Edition provenance:** Verify TLL's `columella.rr10–12.shtml` against pre-1931 print editions (Lundström / Schneider / Ash) rather than Hedberg (1958) / Rodgers (2010).

---

## 4. Cross-Cutting Risks & Operational Guardrails

1. **`$PHI_JSON_ROOT` `walkDir` Trap:** `process_phi_json.ts` recursively parses **every `*.json` file** inside `$PHI_JSON_ROOT` as a `RawPhiJson` work. Never place allowlists, reports, or metadata JSON files inside `nkprasad12/phi-public-domain-json`.
2. **Copyright & Repo Hygiene:** Never commit or upload raw PHI CD files or any post-1930 copyrighted text (`> 1930` or `CIV0004`) to any repository. Keep `phi_cd_pd_allowlist.json` as the single source of truth for local CD extraction.
3. **URL Slugs & Backwards-Compatible Bookmarks:** When onboarding works for multi-work authors (Varro, Cicero, Servius, Porphyrio, Suetonius, Columella, Frontinus, Apuleius, Fronto), audit `SHORT_TITLE_BY_WORK_ID` and `URL_NAME_BY_WORK_ID` in [`src/common/library/library_slugs.ts`](../../library_slugs.ts) to prevent collisions. If any work initially sourced from `TheLatinLibrary` is ever upgraded to a named PHI CD edition (`phi-json-lat*`), preserve the old ID in `WORK_ID_ALIASES` ([`library_constants.ts`](../../library_constants.ts)).
4. **Catalog & Corpus Scaling (`318` → `~768` Works, `6.47M` → `~8.30M` Words):**
   - Benchmark `./morcus.sh build` / Rust corpus indexing and server startup RAM after Phase 5 (`+451k` w) and Phase 6 (`+642k` w).
   - Monitor Library browse/filter UX when Phases 3–4 add `~338` fragmentary/short works — consider lightweight UI grouping or a "Fragments" filter if the author list becomes noisy.
5. **Reprint Verification (`10` Works, `26,761` w):** The `9` Thulin _Agrimensores_ works (Phase 2, `19,402` w) and Varro _Menippeae_ (Phase 3, `7,359` w) are tagged `PD_REPRINT`. Spot-check them on the local CD against their 1913 / 1922 editions before publishing; skipping all 10 reduces the PHI CD total by only `0.33%` of the canon (`866,349` → `839,588` w).

---

## 5. Residual Beyond 97.6% (Out of Scope for Now)

After completing Phases 1–7 and the Deferred Tail, only **155 PHI works (`191,206` words, `2.36%` of the online canon)** remain without a clean digital source because PHI 5.3 digitized post-1930 copyrighted editions:

- **71.9% (`137,382` w)** sits in just **3 prose works**: Quintilian _Declamationes Minores_ (`81,058` w, Winterbottom 1984; Ritter 1884 PD in print), Hyginus _Fabulae_ (`29,840` w, Rose 1933 — **enters US public domain Jan 1, 2029**), and Scribonius Largus (`26,484` w, Sconocchia 1983; Helmreich 1887 PD in print).
- **Rolling US PD schedule (`2029–2039`)**: `50,850` additional words across 10 works automatically unlock from the PHI 5.3 CD over the next decade (see [PHI_CANON_SURVEY.md §8.5](PHI_CANON_SURVEY.md#85-rolling-us-public-domain-expiration-schedule-20292039-for-phi-53-cd-editions); note **0 works unlock in 2027–2028** because the CD has zero 1931 editions and no missing 1932 editions).
