//! Wire-format serde structs for `latin_corpus.json` (read by `corpus_index::deserialize_corpus`).
//!
//! Field declaration order matches the exact TS `JSON.stringify` key order so Rust and TS builds
//! produce byte-identical `latin_corpus.json` manifests.

use serde::ser::{SerializeMap, SerializeStruct};
use serde::{Serialize, Serializer};

use super::inflections::{GRAMMAR_DIM_NAMES, NUM_GRAMMAR_DIMS};

/// Serialized descriptor for a single postings entry in `latin_corpus.json`
/// (deserialized as `corpus_index::StoredMapValue`).
#[derive(Clone, Copy, Serialize)]
#[serde(untagged)]
pub(super) enum StoredEntry {
    Packed {
        offset: u32,
        len: u32,
    },
    BitMask {
        offset: u32,
        #[serde(rename = "numSet")]
        num_set: u32,
    },
}

/// Work metadata entry (`{ name, author }`) written inside `workLookup` tuples.
#[derive(Serialize)]
pub(super) struct WorkDataJson<'a> {
    pub(super) name: &'a str,
    pub(super) author: &'a str,
}

pub(super) struct WorkLookupJsonEntry {
    pub(super) id: String,
    pub(super) rows: Vec<(String, u32, u32)>,
    pub(super) name: String,
    pub(super) author: String,
}

impl Serialize for WorkLookupJsonEntry {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeTuple;
        let mut tup = serializer.serialize_tuple(3)?;
        tup.serialize_element(&self.id)?;
        tup.serialize_element(&self.rows)?;
        tup.serialize_element(&WorkDataJson {
            name: &self.name,
            author: &self.author,
        })?;
        tup.end()
    }
}

pub(super) struct OrderedMap<'a, K: Serialize, V: Serialize>(pub(super) &'a [(K, V)]);

impl<K: Serialize, V: Serialize> Serialize for OrderedMap<'_, K, V> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (k, v) in self.0 {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CorpusStatsJson {
    pub(super) total_words: u32,
    pub(super) total_works: u32,
    pub(super) unique_words: u32,
    pub(super) unique_lemmata: u32,
}

#[derive(Serialize)]
pub(super) struct IdTableJson<'a> {
    pub(super) breaks: OrderedMap<'a, &'static str, u32>,
    pub(super) lemma: OrderedMap<'a, String, u32>,
}

pub(super) struct IndicesJson<'a> {
    pub(super) breaks: &'a [StoredEntry],
    pub(super) lemma: &'a [StoredEntry],
    pub(super) grammar: &'a [Vec<StoredEntry>; NUM_GRAMMAR_DIMS],
}

impl Serialize for IndicesJson<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        // Canonical key order: breaks, lemma, then grammatical dimensions (`GRAMMAR_DIM_NAMES`).
        let mut st = serializer.serialize_struct("Indices", 2 + NUM_GRAMMAR_DIMS)?;
        st.serialize_field("breaks", self.breaks)?;
        st.serialize_field("lemma", self.lemma)?;
        for (name, entries) in GRAMMAR_DIM_NAMES.iter().zip(self.grammar.iter()) {
            st.serialize_field(name, entries)?;
        }
        st.end()
    }
}

/// Top-level `latin_corpus.json` manifest (field order matches TS key order verbatim).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CorpusJson<'a> {
    pub(super) work_lookup: &'a [WorkLookupJsonEntry],
    pub(super) author_lookup: OrderedMap<'a, String, (usize, usize)>,
    pub(super) raw_buffer_path: &'a str,
    pub(super) raw_text_path: &'a str,
    pub(super) inflections_raw_buffer_path: &'a str,
    pub(super) inflections_offsets_path: &'a str,
    pub(super) indices: IndicesJson<'a>,
    pub(super) id_table: IdTableJson<'a>,
    pub(super) num_tokens: u32,
    pub(super) stats: CorpusStatsJson,
    pub(super) token_starts_path: &'a str,
    pub(super) vocab_path: &'a str,
    pub(super) word_postings_offset: u32,
}
