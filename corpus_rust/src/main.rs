use std::env;
use std::path::Path;
use std::process::ExitCode;
use std::time::Instant;

use corpus::{
    api::{CorpusQueryResult, PageData, QueryExecError, QueryOptions},
    build_corpus_v2::{BuildCorpusConfig, build_corpus_with_config},
    corpus_index,
    corpus_query_engine::{self, CorpusQueryEngine},
};

const CORPUS_ROOT: &str = "build/corpus/latin_corpus.json";
const CORPUS_MANIFEST_FILE: &str = "latin_corpus.json";
const DEFAULT_CONTEXT_LEN: usize = 15;
const DEFAULT_LIMIT: usize = 25;
const DEFAULT_PAGES: usize = 1;

type CliResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

const KNOWN_FLAGS: &[&str] = &[
    "--build",
    "--quiet",
    "--no-stats",
    "--strict",
    "--mem",
    "--input-dir",
    "--tables",
    "--output-dir",
    "--json-path-prefix",
    "--threads",
    "--corpus-json",
    "--query",
    "--limit",
    "--context",
    "--pages",
];

#[derive(Debug, Default, PartialEq, Eq)]
struct CliArgs {
    build: bool,
    quiet: bool,
    no_stats: bool,
    strict: bool,
    mem: bool,
    input_dir: Option<String>,
    tables: Option<String>,
    output_dir: Option<String>,
    json_path_prefix: Option<String>,
    threads: Option<usize>,
    corpus_json: Option<String>,
    query: Option<String>,
    limit: Option<usize>,
    context: Option<usize>,
    pages: Option<usize>,
}

impl CliArgs {
    fn parse(args: &[String]) -> Result<Self, String> {
        let mut parsed = Self::default();
        let mut i = 0;

        let take_value =
            |flag: &str, idx: &mut usize, allow_flag_like: bool| -> Result<String, String> {
                let Some(val) = args.get(*idx + 1) else {
                    return Err(format!("Missing value for {flag}"));
                };
                if !allow_flag_like && KNOWN_FLAGS.contains(&val.as_str()) {
                    return Err(format!(
                        "Missing value for {flag} (found flag '{val}' instead)"
                    ));
                }
                *idx += 1;
                Ok(val.clone())
            };

        let set_bool = |slot: &mut bool, flag: &str| -> Result<(), String> {
            if *slot {
                return Err(format!("Duplicate flag: {flag}"));
            }
            *slot = true;
            Ok(())
        };

        let set_opt = |slot: &mut Option<String>, flag: &str, val: String| -> Result<(), String> {
            if slot.is_some() {
                return Err(format!("Duplicate flag: {flag}"));
            }
            *slot = Some(val);
            Ok(())
        };

        let set_usize = |slot: &mut Option<usize>, flag: &str, raw: &str| -> Result<(), String> {
            if slot.is_some() {
                return Err(format!("Duplicate flag: {flag}"));
            }
            let val = raw.parse::<usize>().map_err(|_| {
                format!("Invalid {flag} value '{raw}': expected non-negative integer")
            })?;
            *slot = Some(val);
            Ok(())
        };

        while i < args.len() {
            let flag = args[i].as_str();
            match flag {
                "--build" => set_bool(&mut parsed.build, flag)?,
                "--quiet" => set_bool(&mut parsed.quiet, flag)?,
                "--no-stats" => set_bool(&mut parsed.no_stats, flag)?,
                "--strict" => set_bool(&mut parsed.strict, flag)?,
                "--mem" => set_bool(&mut parsed.mem, flag)?,
                "--input-dir" => {
                    let val = take_value(flag, &mut i, false)?;
                    set_opt(&mut parsed.input_dir, flag, val)?;
                }
                "--tables" => {
                    let val = take_value(flag, &mut i, false)?;
                    set_opt(&mut parsed.tables, flag, val)?;
                }
                "--output-dir" => {
                    let val = take_value(flag, &mut i, false)?;
                    set_opt(&mut parsed.output_dir, flag, val)?;
                }
                "--json-path-prefix" => {
                    let val = take_value(flag, &mut i, false)?;
                    set_opt(&mut parsed.json_path_prefix, flag, val)?;
                }
                "--threads" => {
                    let raw = take_value(flag, &mut i, false)?;
                    set_usize(&mut parsed.threads, flag, &raw)?;
                    if parsed.threads == Some(0) {
                        return Err("Invalid --threads value '0': must be >= 1".to_string());
                    }
                }
                "--corpus-json" => {
                    let val = take_value(flag, &mut i, false)?;
                    set_opt(&mut parsed.corpus_json, flag, val)?;
                }
                "--query" => {
                    // Allow arbitrary query strings (even ones starting with `--`).
                    let val = take_value(flag, &mut i, true)?;
                    set_opt(&mut parsed.query, flag, val)?;
                }
                "--limit" => {
                    let raw = take_value(flag, &mut i, false)?;
                    set_usize(&mut parsed.limit, flag, &raw)?;
                }
                "--context" => {
                    let raw = take_value(flag, &mut i, false)?;
                    set_usize(&mut parsed.context, flag, &raw)?;
                }
                "--pages" => {
                    let raw = take_value(flag, &mut i, false)?;
                    set_usize(&mut parsed.pages, flag, &raw)?;
                }
                other if other.starts_with('-') => {
                    return Err(format!("Unknown flag: '{other}'"));
                }
                other => {
                    return Err(format!("Unexpected positional argument: '{other}'"));
                }
            }
            i += 1;
        }

        if !parsed.build && parsed.query.is_none() {
            return Err(
                "Usage: cli --query <QUERY> [--limit <N>] [--context <N>] [--quiet] [--corpus-json <PATH>]\n       cli --build [--input-dir <DIR>] [--tables <FILE>] [--output-dir <DIR>] [--json-path-prefix <PREFIX>] [--threads <N>]"
                    .to_string(),
            );
        }

        Ok(parsed)
    }

    fn resolve_corpus_json_path(&self) -> String {
        if let Some(ref path) = self.corpus_json {
            return path.clone();
        }
        if self.build
            && let Some(ref out_dir) = self.output_dir
        {
            return Path::new(out_dir)
                .join(CORPUS_MANIFEST_FILE)
                .to_string_lossy()
                .into_owned();
        }
        CORPUS_ROOT.to_string()
    }
}

fn load_corpus_with_timing(path: &str, quiet: bool) -> CliResult<corpus_index::LatinCorpusIndex> {
    let start = Instant::now();
    let corpus = corpus_index::deserialize_corpus(path)
        .map_err(|e| format!("Failed to load corpus '{path}': {e}"))?;
    let duration = start.elapsed();
    println!("Corpus loaded in {duration:.2?}");
    if !quiet {
        println!(
            "- Tokens: {}, Words: {}, Lemmata: {}, Works: {}",
            corpus.stats.total_words,
            corpus.stats.unique_words,
            corpus.stats.unique_lemmata,
            corpus.stats.total_works
        );
    }
    Ok(corpus)
}

fn query_with_timing<'a>(
    engine: &'a CorpusQueryEngine,
    query: &str,
    page_data: &PageData,
    args: &CliArgs,
) -> Result<CorpusQueryResult<'a>, QueryExecError> {
    let options = QueryOptions {
        page_size: args.limit.unwrap_or(DEFAULT_LIMIT),
        context_len: args.context.unwrap_or(DEFAULT_CONTEXT_LEN),
        strict_mode: args.strict,
    };
    let start = Instant::now();
    let results = engine.query_corpus(query, page_data, &options)?;
    let duration = start.elapsed();
    if !args.no_stats {
        println!("Query executed in {duration:.2?}");
        if !results.timing.is_empty() {
            println!("Query timing breakdown:");
            for (k, v) in &results.timing {
                println!("  {}: {:.3} ms", k, *v);
            }
        }
    }
    Ok(results)
}

fn print_query_results(
    engine: &CorpusQueryEngine,
    query_str: &str,
    page_data: &PageData,
    args: &CliArgs,
) -> CliResult<Option<PageData>> {
    let results = query_with_timing(engine, query_str, page_data, args)
        .map_err(|e| format!("Error executing query: {}", e.message))?;
    println!(
        "\n\x1b[4mShowing results {}-{} of about {} matches:\x1b[0m",
        page_data.result_index + 1,
        page_data.result_index as usize + results.matches.len(),
        results.result_stats.estimated_results
    );
    if args.quiet {
        println!("- Omitted matches due to --quiet flag.\n");
        return Ok(results.next_page);
    }
    for match_data in results.matches {
        let m = &match_data.metadata;
        println!(
            "  \x1b[34m{}\x1b[0m - \x1b[32m{} {}\x1b[0m",
            m.author, m.work_name, m.leaders[0].0
        );
        let mut chunks = vec!["    ".to_string()];
        for (text, is_core) in &match_data.text {
            let color = if *is_core { "[31m" } else { "[90m" };
            // indent lines after any newline so subsequent lines align correctly
            let text = text.replace("\n", "\n    ");
            chunks.push(format!("\x1b{color}{text}\x1b[0m"));
        }
        chunks.push("\n".to_string());
        print!("{}", chunks.join(""));
    }
    Ok(results.next_page)
}

fn print_top_snapshot_for(pid: u32, show_header: bool) {
    let pid_arg = pid.to_string();
    let output = std::process::Command::new("top")
        .args(["-e", "m", "-b", "-n", "1", "-p", &pid_arg])
        .output()
        .map(|mut o| {
            let s = String::from_utf8_lossy(&o.stdout);
            let processed = s
                .lines()
                .skip(if show_header { 6 } else { 7 }) // remove first 6 header lines
                .map(|l| format!("    {l}")) // indent remaining lines
                .collect::<Vec<_>>()
                .join("\n");
            o.stdout = processed.into_bytes();
            o
        });
    match output {
        Ok(o) => {
            if !o.stdout.is_empty() {
                eprintln!("{}", String::from_utf8_lossy(&o.stdout));
            }
            if !o.stderr.is_empty() {
                eprintln!("top stderr: {}", String::from_utf8_lossy(&o.stderr));
            }
        }
        Err(e) => {
            eprintln!("Failed to run top: {e}");
        }
    }
}

fn print_mem_summary(tag: String, delay_secs: u64) {
    eprintln!("--- Memory summary ({tag}) ---");
    print_top_snapshot_for(std::process::id(), true);
    std::thread::sleep(std::time::Duration::from_secs(delay_secs / 2));
    print_top_snapshot_for(std::process::id(), false);
    std::thread::sleep(std::time::Duration::from_secs(delay_secs / 2));
    print_top_snapshot_for(std::process::id(), false);
}

fn build_if_needed(args: &CliArgs) -> CliResult<()> {
    if !args.build {
        return Ok(());
    }
    let mut config = BuildCorpusConfig::default();
    if let Some(ref dir) = args.input_dir {
        config.input_dir = dir.clone();
    }
    if let Some(ref tables) = args.tables {
        config.tables_path = tables.clone();
    }
    if let Some(ref out) = args.output_dir {
        config.output_dir = out.clone();
    }
    config.json_path_prefix = args.json_path_prefix.clone();
    config.num_threads = args.threads;
    build_corpus_with_config(&config)?;
    Ok(())
}

fn run() -> CliResult<()> {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    let args = CliArgs::parse(&raw_args)?;
    build_if_needed(&args).map_err(|e| format!("Failed to build corpus: {e}"))?;

    let Some(ref query_str) = args.query else {
        return Ok(());
    };
    let corpus_path = args.resolve_corpus_json_path();
    let corpus = load_corpus_with_timing(&corpus_path, args.quiet)?;
    let engine = corpus_query_engine::CorpusQueryEngine::new(corpus)
        .map_err(|e| format!("Failed to create query engine: {e}"))?;
    if args.mem {
        print_mem_summary("Before query execution".to_string(), 1);
    }
    let mut page_data = PageData::default();
    for _ in 0..args.pages.unwrap_or(DEFAULT_PAGES) {
        page_data = print_query_results(&engine, query_str, &page_data, &args)?.unwrap_or_default();
    }
    if args.mem {
        print_mem_summary("After query execution".to_string(), 1);
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::CliArgs;

    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn test_parse_build_args() {
        let parsed = CliArgs::parse(&args(&[
            "--build",
            "--input-dir",
            "/tmp/in",
            "--tables",
            "/tmp/tables.json",
            "--output-dir",
            "/tmp/out",
            "--json-path-prefix",
            "build/corpus",
            "--threads",
            "4",
        ]))
        .unwrap();
        assert!(parsed.build);
        assert_eq!(parsed.input_dir.as_deref(), Some("/tmp/in"));
        assert_eq!(parsed.tables.as_deref(), Some("/tmp/tables.json"));
        assert_eq!(parsed.output_dir.as_deref(), Some("/tmp/out"));
        assert_eq!(parsed.json_path_prefix.as_deref(), Some("build/corpus"));
        assert_eq!(parsed.threads, Some(4));
    }

    #[test]
    fn test_parse_missing_value_and_followed_by_known_flag() {
        let err_end = CliArgs::parse(&args(&["--build", "--output-dir"])).unwrap_err();
        assert!(
            err_end.contains("Missing value for --output-dir"),
            "{err_end}"
        );

        let err_flag =
            CliArgs::parse(&args(&["--build", "--output-dir", "--threads", "4"])).unwrap_err();
        assert!(err_flag.contains("--threads"), "{err_flag}");
    }

    #[test]
    fn test_parse_unknown_flag_and_positional_rejected() {
        let err_unknown =
            CliArgs::parse(&args(&["--build", "--output_dir", "/tmp/x"])).unwrap_err();
        assert!(err_unknown.contains("Unknown flag"), "{err_unknown}");

        let err_pos = CliArgs::parse(&args(&["--build", "extra"])).unwrap_err();
        assert!(
            err_pos.contains("Unexpected positional argument"),
            "{err_pos}"
        );
    }

    #[test]
    fn test_parse_duplicate_flags_rejected() {
        let err_bool = CliArgs::parse(&args(&["--build", "--build"])).unwrap_err();
        assert!(err_bool.contains("Duplicate flag: --build"), "{err_bool}");

        let err_val =
            CliArgs::parse(&args(&["--build", "--threads", "2", "--threads", "4"])).unwrap_err();
        assert!(err_val.contains("Duplicate flag: --threads"), "{err_val}");
    }

    #[test]
    fn test_parse_threads_zero_rejected() {
        let err = CliArgs::parse(&args(&["--build", "--threads", "0"])).unwrap_err();
        assert!(err.contains("Invalid --threads value '0'"), "{err}");
    }

    #[test]
    fn test_parse_query_allows_flag_like_value() {
        let parsed = CliArgs::parse(&args(&["--query", "--build"])).unwrap();
        assert!(!parsed.build);
        assert_eq!(parsed.query.as_deref(), Some("--build"));
    }

    #[test]
    fn test_parse_build_with_output_dir_and_query_resolves_corpus_json() {
        let parsed = CliArgs::parse(&args(&[
            "--build",
            "--output-dir",
            "/tmp/custom",
            "--query",
            "arma",
        ]))
        .unwrap();
        assert_eq!(
            parsed.resolve_corpus_json_path(),
            "/tmp/custom/latin_corpus.json"
        );

        let explicit = CliArgs::parse(&args(&[
            "--build",
            "--output-dir",
            "/tmp/custom",
            "--corpus-json",
            "/tmp/other/latin_corpus.json",
            "--query",
            "arma",
        ]))
        .unwrap();
        assert_eq!(
            explicit.resolve_corpus_json_path(),
            "/tmp/other/latin_corpus.json"
        );
    }
}

/*
Run with:
cargo run --package corpus --release cli --query "@lemma:do oscula @case:dat" --limit 7
*/
