/**
 * Pure TypeScript corpus text tokenization, editorial-bracket handling,
 * ligature/numeral folding, token normalization, and lemma cleaning.
 *
 * 1:1 cross-language mirror of `corpus_rust/src/build_corpus_v2/string_processing.rs`.
 * TS ↔ Rust parity is enforced by
 * `src/common/library/corpus/string_processing_rust_parity.test.ts`.
 */

import { assert } from "@/common/assert";

const TEXT_BREAK_CHAR_SET = new Set(
  " ()[];:.,?!'\n\t—\"†‘“”’<>–«»·…§°ʼʽ᾽′\u2329\u232a\u3008\u3009\u27e8\u27e9"
);

/**
 * Intra-word editorial bracket pairs in `[open, close]` order:
 * - Even index (`(bIdx & 1) === 0`) is an opening bracket; odd index is a
 *   closing bracket; `bIdx ^ 1` gives the matching delimiter.
 * - Indices `0..9` (`[] <> 〈〉 ⟨⟩`) are square/angle brackets eligible for
 *   both rule (a) and rule (b) in `isIntraWordBracket`.
 * - Indices `10..11` (`()`) must stay last: parentheses only join under rule
 *   (b) (a closed `(letters)` group), never rule (a) (`bIdx < 10`).
 */
const BRACKET_PAIRS = "[]<>\u2329\u232a\u3008\u3009\u27e8\u27e9()";

const LETTER_CHAR_RE = /\p{L}/u;
const COMBINING_MARK_CHAR_RE = /\p{M}/u;
const LETTER_OR_MARK_CHAR_RE = /[\p{L}\p{M}]/u;
const HAS_EDITORIAL_BRACKET_RE = /[[\]<>〈〉⟨⟩\u2329\u232a()]/u;
const SQUARE_BRACKET_DELETION_RE = /\[[^\]]*\]/g;
const EDITORIAL_BRACKET_CHAR_RE = /[[\]<>〈〉⟨⟩\u2329\u232a()]/gu;
const HAS_ROMAN_OR_LIGATURE_RE = /[æÆœŒǼǽǢǣ\u2160-\u217f]/;
const ROMAN_AND_LIGATURE_RE = /[æÆœŒ\u2160-\u217f]/gu;

const NEEDS_CORPUS_NORMALIZATION_RE = /[\u0080-\uffff[\]<>()]/;
const GREEK_CODEPOINT_RE = /[\u0370-\u03ff\u1f00-\u1fff]/u;
const COMBINING_MARK_RE = /\p{M}/gu;

const LIGATURE_MAP: Readonly<Record<string, string>> = {
  æ: "ae",
  Æ: "Ae",
  œ: "oe",
  Œ: "Oe",
};

export function isTextBreakChar(c: string): boolean {
  return TEXT_BREAK_CHAR_SET.has(c);
}

function hasLetterBefore(input: string, idx: number): boolean {
  let k = idx;
  while (k >= 0 && COMBINING_MARK_CHAR_RE.test(input[k])) {
    k--;
  }
  return k >= 0 && LETTER_CHAR_RE.test(input[k]);
}

function hasLetterAfter(input: string, idx: number): boolean {
  return idx < input.length && LETTER_CHAR_RE.test(input[idx]);
}

/**
 * Whether a bracket character (`[ ] < > 〈 〉 ⟨ ⟩ ( )`) at `input[i]` counts as
 * part of a word rather than a token break:
 * - (a) it is a square or angle bracket (`[ ] < > 〈 〉 ⟨ ⟩`) with a letter
 *   directly on both sides (`obsole[n]tior`, `fu〉ncturae`); or
 * - (b) it is part of a closed group containing only letters (and combining
 *   marks), and the group touches a letter on at least one outer side
 *   (`tacere[m]`, `[s]et`, `abolito〈que〉`, `<t>ibi`, `pr(aetoris)`).
 */
function isIntraWordBracket(input: string, i: number): boolean {
  const bIdx = BRACKET_PAIRS.indexOf(input[i]);
  if (bIdx < 0) {
    return false;
  }
  const left = hasLetterBefore(input, i - 1);
  const right = hasLetterAfter(input, i + 1);
  if (bIdx < 10 && left && right) {
    return true;
  }
  const isOpen = (bIdx & 1) === 0;
  const step = isOpen ? 1 : -1;
  let j = i + step;
  while (j >= 0 && j < input.length && LETTER_OR_MARK_CHAR_RE.test(input[j])) {
    j += step;
  }
  return (
    j !== i + step &&
    input[j] === BRACKET_PAIRS[bIdx ^ 1] &&
    hasLetterAfter(input, (isOpen ? i : j) + 1) &&
    (isOpen
      ? left || hasLetterAfter(input, j + 1)
      : right || hasLetterBefore(input, j - 1))
  );
}

function isTokenBreakAt(input: string, i: number): boolean {
  return isTextBreakChar(input[i]) && !isIntraWordBracket(input, i);
}

export function* processTokens(
  input: string
): Generator<[token: string, isWord: boolean]> {
  if (input.length === 0) {
    return;
  }
  let lastChunkStart = 0;
  let isInWord = !isTokenBreakAt(input, 0);
  for (let i = 0; i < input.length; i++) {
    const isBreak = isTokenBreakAt(input, i);
    const wordEnd = isInWord && isBreak;
    const breakEnd = !isInWord && !isBreak;
    if (wordEnd || breakEnd) {
      yield [input.substring(lastChunkStart, i), isInWord];
      isInWord = !isInWord;
      lastChunkStart = i;
    }
  }
  yield [input.substring(lastChunkStart), isInWord];
}

/**
 * Strips intra-word editorial brackets from a word token:
 * - Drops closed `[…]` deletions together with their bracketed content
 *   (`obsole[n]tior` → `obsoletior`, `tacere[m]` → `tacere`, `[s]et` → `et`).
 * - Strips any remaining `[ ] < > 〈 〉 ⟨ ⟩ ( )` bracket characters while
 *   keeping their content (`<t>ibi` → `tibi`, `abolito〈que〉` → `abolitoque`,
 *   `pr(aetoris)` → `praetoris`, `pudor[is` → `pudoris`).
 */
export function stripEditorialBrackets(word: string): string {
  if (!HAS_EDITORIAL_BRACKET_RE.test(word)) {
    return word;
  }
  return word
    .replaceAll(SQUARE_BRACKET_DELETION_RE, "")
    .replaceAll(EDITORIAL_BRACKET_CHAR_RE, "");
}

/**
 * Folds Latin ligatures (`æ Æ œ Œ`, including precomposed `ǽ Ǽ ǣ Ǣ`) to ASCII
 * digraphs (`ae Ae oe Oe`) and Roman numeral codepoints U+2160–U+217F to ASCII
 * letters. When folding occurs, the returned string is NFD-normalized so any
 * combining mark decomposed from `ǽ`/`ǣ` sits on the second vowel of the
 * expanded digraph.
 */
export function foldLatinLigaturesAndNumerals(input: string): string {
  if (!HAS_ROMAN_OR_LIGATURE_RE.test(input)) {
    return input;
  }
  return input
    .normalize("NFD")
    .replaceAll(
      ROMAN_AND_LIGATURE_RE,
      (ch) => LIGATURE_MAP[ch] ?? ch.normalize("NFKD")
    );
}

/**
 * Normalizes a word token for corpus storage (`tokens[]` in
 * `latin_corpus_raw.txt`) and, when lowercased by the caller, the vocabulary
 * index key (`normalizedWord`).
 *
 * - **Greek path** (contains any Greek or Greek Extended codepoint, including
 *   mixed forms like `οἴνῳque`): NFD, strip only U+0304 (macron) and U+0306
 *   (breve), keeping Greek breathings, accents, and iota subscripts.
 * - **Latin path** (everything else):
 *   1. NFD (so precomposed ligatures with marks like `ǽ`/`ǣ` decompose to
 *      `æ` + mark before folding, and `\u2329`/`\u232a` canonicalize to
 *      `〈`/`〉`).
 *   2. Drop closed `[…]` deletions together with their content (`obsole[n]tior`
 *      → `obsoletior`), and strip `< > 〈 〉 ⟨ ⟩ ( )` editorial bracket
 *      characters while keeping their content (`<t>ibi` → `tibi`,
 *      `abolito〈que〉` → `abolitoque`, `pr(aetoris)` → `praetoris`).
 *   3. Fold Roman numeral codepoints U+2160–U+217F to ASCII letters and
 *      ligatures `æ Æ œ Œ` to `ae Ae oe Oe`.
 *   4. Strip all combining marks `\p{M}`.
 * - Fallback: if stripping leaves an empty string (e.g. a standalone combining
 *   mark `\u0335`), keep the NFD-normalized `token` so every word token
 *   retains a non-empty slot aligned with the reader.
 */
export function normalizeCorpusToken(token: string): string {
  assert(token.length > 0, "Corpus word token must not be empty");
  // Plain ASCII without editorial brackets has no combining marks, ligatures,
  // or Roman numeral codepoints and is unchanged by NFD (most Latin words).
  if (!NEEDS_CORPUS_NORMALIZATION_RE.test(token)) {
    return token;
  }
  const nfd = token.normalize("NFD");

  if (GREEK_CODEPOINT_RE.test(nfd)) {
    const greekStripped = nfd.replaceAll("\u0304", "").replaceAll("\u0306", "");
    return greekStripped.length > 0 ? greekStripped : nfd;
  }

  const debracketed = stripEditorialBrackets(nfd);
  const folded = foldLatinLigaturesAndNumerals(debracketed);
  const stripped = folded.replaceAll(COMBINING_MARK_RE, "");
  return stripped.length > 0 ? stripped : nfd;
}

export function cleanLemma(lemma: string): string {
  return lemma
    .replaceAll("^", "\u0306")
    .replaceAll("_", "\u0304")
    .replaceAll("-", "");
}
