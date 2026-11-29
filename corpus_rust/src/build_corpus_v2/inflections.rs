use std::fs;

use morceus::{
    crunch::crunch_word,
    indices::{CruncherOptions, CruncherTables},
    inflection_data::{
        WordInflectionData, extract_case_bits, extract_gender_bits, extract_mood, extract_number,
        extract_person, extract_tense, extract_voice,
    },
};

use super::BuildResult;
use super::string_processing::clean_lemma;

/// Shared 31-bit corpus grammatical bit-mask offsets (also read by
/// `corpus_query_engine::corpus_result_resolution` and `corpus_data_readers`).
pub(crate) const CASE_START: u32 = 0;
pub(crate) const NUMBER_START: u32 = 7;
pub(crate) const GENDER_START: u32 = 9;
pub(crate) const PERSON_START: u32 = 13;
pub(crate) const MOOD_START: u32 = 16;
pub(crate) const VOICE_START: u32 = 23;
pub(crate) const TENSE_START: u32 = 25;

/// Maximum enum value for each of the 7 grammatical dimensions in corpus JSON/index order:
/// 0=case (1..=7), 1=number (1..=2), 2=gender (1..=4), 3=tense (1..=6),
/// 4=person (1..=3), 5=mood (1..=7), 6=voice (1..=2).
pub(super) const GRAMMAR_DIM_MAX: [usize; 7] = [7, 2, 4, 6, 3, 7, 2];

pub(super) const NUM_GRAMMAR_DIMS: usize = GRAMMAR_DIM_MAX.len();

/// Canonical grammatical dimension names in `latin_corpus.json` `indices` key order.
pub(super) const GRAMMAR_DIM_NAMES: [&str; NUM_GRAMMAR_DIMS] = [
    "case", "number", "gender", "tense", "person", "mood", "voice",
];

/// Prefix written at offset 0 of `latin_corpus_inflections_raw_data.bin` representing words
/// with no Morceus inflections (read by `corpus_query_engine::corpus_data_readers`).
pub(super) const NO_INFLECTIONS_RECORD: [u32; 2] = [0, 0];

/// Low bits reserved for the inflection record length in `latin_corpus_inflections_offsets.bin`.
pub(super) const INFLECTION_LEN_BITS: u32 = 8;

/// Packs `(start << 8) | len` for `latin_corpus_inflections_offsets.bin`.
/// Requires `start < 2^24` and `len < 2^8`.
#[inline]
pub(super) fn pack_inflection_offset(
    start: usize,
    len: usize,
    word: &str,
    wid: usize,
) -> BuildResult<u32> {
    if start >= (1 << (32 - INFLECTION_LEN_BITS)) {
        return Err(format!(
            "Inflections rawData offset overflow for word '{word}' (wid={wid}): {start}"
        )
        .into());
    }
    if len >= (1 << INFLECTION_LEN_BITS) {
        return Err(
            format!("Inflections length overflow for word '{word}' (wid={wid}): {len}").into(),
        );
    }
    let len_mask = (1u32 << INFLECTION_LEN_BITS) - 1;
    Ok(((start as u32) << INFLECTION_LEN_BITS) | (len as u32 & len_mask))
}

/// Packs Morceus `WordInflectionData` into the 31-bit corpus inflection mask consumed by
/// `corpus_query_engine::corpus_result_resolution` (case, number, gender, person, mood, voice,
/// tense; degree is skipped because corpus indices do not track degree).
///
/// Only valid enum ranges (matching `morceus::inflection_data::expand_inflection_data`) are
/// accepted so malformed deserialized bits cannot bleed across fields or set bit 31.
#[inline]
pub(super) fn pack_for_corpus(data: WordInflectionData) -> u32 {
    let mut mask = 0u32;
    let case_bits = extract_case_bits(data);
    mask |= ((case_bits >> 1) & 0x7f) << CASE_START;
    let num = extract_number(data);
    if (1..=2).contains(&num) {
        mask |= 1u32 << (NUMBER_START + num - 1);
    }
    let gender_bits = extract_gender_bits(data);
    mask |= ((gender_bits >> 1) & 0xf) << GENDER_START;
    let person = extract_person(data);
    if (1..=3).contains(&person) {
        mask |= 1u32 << (PERSON_START + person - 1);
    }
    let mood = extract_mood(data);
    if (1..=7).contains(&mood) {
        mask |= 1u32 << (MOOD_START + mood - 1);
    }
    let voice = extract_voice(data);
    if (1..=2).contains(&voice) {
        mask |= 1u32 << (VOICE_START + voice - 1);
    }
    let tense = extract_tense(data);
    if (1..=6).contains(&tense) {
        mask |= 1u32 << (TENSE_START + tense - 1);
    }
    mask
}

/// Maps the 31 corpus-packed grammar bits (0..31) to `Some((dim_index, enum_value))`.
/// Returns `None` for bit >= 31.
///
/// NOTE: The packed bit-layout order (`case, number, gender, person, mood, voice, tense`)
/// differs from the dimension index order in `GRAMMAR_DIM_NAMES`
/// (`case, number, gender, tense, person, mood, voice`) — specifically, `tense` occupies
/// bits 25..=30 (`TENSE_START..31`) but maps to dimension index 3.
#[inline]
pub(super) fn grammar_bit_to_dim_val(bit: u32) -> Option<(usize, usize)> {
    match bit {
        0..=6 => Some((0, (bit - CASE_START + 1) as usize)), // case 1..=7
        7..=8 => Some((1, (bit - NUMBER_START + 1) as usize)), // number 1..=2
        9..=12 => Some((2, (bit - GENDER_START + 1) as usize)), // gender 1..=4
        13..=15 => Some((4, (bit - PERSON_START + 1) as usize)), // person 1..=3
        16..=22 => Some((5, (bit - MOOD_START + 1) as usize)), // mood 1..=7
        23..=24 => Some((6, (bit - VOICE_START + 1) as usize)), // voice 1..=2
        25..=30 => Some((3, (bit - TENSE_START + 1) as usize)), // tense 1..=6
        _ => None,
    }
}

pub(super) fn load_tables(filename: &str) -> BuildResult<CruncherTables> {
    let json_content = fs::read_to_string(filename)
        .map_err(|err| format!("Error reading tables file '{filename}': {err}"))?;
    let tables: CruncherTables = serde_json::from_str(&json_content)
        .map_err(|err| format!("Error parsing tables JSON '{filename}': {err}"))?;
    Ok(tables)
}

pub(super) fn crunch_word_pairs(
    word: &str,
    tables: &CruncherTables,
    options: &CruncherOptions,
) -> Vec<(u32, String)> {
    crunch_word(word, tables, options)
        .iter()
        .map(|r| {
            (
                pack_for_corpus(r.context.grammatical_data),
                clean_lemma(&r.lemma),
            )
        })
        .collect()
}
