import {
  cleanLemma,
  foldLatinLigaturesAndNumerals,
  isTextBreakChar,
  normalizeCorpusToken,
  processTokens,
  stripEditorialBrackets,
} from "@/common/corpus_string_processing";

interface StringProcessingCheckRequest {
  includeBmpBreakCodepoints?: boolean;
  processTokens?: string[];
  stripEditorialBrackets?: string[];
  foldLatinLigaturesAndNumerals?: string[];
  normalizeCorpusToken?: string[];
  cleanLemma?: string[];
}

interface StringProcessingCheckResponse {
  bmpBreakCodepoints: number[];
  processTokens: Array<Array<[string, boolean]>>;
  stripEditorialBrackets: string[];
  foldLatinLigaturesAndNumerals: string[];
  normalizeCorpusToken: string[];
  cleanLemma: string[];
}

interface CorpusRustBindings {
  checkCorpusStringProcessing: (requestJson: string) => string;
}

function loadRustBindings(): CorpusRustBindings {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(`${process.cwd()}/build/corpus-rust-bindings`);
  } catch {
    throw new Error(
      "Missing Rust corpus bindings. Run `npm run setup-node-bindgen`."
    );
  }
}

function runRustCheck(
  bindings: CorpusRustBindings,
  request: StringProcessingCheckRequest
): StringProcessingCheckResponse {
  return JSON.parse(
    bindings.checkCorpusStringProcessing(JSON.stringify(request))
  ) as StringProcessingCheckResponse;
}

const CURATED_TOKEN_CASES: readonly string[] = [
  "",
  "   ...?! ",
  "hello",
  ".",
  "hello.",
  "hello world",
  "Hello, world!",
  "hello darkness. (my) old",
  "hello\ndarkness\tmy",
  "[hello darkness. (my) old]",
  "h.ell;o darkness",
  // Intra-word editorial brackets (all 6 pairs: [] <> 〈〉 〈〉 ⟨⟩ ())
  "obsole[n]tior",
  "fu〉ncturae",
  "fu\u232ancturae",
  "Infama<n>s",
  "tacere[m]",
  "[s]et",
  "abolito〈que〉",
  "abolito\u2329que\u232a",
  "<t>ibi",
  "pr(aetoris)",
  "⟨T⟩K",
  "K(a)l(endas)",
  "⟨CC⟩Z",
  // Standalone, multi-word, unclosed, nested, and digit/symbol-adjacent brackets
  "<in>",
  "[dum coquitur]",
  "〈poenae",
  "enim〉",
  "〈",
  "(quaeso)",
  "(hello)[world] pudor[is",
  "a[[b]]c",
  "a((b))c",
  "[certa]1",
  "terras(19-23)",
  "Augustus)1",
  "cedere)nescia",
  "e(iiciens",
  "e)mo\\s",
  "*[et",
  "*)ενοσίχθονα",
  "ae[s at]que conteri[t epip]horis",
  // Non-ASCII editorial punctuation, curly quotes, hyphens, Greek elision marks
  "res-publica",
  "“salve”—inquit–‘vale’",
  "–sīc est– «aliqua» ·X·III … §20 °",
  "παρ᾽ δʼ ʽἡρακλέους γλαῦκ′ ἀπόλλω·",
  "«salve»—inquit…‘vale’·§°ʼʽ᾽′",
  // Polytonic Greek + macrons/breves, ligatures, Roman numerals, combining marks
  "Cæsar Œdipus ǽ Ǣ Ⅻ ⅿ",
  "οἴνῳ\u0304que ΟΔΥΣΣΕΥΣ ΣΩΚΡΑΤΗΣ",
  "a\u0323b\u0301c\u0304d\u0306",
  "a\u0301[b]c d(e\u0301}f) d(e\u0301f) g[h\u0323]i",
  "\u0335",
  // Special Unicode case/letter chars (İ, ẞ, ſ, Ω, Å) and astral codepoints
  "İSTANBUL ẞtrasse ſalutem \u2126mega Ångström",
  "ſ>𝔞<<",
  "〈𐐀〉ẞ",
  "\u2126[𝔞)Ǣ",
  "a[𐐀]b c〈𐐀〉d e(𐐀)f",
];

const CURATED_WORD_CASES: readonly string[] = [
  "arma",
  "māter",
  "bŏnus",
  "égo",
  "Égo",
  "poëtae",
  "aër",
  "denûm",
  "ca\u0323sin\u0323u\u0323st",
  "x\u0305v\u0305i\u0305",
  "|x\u0305x\u0305x\u0305",
  "verres\u0335",
  "ⅹ\u0305ⅰ\u0305ⅰ\u0305",
  "|ⅽ\u0305ⅹ\u0305ⅹ\u0305ⅹ\u0305ⅰ\u0305ⅰ\u0305ⅰ\u0305ⅰ\u0305|",
  "ⅾ\u0305ⅽ\u0305ⅽ\u0305ⅹ\u0305ⅹ\u0305ⅴ\u0305",
  "ⅼ\u0305ⅹ\u0305ⅹ\u0305ⅰ\u0305ⅰ\u0305",
  "ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅪⅫⅬⅭⅮⅯ",
  "ⅰⅱⅲⅳⅴⅵⅶⅷⅸⅹⅺⅻⅼⅽⅾⅿ",
  "præterierat",
  "quæso",
  "Ægyptus",
  "cœrceas",
  "Œdipus",
  "quǽso",
  "Ǽgyptus",
  "prǣter",
  "Ǣgyptus",
  "καὶ",
  "ἀφροδίτη",
  "οἴνῳque",
  "οἴνῳ\u0304que",
  "ὅμοιόνque",
  "α\u0304\u0301",
  "α\u0306",
  "ciↄ",
  "ccciↄↄↄ",
  "ⅰↄ",
  "∞cc",
  "s¯",
  "is÷",
  "\u0430c",
  "obsole[n]tior",
  "tacere[m]",
  "[s]et",
  "or[di]narentur",
  "[de]cedentibus",
  "Infama<n>s",
  "<t>ibi",
  "abolito〈que〉",
  "abolito\u2329que\u232a",
  "fu〉ncturae",
  "pr(aetoris)",
  "K(a)l(endas)",
  "⟨T⟩K",
  "⟨CC⟩Z",
  "pudor[is",
  "ae[s",
  "at]que",
  "conteri[t",
  "epip]horis",
  "a[[b]]c",
  "\u0335",
  "\u0301",
  "İẞſ\u2126Å",
  "𝔞𐐀\u{1D167}",
];

const CURATED_LEMMA_CASES: readonly string[] = [
  "",
  "amo",
  "a_mo^",
  "ab-du_co",
  "re-fe^ro_",
  "---",
  "^^^___",
  "quae_ro^",
];

/** Mulberry32 deterministic PRNG so fuzz parity is 100% reproducible. */
function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FUZZ_ALPHABET: readonly string[] = [
  "a",
  "e",
  "o",
  "r",
  "s",
  "t",
  "A",
  "C",
  "1",
  "-",
  " ",
  ".",
  ",",
  ";",
  "?",
  "!",
  '"',
  "'",
  "\n",
  "\t",
  "[",
  "]",
  "<",
  ">",
  "\u2329",
  "\u232a",
  "〈",
  "〉",
  "⟨",
  "⟩",
  "(",
  ")",
  "–",
  "—",
  "‘",
  "’",
  "“",
  "”",
  "«",
  "»",
  "·",
  "…",
  "§",
  "°",
  "ʼ",
  "ʽ",
  "᾽",
  "′",
  "æ",
  "Æ",
  "œ",
  "Œ",
  "ǽ",
  "Ǽ",
  "ǣ",
  "Ǣ",
  "Ⅰ",
  "Ⅻ",
  "ⅹ",
  "ⅿ",
  "α",
  "ο",
  "ω",
  "ἴ",
  "ῳ",
  "Ω",
  "\u2126",
  "İ",
  "ẞ",
  "ſ",
  "Å",
  "\u0301",
  "\u0304",
  "\u0305",
  "\u0306",
  "\u0323",
  "\u0335",
  "𝔞",
  "𐐀",
  "\u{1D167}",
  "^",
  "_",
];

function generateFuzzStrings(count: number, seed: number): string[] {
  const rand = makePrng(seed);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const len = 1 + Math.floor(rand() * 14);
    let s = "";
    for (let j = 0; j < len; j++) {
      s += FUZZ_ALPHABET[Math.floor(rand() * FUZZ_ALPHABET.length)];
    }
    out.push(s);
  }
  return out;
}

describe("Corpus string processing TS vs Rust parity", () => {
  const bindings = loadRustBindings();

  it("matches isTextBreakChar across all 65,536 BMP code points", () => {
    const tsBreakCodepoints: number[] = [];
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) {
        continue;
      }
      if (isTextBreakChar(String.fromCharCode(cp))) {
        tsBreakCodepoints.push(cp);
      }
    }

    const rust = runRustCheck(bindings, { includeBmpBreakCodepoints: true });
    expect(rust.bmpBreakCodepoints).toStrictEqual(tsBreakCodepoints);
  });

  it("matches curated fixtures for tokenization, brackets, ligatures, normalization, and cleanLemma", () => {
    const rust = runRustCheck(bindings, {
      processTokens: [...CURATED_TOKEN_CASES],
      stripEditorialBrackets: [...CURATED_WORD_CASES],
      foldLatinLigaturesAndNumerals: [...CURATED_WORD_CASES],
      normalizeCorpusToken: [...CURATED_WORD_CASES],
      cleanLemma: [...CURATED_LEMMA_CASES],
    });

    const tsTokens = CURATED_TOKEN_CASES.map((s) =>
      Array.from(processTokens(s))
    );
    const tsStripped = CURATED_WORD_CASES.map((s) => stripEditorialBrackets(s));
    const tsFolded = CURATED_WORD_CASES.map((s) =>
      foldLatinLigaturesAndNumerals(s)
    );
    const tsNormalized = CURATED_WORD_CASES.map((s) => normalizeCorpusToken(s));
    const tsLemmata = CURATED_LEMMA_CASES.map((s) => cleanLemma(s));

    expect(rust.processTokens).toStrictEqual(tsTokens);
    expect(rust.stripEditorialBrackets).toStrictEqual(tsStripped);
    expect(rust.foldLatinLigaturesAndNumerals).toStrictEqual(tsFolded);
    expect(rust.normalizeCorpusToken).toStrictEqual(tsNormalized);
    expect(rust.cleanLemma).toStrictEqual(tsLemmata);
  });

  it("matches deterministic fuzz batch (800 strings) across all helpers", () => {
    const fuzzInputs = generateFuzzStrings(800, 0x5eed_c0de);
    const rust = runRustCheck(bindings, {
      processTokens: fuzzInputs,
      stripEditorialBrackets: fuzzInputs,
      foldLatinLigaturesAndNumerals: fuzzInputs,
      normalizeCorpusToken: fuzzInputs,
      cleanLemma: fuzzInputs,
    });

    for (let i = 0; i < fuzzInputs.length; i++) {
      const input = fuzzInputs[i];
      expect(rust.processTokens[i]).toStrictEqual(
        Array.from(processTokens(input))
      );
      expect(rust.stripEditorialBrackets[i]).toBe(
        stripEditorialBrackets(input)
      );
      expect(rust.foldLatinLigaturesAndNumerals[i]).toBe(
        foldLatinLigaturesAndNumerals(input)
      );
      expect(rust.normalizeCorpusToken[i]).toBe(normalizeCorpusToken(input));
      expect(rust.cleanLemma[i]).toBe(cleanLemma(input));
    }
  });
});
