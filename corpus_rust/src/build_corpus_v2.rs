//! Native Rust corpus indexer producing the 7-file binary + JSON corpus format consumed by
//! [`crate::corpus_index`] and [`crate::corpus_query_engine`].
//!
//! ### Pipeline Stages
//! 1. **Load & validate** — parse Morceus tables and `<input_dir>/manifest.json` works in parallel
//!    before touching `output_dir`.
//! 2. **Tokenize & stream raw text** (`tokenize_and_write_raw`) — normalize tokens, intern the
//!    unique vocabulary, record hard breaks, and write `latin_corpus_raw.txt` +
//!    `latin_corpus_token_starts.bin`.
//! 3. **Crunch & pack inflections** (`crunch_vocabulary`, `pack_inflections`) — run Morceus in
//!    parallel across unique words, intern lemmata in first-appearance order, and write
//!    `latin_corpus_inflections_raw_data.bin`.
//! 4. **Scatter postings** (`scatter_postings_and_write_offsets`) — populate lemma/grammar lists
//!    and bitmasks and write `latin_corpus_inflections_offsets.bin`.
//! 5. **Sort vocab, write index & publish** (`write_sorted_vocab_and_index`, `publish_staged_files`)
//!    — encode `latin_corpus_vocab.bin`, stream `latin_corpus_buffers.bin`, serialize
//!    `latin_corpus.json`, and swap staged files into `output_dir` with rollback on error.

pub mod library_utils;
pub mod string_processing;

pub(crate) mod inflections;
mod postings;
mod serialization;
mod staging;
mod util;

#[cfg(test)]
mod tests;

use std::borrow::Cow;
use std::fs::{self, File};
use std::hash::BuildHasherDefault;
use std::io::{BufWriter, Write};
use std::path::Path;
use std::time::Instant;

use morceus::indices::{CruncherOptions, CruncherTables};
use rayon::ThreadPool;
use rayon::prelude::*;

use crate::build_corpus_v2::{
    inflections::{
        GRAMMAR_DIM_MAX, NO_INFLECTIONS_RECORD, NUM_GRAMMAR_DIMS, crunch_word_pairs,
        grammar_bit_to_dim_val, load_tables, pack_inflection_offset,
    },
    library_utils::{CorpusInputWork, LIB_CORPUS_INPUT_DIR, load_works_from_corpus_input_dir},
    postings::{LemmaPostings, PostingStorage},
    serialization::{
        CorpusJson, CorpusStatsJson, IdTableJson, IndicesJson, OrderedMap, StoredEntry,
        WorkLookupJsonEntry,
    },
    staging::{StagingDirGuard, publish_staged_files},
    string_processing::{
        RowBreakType, classify_row_break, is_hard_break_token, normalize_corpus_token,
        to_lowercase_cow, try_for_each_token,
    },
    util::{FastHashMap, checked_add_u32, set_bit, write_u32_file, write_u32_slice},
};
use crate::sorted_vocab::SortedVocab;

pub const DEFAULT_TABLES_FILE: &str = "build/morceus/processed/morceusTables.json";
pub const DEFAULT_OUTPUT_DIR: &str = "build/corpus";

const CORPUS_FILE: &str = "latin_corpus.json";
const CORPUS_RAW_TEXT: &str = "latin_corpus_raw.txt";
const CORPUS_BUFFERS: &str = "latin_corpus_buffers.bin";
const CORPUS_VOCAB: &str = "latin_corpus_vocab.bin";
const CORPUS_TOKEN_STARTS: &str = "latin_corpus_token_starts.bin";
const CORPUS_INFLECTIONS_RAW_DATA: &str = "latin_corpus_inflections_raw_data.bin";
const CORPUS_INFLECTIONS_OFFSETS: &str = "latin_corpus_inflections_offsets.bin";

/// All 7 output files in publish order (`latin_corpus.json` last). Each individual file swap
/// is atomic on POSIX (existing mmap inodes are never truncated in place), though the 7-file
/// set is not globally atomic across concurrent readers.
const CORPUS_OUTPUT_FILES: [&str; 7] = [
    CORPUS_RAW_TEXT,
    CORPUS_TOKEN_STARTS,
    CORPUS_INFLECTIONS_RAW_DATA,
    CORPUS_INFLECTIONS_OFFSETS,
    CORPUS_VOCAB,
    CORPUS_BUFFERS,
    CORPUS_FILE,
];

const WRITE_BUF_CAPACITY: usize = 1 << 20;
const BUFFERS_WRITE_CAPACITY: usize = 2 << 20;

// Upper bounds for input-scaled capacity hints (sized for the full Latin corpus).
const MAX_EST_TOKENS: usize = 8_000_000;
const MAX_EST_UNIQUE_WORDS: usize = 350_000;
const MAX_EST_LEMMATA: usize = 45_000;
const MAX_EST_INFLECTIONS_RAW: usize = 1_400_000;

pub(super) type BuildResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[inline]
fn ms_since(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

/// Joins `prefix` and `file` for `latin_corpus.json` path fields, stripping a leading `./`
/// (or bare `.`) to match Node `path.join` normalization.
fn join_json_path(prefix: &str, file: &str) -> String {
    let mut cleaned = prefix;
    while let Some(rest) = cleaned.strip_prefix("./") {
        cleaned = rest;
    }
    if cleaned.is_empty() || cleaned == "." {
        file.to_string()
    } else {
        Path::new(cleaned).join(file).to_string_lossy().into_owned()
    }
}

/// Configuration for running the native Rust corpus builder.
#[derive(Debug, Clone)]
pub struct BuildCorpusConfig {
    pub input_dir: String,
    pub tables_path: String,
    pub output_dir: String,
    /// Path prefix written into `latin_corpus.json` (defaults to `output_dir`).
    /// Setting this to `"build/corpus"` allows byte-exact comparison against
    /// reference artifacts even when writing to a temporary output directory.
    pub json_path_prefix: Option<String>,
    /// Number of `rayon` worker threads (`None` = rayon default; `Some(0)` is rejected).
    pub num_threads: Option<usize>,
}

impl Default for BuildCorpusConfig {
    fn default() -> Self {
        Self {
            input_dir: LIB_CORPUS_INPUT_DIR.to_string(),
            tables_path: DEFAULT_TABLES_FILE.to_string(),
            output_dir: DEFAULT_OUTPUT_DIR.to_string(),
            json_path_prefix: None,
            num_threads: None,
        }
    }
}

/// Summary statistics returned by `build_corpus_with_config`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildCorpusStats {
    pub total_works: u32,
    pub total_words: u32,
    pub num_tokens: u32,
    pub unique_words: u32,
    pub unique_lemmata: u32,
    pub breaks_hard_pushes: u32,
}

struct TokenizedCorpus {
    work_lookup: Vec<WorkLookupJsonEntry>,
    author_lookup: Vec<(String, (usize, usize))>,
    token_word_ids: Vec<u32>,
    unique_words: Vec<String>,
    word_counts: Vec<u32>,
    breaks_hard: Option<PostingStorage>,
    breaks_hard_push_count: u32,
    num_tokens: u32,
    total_words: u32,
    total_works: u32,
}

impl TokenizedCorpus {
    #[inline]
    fn bitmask_words(&self) -> usize {
        (self.num_tokens as usize).div_ceil(64)
    }
}

/// CSR storage mapping each unique word ID to its distinct lemma IDs.
struct LemmaIdsByWord {
    offsets: Vec<u32>,
    ids: Vec<u32>,
}

impl LemmaIdsByWord {
    fn with_capacity(num_words: usize) -> Self {
        let mut offsets = Vec::with_capacity(num_words + 1);
        offsets.push(0);
        Self {
            offsets,
            ids: Vec::with_capacity(num_words * 2),
        }
    }

    fn push(&mut self, lemma_ids: &[u32]) -> BuildResult<()> {
        self.ids.extend_from_slice(lemma_ids);
        let end = u32::try_from(self.ids.len()).map_err(|_| "word_lemma_ids length exceeds u32")?;
        self.offsets.push(end);
        Ok(())
    }

    #[inline]
    fn get(&self, wid: usize) -> &[u32] {
        let start = self.offsets[wid] as usize;
        let end = self.offsets[wid + 1] as usize;
        &self.ids[start..end]
    }
}

struct CrunchedVocabulary {
    /// Interned `(lemma, lemma_id)` pairs in deterministic first-appearance order.
    lemma_entries: Vec<(String, u32)>,
    /// Total token occurrences per lemma ID (used to size lists vs bitmasks).
    lemma_counts: Vec<u32>,
    /// Per-unique-word packed `(raw_start << 8) | raw_len` into `inflections_raw_data.bin`.
    word_packed_offset: Vec<u32>,
    /// Per-unique-word union of 31-bit grammatical masks across all Morceus analyses.
    word_grammar_mask: Vec<u32>,
    /// Per-unique-word distinct lemma IDs (CSR).
    word_lemmas: LemmaIdsByWord,
    /// Total token occurrences per `(grammar_dim, enum_value)` slot.
    grammar_counts: [Vec<u32>; NUM_GRAMMAR_DIMS],
}

struct ScatteredPostings {
    lemma_entries: Vec<(String, u32)>,
    lemma: LemmaPostings,
    grammar: [Vec<PostingStorage>; NUM_GRAMMAR_DIMS],
}

struct StoredIndices {
    word_postings_offset: u32,
    breaks: Vec<StoredEntry>,
    lemma: Vec<StoredEntry>,
    grammar: [Vec<StoredEntry>; NUM_GRAMMAR_DIMS],
}

struct CorpusTokenizer {
    raw_text: BufWriter<File>,
    bytes_written: u32,
    pending_break: String,
    /// Interleaved `[token_start_0, break_start_0, token_start_1, break_start_1, ...]`.
    token_and_break_starts: Vec<u32>,
    token_word_ids: Vec<u32>,
    word_to_id: FastHashMap<String, u32>,
    unique_words: Vec<String>,
    word_counts: Vec<u32>,
    breaks_hard_bits: Vec<u64>,
    /// Counts pushes, not distinct bits; duplicates (e.g. a row ending in `.` at end of work)
    /// are intentional and mirror TS `numSet = index.length`
    /// (`corpus_serialization.ts:335`, `build_corpus.ts:395/413/442`).
    breaks_hard_push_count: u32,
    num_tokens: u32,
    total_words: u32,
    work_lookup: Vec<WorkLookupJsonEntry>,
    author_lookup: Vec<(String, (usize, usize))>,
    author_to_idx: FastHashMap<String, usize>,
}

impl CorpusTokenizer {
    fn new(raw_text_path: &Path, num_works: usize, total_input_bytes: usize) -> BuildResult<Self> {
        let raw_text = BufWriter::with_capacity(WRITE_BUF_CAPACITY, File::create(raw_text_path)?);
        // Scale initial capacities from input text size (~6 bytes/token average) so small unit
        // tests don't pre-allocate ~136 MB while the 380-work corpus still avoids reallocations.
        let est_tokens = if total_input_bytes == 0 {
            0
        } else {
            (total_input_bytes / 6).clamp(16, MAX_EST_TOKENS)
        };
        let est_unique_words = if est_tokens == 0 {
            0
        } else {
            (est_tokens / 16).clamp(16, MAX_EST_UNIQUE_WORDS)
        };
        let est_hard_break_words = est_tokens.div_ceil(64);

        Ok(Self {
            raw_text,
            bytes_written: 0,
            pending_break: String::with_capacity(64),
            token_and_break_starts: Vec::with_capacity(2 * est_tokens),
            token_word_ids: Vec::with_capacity(est_tokens),
            word_to_id: FastHashMap::with_capacity_and_hasher(
                est_unique_words,
                BuildHasherDefault::default(),
            ),
            unique_words: Vec::with_capacity(est_unique_words),
            word_counts: Vec::with_capacity(est_unique_words),
            breaks_hard_bits: Vec::with_capacity(est_hard_break_words),
            breaks_hard_push_count: 0,
            num_tokens: 0,
            total_words: 0,
            work_lookup: Vec::with_capacity(num_works),
            author_lookup: Vec::new(),
            author_to_idx: FastHashMap::default(),
        })
    }

    fn absorb_work(&mut self, work_idx: usize, work: &CorpusInputWork) -> BuildResult<()> {
        let mut row_entries: Vec<(String, u32, u32)> = Vec::with_capacity(work.rows.len());
        let mut words_in_work: u32 = 0;
        let mut last_row_hard_break: Option<u32> = None;

        for (row_idx, row_text) in work.rows.iter().enumerate() {
            match classify_row_break(row_idx, self.num_tokens as usize, &work.row_ids) {
                RowBreakType::Hard => {
                    if let Some(prev_tid) = self.num_tokens.checked_sub(1)
                        && last_row_hard_break != Some(prev_tid)
                    {
                        self.mark_hard_break()?;
                        last_row_hard_break = Some(prev_tid);
                    }
                    self.pending_break.push('\n');
                }
                RowBreakType::Soft => {
                    self.pending_break.push('\n');
                }
                RowBreakType::None => {}
            }

            let row_start_id = self.num_tokens;
            try_for_each_token(row_text, |token, is_word| {
                if !is_word {
                    self.absorb_break(token)
                } else {
                    self.absorb_word(token)?;
                    words_in_work += 1;
                    Ok(())
                }
            })?;

            row_entries.push((
                work.row_ids[row_idx].join("."),
                row_start_id,
                self.num_tokens,
            ));
        }

        checked_add_u32(&mut self.total_words, words_in_work as usize, "total_words")?;
        self.mark_hard_break()?;

        self.work_lookup.push(WorkLookupJsonEntry {
            id: work.id.clone(),
            rows: row_entries,
            name: work.work_name.clone(),
            author: work.author.clone(),
        });
        self.record_author_range(&work.author_code, work_idx)
    }

    fn absorb_break(&mut self, token: &str) -> BuildResult<()> {
        if self.num_tokens > 0 {
            self.pending_break.push_str(token);
            if is_hard_break_token(token) {
                self.mark_hard_break()?;
            }
        }
        Ok(())
    }

    fn absorb_word(&mut self, token: &str) -> BuildResult<()> {
        if self.num_tokens > 0 && !self.pending_break.is_empty() {
            self.raw_text.write_all(self.pending_break.as_bytes())?;
            checked_add_u32(
                &mut self.bytes_written,
                self.pending_break.len(),
                "raw_text bytes",
            )?;
            self.pending_break.clear();
        }

        let stripped = normalize_corpus_token(token);
        let normalized_word = to_lowercase_cow(&stripped);

        self.token_and_break_starts.push(self.bytes_written);
        self.raw_text.write_all(stripped.as_bytes())?;
        checked_add_u32(&mut self.bytes_written, stripped.len(), "raw_text bytes")?;
        self.token_and_break_starts.push(self.bytes_written);

        let wid = self.intern_word(normalized_word)?;
        self.token_word_ids.push(wid);
        checked_add_u32(&mut self.num_tokens, 1, "num_tokens")?;
        Ok(())
    }

    fn intern_word(&mut self, normalized: Cow<'_, str>) -> BuildResult<u32> {
        if let Some(&existing) = self.word_to_id.get(normalized.as_ref()) {
            self.word_counts[existing as usize] += 1;
            return Ok(existing);
        }
        let new_id = u32::try_from(self.unique_words.len())
            .map_err(|_| "unique_words exceeds u32".to_string())?;
        let owned = normalized.into_owned();
        self.word_to_id.insert(owned.clone(), new_id);
        self.unique_words.push(owned);
        self.word_counts.push(1);
        Ok(new_id)
    }

    fn mark_hard_break(&mut self) -> BuildResult<()> {
        if let Some(prev_tid) = self.num_tokens.checked_sub(1) {
            set_bit(&mut self.breaks_hard_bits, prev_tid);
            checked_add_u32(&mut self.breaks_hard_push_count, 1, "breaks.hard count")?;
        }
        Ok(())
    }

    fn record_author_range(&mut self, code: &str, work_idx: usize) -> BuildResult<()> {
        if let Some(&idx) = self.author_to_idx.get(code) {
            let range = &mut self.author_lookup[idx].1;
            if range.1 + 1 != work_idx {
                return Err(format!("Author works are not contiguous: {code}").into());
            }
            range.1 = work_idx;
        } else {
            let idx = self.author_lookup.len();
            self.author_to_idx.insert(code.to_string(), idx);
            self.author_lookup
                .push((code.to_string(), (work_idx, work_idx)));
        }
        Ok(())
    }

    fn finish(mut self, staging_dir: &Path, total_works: u32) -> BuildResult<TokenizedCorpus> {
        if self.num_tokens > 0 && !self.pending_break.is_empty() {
            self.raw_text.write_all(self.pending_break.as_bytes())?;
        }
        self.raw_text.flush()?;
        drop(self.raw_text);
        // Free interning maps before streaming token_starts.
        drop(self.word_to_id);
        drop(self.author_to_idx);

        write_u32_file(
            &staging_dir.join(CORPUS_TOKEN_STARTS),
            &self.token_and_break_starts,
        )?;
        drop(self.token_and_break_starts);

        let breaks_hard = if self.breaks_hard_push_count > 0 {
            let bitmask_words = (self.num_tokens as usize).div_ceil(64);
            self.breaks_hard_bits.resize(bitmask_words, 0);
            Some(PostingStorage::BitMask {
                bits: self.breaks_hard_bits,
                count: self.breaks_hard_push_count,
            })
        } else {
            None
        };

        Ok(TokenizedCorpus {
            work_lookup: self.work_lookup,
            author_lookup: self.author_lookup,
            token_word_ids: self.token_word_ids,
            unique_words: self.unique_words,
            word_counts: self.word_counts,
            breaks_hard,
            breaks_hard_push_count: self.breaks_hard_push_count,
            num_tokens: self.num_tokens,
            total_words: self.total_words,
            total_works,
        })
    }
}

/// Tokenizes and normalizes all works, streaming `latin_corpus_raw.txt` and
/// `latin_corpus_token_starts.bin` into `staging_dir`.
fn tokenize_and_write_raw(
    works: Vec<CorpusInputWork>,
    staging_dir: &Path,
) -> BuildResult<TokenizedCorpus> {
    let total_works = u32::try_from(works.len())
        .map_err(|_| format!("total_works exceeds u32: {}", works.len()))?;
    let total_input_bytes: usize = works
        .iter()
        .flat_map(|w| w.rows.iter())
        .map(String::len)
        .sum();
    let mut tokenizer = CorpusTokenizer::new(
        &staging_dir.join(CORPUS_RAW_TEXT),
        works.len(),
        total_input_bytes,
    )?;
    for (work_idx, work) in works.iter().enumerate() {
        tokenizer.absorb_work(work_idx, work)?;
    }
    // Free parsed input JSON structs before finishing tokenization buffers.
    drop(works);
    tokenizer.finish(staging_dir, total_works)
}

/// Runs Morceus crunching in parallel over the unique vocabulary.
fn crunch_vocabulary(
    unique_words: &[String],
    tables: CruncherTables,
    pool: &ThreadPool,
) -> Vec<Vec<(u32, String)>> {
    let crunch_options = CruncherOptions {
        skip_consolidation: true,
        ..CruncherOptions::default()
    };
    pool.install(|| {
        unique_words
            .par_iter()
            .map(|w| crunch_word_pairs(w, &tables, &crunch_options))
            .collect()
    })
}

/// Interns lemmata and packs inflection metadata in deterministic first-appearance order,
/// writing `latin_corpus_inflections_raw_data.bin`.
fn pack_inflections(
    crunch_results: Vec<Vec<(u32, String)>>,
    unique_words: &[String],
    word_counts: &[u32],
    staging_dir: &Path,
) -> BuildResult<CrunchedVocabulary> {
    let num_unique_words = word_counts.len();
    let empty_packed_offset = pack_inflection_offset(0, NO_INFLECTIONS_RECORD.len(), "<empty>", 0)?;

    let est_lemmata = (num_unique_words / 7).min(MAX_EST_LEMMATA);
    let est_inflections_raw = (num_unique_words * 4).clamp(2, MAX_EST_INFLECTIONS_RAW);

    let mut lemma_to_id: FastHashMap<String, u32> =
        FastHashMap::with_capacity_and_hasher(est_lemmata, BuildHasherDefault::default());
    let mut lemma_entries: Vec<(String, u32)> = Vec::with_capacity(est_lemmata);
    let mut lemma_counts: Vec<u32> = Vec::with_capacity(est_lemmata);

    let mut inflections_raw_data: Vec<u32> = Vec::with_capacity(est_inflections_raw);
    inflections_raw_data.extend_from_slice(&NO_INFLECTIONS_RECORD);

    let mut word_packed_offset: Vec<u32> = Vec::with_capacity(num_unique_words);
    let mut word_grammar_mask: Vec<u32> = Vec::with_capacity(num_unique_words);
    let mut word_lemmas = LemmaIdsByWord::with_capacity(num_unique_words);

    let mut grammar_counts: [Vec<u32>; NUM_GRAMMAR_DIMS] =
        std::array::from_fn(|d| vec![0u32; GRAMMAR_DIM_MAX[d] + 1]);
    let mut seen_lemmas_scratch: Vec<u32> = Vec::with_capacity(16);

    for (wid, pairs) in crunch_results.into_iter().enumerate() {
        let wcount = word_counts[wid];
        if pairs.is_empty() {
            word_packed_offset.push(empty_packed_offset);
            word_grammar_mask.push(0);
            word_lemmas.push(&[])?;
            continue;
        }

        seen_lemmas_scratch.clear();
        let mut gmask = 0u32;
        let raw_start = inflections_raw_data.len();

        for (mask, lemma_str) in pairs {
            let lid = if let Some(&existing) = lemma_to_id.get(&lemma_str) {
                existing
            } else {
                let new_id =
                    u32::try_from(lemma_entries.len()).map_err(|_| "unique_lemmata exceeds u32")?;
                lemma_to_id.insert(lemma_str.clone(), new_id);
                lemma_entries.push((lemma_str, new_id));
                lemma_counts.push(0);
                new_id
            };
            if !seen_lemmas_scratch.contains(&lid) {
                seen_lemmas_scratch.push(lid);
                lemma_counts[lid as usize] += wcount;
            }
            gmask |= mask;
            inflections_raw_data.push(mask);
            inflections_raw_data.push(lid);
        }

        let raw_len = inflections_raw_data.len() - raw_start;
        word_packed_offset.push(pack_inflection_offset(
            raw_start,
            raw_len,
            &unique_words[wid],
            wid,
        )?);
        word_grammar_mask.push(gmask);
        word_lemmas.push(&seen_lemmas_scratch)?;

        let mut bits = gmask;
        while bits != 0 {
            let bit = bits.trailing_zeros();
            bits &= bits - 1;
            if let Some((dim, val)) = grammar_bit_to_dim_val(bit) {
                grammar_counts[dim][val] += wcount;
            }
        }
    }

    write_u32_file(
        &staging_dir.join(CORPUS_INFLECTIONS_RAW_DATA),
        &inflections_raw_data,
    )?;

    Ok(CrunchedVocabulary {
        lemma_entries,
        lemma_counts,
        word_packed_offset,
        word_grammar_mask,
        word_lemmas,
        grammar_counts,
    })
}

/// Scatters lemma and grammar postings into pre-sized lists or bitmasks over all tokens,
/// and writes `latin_corpus_inflections_offsets.bin`.
fn scatter_postings_and_write_offsets(
    tokenized: &TokenizedCorpus,
    crunched: CrunchedVocabulary,
    staging_dir: &Path,
) -> BuildResult<ScatteredPostings> {
    let num_tokens = tokenized.num_tokens;
    let bitmask_words = tokenized.bitmask_words();

    let mut lemma = LemmaPostings::for_counts(crunched.lemma_counts, num_tokens, bitmask_words)?;

    let mut grammar: [Vec<PostingStorage>; NUM_GRAMMAR_DIMS] = std::array::from_fn(|d| {
        let max_val = crunched.grammar_counts[d]
            .iter()
            .rposition(|&c| c > 0)
            .unwrap_or(0);
        if max_val == 0 {
            return Vec::new();
        }
        let mut slots = Vec::with_capacity(max_val + 1);
        slots.push(PostingStorage::Empty);
        for &cnt in crunched.grammar_counts[d].iter().take(max_val + 1).skip(1) {
            slots.push(PostingStorage::for_count(cnt, num_tokens, bitmask_words));
        }
        slots
    });

    let mut inflections_offsets: Vec<u32> = Vec::with_capacity(num_tokens as usize);

    for (tid_usize, &wid_u32) in tokenized.token_word_ids.iter().enumerate() {
        let tid = tid_usize as u32;
        let wid = wid_u32 as usize;
        inflections_offsets.push(crunched.word_packed_offset[wid]);

        for &lid in crunched.word_lemmas.get(wid) {
            lemma.add(lid as usize, tid);
        }

        let mut gmask = crunched.word_grammar_mask[wid];
        while gmask != 0 {
            let bit = gmask.trailing_zeros();
            gmask &= gmask - 1;
            if let Some((dim, val)) = grammar_bit_to_dim_val(bit) {
                grammar[dim][val].add(tid);
            }
        }
    }

    write_u32_file(
        &staging_dir.join(CORPUS_INFLECTIONS_OFFSETS),
        &inflections_offsets,
    )?;

    Ok(ScatteredPostings {
        lemma_entries: crunched.lemma_entries,
        lemma,
        grammar,
    })
}

/// Sorts unique word IDs by UTF-8 byte order (mirrors `sortWordTable` in `corpus_vocab.ts`).
fn sort_vocab(unique_words: &[String], pool: &ThreadPool) -> BuildResult<Vec<u32>> {
    let num_unique_words_u32 = u32::try_from(unique_words.len())
        .map_err(|_| format!("unique_words exceeds u32: {}", unique_words.len()))?;
    let mut old_ids: Vec<u32> = (0..num_unique_words_u32).collect();
    pool.install(|| {
        old_ids.par_sort_unstable_by(|&a, &b| {
            unique_words[a as usize]
                .as_bytes()
                .cmp(unique_words[b as usize].as_bytes())
        });
    });
    Ok(old_ids)
}

/// Computes `old_to_new` and `postings_offsets`, and writes `latin_corpus_vocab.bin`.
fn write_vocab(
    path: &Path,
    unique_words: &[String],
    old_ids: &[u32],
    word_counts: &[u32],
) -> BuildResult<(Vec<u32>, Vec<u32>)> {
    let num_unique_words = unique_words.len();
    let mut postings_offsets: Vec<u32> = Vec::with_capacity(num_unique_words + 1);
    let mut old_to_new: Vec<u32> = vec![0u32; num_unique_words];
    let mut running: u32 = 0;
    postings_offsets.push(0);
    for (new_id, &old_id) in old_ids.iter().enumerate() {
        old_to_new[old_id as usize] = new_id as u32;
        running = running
            .checked_add(word_counts[old_id as usize])
            .ok_or("Too many word postings for u32 offset")?;
        postings_offsets.push(running);
    }

    let sorted_word_refs: Vec<&str> = old_ids
        .iter()
        .map(|&old_id| unique_words[old_id as usize].as_str())
        .collect();
    let vocab_bytes = SortedVocab::encode(&sorted_word_refs, &postings_offsets)?;
    fs::write(path, vocab_bytes)?;
    Ok((old_to_new, postings_offsets))
}

/// Scatters token IDs into sorted vocabulary order.
fn scatter_word_postings(
    token_word_ids: &[u32],
    old_to_new: &[u32],
    postings_offsets: &[u32],
) -> Vec<u32> {
    let mut word_cursors = postings_offsets[..old_to_new.len()].to_vec();
    let mut word_postings: Vec<u32> = vec![0u32; token_word_ids.len()];
    for (tid, &old_wid) in token_word_ids.iter().enumerate() {
        let new_wid = old_to_new[old_wid as usize] as usize;
        let pos = word_cursors[new_wid] as usize;
        word_postings[pos] = tid as u32;
        word_cursors[new_wid] += 1;
    }
    word_postings
}

/// Writes `latin_corpus_buffers.bin` (read by `corpus_query_engine::corpus_data_readers`).
///
/// Binary layout (little-endian):
/// | Section          | Alignment | Format                                              |
/// |------------------|-----------|-----------------------------------------------------|
/// | Header           | 4 bytes   | `num_tokens: u32` at byte offset 0                  |
/// | Word postings    | 4 bytes   | `[u32; num_tokens]` at `word_postings_offset` (= 4) |
/// | Hard breaks      | 8 bytes   | Optional `[u64; ceil(num_tokens / 64)]` bitmask     |
/// | Lemma postings   | 4 / 8 B   | Per-lemma packed `[u32]` or 8-byte-aligned `[u64]`  |
/// | Grammar postings | 4 / 8 B   | 7 dims (`case..voice`), each packed or bitmask      |
fn write_buffers_bin(
    path: &Path,
    num_tokens: u32,
    word_postings: Vec<u32>,
    breaks_hard: Option<PostingStorage>,
    scattered: &ScatteredPostings,
) -> BuildResult<StoredIndices> {
    let mut buf_writer = BufWriter::with_capacity(BUFFERS_WRITE_CAPACITY, File::create(path)?);
    buf_writer.write_all(&num_tokens.to_le_bytes())?;
    let word_postings_offset: u32 = 4;
    write_u32_slice(&mut buf_writer, &word_postings)?;
    let mut offset: u32 = word_postings_offset;
    let word_postings_bytes = word_postings
        .len()
        .checked_mul(4)
        .ok_or("word_postings byte length overflow")?;
    checked_add_u32(
        &mut offset,
        word_postings_bytes,
        "buffers.bin word postings",
    )?;
    // Free ~31 MB word_postings buffer once streamed.
    drop(word_postings);

    // 1. breaks (`hard` is always bitmask)
    let breaks = match &breaks_hard {
        Some(storage) => vec![storage.write(&mut buf_writer, &mut offset)?],
        None => Vec::new(),
    };
    drop(breaks_hard);

    // 2. lemma
    let mut lemma = Vec::with_capacity(scattered.lemma.len());
    for lid in 0..scattered.lemma.len() {
        lemma.push(
            scattered
                .lemma
                .write_entry(lid, &mut buf_writer, &mut offset)?,
        );
    }

    // 3. grammatical dimensions in exact TS order: case, number, gender, tense, person, mood, voice.
    let mut grammar: [Vec<StoredEntry>; NUM_GRAMMAR_DIMS] = std::array::from_fn(|_| Vec::new());
    for (dim, dest) in grammar.iter_mut().enumerate() {
        let slots = &scattered.grammar[dim];
        let mut entries = Vec::with_capacity(slots.len());
        for storage in slots {
            entries.push(storage.write(&mut buf_writer, &mut offset)?);
        }
        *dest = entries;
    }

    buf_writer.flush()?;
    Ok(StoredIndices {
        word_postings_offset,
        breaks,
        lemma,
        grammar,
    })
}

/// Serializes `latin_corpus.json` in exact TS key order.
fn write_corpus_json(
    path: &Path,
    path_prefix: &str,
    work_lookup: &[WorkLookupJsonEntry],
    author_lookup: &[(String, (usize, usize))],
    lemma_entries: &[(String, u32)],
    indices: &StoredIndices,
    stats: &BuildCorpusStats,
) -> BuildResult<()> {
    let breaks_id_entries: Vec<(&'static str, u32)> = if indices.breaks.is_empty() {
        Vec::new()
    } else {
        vec![("hard", 0)]
    };

    let raw_buffer_path = join_json_path(path_prefix, CORPUS_BUFFERS);
    let raw_text_path = join_json_path(path_prefix, CORPUS_RAW_TEXT);
    let inflections_raw_path = join_json_path(path_prefix, CORPUS_INFLECTIONS_RAW_DATA);
    let inflections_offsets_path = join_json_path(path_prefix, CORPUS_INFLECTIONS_OFFSETS);
    let token_starts_path = join_json_path(path_prefix, CORPUS_TOKEN_STARTS);
    let vocab_path = join_json_path(path_prefix, CORPUS_VOCAB);

    let corpus_json = CorpusJson {
        work_lookup,
        author_lookup: OrderedMap(author_lookup),
        raw_buffer_path: &raw_buffer_path,
        raw_text_path: &raw_text_path,
        inflections_raw_buffer_path: &inflections_raw_path,
        inflections_offsets_path: &inflections_offsets_path,
        indices: IndicesJson {
            breaks: &indices.breaks,
            lemma: &indices.lemma,
            grammar: &indices.grammar,
        },
        id_table: IdTableJson {
            breaks: OrderedMap(&breaks_id_entries),
            lemma: OrderedMap(lemma_entries),
        },
        num_tokens: stats.num_tokens,
        stats: CorpusStatsJson {
            total_words: stats.total_words,
            total_works: stats.total_works,
            unique_words: stats.unique_words,
            unique_lemmata: stats.unique_lemmata,
        },
        token_starts_path: &token_starts_path,
        vocab_path: &vocab_path,
        word_postings_offset: indices.word_postings_offset,
    };

    let mut json_writer = BufWriter::with_capacity(WRITE_BUF_CAPACITY, File::create(path)?);
    serde_json::to_writer(&mut json_writer, &corpus_json)?;
    json_writer.flush()?;
    Ok(())
}

/// Orchestrates vocabulary sorting, `latin_corpus_vocab.bin`, `latin_corpus_buffers.bin`, and
/// `latin_corpus.json`.
fn write_sorted_vocab_and_index(
    tokenized: TokenizedCorpus,
    scattered: ScatteredPostings,
    pool: &ThreadPool,
    staging_dir: &Path,
    path_prefix: &str,
) -> BuildResult<BuildCorpusStats> {
    let unique_words_u32 = u32::try_from(tokenized.unique_words.len())
        .map_err(|_| format!("unique_words exceeds u32: {}", tokenized.unique_words.len()))?;
    let unique_lemmata_u32 = u32::try_from(scattered.lemma_entries.len()).map_err(|_| {
        format!(
            "unique_lemmata exceeds u32: {}",
            scattered.lemma_entries.len()
        )
    })?;

    let old_ids = sort_vocab(&tokenized.unique_words, pool)?;
    let (old_to_new, postings_offsets) = write_vocab(
        &staging_dir.join(CORPUS_VOCAB),
        &tokenized.unique_words,
        &old_ids,
        &tokenized.word_counts,
    )?;
    // Free unique word strings before allocating word_postings.
    drop(tokenized.unique_words);
    drop(tokenized.word_counts);
    drop(old_ids);

    let word_postings =
        scatter_word_postings(&tokenized.token_word_ids, &old_to_new, &postings_offsets);
    // Free token_word_ids before streaming buffers.bin.
    drop(tokenized.token_word_ids);
    drop(old_to_new);
    drop(postings_offsets);

    let stored_indices = write_buffers_bin(
        &staging_dir.join(CORPUS_BUFFERS),
        tokenized.num_tokens,
        word_postings,
        tokenized.breaks_hard,
        &scattered,
    )?;

    let stats = BuildCorpusStats {
        total_works: tokenized.total_works,
        total_words: tokenized.total_words,
        num_tokens: tokenized.num_tokens,
        unique_words: unique_words_u32,
        unique_lemmata: unique_lemmata_u32,
        breaks_hard_pushes: tokenized.breaks_hard_push_count,
    };

    write_corpus_json(
        &staging_dir.join(CORPUS_FILE),
        path_prefix,
        &tokenized.work_lookup,
        &tokenized.author_lookup,
        &scattered.lemma_entries,
        &stored_indices,
        &stats,
    )?;

    Ok(stats)
}

pub fn build_corpus_with_config(config: &BuildCorpusConfig) -> BuildResult<BuildCorpusStats> {
    if config.num_threads == Some(0) {
        return Err("Invalid num_threads value '0': must be >= 1".into());
    }

    let total_start = Instant::now();

    // Load Morceus tables BEFORE touching the output directory so a missing/corrupt
    // tables file fails fast without disturbing any existing corpus on disk.
    let t_tables = Instant::now();
    let tables = load_tables(&config.tables_path)?;
    let tables_ms = ms_since(t_tables);

    // Build one rayon pool (`0` = rayon default) and reuse it across all parallel phases.
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(config.num_threads.unwrap_or(0))
        .build()?;

    // Load and validate all input works (via `<input_dir>/manifest.json`) before creating any
    // output files. (`load_works_from_corpus_input_dir` validates non-empty `rows` and
    // `rows.len() == row_ids.len()`.)
    let t_load = Instant::now();
    let works = pool.install(|| load_works_from_corpus_input_dir(&config.input_dir))?;
    let load_ms = ms_since(t_load);

    let output_dir = Path::new(&config.output_dir);
    fs::create_dir_all(output_dir)?;
    // Write all artifacts into a sibling staging dir, then publish them into `output_dir` via
    // `publish_staged_files` (existing targets are hard-linked into `.prev/` so they stay live
    // until each atomic rename replaces them, and mid-publish failures roll back best-effort).
    let mut staging = StagingDirGuard::create(output_dir)?;

    let path_prefix = config
        .json_path_prefix
        .as_deref()
        .unwrap_or(&config.output_dir);

    let t_tokenize = Instant::now();
    let tokenized = tokenize_and_write_raw(works, staging.path())?;
    let tokenize_ms = ms_since(t_tokenize);

    let t_crunch = Instant::now();
    let crunch_results = crunch_vocabulary(&tokenized.unique_words, tables, &pool);
    let crunch_ms = ms_since(t_crunch);

    let t_pack = Instant::now();
    let crunched = pack_inflections(
        crunch_results,
        &tokenized.unique_words,
        &tokenized.word_counts,
        staging.path(),
    )?;
    let pack_ms = ms_since(t_pack);

    let t_scatter = Instant::now();
    let scattered = scatter_postings_and_write_offsets(&tokenized, crunched, staging.path())?;
    let scatter_ms = ms_since(t_scatter);

    let t_write = Instant::now();
    let stats =
        write_sorted_vocab_and_index(tokenized, scattered, &pool, staging.path(), path_prefix)?;
    let write_ms = ms_since(t_write);

    let t_publish = Instant::now();
    publish_staged_files(
        &mut staging,
        output_dir,
        &CORPUS_OUTPUT_FILES,
        |a, b| fs::hard_link(a, b),
        |a, b| fs::rename(a, b),
    )?;
    // `StagingDirGuard::drop` removes the staging directory (including `.prev/`).
    drop(staging);
    let publish_ms = ms_since(t_publish);

    let total_ms = ms_since(total_start);
    println!(
        "Rust corpus build complete in {:.1} ms (load_tables={:.1}, load_works={:.1}, tokenize_raw={:.1}, crunch={:.1}, pack_meta={:.1}, scatter={:.1}, vocab_buffers_json={:.1}, publish={:.1})",
        total_ms,
        tables_ms,
        load_ms,
        tokenize_ms,
        crunch_ms,
        pack_ms,
        scatter_ms,
        write_ms,
        publish_ms
    );
    println!(
        "Stats: works={}, tokens={}, unique_words={}, unique_lemmata={}, breaks_hard_pushes={}",
        stats.total_works,
        stats.num_tokens,
        stats.unique_words,
        stats.unique_lemmata,
        stats.breaks_hard_pushes
    );

    Ok(stats)
}

pub fn build_corpus() -> BuildResult<BuildCorpusStats> {
    build_corpus_with_config(&BuildCorpusConfig::default())
}
