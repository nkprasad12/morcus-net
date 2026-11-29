use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs;
use std::path::{Component, Path, PathBuf};

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

pub const LIB_CORPUS_INPUT_DIR: &str = "build-tmp/library_corpus_input";
pub const MANIFEST_FILENAME: &str = "manifest.json";

/// Ordered manifest of corpus input work JSON filenames inside `input_dir`,
/// already filtered and canonically sorted by TypeScript `processLibrary()`.
#[derive(Debug, Serialize, Deserialize)]
pub struct CorpusInputManifest {
    pub works: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CorpusInputWork {
    pub id: String,
    pub work_name: String,
    pub short_title: Option<String>,
    pub author: String,
    pub author_code: String,
    pub rows: Vec<String>,
    pub row_ids: Vec<Vec<String>>,
    pub section_depth: usize,
}

impl CorpusInputWork {
    pub fn from_file(file_path: &Path) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let raw_content = fs::read_to_string(file_path)
            .map_err(|e| format!("Error reading work file '{}': {e}", file_path.display()))?;
        let work: CorpusInputWork = serde_json::from_str(&raw_content)
            .map_err(|e| format!("Error parsing work JSON '{}': {e}", file_path.display()))?;
        if work.rows.is_empty() {
            return Err(format!(
                "Invalid work file '{}': rows must not be empty",
                file_path.display()
            )
            .into());
        }
        if work.rows.len() != work.row_ids.len() {
            return Err(format!(
                "Invalid work file '{}': rows length ({}) does not match rowIds length ({})",
                file_path.display(),
                work.rows.len(),
                work.row_ids.len()
            )
            .into());
        }
        Ok(work)
    }

    pub fn sort_name(&self) -> &str {
        self.short_title.as_deref().unwrap_or(&self.work_name)
    }
}

/// Validates that a manifest entry is a single relative `.json` filename
/// (no path traversal, subdirectories, path separators, or self-reference).
fn validate_manifest_entry(entry: &str) -> Result<(), String> {
    if entry.is_empty() {
        return Err("Manifest entry must not be empty".to_string());
    }
    if entry == MANIFEST_FILENAME {
        return Err(format!(
            "Manifest entry must not reference '{MANIFEST_FILENAME}'"
        ));
    }
    if !entry.ends_with(".json") {
        return Err(format!("Manifest entry '{entry}' must end with '.json'"));
    }
    if entry.contains('/') || entry.contains('\\') {
        return Err(format!(
            "Manifest entry '{entry}' must not contain path separators"
        ));
    }
    let mut components = Path::new(entry).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(name)), None) if name == OsStr::new(entry) => Ok(()),
        _ => Err(format!(
            "Manifest entry '{entry}' must be a single relative filename"
        )),
    }
}

/// Loads all works listed in `<input_dir>/manifest.json` in parallel while
/// preserving the exact order specified by `manifest.works`.
pub fn load_works_from_corpus_input_dir(
    input_dir: &str,
) -> Result<Vec<CorpusInputWork>, Box<dyn std::error::Error + Send + Sync>> {
    let dir_path = Path::new(input_dir);
    let manifest_path = dir_path.join(MANIFEST_FILENAME);
    let manifest_raw = fs::read_to_string(&manifest_path).map_err(|e| {
        format!(
            "Error reading corpus manifest '{}': {e}",
            manifest_path.display()
        )
    })?;
    let manifest: CorpusInputManifest = serde_json::from_str(&manifest_raw).map_err(|e| {
        format!(
            "Error parsing corpus manifest '{}': {e}",
            manifest_path.display()
        )
    })?;

    let mut seen: HashSet<&str> = HashSet::with_capacity(manifest.works.len());
    let mut paths: Vec<PathBuf> = Vec::with_capacity(manifest.works.len());
    for entry in &manifest.works {
        validate_manifest_entry(entry)?;
        if !seen.insert(entry.as_str()) {
            return Err(format!("Duplicate entry in corpus manifest: '{entry}'").into());
        }
        paths.push(dir_path.join(entry));
    }

    // Rayon's indexed `par_iter().map(...).collect()` preserves input order deterministically.
    paths
        .par_iter()
        .map(|p| CorpusInputWork::from_file(p))
        .collect::<Result<Vec<_>, _>>()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "morcus_lib_utils_{label}_{}_{seq}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn as_str(&self) -> String {
            self.path.to_string_lossy().into_owned()
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn make_work_json(id: &str, name: &str, short_title: Option<&str>) -> String {
        let short_field = match short_title {
            Some(st) => format!(r#","shortTitle":"{st}""#),
            None => String::new(),
        };
        format!(
            r#"{{"id":"{id}","workName":"{name}"{short_field},"author":"Cicero","authorCode":"Cicero","rows":["arma"],"rowIds":[["1"]],"sectionDepth":1}}"#
        )
    }

    fn write_manifest(dir: &Path, works: &[&str]) {
        let manifest = CorpusInputManifest {
            works: works.iter().map(|s| (*s).to_string()).collect(),
        };
        let raw = serde_json::to_string(&manifest).unwrap();
        fs::write(dir.join(MANIFEST_FILENAME), raw).unwrap();
    }

    #[test]
    fn test_load_works_preserves_non_alphabetical_manifest_order() {
        let tmp = TempDir::new("ordered");
        fs::write(
            tmp.path.join("z_work.json"),
            make_work_json("work.z", "Z Work", None),
        )
        .unwrap();
        fs::write(
            tmp.path.join("a_work.json"),
            make_work_json("work.a", "A Work", Some("Short A")),
        )
        .unwrap();
        fs::write(
            tmp.path.join("m_work.json"),
            make_work_json("work.m", "M Work", None),
        )
        .unwrap();
        // Extra unlisted file in directory must be ignored (no read_dir scanning).
        fs::write(
            tmp.path.join("unlisted.json"),
            make_work_json("work.unlisted", "Unlisted", None),
        )
        .unwrap();

        write_manifest(&tmp.path, &["z_work.json", "a_work.json", "m_work.json"]);

        let works = load_works_from_corpus_input_dir(&tmp.as_str()).unwrap();
        let ids: Vec<&str> = works.iter().map(|w| w.id.as_str()).collect();
        assert_eq!(ids, vec!["work.z", "work.a", "work.m"]);
        assert_eq!(works[0].sort_name(), "Z Work");
        assert_eq!(works[1].sort_name(), "Short A");
    }

    #[test]
    fn test_load_works_empty_manifest() {
        let tmp = TempDir::new("empty");
        write_manifest(&tmp.path, &[]);

        let works = load_works_from_corpus_input_dir(&tmp.as_str()).unwrap();
        assert!(works.is_empty());
    }

    #[test]
    fn test_load_works_missing_manifest_error() {
        let tmp = TempDir::new("missing_manifest");
        let err = load_works_from_corpus_input_dir(&tmp.as_str()).unwrap_err();
        assert!(
            err.to_string().contains("manifest.json"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn test_load_works_malformed_manifest_json_error() {
        let tmp = TempDir::new("malformed_manifest");
        fs::write(tmp.path.join(MANIFEST_FILENAME), "{ not valid json").unwrap();

        let err = load_works_from_corpus_input_dir(&tmp.as_str()).unwrap_err();
        assert!(
            err.to_string().contains("Error parsing corpus manifest"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn test_load_works_duplicate_filename_rejected() {
        let tmp = TempDir::new("duplicate");
        fs::write(tmp.path.join("a.json"), make_work_json("work.a", "A", None)).unwrap();
        write_manifest(&tmp.path, &["a.json", "a.json"]);

        let err = load_works_from_corpus_input_dir(&tmp.as_str()).unwrap_err();
        assert!(
            err.to_string().contains("Duplicate"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn test_load_works_rejects_invalid_manifest_entries() {
        // Place real, valid work JSON files at the target paths so that removing
        // manifest-entry validation would actually load them and fail this test.
        let tmp = TempDir::new("invalid_entries");
        let input_dir = tmp.path.join("input");
        fs::create_dir_all(input_dir.join("a")).unwrap();

        let valid_work = make_work_json("work.escape", "Escape", None);
        let parent_work_path = tmp.path.join("foo.json");
        fs::write(&parent_work_path, &valid_work).unwrap();
        fs::write(input_dir.join("a").join("b.json"), &valid_work).unwrap();
        fs::write(input_dir.join("foo.json"), &valid_work).unwrap();
        fs::write(input_dir.join("foo.txt"), &valid_work).unwrap();

        let abs_work_entry = parent_work_path.to_string_lossy().into_owned();
        let invalid_entries: Vec<&str> = vec![
            "",
            "manifest.json",
            "foo.txt",
            "../foo.json",
            "a/b.json",
            "a\\b.json",
            abs_work_entry.as_str(),
            "./foo.json",
            "..",
            ".",
        ];

        let input_dir_str = input_dir.to_string_lossy().into_owned();
        for bad in invalid_entries {
            write_manifest(&input_dir, &[bad]);
            let err = load_works_from_corpus_input_dir(&input_dir_str)
                .expect_err(&format!("expected validation error for {bad:?}"));
            let msg = err.to_string();
            assert!(
                msg.contains("Manifest entry"),
                "expected validation error for {bad:?}, got: {msg}"
            );
        }
    }

    #[test]
    fn test_load_works_rejects_empty_rows_and_mismatched_row_ids() {
        let tmp = TempDir::new("work_invariants");
        fs::write(
            tmp.path.join("empty_rows.json"),
            r#"{"id":"w1","workName":"Empty","author":"Cicero","authorCode":"Cicero","rows":[],"rowIds":[],"sectionDepth":1}"#,
        )
        .unwrap();
        write_manifest(&tmp.path, &["empty_rows.json"]);
        let err = load_works_from_corpus_input_dir(&tmp.as_str()).unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("empty_rows.json") && msg.contains("rows must not be empty"),
            "unexpected error: {msg}"
        );

        fs::write(
            tmp.path.join("mismatched.json"),
            r#"{"id":"w2","workName":"Mismatch","author":"Cicero","authorCode":"Cicero","rows":["arma","virum"],"rowIds":[["1"]],"sectionDepth":1}"#,
        )
        .unwrap();
        write_manifest(&tmp.path, &["mismatched.json"]);
        let err = load_works_from_corpus_input_dir(&tmp.as_str()).unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("mismatched.json") && msg.contains("does not match rowIds length"),
            "unexpected error: {msg}"
        );
    }

    #[test]
    fn test_load_works_missing_referenced_work_file_error() {
        let tmp = TempDir::new("missing_work");
        write_manifest(&tmp.path, &["does_not_exist.json"]);

        let err = load_works_from_corpus_input_dir(&tmp.as_str()).unwrap_err();
        assert!(
            err.to_string().contains("does_not_exist.json"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn test_load_works_malformed_work_json_error() {
        let tmp = TempDir::new("malformed_work");
        fs::write(tmp.path.join("broken.json"), "{ invalid").unwrap();
        write_manifest(&tmp.path, &["broken.json"]);

        let err = load_works_from_corpus_input_dir(&tmp.as_str()).unwrap_err();
        assert!(
            err.to_string().contains("broken.json"),
            "unexpected error: {err}"
        );
    }
}
