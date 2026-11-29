#![cfg_attr(
    not(test),
    deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)
)]

use corpus::{
    api::{PageData, QueryOptions},
    build_corpus_v2::{
        BuildCorpusConfig, BuildCorpusStats, build_corpus_with_config, string_processing,
    },
    corpus_index::deserialize_corpus,
    corpus_query_engine::CorpusQueryEngine,
};
use morceus::{
    crunch::crunch_word,
    indices::{CrunchResult, CruncherOptions, CruncherTables},
    inflection_data::WordInflectionData,
};
use serde::{Deserialize, Serialize};
use std::fs;

use node_bindgen::derive::node_bindgen;

const CORPUS_FILE: &str = "latin_corpus.json";

fn create_engine(corpus_dir: String) -> Result<CorpusQueryEngine, String> {
    let corpus_path = &format!("{corpus_dir}/{CORPUS_FILE}");
    let corpus = deserialize_corpus(corpus_path).map_err(|e| e.to_string())?;
    CorpusQueryEngine::new(corpus).map_err(|e| e.to_string())
}

struct QueryEngineWrapper {
    engine: CorpusQueryEngine,
}

#[node_bindgen]
impl QueryEngineWrapper {
    #[node_bindgen(constructor)]
    fn new(corpus_dir: String) -> Self {
        // `node_bindgen` does not seem to support returning a `Result` from a constructor.
        // An error here will cause the Node process to crash, but it's not that bad since this
        // will only be called once.
        #[allow(clippy::expect_used)]
        let engine = create_engine(corpus_dir.clone()).expect("Failed to create query engine");
        Self { engine }
    }

    #[node_bindgen]
    fn query(
        &self,
        query_str: String,
        page_data: Option<String>,
        page_size: u32,
        context_len: u32,
        strict_mode: bool,
    ) -> Result<String, String> {
        let page_data = page_data
            .map(|pd_str| {
                serde_json::from_str::<corpus::api::PageData>(&pd_str)
                    .map_err(|e| format!("Failed to parse page data: {e}"))
            })
            .transpose()?
            .unwrap_or(PageData {
                result_index: 0,
                result_id: 0,
                candidate_index: 0,
            });
        let options = QueryOptions {
            page_size: page_size as usize,
            context_len: context_len as usize,
            strict_mode,
        };
        // We use `AssertUnwindSafe` because the `engine` struct itself is read only. The
        // only mutable data is returned as outputs, which we lose in the panic anyways.
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.engine.query_corpus(&query_str, &page_data, &options)
        }))
        .map_err(|panic_payload| {
            if let Some(s) = panic_payload.downcast_ref::<&str>() {
                format!("Query panicked: {}", s)
            } else if let Some(s) = panic_payload.downcast_ref::<String>() {
                format!("Query panicked: {}", s)
            } else {
                "Query panicked with non-string payload".to_string()
            }
        })?
        .map_err(|e| e.message)?;
        serde_json::to_string(&result).map_err(|_| "Failed to serialize result".to_string())
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// Slim wire representation of `CrunchResult` omitting unused `stem` and `end` fields.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireCrunchResult {
    lemma: String,
    form: String,
    #[serde(skip_serializing_if = "is_false")]
    relaxed_case: bool,
    #[serde(skip_serializing_if = "is_false")]
    relaxed_vowel_lengths: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    enclitic: Option<String>,
    is_verb: bool,
    grammatical_data: WordInflectionData,
    #[serde(skip_serializing_if = "Option::is_none")]
    tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    internal_tags: Option<Vec<String>>,
}

impl From<CrunchResult> for WireCrunchResult {
    fn from(r: CrunchResult) -> Self {
        Self {
            lemma: r.lemma,
            form: r.form,
            relaxed_case: r.relaxed_case,
            relaxed_vowel_lengths: r.relaxed_vowel_lengths,
            enclitic: r.enclitic,
            is_verb: r.is_verb,
            grammatical_data: r.context.grammatical_data,
            tags: r.context.tags,
            internal_tags: r.context.internal_tags,
        }
    }
}

fn load_tables(filename: &str) -> Result<CruncherTables, String> {
    let json_content = fs::read_to_string(filename).map_err(|err| {
        format!(
            "Failed to read Morceus tables at '{filename}': {err}. \
             Build them with `./morcus.sh build --morceus_tables`."
        )
    })?;
    serde_json::from_str(&json_content).map_err(|err| {
        format!(
            "Failed to parse Morceus tables JSON from '{filename}': {err}. \
             Rebuild them with `./morcus.sh build --morceus_tables`."
        )
    })
}

struct Cruncher {
    // Stored as a `Result` because `node_bindgen`'s constructor cannot return a `Result`,
    // and panicking or calling `process::exit` across NAPI aborts the Node process instead
    // of throwing a JS `Error`. JS checks `loadError()` right after construction.
    tables: Result<CruncherTables, String>,
    default_options: CruncherOptions,
}

#[node_bindgen]
impl Cruncher {
    #[node_bindgen(constructor)]
    fn new(table_path: String) -> Self {
        Self {
            tables: load_tables(&table_path),
            default_options: CruncherOptions::default(),
        }
    }

    #[node_bindgen]
    fn load_error(&self) -> Option<String> {
        self.tables.as_ref().err().cloned()
    }

    #[node_bindgen]
    fn crunch(&self, word: String) -> Result<String, String> {
        let tables = self.tables.as_ref().map_err(Clone::clone)?;
        let raw_results = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            crunch_word(&word, tables, &self.default_options)
        }))
        .map_err(|panic_payload| {
            if let Some(s) = panic_payload.downcast_ref::<&str>() {
                format!("Morceus crunch panicked: {s}")
            } else if let Some(s) = panic_payload.downcast_ref::<String>() {
                format!("Morceus crunch panicked: {s}")
            } else {
                "Morceus crunch panicked with non-string payload".to_string()
            }
        })?;
        let results: Vec<WireCrunchResult> = raw_results
            .into_iter()
            .map(WireCrunchResult::from)
            .collect();
        serde_json::to_string(&results).map_err(|_| "Failed to serialize result".to_string())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StringProcessingCheckRequest {
    #[serde(default)]
    include_bmp_break_codepoints: bool,
    #[serde(default)]
    process_tokens: Vec<String>,
    #[serde(default)]
    strip_editorial_brackets: Vec<String>,
    #[serde(default)]
    fold_latin_ligatures_and_numerals: Vec<String>,
    #[serde(default)]
    normalize_corpus_token: Vec<String>,
    #[serde(default)]
    clean_lemma: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StringProcessingCheckResponse {
    bmp_break_codepoints: Vec<u32>,
    process_tokens: Vec<Vec<(String, bool)>>,
    strip_editorial_brackets: Vec<String>,
    fold_latin_ligatures_and_numerals: Vec<String>,
    normalize_corpus_token: Vec<String>,
    clean_lemma: Vec<String>,
}

/// Batch parity-verification entry point for `corpus::build_corpus_v2::string_processing`.
/// Exercised by `src/common/library/corpus/string_processing_rust_parity.test.ts`.
#[node_bindgen]
fn check_corpus_string_processing(request_json: String) -> Result<String, String> {
    let req: StringProcessingCheckRequest = serde_json::from_str(&request_json)
        .map_err(|e| format!("Failed to parse string processing check request: {e}"))?;
    let response = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let bmp_break_codepoints = if req.include_bmp_break_codepoints {
            (0u32..=0xFFFF)
                .filter_map(char::from_u32)
                .filter(|&c| string_processing::is_text_break_char(c))
                .map(|c| c as u32)
                .collect()
        } else {
            Vec::new()
        };
        let process_tokens = req
            .process_tokens
            .iter()
            .map(|s| {
                string_processing::process_tokens(s)
                    .into_iter()
                    .map(|(tok, is_word)| (tok.to_string(), is_word))
                    .collect()
            })
            .collect();
        let strip_editorial_brackets = req
            .strip_editorial_brackets
            .iter()
            .map(|s| string_processing::strip_editorial_brackets(s).into_owned())
            .collect();
        let fold_latin_ligatures_and_numerals = req
            .fold_latin_ligatures_and_numerals
            .iter()
            .map(|s| string_processing::fold_latin_ligatures_and_numerals(s).into_owned())
            .collect();
        let normalize_corpus_token = req
            .normalize_corpus_token
            .iter()
            .map(|s| string_processing::normalize_corpus_token(s).into_owned())
            .collect();
        let clean_lemma = req
            .clean_lemma
            .iter()
            .map(|s| string_processing::clean_lemma(s))
            .collect();
        StringProcessingCheckResponse {
            bmp_break_codepoints,
            process_tokens,
            strip_editorial_brackets,
            fold_latin_ligatures_and_numerals,
            normalize_corpus_token,
            clean_lemma,
        }
    }))
    .map_err(|panic_payload| {
        if let Some(s) = panic_payload.downcast_ref::<&str>() {
            format!("String processing check panicked: {s}")
        } else if let Some(s) = panic_payload.downcast_ref::<String>() {
            format!("String processing check panicked: {s}")
        } else {
            "String processing check panicked with non-string payload".to_string()
        }
    })?;
    serde_json::to_string(&response).map_err(|e| format!("Failed to serialize response: {e}"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireBuildCorpusStats {
    total_works: u32,
    total_words: u32,
    num_tokens: u32,
    unique_words: u32,
    unique_lemmata: u32,
    breaks_hard_pushes: u32,
}

impl From<BuildCorpusStats> for WireBuildCorpusStats {
    fn from(stats: BuildCorpusStats) -> Self {
        Self {
            total_works: stats.total_works,
            total_words: stats.total_words,
            num_tokens: stats.num_tokens,
            unique_words: stats.unique_words,
            unique_lemmata: stats.unique_lemmata,
            breaks_hard_pushes: stats.breaks_hard_pushes,
        }
    }
}

/// Builds the 7 core corpus artifacts via `corpus::build_corpus_v2::build_corpus_with_config`
/// and returns JSON-serialized `WireBuildCorpusStats`.
#[node_bindgen]
fn build_corpus_core(
    input_dir: String,
    tables_path: String,
    output_dir: String,
    json_path_prefix: Option<String>,
    num_threads: Option<u32>,
) -> Result<String, String> {
    let num_threads = num_threads
        .map(|n| usize::try_from(n).map_err(|_| format!("Invalid num_threads value '{n}'")))
        .transpose()?;
    let config = BuildCorpusConfig {
        input_dir,
        tables_path,
        output_dir,
        json_path_prefix,
        num_threads,
    };
    let stats = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        build_corpus_with_config(&config)
    }))
    .map_err(|panic_payload| {
        if let Some(s) = panic_payload.downcast_ref::<&str>() {
            format!("Corpus build panicked: {s}")
        } else if let Some(s) = panic_payload.downcast_ref::<String>() {
            format!("Corpus build panicked: {s}")
        } else {
            "Corpus build panicked with non-string payload".to_string()
        }
    })?
    .map_err(|e| e.to_string())?;
    let wire = WireBuildCorpusStats::from(stats);
    serde_json::to_string(&wire).map_err(|e| format!("Failed to serialize build stats: {e}"))
}
