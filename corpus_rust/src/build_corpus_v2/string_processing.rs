//! Pure-Rust corpus text tokenization, editorial-bracket handling, and token/lemma normalization.
//!
//! 1:1 cross-language mirror of `src/common/corpus_string_processing.ts`.
//! TS ↔ Rust parity is enforced by
//! `src/common/library/corpus/string_processing_rust_parity.test.ts`.

use std::borrow::Cow;
use unicode_general_category::{GeneralCategory, get_general_category};
use unicode_normalization::UnicodeNormalization;

/// Exact mirror of `TEXT_BREAK_CHAR_SET` in `src/common/corpus_string_processing.ts`.
#[inline]
pub fn is_text_break_char(c: char) -> bool {
    matches!(
        c,
        ' ' | '('
            | ')'
            | '['
            | ']'
            | ';'
            | ':'
            | '.'
            | ','
            | '?'
            | '!'
            | '\''
            | '\n'
            | '\t'
            | '"'
            | '<'
            | '>'
            | '\u{00A7}' // §
            | '\u{00AB}' // «
            | '\u{00B0}' // °
            | '\u{00B7}' // ·
            | '\u{00BB}' // »
            | '\u{02BC}' // ʼ
            | '\u{02BD}' // ʽ
            | '\u{1FBD}' // ᾽
            | '\u{2013}' // –
            | '\u{2014}' // —
            | '\u{2018}' // ‘
            | '\u{2019}' // ’
            | '\u{201C}' // “
            | '\u{201D}' // ”
            | '\u{2020}' // †
            | '\u{2026}' // …
            | '\u{2032}' // ′
            | '\u{2329}' // 〈
            | '\u{232A}' // 〉
            | '\u{27E8}' // ⟨
            | '\u{27E9}' // ⟩
            | '\u{3008}' // 〈
            | '\u{3009}' // 〉
    )
}

/// Intra-word editorial bracket pairs in `[open, close]` order, matching
/// `BRACKET_PAIRS` in `src/common/corpus_string_processing.ts`.
const BRACKET_PAIRS: [char; 12] = [
    '[', ']', '<', '>', '\u{2329}', '\u{232A}', '\u{3008}', '\u{3009}', '\u{27E8}', '\u{27E9}',
    '(', ')',
];

#[inline]
fn bracket_index(c: char) -> Option<usize> {
    match c {
        '[' => Some(0),
        ']' => Some(1),
        '<' => Some(2),
        '>' => Some(3),
        '\u{2329}' => Some(4),
        '\u{232A}' => Some(5),
        '\u{3008}' => Some(6),
        '\u{3009}' => Some(7),
        '\u{27E8}' => Some(8),
        '\u{27E9}' => Some(9),
        '(' => Some(10),
        ')' => Some(11),
        _ => None,
    }
}

#[inline]
fn is_letter(c: char) -> bool {
    if c.is_ascii() {
        return c.is_ascii_alphabetic();
    }
    matches!(
        get_general_category(c),
        GeneralCategory::UppercaseLetter
            | GeneralCategory::LowercaseLetter
            | GeneralCategory::TitlecaseLetter
            | GeneralCategory::ModifierLetter
            | GeneralCategory::OtherLetter
    )
}

#[inline]
fn is_combining_mark(c: char) -> bool {
    if c.is_ascii() {
        return false;
    }
    matches!(
        get_general_category(c),
        GeneralCategory::NonspacingMark
            | GeneralCategory::SpacingMark
            | GeneralCategory::EnclosingMark
    )
}

/// JS `corpus_string_processing.ts` indexes UTF-16 code units (`input[k]`) in its intra-word bracket
/// helpers, so astral code points (`> U+FFFF`) appear as lone surrogates that match neither
/// `/\p{L}/u` nor `/\p{M}/u` and stop the scan. Restricting the bracket helpers to BMP
/// scalar values guarantees exact parity with JS without UTF-16 indexing drift.
/// (`normalize_corpus_token` still uses full `is_combining_mark` to match JS `/\p{M}/gu`.)
#[inline]
fn is_bmp_letter(c: char) -> bool {
    (c as u32) <= 0xFFFF && is_letter(c)
}

#[inline]
fn is_bmp_combining_mark(c: char) -> bool {
    (c as u32) <= 0xFFFF && is_combining_mark(c)
}

#[inline]
fn has_letter_before(chars: &[(usize, char)], idx: isize) -> bool {
    let mut k = idx;
    while k >= 0 && is_bmp_combining_mark(chars[k as usize].1) {
        k -= 1;
    }
    k >= 0 && is_bmp_letter(chars[k as usize].1)
}

#[inline]
fn has_letter_after(chars: &[(usize, char)], idx: usize) -> bool {
    idx < chars.len() && is_bmp_letter(chars[idx].1)
}

/// Exact mirror of `isIntraWordBracket` in `src/common/corpus_string_processing.ts`.
fn is_intra_word_bracket(chars: &[(usize, char)], i: usize) -> bool {
    let Some(b_idx) = bracket_index(chars[i].1) else {
        return false;
    };
    let left = has_letter_before(chars, i as isize - 1);
    let right = has_letter_after(chars, i + 1);
    if b_idx < 10 && left && right {
        return true;
    }
    let is_open = (b_idx & 1) == 0;
    let step: isize = if is_open { 1 } else { -1 };
    let mut j = i as isize + step;
    while j >= 0 && (j as usize) < chars.len() {
        let ch = chars[j as usize].1;
        if is_bmp_letter(ch) || is_bmp_combining_mark(ch) {
            j += step;
        } else {
            break;
        }
    }
    if j == i as isize + step || j < 0 || (j as usize) >= chars.len() {
        return false;
    }
    let j_usize = j as usize;
    if chars[j_usize].1 != BRACKET_PAIRS[b_idx ^ 1] {
        return false;
    }
    let inner_start = if is_open { i + 1 } else { j_usize + 1 };
    if !has_letter_after(chars, inner_start) {
        return false;
    }
    if is_open {
        left || has_letter_after(chars, j_usize + 1)
    } else {
        right || has_letter_before(chars, j - 1)
    }
}

/// Lookup table for ASCII bytes (0..128): bit 0 = is break char, bit 1 = is editorial bracket.
const ASCII_CLASS: [u8; 128] = {
    let mut table = [0u8; 128];
    let breaks = b" ()[];:.,?!'\n\t\"<>";
    let mut i = 0;
    while i < breaks.len() {
        table[breaks[i] as usize] |= 1;
        i += 1;
    }
    let brackets = b"[]<>()";
    let mut j = 0;
    while j < brackets.len() {
        table[brackets[j] as usize] |= 2;
        j += 1;
    }
    table
};

/// Fallible mirror of `processTokens` in `src/common/corpus_string_processing.ts`, invoking
/// `cb(slice, is_word)` without allocating a `Vec` on the common bracket-free path and
/// short-circuiting on the first `Err`.
pub fn try_for_each_token<'a, E>(
    input: &'a str,
    mut cb: impl FnMut(&'a str, bool) -> Result<(), E>,
) -> Result<(), E> {
    if input.is_empty() {
        return Ok(());
    }
    // Single-pass check for pure-ASCII bracket-free rows (the vast majority of corpus rows).
    let bytes = input.as_bytes();
    let mut all_simple_ascii = true;
    for &b in bytes {
        if b >= 0x80 || (ASCII_CLASS[b as usize] & 2) != 0 {
            all_simple_ascii = false;
            break;
        }
    }
    if all_simple_ascii {
        let mut is_in_word = (ASCII_CLASS[bytes[0] as usize] & 1) == 0;
        let mut last_start = 0usize;
        for (i, &b) in bytes.iter().enumerate().skip(1) {
            let is_break = (ASCII_CLASS[b as usize] & 1) != 0;
            if is_in_word == is_break {
                cb(&input[last_start..i], is_in_word)?;
                is_in_word = !is_in_word;
                last_start = i;
            }
        }
        cb(&input[last_start..], is_in_word)?;
        return Ok(());
    }

    let has_brackets = input.chars().any(|c| bracket_index(c).is_some());
    if !has_brackets {
        let mut iter = input.char_indices();
        let Some((_, first)) = iter.next() else {
            return Ok(());
        };
        let mut is_in_word = !is_text_break_char(first);
        let mut last_start = 0usize;
        for (byte_idx, c) in iter {
            let is_break = is_text_break_char(c);
            if is_in_word == is_break {
                cb(&input[last_start..byte_idx], is_in_word)?;
                is_in_word = !is_in_word;
                last_start = byte_idx;
            }
        }
        cb(&input[last_start..], is_in_word)?;
        return Ok(());
    }

    let chars: Vec<(usize, char)> = input.char_indices().collect();
    let is_break_at = |idx: usize| -> bool {
        is_text_break_char(chars[idx].1) && !is_intra_word_bracket(&chars, idx)
    };
    let mut is_in_word = !is_break_at(0);
    let mut last_start = 0usize;
    for (i, &(byte_idx, _)) in chars.iter().enumerate().skip(1) {
        let is_break = is_break_at(i);
        if is_in_word == is_break {
            cb(&input[last_start..byte_idx], is_in_word)?;
            is_in_word = !is_in_word;
            last_start = byte_idx;
        }
    }
    cb(&input[last_start..], is_in_word)
}

/// Exact mirror of `processTokens` in `src/common/corpus_string_processing.ts`, invoking
/// `cb(slice, is_word)` without allocating a `Vec` on the common bracket-free path.
pub fn for_each_token<'a>(input: &'a str, mut cb: impl FnMut(&'a str, bool)) {
    let _ = try_for_each_token::<std::convert::Infallible>(input, |tok, is_word| {
        cb(tok, is_word);
        Ok(())
    });
}

/// Collects all `(token, is_word)` slices from `for_each_token`.
pub fn process_tokens(input: &str) -> Vec<(&str, bool)> {
    let mut out = Vec::new();
    for_each_token(input, |tok, is_word| out.push((tok, is_word)));
    out
}

/// Break classification between consecutive rows in a work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RowBreakType {
    None,
    Soft,
    Hard,
}

/// Classifies the break between `row_idx - 1` and `row_idx`:
/// - `None` for the first row or before any token has been emitted;
/// - `Hard` when section depth changes or any non-leaf section prefix differs;
/// - `Soft` between leaf sibling rows (e.g. `1.2.1` -> `1.2.2`).
#[inline]
pub fn classify_row_break(
    row_idx: usize,
    num_tokens: usize,
    row_ids: &[Vec<String>],
) -> RowBreakType {
    if row_idx == 0 || num_tokens == 0 {
        return RowBreakType::None;
    }
    let Some(curr) = row_ids.get(row_idx) else {
        return RowBreakType::None;
    };
    let Some(prev) = row_ids.get(row_idx - 1) else {
        return RowBreakType::None;
    };
    if curr.len() != prev.len() {
        return RowBreakType::Hard;
    }
    if curr.len() > 1 {
        for i in 0..(curr.len() - 1) {
            if curr[i] != prev[i] {
                return RowBreakType::Hard;
            }
        }
    }
    RowBreakType::Soft
}

/// Returns whether a non-word break token introduces a hard break in the corpus index
/// (any break token containing `.`).
#[inline]
pub fn is_hard_break_token(break_token: &str) -> bool {
    break_token.contains('.')
}

#[inline]
fn needs_corpus_normalization(token: &str) -> bool {
    token
        .bytes()
        .any(|b| b >= 0x80 || matches!(b, b'[' | b']' | b'<' | b'>' | b'(' | b')'))
}

#[inline]
fn is_greek_codepoint(c: char) -> bool {
    matches!(c, '\u{0370}'..='\u{03FF}' | '\u{1F00}'..='\u{1FFF}')
}

#[inline]
fn is_editorial_bracket(c: char) -> bool {
    bracket_index(c).is_some()
}

/// Exact mirror of `stripEditorialBrackets` in `src/common/corpus_string_processing.ts`.
pub fn strip_editorial_brackets(word: &str) -> Cow<'_, str> {
    if !word.chars().any(is_editorial_bracket) {
        return Cow::Borrowed(word);
    }
    // Step 1: drop closed `[...]` deletions (non-greedy `/\[[^\]]*\]/g`).
    let mut after_square = String::with_capacity(word.len());
    let mut rest = word;
    while let Some(open) = rest.find('[') {
        after_square.push_str(&rest[..open]);
        let after_open = &rest[open + 1..];
        if let Some(close) = after_open.find(']') {
            rest = &after_open[close + 1..];
        } else {
            // Unclosed `[`: keep remaining chars (the `[` itself is stripped in step 2).
            after_square.push('[');
            rest = after_open;
            break;
        }
    }
    after_square.push_str(rest);

    // Step 2: strip any remaining editorial bracket characters.
    let mut out = String::with_capacity(after_square.len());
    for c in after_square.chars() {
        if !is_editorial_bracket(c) {
            out.push(c);
        }
    }
    Cow::Owned(out)
}

#[inline]
fn is_roman_or_ligature(c: char) -> bool {
    matches!(
        c,
        'æ' | 'Æ' | 'œ' | 'Œ' | 'Ǽ' | 'ǽ' | 'Ǣ' | 'ǣ' | '\u{2160}'..='\u{217F}'
    )
}

/// Exact mirror of `foldLatinLigaturesAndNumerals` in `src/common/corpus_string_processing.ts`.
pub fn fold_latin_ligatures_and_numerals(input: &str) -> Cow<'_, str> {
    if !input.chars().any(is_roman_or_ligature) {
        return Cow::Borrowed(input);
    }
    let mut out = String::with_capacity(input.len() + 4);
    for c in input.nfd() {
        match c {
            'æ' => out.push_str("ae"),
            'Æ' => out.push_str("Ae"),
            'œ' => out.push_str("oe"),
            'Œ' => out.push_str("Oe"),
            '\u{2160}'..='\u{217F}' => {
                for expanded in c.nfkd() {
                    out.push(expanded);
                }
            }
            _ => out.push(c),
        }
    }
    Cow::Owned(out)
}

/// Exact mirror of `normalizeCorpusToken` in `src/common/corpus_string_processing.ts`.
pub fn normalize_corpus_token(token: &str) -> Cow<'_, str> {
    if !needs_corpus_normalization(token) {
        return Cow::Borrowed(token);
    }
    let nfd: String = token.nfd().collect();
    if nfd.chars().any(is_greek_codepoint) {
        let greek_stripped: String = nfd
            .chars()
            .filter(|&c| c != '\u{0304}' && c != '\u{0306}')
            .collect();
        return if greek_stripped.is_empty() {
            Cow::Owned(nfd)
        } else {
            Cow::Owned(greek_stripped)
        };
    }

    let debracketed = strip_editorial_brackets(&nfd);
    let folded = fold_latin_ligatures_and_numerals(&debracketed);
    let stripped: String = folded.chars().filter(|&c| !is_combining_mark(c)).collect();
    if stripped.is_empty() {
        Cow::Owned(nfd)
    } else {
        Cow::Owned(stripped)
    }
}

/// Lowercases a string with a zero-allocation fast path for already-lowercase ASCII.
#[inline]
pub fn to_lowercase_cow(s: &str) -> Cow<'_, str> {
    if s.bytes().all(|b| b < 0x80 && !b.is_ascii_uppercase()) {
        return Cow::Borrowed(s);
    }
    if s.is_ascii() {
        return Cow::Owned(s.to_ascii_lowercase());
    }
    Cow::Owned(s.to_lowercase())
}

/// Exact mirror of `cleanLemma` in `src/common/corpus_string_processing.ts`.
pub fn clean_lemma(lemma: &str) -> String {
    let mut out = String::with_capacity(lemma.len());
    for c in lemma.chars() {
        match c {
            '^' => out.push('\u{0306}'),
            '_' => out.push('\u{0304}'),
            '-' => {}
            _ => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_empty_string() {
        assert_eq!(process_tokens(""), vec![]);
    }

    #[test]
    fn test_single_word() {
        assert_eq!(process_tokens("hello"), vec![("hello", true)]);
    }

    #[test]
    fn test_single_punctuation() {
        assert_eq!(process_tokens("."), vec![(".", false)]);
    }

    #[test]
    fn test_word_with_punctuation() {
        assert_eq!(
            process_tokens("hello."),
            vec![("hello", true), (".", false)]
        );
    }

    #[test]
    fn test_multiple_words_with_spaces() {
        assert_eq!(
            process_tokens("hello world"),
            vec![("hello", true), (" ", false), ("world", true)]
        );
    }

    #[test]
    fn test_sentence_with_punctuation() {
        assert_eq!(
            process_tokens("Hello, world!"),
            vec![
                ("Hello", true),
                (", ", false),
                ("world", true),
                ("!", false)
            ]
        );
    }

    #[test]
    fn test_parentheses_and_brackets() {
        assert_eq!(
            process_tokens("(hello)[world]"),
            vec![
                ("(", false),
                ("hello", true),
                (")[", false),
                ("world", true),
                ("]", false)
            ]
        );
    }

    #[test]
    fn test_intra_word_editorial_brackets() {
        assert_eq!(
            process_tokens("obsole[n]tior"),
            vec![("obsole[n]tior", true)]
        );
        assert_eq!(process_tokens("tacere[m]"), vec![("tacere[m]", true)]);
        assert_eq!(process_tokens("[s]et"), vec![("[s]et", true)]);
        assert_eq!(
            process_tokens("abolito〈que〉"),
            vec![("abolito〈que〉", true)]
        );
        assert_eq!(process_tokens("<t>ibi"), vec![("<t>ibi", true)]);
        assert_eq!(process_tokens("pr(aetoris)"), vec![("pr(aetoris)", true)]);
        assert_eq!(process_tokens("fu〉ncturae"), vec![("fu〉ncturae", true)]);
    }

    #[test]
    fn test_parentheses_never_join_by_unclosed_rule() {
        // Parentheses only join under rule (b) (closed group), never rule (a).
        assert_eq!(
            process_tokens("foo(bar"),
            vec![("foo", true), ("(", false), ("bar", true)]
        );
        assert_eq!(
            process_tokens("foo)bar"),
            vec![("foo", true), (")", false), ("bar", true)]
        );
    }

    #[test]
    fn test_astral_codepoints_do_not_join_editorial_brackets() {
        // Mirrors JS UTF-16 code-unit indexing where astral codepoints appear as lone
        // surrogates and therefore do not satisfy /\p{L}/u or /\p{M}/u in bracket scans.
        assert_eq!(
            process_tokens("ſ>𝔞<<"),
            vec![("ſ", true), (">", false), ("𝔞", true), ("<<", false)]
        );
        assert_eq!(
            process_tokens("〈𐐀〉ẞ"),
            vec![("〈", false), ("𐐀", true), ("〉", false), ("ẞ", true)]
        );
        assert_eq!(
            process_tokens("\u{2126}[𝔞)Ǣ"),
            vec![
                ("\u{2126}", true),
                ("[", false),
                ("𝔞", true),
                (")", false),
                ("Ǣ", true),
            ]
        );
    }

    #[test]
    fn test_hyphens_and_curly_quotes() {
        // ASCII hyphen is not a break char; en-dash, em-dash, and curly quotes are breaks.
        assert_eq!(process_tokens("res-publica"), vec![("res-publica", true)]);
        assert_eq!(
            process_tokens("“salve”—inquit–‘vale’"),
            vec![
                ("“", false),
                ("salve", true),
                ("”—", false),
                ("inquit", true),
                ("–‘", false),
                ("vale", true),
                ("’", false),
            ]
        );
    }

    #[test]
    fn test_normalize_corpus_token() {
        assert!(matches!(
            normalize_corpus_token("arma"),
            Cow::Borrowed("arma")
        ));
        assert_eq!(normalize_corpus_token("obsole[n]tior"), "obsoletior");
        assert_eq!(normalize_corpus_token("tacere[m]"), "tacere");
        assert_eq!(normalize_corpus_token("[s]et"), "et");
        assert_eq!(normalize_corpus_token("<t>ibi"), "tibi");
        assert_eq!(normalize_corpus_token("abolito〈que〉"), "abolitoque");
        assert_eq!(normalize_corpus_token("pr(aetoris)"), "praetoris");
        assert_eq!(normalize_corpus_token("Cæsar"), "Caesar");
        assert_eq!(normalize_corpus_token("ǽ"), "ae");
        assert_eq!(normalize_corpus_token("Ⅻ"), "XII");
        assert_eq!(normalize_corpus_token("āēīōūăĕĭŏŭ"), "aeiouaeiou");
        assert_eq!(
            normalize_corpus_token("οἴνῳ\u{0304}que"),
            "ο\u{03b9}\u{0313}\u{0301}νω\u{0345}que"
        );
        assert_eq!(normalize_corpus_token(""), "");
    }

    #[test]
    fn test_clean_lemma() {
        assert_eq!(clean_lemma("amo"), "amo");
        assert_eq!(clean_lemma("a_mo^"), "a\u{0304}mo\u{0306}");
        assert_eq!(clean_lemma("ab-du_co"), "abdu\u{0304}co");
        assert_eq!(clean_lemma(""), "");
    }

    #[test]
    fn test_to_lowercase_cow() {
        assert!(matches!(to_lowercase_cow("arma"), Cow::Borrowed("arma")));
        assert_eq!(to_lowercase_cow("Arma"), "arma");
        assert_eq!(to_lowercase_cow("ΟΔΥΣΣΕΥΣ"), "οδυσσευς");
    }

    #[test]
    fn test_classify_row_break() {
        let ids: Vec<Vec<String>> = vec![
            vec!["1".into(), "1".into()],
            vec!["1".into(), "2".into()],
            vec!["2".into(), "1".into()],
            vec!["2".into(), "1".into(), "1".into()],
            vec!["2".into(), "1".into(), "2".into()],
        ];
        // First row or zero tokens -> None
        assert_eq!(classify_row_break(0, 10, &ids), RowBreakType::None);
        assert_eq!(classify_row_break(1, 0, &ids), RowBreakType::None);
        // Sibling leaf (1.1 -> 1.2) -> Soft
        assert_eq!(classify_row_break(1, 5, &ids), RowBreakType::Soft);
        // Different parent (1.2 -> 2.1) -> Hard
        assert_eq!(classify_row_break(2, 5, &ids), RowBreakType::Hard);
        // Different depth (2.1 -> 2.1.1) -> Hard
        assert_eq!(classify_row_break(3, 5, &ids), RowBreakType::Hard);
        // Sibling leaf at depth 3 (2.1.1 -> 2.1.2) -> Soft
        assert_eq!(classify_row_break(4, 5, &ids), RowBreakType::Soft);
        // Out-of-bounds row_idx -> None (no panic)
        assert_eq!(classify_row_break(99, 5, &ids), RowBreakType::None);
    }

    #[test]
    fn test_is_hard_break_token() {
        assert!(is_hard_break_token("."));
        assert!(is_hard_break_token(". "));
        assert!(is_hard_break_token("..."));
        assert!(!is_hard_break_token(", "));
        assert!(!is_hard_break_token("; "));
        assert!(!is_hard_break_token("? "));
        assert!(!is_hard_break_token("!"));
        assert!(!is_hard_break_token(" "));
    }

    #[test]
    fn test_newline_and_tab() {
        assert_eq!(
            process_tokens("hello\n\tworld"),
            vec![("hello", true), ("\n\t", false), ("world", true)]
        );
    }

    #[test]
    fn test_starting_with_punctuation() {
        assert_eq!(
            process_tokens("...hello"),
            vec![("...", false), ("hello", true)]
        );
    }

    /// Ground-truth parity vectors generated directly by TS `processTokens`,
    /// `normalizeCorpusToken`, and `String.prototype.toLowerCase()`.
    #[test]
    fn test_ts_generated_tokenizer_and_normalizer_parity_fixture() {
        type ExpectedTok<'a> = (&'a str, bool, Option<(&'a str, &'a str)>);
        let fixtures: &[(&str, &[ExpectedTok])] = &[
            ("", &[]),
            ("   ...?! ", &[("   ...?! ", false, None)]),
            (
                "arma virumque cano.",
                &[
                    ("arma", true, Some(("arma", "arma"))),
                    (" ", false, None),
                    ("virumque", true, Some(("virumque", "virumque"))),
                    (" ", false, None),
                    ("cano", true, Some(("cano", "cano"))),
                    (".", false, None),
                ],
            ),
            (
                "Cæsar Œdipus ǽ Ǣ Ⅻ ⅿ",
                &[
                    ("Cæsar", true, Some(("Caesar", "caesar"))),
                    (" ", false, None),
                    ("Œdipus", true, Some(("Oedipus", "oedipus"))),
                    (" ", false, None),
                    ("ǽ", true, Some(("ae", "ae"))),
                    (" ", false, None),
                    ("Ǣ", true, Some(("Ae", "ae"))),
                    (" ", false, None),
                    ("Ⅻ", true, Some(("XII", "xii"))),
                    (" ", false, None),
                    ("ⅿ", true, Some(("m", "m"))),
                ],
            ),
            (
                "obsole[n]tior tacere[m] [s]et",
                &[
                    ("obsole[n]tior", true, Some(("obsoletior", "obsoletior"))),
                    (" ", false, None),
                    ("tacere[m]", true, Some(("tacere", "tacere"))),
                    (" ", false, None),
                    ("[s]et", true, Some(("et", "et"))),
                ],
            ),
            (
                "abolito〈que〉 <t>ibi pr(aetoris) fu〉ncturae",
                &[
                    ("abolito〈que〉", true, Some(("abolitoque", "abolitoque"))),
                    (" ", false, None),
                    ("<t>ibi", true, Some(("tibi", "tibi"))),
                    (" ", false, None),
                    ("pr(aetoris)", true, Some(("praetoris", "praetoris"))),
                    (" ", false, None),
                    ("fu〉ncturae", true, Some(("functurae", "functurae"))),
                ],
            ),
            (
                "(hello)[world] pudor[is",
                &[
                    ("(", false, None),
                    ("hello", true, Some(("hello", "hello"))),
                    (")[", false, None),
                    ("world", true, Some(("world", "world"))),
                    ("] ", false, None),
                    ("pudor[is", true, Some(("pudoris", "pudoris"))),
                ],
            ),
            (
                "οἴνῳ\u{0304}que ΟΔΥΣΣΕΥΣ ΣΩΚΡΑΤΗΣ",
                &[
                    (
                        "οἴνῳ\u{0304}que",
                        true,
                        Some((
                            "οι\u{0313}\u{0301}νω\u{0345}que",
                            "οι\u{0313}\u{0301}νω\u{0345}que",
                        )),
                    ),
                    (" ", false, None),
                    ("ΟΔΥΣΣΕΥΣ", true, Some(("ΟΔΥΣΣΕΥΣ", "οδυσσευς"))),
                    (" ", false, None),
                    ("ΣΩΚΡΑΤΗΣ", true, Some(("ΣΩΚΡΑΤΗΣ", "σωκρατης"))),
                ],
            ),
            (
                "a\u{0323}b\u{0301}c\u{0304}d\u{0306}",
                &[(
                    "a\u{0323}b\u{0301}c\u{0304}d\u{0306}",
                    true,
                    Some(("abcd", "abcd")),
                )],
            ),
            (
                "\u{0335}",
                &[("\u{0335}", true, Some(("\u{0335}", "\u{0335}")))],
            ),
            (
                "«salve»—inquit…‘vale’·§°ʼʽ᾽′",
                &[
                    ("«", false, None),
                    ("salve", true, Some(("salve", "salve"))),
                    ("»—", false, None),
                    ("inquit", true, Some(("inquit", "inquit"))),
                    ("…‘", false, None),
                    ("vale", true, Some(("vale", "vale"))),
                    ("’·§°ʼʽ᾽′", false, None),
                ],
            ),
            (
                "a\u{0301}[b]c d(e\u{0301}f) g[h\u{0323}]i",
                &[
                    ("a\u{0301}[b]c", true, Some(("ac", "ac"))),
                    (" ", false, None),
                    ("d(e\u{0301}f)", true, Some(("def", "def"))),
                    (" ", false, None),
                    ("g[h\u{0323}]i", true, Some(("gi", "gi"))),
                ],
            ),
        ];

        for &(input, expected) in fixtures {
            let actual = process_tokens(input);
            assert_eq!(
                actual.len(),
                expected.len(),
                "token count mismatch for {input:?}: {actual:?}"
            );
            for ((tok, is_word), &(exp_tok, exp_is_word, exp_norm)) in
                actual.iter().zip(expected.iter())
            {
                assert_eq!((*tok, *is_word), (exp_tok, exp_is_word), "for {input:?}");
                if *is_word {
                    let norm = normalize_corpus_token(tok);
                    let lower = to_lowercase_cow(norm.as_ref());
                    let (exp_n, exp_l) = exp_norm.unwrap();
                    assert_eq!(
                        norm.as_ref(),
                        exp_n,
                        "norm mismatch for {tok:?} in {input:?}"
                    );
                    assert_eq!(
                        lower.as_ref(),
                        exp_l,
                        "lower mismatch for {tok:?} in {input:?}"
                    );
                }
            }
        }
    }
}
