use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use super::inflections::{
    CASE_START, GENDER_START, MOOD_START, NUMBER_START, PERSON_START, TENSE_START, VOICE_START,
    grammar_bit_to_dim_val, pack_for_corpus, pack_inflection_offset,
};
use super::library_utils::{CorpusInputManifest, MANIFEST_FILENAME};
use super::postings::{BITMASK_TAG, LemmaPostings};
use super::staging::{StagingDirGuard, publish_staged_files, publish_staged_files_with_rollback};
use super::string_processing::clean_lemma;
use super::{
    BuildCorpusConfig, CORPUS_BUFFERS, CORPUS_FILE, CORPUS_OUTPUT_FILES, CORPUS_RAW_TEXT,
    CORPUS_VOCAB, build_corpus_with_config, join_json_path,
};
use crate::api::{PageData, QueryOptions};
use crate::byte_readers::ReaderKind;
use crate::corpus_index::{StoredMapValue, deserialize_corpus};
use crate::corpus_query_engine::CorpusQueryEngine;
use crate::sorted_vocab::SortedVocab;

static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

/// Unique per-test RAII temp directory so parallel `cargo test` runs never collide or leak.
struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "morcus_build_corpus_v2_{label}_{}_{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct Fixture {
    tmp: TempDir,
    input_dir: PathBuf,
    output_dir: PathBuf,
    tables_path: PathBuf,
}

impl Fixture {
    fn new(label: &str, tables_json: &str) -> Self {
        let tmp = TempDir::new(label);
        let input_dir = tmp.path.join("input");
        let output_dir = tmp.path.join("output");
        fs::create_dir_all(&input_dir).unwrap();
        let tables_path = tmp.path.join("tables.json");
        fs::write(&tables_path, tables_json).unwrap();
        Self {
            tmp,
            input_dir,
            output_dir,
            tables_path,
        }
    }

    fn write_work(&self, name: &str, json: &str) {
        fs::write(self.input_dir.join(name), json).unwrap();
    }

    fn write_manifest(&self, works: &[&str]) {
        let manifest = CorpusInputManifest {
            works: works.iter().map(|s| (*s).to_string()).collect(),
        };
        fs::write(
            self.input_dir.join(MANIFEST_FILENAME),
            serde_json::to_string(&manifest).unwrap(),
        )
        .unwrap();
    }

    fn write_sentinel(&self, file: &str, bytes: &[u8]) -> PathBuf {
        fs::create_dir_all(&self.output_dir).unwrap();
        let path = self.output_dir.join(file);
        fs::write(&path, bytes).unwrap();
        path
    }

    fn config(&self, threads: usize) -> BuildCorpusConfig {
        BuildCorpusConfig {
            input_dir: self.input_dir.to_string_lossy().into_owned(),
            tables_path: self.tables_path.to_string_lossy().into_owned(),
            output_dir: self.output_dir.to_string_lossy().into_owned(),
            json_path_prefix: None,
            num_threads: Some(threads),
        }
    }
}

fn hits_with_mode(engine: &CorpusQueryEngine, query: &str, strict_mode: bool) -> usize {
    let page = PageData::default();
    let opts = QueryOptions {
        page_size: 200,
        context_len: 5,
        strict_mode,
    };
    engine
        .query_corpus(query, &page, &opts)
        .unwrap()
        .matches
        .len()
}

fn hits(engine: &CorpusQueryEngine, query: &str) -> usize {
    hits_with_mode(engine, query, false)
}

fn minimal_empty_tables_json() -> &'static str {
    r#"{"endsMap":{},"stemMap":{},"inflectionLookup":[],"rawLemmata":[],"allStems":[],"allIrregs":[]}"#
}

fn synthetic_tables_json() -> String {
    // Minimal Morceus table recognizing:
    //   gallia: number=1 (sg), case=1<<1 (nom), gender=1<<2 (fem), lemma="Gallia"
    //   est: number=1 (sg), person=3 (3rd), voice=1 (act), tense=1 (pres), mood=1 (ind), lemma="sum"
    //   arma: number=2 (pl), case=1<<2 (acc), gender=1<<3 (neut), lemma="arma"
    //   cano: number=1 (sg), person=1 (1st), voice=1 (act), tense=1 (pres), mood=1 (ind), lemma="ca-no"
    let gallia_data: u32 = 1 | (1 << (16 + 1)) | (1 << (24 + 2));
    let est_data: u32 = 1 | (3 << 2) | (1 << 4) | (1 << 8) | (1 << 11);
    let arma_data: u32 = 2 | (1 << (16 + 2)) | (1 << (24 + 3));
    let cano_data: u32 = 1 | (1 << 2) | (1 << 4) | (1 << 8) | (1 << 11);
    format!(
        r#"{{
            "endsMap": {{}},
            "stemMap": {{
                "gallia": [[0, "Gallia", false, false]],
                "est": [[1, "sum", true, false]],
                "arma": [[2, "arma", false, false]],
                "cano": [[3, "ca-no", true, false]]
            }},
            "inflectionLookup": [],
            "rawLemmata": [],
            "allStems": [],
            "allIrregs": [
                {{"code": "wd", "form": "gallia", "grammaticalData": {gallia_data}}},
                {{"code": "vb", "form": "est", "grammaticalData": {est_data}}},
                {{"code": "wd", "form": "arma", "grammaticalData": {arma_data}}},
                {{"code": "vb", "form": "cano", "grammaticalData": {cano_data}}}
            ]
        }}"#
    )
}

fn has_tmp_staging_dirs(dir: &Path) -> bool {
    fs::read_dir(dir).unwrap().any(|entry| {
        entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".tmp-corpus-")
    })
}

#[test]
fn test_pack_for_corpus_and_grammar_bits_all_dims_and_invalid_values() {
    // Verify all 7 grammatical dimensions and all 31 bit positions round-trip cleanly.
    // Case bits 1..=7 -> corpus bits 0..=6 -> dim 0, val 1..=7
    for c in 1u32..=7 {
        let m = pack_for_corpus(1u32 << (16 + c));
        assert_eq!(m, 1u32 << (CASE_START + c - 1));
        assert_eq!(
            grammar_bit_to_dim_val(m.trailing_zeros()),
            Some((0, c as usize))
        );
    }
    // Number 1..=2 -> corpus bits 7..=8 -> dim 1, val 1..=2
    for n in 1u32..=2 {
        let m = pack_for_corpus(n);
        assert_eq!(m, 1u32 << (NUMBER_START + n - 1));
        assert_eq!(
            grammar_bit_to_dim_val(m.trailing_zeros()),
            Some((1, n as usize))
        );
    }
    // Gender bits 1..=4 -> corpus bits 9..=12 -> dim 2, val 1..=4
    for g in 1u32..=4 {
        let m = pack_for_corpus(1u32 << (24 + g));
        assert_eq!(m, 1u32 << (GENDER_START + g - 1));
        assert_eq!(
            grammar_bit_to_dim_val(m.trailing_zeros()),
            Some((2, g as usize))
        );
    }
    // Person 1..=3 -> corpus bits 13..=15 -> dim 4, val 1..=3
    for p in 1u32..=3 {
        let m = pack_for_corpus(p << 2);
        assert_eq!(m, 1u32 << (PERSON_START + p - 1));
        assert_eq!(
            grammar_bit_to_dim_val(m.trailing_zeros()),
            Some((4, p as usize))
        );
    }
    // Mood 1..=7 -> corpus bits 16..=22 -> dim 5, val 1..=7
    for mood in 1u32..=7 {
        let m = pack_for_corpus(mood << 11);
        assert_eq!(m, 1u32 << (MOOD_START + mood - 1));
        assert_eq!(
            grammar_bit_to_dim_val(m.trailing_zeros()),
            Some((5, mood as usize))
        );
    }
    // Voice 1..=2 -> corpus bits 23..=24 -> dim 6, val 1..=2
    for v in 1u32..=2 {
        let m = pack_for_corpus(v << 4);
        assert_eq!(m, 1u32 << (VOICE_START + v - 1));
        assert_eq!(
            grammar_bit_to_dim_val(m.trailing_zeros()),
            Some((6, v as usize))
        );
    }
    // Tense 1..=6 -> corpus bits 25..=30 -> dim 3, val 1..=6
    for t in 1u32..=6 {
        let m = pack_for_corpus(t << 8);
        assert_eq!(m, 1u32 << (TENSE_START + t - 1));
        assert_eq!(
            grammar_bit_to_dim_val(m.trailing_zeros()),
            Some((3, t as usize))
        );
    }

    // Invalid out-of-range Morceus values must NOT bleed into adjacent fields or set bit 31.
    assert_eq!(pack_for_corpus(3), 0); // number = 3 (invalid)
    assert_eq!(pack_for_corpus(3 << 4), 0); // voice = 3 (invalid)
    assert_eq!(pack_for_corpus(7 << 8), 0); // tense = 7 (invalid; would have set bit 31)
    assert_eq!(grammar_bit_to_dim_val(31), None);
    assert_eq!(grammar_bit_to_dim_val(32), None);
    assert_eq!(clean_lemma("a_m^o-"), "a\u{0304}m\u{0306}o");
}

#[test]
fn test_pack_inflection_offset_boundaries_and_overflow() {
    let max_start = (1usize << 24) - 1;
    let max_len = (1usize << 8) - 1;
    assert_eq!(
        pack_inflection_offset(max_start, max_len, "ok", 7).unwrap(),
        ((max_start as u32) << 8) | (max_len as u32)
    );
    let err_start = pack_inflection_offset(1 << 24, 2, "arma", 42).unwrap_err();
    assert!(
        err_start.to_string().contains("arma") && err_start.to_string().contains("wid=42"),
        "{err_start}"
    );
    let err_len = pack_inflection_offset(0, 1 << 8, "virum", 99).unwrap_err();
    assert!(
        err_len.to_string().contains("virum") && err_len.to_string().contains("wid=99"),
        "{err_len}"
    );
}

#[test]
fn test_join_json_path_normalizes_leading_dot_slash() {
    assert_eq!(
        join_json_path("build/corpus", "a.bin"),
        "build/corpus/a.bin"
    );
    assert_eq!(
        join_json_path("./build/corpus", "a.bin"),
        "build/corpus/a.bin"
    );
    assert_eq!(join_json_path(".", "a.bin"), "a.bin");
    assert_eq!(join_json_path("./", "a.bin"), "a.bin");
    assert_eq!(join_json_path("/tmp/out", "a.bin"), "/tmp/out/a.bin");
}

#[test]
fn test_lemma_postings_mixed_list_bitmask_and_tag_guard() {
    // 100 tokens: lemma 0 has count 1 (flat list, 1*32 <= 100),
    // lemma 1 has count 4 (bitmask, 4*32 > 100), lemma 2 has count 3 (flat list, 3*32 <= 100).
    let mut lp = LemmaPostings::for_counts(vec![1, 4, 3], 100, 2).unwrap();
    assert_eq!(lp.len(), 3);
    lp.add(0, 5);
    lp.add(1, 0);
    lp.add(1, 63);
    lp.add(1, 64);
    lp.add(1, 99);
    lp.add(2, 10);
    lp.add(2, 20);
    lp.add(2, 30);

    let mut buf = Vec::new();
    let mut offset = 4u32;
    let e0 = lp.write_entry(0, &mut buf, &mut offset).unwrap();
    let e1 = lp.write_entry(1, &mut buf, &mut offset).unwrap();
    let e2 = lp.write_entry(2, &mut buf, &mut offset).unwrap();

    // e0 is Packed at offset 4 (len 1 -> ends at 8, already 8-byte aligned).
    // e1 is BitMask at offset 8 (num_set 4, 16 bytes -> ends at 24).
    // e2 is Packed at offset 24 (len 3 -> ends at 36).
    assert!(matches!(
        e0,
        super::serialization::StoredEntry::Packed { offset: 4, len: 1 }
    ));
    assert!(matches!(
        e1,
        super::serialization::StoredEntry::BitMask {
            offset: 8,
            num_set: 4
        }
    ));
    assert!(matches!(
        e2,
        super::serialization::StoredEntry::Packed { offset: 24, len: 3 }
    ));
    assert_eq!(offset, 36);

    // Guard: flat postings total reaching BITMASK_TAG (1 << 31) must error cleanly.
    // Use per-lemma counts small enough to stay flat (`cnt * 32 <= u32::MAX`) whose sum >= 2^31.
    assert!(134_000_000u64 * 17 >= BITMASK_TAG as u64);
    let err = LemmaPostings::for_counts(vec![134_000_000; 17], u32::MAX, 1)
        .err()
        .expect("expected BITMASK_TAG guard error");
    assert!(err.to_string().contains("BITMASK_TAG"), "{err}");
}

#[test]
fn test_build_corpus_multi_work_round_trip_and_queries() {
    let f = Fixture::new("round_trip", &synthetic_tables_json());

    // Work 1 (Caesar): tests ligatures, editorial brackets, soft row break (1.1 -> 1.2),
    // and hard row break (1.2 -> 2.1).
    f.write_work(
        "test.caesar.json",
        r#"{
            "id": "test.caesar",
            "workName": "De Bello",
            "author": "Julius Caesar",
            "authorCode": "Caesar",
            "rows": [
                "Cæsar obsole[n]tior",
                "Gallia <e>st omnis",
                "divisa in partes"
            ],
            "rowIds": [["1", "1"], ["1", "2"], ["2", "1"]],
            "sectionDepth": 2
        }"#,
    );
    // Work 2 (Vergil): tests second author, multi-work boundary hard break, proximity,
    // and lemma/inflection queries.
    f.write_work(
        "test.vergil.json",
        r#"{
            "id": "test.vergil",
            "workName": "Aeneid",
            "author": "Vergil",
            "authorCode": "Vergil",
            "rows": [
                "arma virumque cano.",
                "Troiae qui primus"
            ],
            "rowIds": [["1", "1"], ["1", "2"]],
            "sectionDepth": 2
        }"#,
    );
    f.write_manifest(&["test.caesar.json", "test.vergil.json"]);

    let stats = build_corpus_with_config(&f.config(2)).unwrap();
    assert_eq!(stats.total_works, 2);
    assert_eq!(stats.num_tokens, 14);
    assert_eq!(stats.total_words, 14);
    assert_eq!(stats.unique_words, 14);
    assert_eq!(stats.unique_lemmata, 4);
    assert!(!has_tmp_staging_dirs(&f.output_dir));

    let corpus = deserialize_corpus(&f.output_dir.join(CORPUS_FILE).to_string_lossy()).unwrap();
    assert_eq!(corpus.num_tokens, 14);
    assert_eq!(corpus.stats.total_works, 2);
    assert_eq!(corpus.stats.unique_words, 14);
    assert_eq!(corpus.stats.unique_lemmata, 4);

    let engine = CorpusQueryEngine::new(corpus).unwrap();

    // Exact word phrase query (tests ligature + editorial bracket normalization).
    assert_eq!(hits(&engine, "caesar obsoletior"), 1);
    // Soft row break (1.1 -> 1.2 without `.`): tokens across the soft break MUST match.
    assert_eq!(hits(&engine, "obsoletior gallia"), 1);
    // Hard row break (1.2 -> 2.1): tokens across the hard break MUST NOT match.
    assert_eq!(hits(&engine, "omnis divisa"), 0);
    // Hard punctuation break (`.` after `cano`): tokens across `.` MUST NOT match.
    assert_eq!(hits(&engine, "cano troiae"), 0);
    // Work boundary hard break (`partes` at end of work 1 -> `arma` at start of work 2).
    assert_eq!(hits(&engine, "partes arma"), 0);
    // Lemma + inflection queries.
    assert_eq!(hits(&engine, "(@lemma:sum and @tense:pres)"), 1);
    assert_eq!(hits(&engine, "(@case:nom and @gender:fem)"), 1);
    // Hyphen-cleaned lemma query (`ca-no` -> `cano`, queried as `@lemma:cano`).
    assert_eq!(hits(&engine, "(@lemma:cano and @person:1st)"), 1);
    // Proximity queries: `arma` and `cano` are 2 tokens apart (`arma` [0], `virumque` [1], `cano` [2]).
    assert_eq!(hits(&engine, "arma 2~> cano"), 1);
    assert_eq!(hits(&engine, "cano 2~ arma"), 1);
    assert_eq!(hits(&engine, "arma 1~> cano"), 0);
    // Author-scoped query: `[Vergil]` matches `arma`, `[Caesar]` does not.
    assert_eq!(hits(&engine, "[Vergil] arma"), 1);
    assert_eq!(hits(&engine, "[Caesar] arma"), 0);
}

#[test]
fn test_flat_postings_multi_word_bitmasks_alignment_and_vocab_invariants() {
    // 128 tokens (exact multiple of 64, spanning 2 u64 bitmask words):
    //   - `gallia` appears 1 time  (1*32 <= 128 -> Packed list of odd len 1!)
    //   - `est` appears 60 times   (60*32 > 128 -> 2-word BitMask immediately after odd-length Packed,
    //                               exercising 8-byte alignment padding in buffers.bin!)
    //   - `arma` appears 2 times   (2*32 <= 128 -> Packed list of len 2)
    //   - `cano` appears 5 times   (5*32 > 128 -> 2-word BitMask)
    //   - 60 filler words `filler` (uncrunched -> NO_INFLECTIONS_RECORD)
    let f = Fixture::new("large_alignment", &synthetic_tables_json());
    let mut tokens: Vec<&str> = Vec::with_capacity(128);
    tokens.push("gallia"); // tid 0
    tokens.push("arma"); // tid 1
    tokens.extend(std::iter::repeat_n("est", 60));
    tokens.extend(std::iter::repeat_n("cano", 5));
    tokens.push("arma"); // tid 67 (in second u64 word!)
    tokens.extend(std::iter::repeat_n("filler", 60));
    assert_eq!(tokens.len(), 128);

    let row_text = tokens.join(" ");
    let work_json = serde_json::json!({
        "id": "w.large",
        "workName": "Large",
        "author": "Test",
        "authorCode": "Test",
        "rows": [row_text],
        "rowIds": [["1"]],
        "sectionDepth": 1
    })
    .to_string();
    f.write_work("w.large.json", &work_json);
    f.write_manifest(&["w.large.json"]);

    let stats = build_corpus_with_config(&f.config(2)).unwrap();
    assert_eq!(stats.num_tokens, 128);
    assert_eq!(stats.unique_words, 5);
    assert_eq!(stats.unique_lemmata, 4);

    // Verify SortedVocab invariants directly on the built vocab file.
    let vocab = SortedVocab::open(
        &f.output_dir.join(CORPUS_VOCAB).to_string_lossy(),
        ReaderKind::MmapPopulated,
    )
    .unwrap();
    vocab.verify_invariants().unwrap();

    // Confirm both Packed (flat list) and BitMask (8-byte aligned) entries were emitted.
    let corpus = deserialize_corpus(&f.output_dir.join(CORPUS_FILE).to_string_lossy()).unwrap();
    let lemma_idx = &corpus.indices["lemma"];
    let gallia_id = corpus.id_table["lemma"]["Gallia"] as usize;
    let sum_id = corpus.id_table["lemma"]["sum"] as usize;
    assert!(matches!(
        lemma_idx[gallia_id],
        StoredMapValue::Packed { len: 1, .. }
    ));
    match &lemma_idx[sum_id] {
        StoredMapValue::BitMask { offset, num_set } => {
            assert_eq!(offset % 8, 0, "bitmask must be 8-byte aligned");
            assert_eq!(*num_set, 60);
        }
        other => panic!("expected BitMask for `sum`, got {other:?}"),
    }

    let engine = CorpusQueryEngine::new(corpus).unwrap();
    assert_eq!(hits(&engine, "@lemma:Gallia"), 1);
    assert_eq!(hits(&engine, "@lemma:arma"), 2);
    assert_eq!(hits(&engine, "@lemma:sum"), 60);
    assert_eq!(hits(&engine, "@lemma:cano"), 5);
    assert_eq!(hits(&engine, "(@case:nom and @gender:fem)"), 1);
    assert_eq!(hits(&engine, "(@case:acc and @number:pl)"), 2);
    assert_eq!(hits(&engine, "@person:3rd"), 60);
    assert_eq!(hits(&engine, "filler"), 60);
}

#[test]
fn test_multi_analysis_duplicate_lemma_and_strict_mode() {
    // `ambig` has 3 Morceus analyses:
    //   1. lemma "alpha", nom sg fem
    //   2. lemma "alpha", acc sg fem  (duplicate lemma, distinct case!)
    //   3. lemma "beta",  nom pl masc (second distinct lemma, nom pl masc!)
    // Notice:
    //   - `(@lemma:alpha and @case:nom)` is true for analysis #1 (both strict and non-strict).
    //   - `(@lemma:alpha and @gender:masc)` is true across analyses (#1/#2 + #3) in non-strict
    //     mode, but FALSE in strict mode because no single analysis has both `alpha` and `masc`!
    //   - `uncrunched` has no analyses (`NO_INFLECTIONS_RECORD`).
    let alpha_nom_fem: u32 = 1 | (1 << (16 + 1)) | (1 << (24 + 2));
    let alpha_acc_fem: u32 = 1 | (1 << (16 + 2)) | (1 << (24 + 2));
    let beta_nom_masc_pl: u32 = 2 | (1 << (16 + 1)) | (1 << (24 + 1));
    let tables_json = format!(
        r#"{{
            "endsMap": {{}},
            "stemMap": {{
                "ambig": [
                    [0, "alpha", false, false],
                    [1, "alpha", false, false],
                    [2, "beta", false, false]
                ]
            }},
            "inflectionLookup": [],
            "rawLemmata": [],
            "allStems": [],
            "allIrregs": [
                {{"code": "wd", "form": "ambig", "grammaticalData": {alpha_nom_fem}}},
                {{"code": "wd", "form": "ambig", "grammaticalData": {alpha_acc_fem}}},
                {{"code": "wd", "form": "ambig", "grammaticalData": {beta_nom_masc_pl}}}
            ]
        }}"#
    );

    let f = Fixture::new("multi_analysis", &tables_json);
    f.write_work(
        "w1.json",
        r#"{"id":"w1","workName":"M","author":"A","authorCode":"A","rows":["ambig uncrunched ambig"],"rowIds":[["1"]],"sectionDepth":1}"#,
    );
    f.write_manifest(&["w1.json"]);

    let stats = build_corpus_with_config(&f.config(1)).unwrap();
    assert_eq!(stats.num_tokens, 3);
    assert_eq!(stats.unique_lemmata, 2);

    let corpus = deserialize_corpus(&f.output_dir.join(CORPUS_FILE).to_string_lossy()).unwrap();
    let engine = CorpusQueryEngine::new(corpus).unwrap();

    // Both `alpha` and `beta` appear on both `ambig` tokens (and `alpha` is NOT double-counted).
    // In non-strict mode, any matching analysis satisfies the query; in strict mode, EVERY
    // analysis of the token must satisfy the query, so ambiguous `ambig` is rejected.
    assert_eq!(hits_with_mode(&engine, "@lemma:alpha", false), 2);
    assert_eq!(hits_with_mode(&engine, "@lemma:beta", false), 2);
    assert_eq!(
        hits_with_mode(&engine, "(@lemma:alpha and @case:nom)", false),
        2
    );
    assert_eq!(
        hits_with_mode(&engine, "(@lemma:alpha and @case:acc)", false),
        2
    );
    assert_eq!(
        hits_with_mode(&engine, "(@lemma:beta and @number:pl)", false),
        2
    );

    // Strict mode rejects ambiguous tokens whose analyses do not all match the constraint.
    assert_eq!(
        hits_with_mode(&engine, "(@lemma:alpha and @case:nom)", true),
        0
    );
    assert_eq!(
        hits_with_mode(&engine, "(@lemma:alpha and @gender:masc)", true),
        0
    );

    // Uncrunched word (`NO_INFLECTIONS_RECORD`) is still searchable by exact word form.
    assert_eq!(hits_with_mode(&engine, "uncrunched", true), 1);
}

#[test]
fn test_boundary_empty_zero_token_and_single_token_corpora() {
    // 1. 0-work corpus (`works: []`)
    let f_empty = Fixture::new("zero_works", minimal_empty_tables_json());
    f_empty.write_manifest(&[]);
    let stats_empty = build_corpus_with_config(&f_empty.config(1)).unwrap();
    assert_eq!(stats_empty.total_works, 0);
    assert_eq!(stats_empty.num_tokens, 0);
    assert_eq!(stats_empty.breaks_hard_pushes, 0);
    let c_empty =
        deserialize_corpus(&f_empty.output_dir.join(CORPUS_FILE).to_string_lossy()).unwrap();
    assert_eq!(c_empty.num_tokens, 0);

    // 2. All-zero-token corpus (punctuation-only work)
    let f_zero = Fixture::new("zero_tokens", minimal_empty_tables_json());
    f_zero.write_work(
        "p.json",
        r#"{"id":"p","workName":"Punct","author":"A","authorCode":"A","rows":["... , ;"],"rowIds":[["1"]],"sectionDepth":1}"#,
    );
    f_zero.write_manifest(&["p.json"]);
    let stats_zero = build_corpus_with_config(&f_zero.config(1)).unwrap();
    assert_eq!(stats_zero.total_works, 1);
    assert_eq!(stats_zero.num_tokens, 0);
    assert_eq!(stats_zero.breaks_hard_pushes, 0);

    // 3. Single-token corpus with trailing break on last work
    let f_one = Fixture::new("single_token", &synthetic_tables_json());
    f_one.write_work(
        "one.json",
        r#"{"id":"one","workName":"One","author":"A","authorCode":"A","rows":["arma!"],"rowIds":[["1"]],"sectionDepth":1}"#,
    );
    f_one.write_manifest(&["one.json"]);
    let stats_one = build_corpus_with_config(&f_one.config(1)).unwrap();
    assert_eq!(stats_one.total_works, 1);
    assert_eq!(stats_one.num_tokens, 1);
    assert_eq!(stats_one.unique_words, 1);
    assert_eq!(
        fs::read_to_string(f_one.output_dir.join(CORPUS_RAW_TEXT)).unwrap(),
        "arma!"
    );
    let c_one = deserialize_corpus(&f_one.output_dir.join(CORPUS_FILE).to_string_lossy()).unwrap();
    let engine_one = CorpusQueryEngine::new(c_one).unwrap();
    assert_eq!(hits(&engine_one, "@lemma:arma"), 1);

    // 4. `num_threads: Some(0)` is rejected cleanly.
    let err_zero_threads = build_corpus_with_config(&f_one.config(0)).unwrap_err();
    assert!(
        err_zero_threads.to_string().contains("Invalid num_threads"),
        "{err_zero_threads}"
    );
}

#[test]
fn test_single_thread_vs_multi_thread_byte_identical() {
    let f = Fixture::new("determinism", &synthetic_tables_json());
    let out_1t = f.tmp.path.join("out_1t");
    let out_4t = f.tmp.path.join("out_4t");

    let works = [
        (
            "w1.json",
            r#"{"id":"w1","workName":"Alpha","author":"Caesar","authorCode":"Caesar","rows":["Cæsar Gallia <e>st omnis.","arma virumque cano"],"rowIds":[["1","1"],["1","2"]],"sectionDepth":2}"#,
        ),
        (
            "w2.json",
            r#"{"id":"w2","workName":"Beta","author":"Caesar","authorCode":"Caesar","rows":["Gallia est divisa in partes tres","obsole[n]tior tacere[m]"],"rowIds":[["1","1"],["2","1"]],"sectionDepth":2}"#,
        ),
        (
            "w3.json",
            r#"{"id":"w3","workName":"Gamma","author":"Vergil","authorCode":"Vergil","rows":["arma cano Gallia est","οἴνῳ\u0304que ΟΔΥΣΣΕΥΣ"],"rowIds":[["1"],["2"]],"sectionDepth":1}"#,
        ),
    ];
    for (name, content) in works {
        f.write_work(name, content);
    }
    f.write_manifest(&["w1.json", "w2.json", "w3.json"]);

    let mut cfg_1t = f.config(1);
    cfg_1t.output_dir = out_1t.to_string_lossy().into_owned();
    cfg_1t.json_path_prefix = Some("canonical/prefix".to_string());
    let stats_1t = build_corpus_with_config(&cfg_1t).unwrap();

    let mut cfg_4t = f.config(4);
    cfg_4t.output_dir = out_4t.to_string_lossy().into_owned();
    cfg_4t.json_path_prefix = Some("canonical/prefix".to_string());
    let stats_4t = build_corpus_with_config(&cfg_4t).unwrap();

    assert_eq!(stats_1t, stats_4t);
    for file in CORPUS_OUTPUT_FILES {
        let bytes_1t =
            fs::read(out_1t.join(file)).unwrap_or_else(|e| panic!("missing 1T output {file}: {e}"));
        let bytes_4t =
            fs::read(out_4t.join(file)).unwrap_or_else(|e| panic!("missing 4T output {file}: {e}"));
        assert_eq!(
            bytes_1t, bytes_4t,
            "output file {file} differed between 1 thread and 4 threads"
        );
    }
}

#[test]
fn test_atomic_failure_on_missing_tables_preserves_existing() {
    let f = Fixture::new("missing_tables", minimal_empty_tables_json());
    let sentinel = f.write_sentinel(CORPUS_RAW_TEXT, b"existing-corpus-bytes");
    f.write_work(
        "w1.json",
        r#"{"id":"w1","workName":"W","author":"A","authorCode":"A","rows":["arma"],"rowIds":[["1"]],"sectionDepth":1}"#,
    );
    f.write_manifest(&["w1.json"]);

    let mut cfg = f.config(1);
    cfg.tables_path = f
        .tmp
        .path
        .join("does_not_exist.json")
        .to_string_lossy()
        .into_owned();
    assert!(build_corpus_with_config(&cfg).is_err());
    assert_eq!(fs::read(&sentinel).unwrap(), b"existing-corpus-bytes");
    assert!(!has_tmp_staging_dirs(&f.output_dir));
}

#[test]
fn test_atomic_failure_on_bad_manifest_preserves_existing() {
    let f = Fixture::new("bad_manifest", minimal_empty_tables_json());
    let sentinel = f.write_sentinel(CORPUS_FILE, b"existing-manifest-json");
    fs::write(f.input_dir.join(MANIFEST_FILENAME), "{ malformed json").unwrap();

    let err = build_corpus_with_config(&f.config(1)).unwrap_err();
    assert!(
        err.to_string().contains("Error parsing corpus manifest"),
        "unexpected err: {err}"
    );
    assert_eq!(fs::read(&sentinel).unwrap(), b"existing-manifest-json");
    assert!(!has_tmp_staging_dirs(&f.output_dir));
}

#[test]
fn test_row_ids_length_mismatch_returns_err_and_preserves_existing() {
    let f = Fixture::new("row_mismatch", minimal_empty_tables_json());
    let sentinel = f.write_sentinel(CORPUS_BUFFERS, b"old-buffers");
    f.write_work(
        "bad.json",
        r#"{"id":"bad","workName":"Bad","author":"A","authorCode":"A","rows":["arma","virum"],"rowIds":[["1"]],"sectionDepth":1}"#,
    );
    f.write_manifest(&["bad.json"]);

    let err = build_corpus_with_config(&f.config(1)).unwrap_err();
    assert!(
        err.to_string().contains("does not match rowIds length"),
        "unexpected err: {err}"
    );
    assert_eq!(fs::read(&sentinel).unwrap(), b"old-buffers");
    assert!(!has_tmp_staging_dirs(&f.output_dir));
}

#[test]
fn test_non_contiguous_author_cleans_up_staging_and_preserves_existing() {
    let f = Fixture::new("non_contiguous_author", minimal_empty_tables_json());
    let sentinel = f.write_sentinel(CORPUS_RAW_TEXT, b"keep-me");

    f.write_work(
        "w1.json",
        r#"{"id":"w1","workName":"A1","author":"A","authorCode":"AuthA","rows":["arma"],"rowIds":[["1"]],"sectionDepth":1}"#,
    );
    f.write_work(
        "w2.json",
        r#"{"id":"w2","workName":"B1","author":"B","authorCode":"AuthB","rows":["virum"],"rowIds":[["1"]],"sectionDepth":1}"#,
    );
    f.write_work(
        "w3.json",
        r#"{"id":"w3","workName":"A2","author":"A","authorCode":"AuthA","rows":["cano"],"rowIds":[["1"]],"sectionDepth":1}"#,
    );
    f.write_manifest(&["w1.json", "w2.json", "w3.json"]);

    let err = build_corpus_with_config(&f.config(1)).unwrap_err();
    assert!(
        err.to_string().contains("Author works are not contiguous"),
        "unexpected err: {err}"
    );
    // Failure happens inside tokenization AFTER staging dir creation, proving StagingDirGuard
    // cleans up `.tmp-corpus-*` and leaves existing output untouched.
    assert_eq!(fs::read(&sentinel).unwrap(), b"keep-me");
    assert!(!has_tmp_staging_dirs(&f.output_dir));
}

#[test]
fn test_leading_punctuation_zero_token_work_and_hard_breaks() {
    let f = Fixture::new("edge_cases", minimal_empty_tables_json());

    // Work 1: punctuation-only (0 word tokens).
    f.write_work(
        "w1.json",
        r#"{"id":"w1","workName":"Alpha","author":"A","authorCode":"A","rows":["..."],"rowIds":[["1"]],"sectionDepth":1}"#,
    );
    // Work 2: leading punctuation before token 0, hard break via `.`, and Greek token.
    f.write_work(
        "w2.json",
        r#"{"id":"w2","workName":"Beta","author":"A","authorCode":"A","rows":["... arma. virum","οἴνῳ\u0304que"],"rowIds":[["1","1"],["2","1"]],"sectionDepth":2}"#,
    );
    f.write_manifest(&["w1.json", "w2.json"]);

    build_corpus_with_config(&f.config(2)).unwrap();
    assert!(!has_tmp_staging_dirs(&f.output_dir));

    let corpus = deserialize_corpus(&f.output_dir.join(CORPUS_FILE).to_string_lossy()).unwrap();
    assert_eq!(corpus.num_tokens, 3);
    assert_eq!(corpus.stats.total_works, 2);
    assert_eq!(
        fs::read_to_string(f.output_dir.join(CORPUS_RAW_TEXT)).unwrap(),
        "arma. virum\nοι\u{0313}\u{0301}νω\u{0345}que"
    );
    // `arma` and `virum` are separated by `.` (hard break), so `"arma virum"` must NOT match!
    let engine = CorpusQueryEngine::new(corpus).unwrap();
    assert_eq!(hits(&engine, "arma virum"), 0);
    assert_eq!(hits(&engine, "arma"), 1);
}

#[test]
fn test_publish_staged_files_rolls_back_on_backup_and_publish_failures() {
    // Case A: failure during Step 1 hard_link backup (originals stay live and untouched).
    {
        let tmp = TempDir::new("publish_backup_fail");
        let output_dir = tmp.path.join("output");
        fs::create_dir_all(&output_dir).unwrap();
        for file in CORPUS_OUTPUT_FILES {
            fs::write(output_dir.join(file), format!("old-{file}")).unwrap();
        }
        {
            let mut staging = StagingDirGuard::create(&output_dir).unwrap();
            for file in CORPUS_OUTPUT_FILES {
                fs::write(staging.path().join(file), format!("new-{file}")).unwrap();
            }
            let mut link_calls = 0usize;
            let err = publish_staged_files(
                &mut staging,
                &output_dir,
                &CORPUS_OUTPUT_FILES,
                |from, to| {
                    link_calls += 1;
                    if link_calls == 4 {
                        return Err(std::io::Error::other("injected hard_link failure"));
                    }
                    fs::hard_link(from, to)
                },
                |a, b| fs::rename(a, b),
            )
            .unwrap_err();
            assert!(
                err.to_string().contains("injected hard_link failure"),
                "{err}"
            );
        }
        for file in CORPUS_OUTPUT_FILES {
            assert_eq!(
                fs::read_to_string(output_dir.join(file)).unwrap(),
                format!("old-{file}")
            );
        }
        assert!(!has_tmp_staging_dirs(&output_dir));
    }

    // Case B: failure on 4th rename in Step 2 (full existing corpus -> all 7 restored).
    {
        let tmp = TempDir::new("publish_rename_fail");
        let output_dir = tmp.path.join("output");
        fs::create_dir_all(&output_dir).unwrap();
        for file in CORPUS_OUTPUT_FILES {
            fs::write(output_dir.join(file), format!("old-{file}")).unwrap();
        }
        {
            let mut staging = StagingDirGuard::create(&output_dir).unwrap();
            for file in CORPUS_OUTPUT_FILES {
                fs::write(staging.path().join(file), format!("new-{file}")).unwrap();
            }
            let mut rename_calls = 0usize;
            let err = publish_staged_files(
                &mut staging,
                &output_dir,
                &CORPUS_OUTPUT_FILES,
                |a, b| fs::hard_link(a, b),
                |from, to| {
                    rename_calls += 1;
                    if rename_calls == 4 {
                        return Err(std::io::Error::other("injected rename failure"));
                    }
                    fs::rename(from, to)
                },
            )
            .unwrap_err();
            assert!(err.to_string().contains("injected rename failure"), "{err}");
        }
        for file in CORPUS_OUTPUT_FILES {
            assert_eq!(
                fs::read_to_string(output_dir.join(file)).unwrap(),
                format!("old-{file}")
            );
        }
        assert!(!has_tmp_staging_dirs(&output_dir));
    }

    // Case C: failure on 4th rename with a PARTIAL output_dir (only files 0 and 2 existed;
    // file 1 did not exist -> after rollback, files 0 & 2 are restored and file 1 is absent).
    {
        let tmp = TempDir::new("publish_partial_dir");
        let output_dir = tmp.path.join("output");
        fs::create_dir_all(&output_dir).unwrap();
        fs::write(output_dir.join(CORPUS_OUTPUT_FILES[0]), "old-0").unwrap();
        fs::write(output_dir.join(CORPUS_OUTPUT_FILES[2]), "old-2").unwrap();
        {
            let mut staging = StagingDirGuard::create(&output_dir).unwrap();
            for file in CORPUS_OUTPUT_FILES {
                fs::write(staging.path().join(file), format!("new-{file}")).unwrap();
            }
            let mut rename_calls = 0usize;
            assert!(
                publish_staged_files(
                    &mut staging,
                    &output_dir,
                    &CORPUS_OUTPUT_FILES,
                    |a, b| fs::hard_link(a, b),
                    |from, to| {
                        rename_calls += 1;
                        if rename_calls == 4 {
                            return Err(std::io::Error::other("injected partial failure"));
                        }
                        fs::rename(from, to)
                    },
                )
                .is_err()
            );
        }
        assert_eq!(
            fs::read_to_string(output_dir.join(CORPUS_OUTPUT_FILES[0])).unwrap(),
            "old-0"
        );
        assert!(!output_dir.join(CORPUS_OUTPUT_FILES[1]).exists());
        assert_eq!(
            fs::read_to_string(output_dir.join(CORPUS_OUTPUT_FILES[2])).unwrap(),
            "old-2"
        );
        assert!(!has_tmp_staging_dirs(&output_dir));
    }

    // Case D: rollback ITSELF fails -> StagingDirGuard is disarmed so `.prev/` is preserved!
    {
        let tmp = TempDir::new("publish_rollback_fail_preserves_prev");
        let output_dir = tmp.path.join("output");
        fs::create_dir_all(&output_dir).unwrap();
        for file in CORPUS_OUTPUT_FILES {
            fs::write(output_dir.join(file), format!("old-{file}")).unwrap();
        }
        let staging_path: PathBuf;
        {
            let mut staging = StagingDirGuard::create(&output_dir).unwrap();
            staging_path = staging.path().to_path_buf();
            for file in CORPUS_OUTPUT_FILES {
                fs::write(staging.path().join(file), format!("new-{file}")).unwrap();
            }
            let mut rename_calls = 0usize;
            let err = publish_staged_files_with_rollback(
                &mut staging,
                &output_dir,
                &CORPUS_OUTPUT_FILES,
                |a, b| fs::hard_link(a, b),
                |from, to| {
                    rename_calls += 1;
                    if rename_calls == 4 {
                        return Err(std::io::Error::other("injected publish failure"));
                    }
                    fs::rename(from, to)
                },
                |_from, _to| Err(std::io::Error::other("injected rollback failure")),
            )
            .unwrap_err();
            let msg = err.to_string();
            assert!(msg.contains("injected publish failure"), "{msg}");
            assert!(msg.contains("injected rollback failure"), "{msg}");
            assert!(msg.contains("backups preserved"), "{msg}");
        }
        // Guard was disarmed, so `.prev/` still holds all 7 untouched backups.
        assert!(staging_path.join(".prev").is_dir());
        for file in CORPUS_OUTPUT_FILES {
            assert_eq!(
                fs::read_to_string(staging_path.join(".prev").join(file)).unwrap(),
                format!("old-{file}")
            );
        }
    }
}
