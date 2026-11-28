#![cfg_attr(
    not(test),
    deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)
)]

use corpus::{
    api::{PageData, QueryOptions},
    corpus_index::deserialize_corpus,
    corpus_query_engine::CorpusQueryEngine,
};
use morceus::{
    crunch::crunch_word,
    indices::{CrunchResult, CruncherOptions, CruncherTables},
    inflection_data::WordInflectionData,
};
use serde::Serialize;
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
