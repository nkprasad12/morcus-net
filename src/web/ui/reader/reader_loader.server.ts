import { WORK_ID_ALIASES } from "@/common/library/library_constants";
import { LIB_DEFAULT_DIR } from "@/common/library/library_lookup";
import { RETIRED_AUTHOR_SLUGS } from "@/common/library/library_slugs";
import {
  LIBRARY_DB,
  V2PreprocessedPage,
  V2PreprocessedWork,
  V2WorkSummary,
} from "@/common/library/preprocess/preprocessed_types";
import type { Statement } from "better-sqlite3";
import { ReadOnlyDb } from "@/common/sql_helper";
import { SqliteDb } from "@/common/sqlite/sql_db";
import { preRenderTocItemsHtml } from "@/web/ui/reader/reader_toc.server";
export {
  resolvePageInWork,
  type ResolvedPage,
} from "@/web/ui/reader/reader_resolve.server";
import fs from "fs";
import path from "path";

interface PageHeader {
  id: string | string[];
  title: string;
  sectionCount: number;
  citationRange: [string, string];
}

interface SummaryRow {
  summary_json: string;
}

interface WorkRow {
  work_json: string;
  toc_html: string;
}

interface PassageRow {
  single_html: string;
  notes_html: string | null;
}

interface TranslationRow {
  translation_html: string | null;
}

type WorkShell = Omit<V2PreprocessedWork, "pages" | "tocHtml" | "navTree"> & {
  pages: PageHeader[];
};

interface LibraryStore {
  summaries: V2WorkSummary[];
  slugToWorkId: Map<string, string>;
  worksById: Map<string, V2PreprocessedWork>;
  selectWork: (id: string) => WorkRow | undefined;
  selectPassage: (workId: string, pageIndex: number) => PassageRow | undefined;
  selectTranslation: (
    workId: string,
    pageIndex: number
  ) => TranslationRow | undefined;
  close: () => void;
}

const storesByDir = new Map<string, LibraryStore>();

/**
 * Author slugs that used to be canonical, by the slug that replaced them.
 * `<legacy>/<urlName>` keeps resolving to the work, and the reader route
 * redirects it to the canonical URL. Defined next to the slugs themselves in
 * `library_slugs.ts`. Exported for testing.
 */
export const LEGACY_AUTHOR_SLUGS = RETIRED_AUTHOR_SLUGS;

function isSummaryRow(val: unknown): val is SummaryRow {
  return (
    typeof val === "object" &&
    val !== null &&
    "summary_json" in val &&
    typeof val.summary_json === "string"
  );
}

function isV2WorkSummary(val: unknown): val is V2WorkSummary {
  return (
    typeof val === "object" &&
    val !== null &&
    "id" in val &&
    typeof val.id === "string" &&
    "urlAuthor" in val &&
    "urlName" in val
  );
}

function isWorkShell(val: unknown): val is WorkShell {
  return (
    typeof val === "object" &&
    val !== null &&
    "id" in val &&
    typeof val.id === "string" &&
    "pages" in val &&
    Array.isArray(val.pages)
  );
}

function isWorkRow(val: unknown): val is WorkRow {
  return (
    typeof val === "object" &&
    val !== null &&
    "work_json" in val &&
    typeof val.work_json === "string" &&
    "toc_html" in val &&
    typeof val.toc_html === "string"
  );
}

function isPassageRow(val: unknown): val is PassageRow {
  return (
    typeof val === "object" &&
    val !== null &&
    "single_html" in val &&
    typeof val.single_html === "string"
  );
}

function isTranslationRow(val: unknown): val is TranslationRow {
  return typeof val === "object" && val !== null && "translation_html" in val;
}

function createLazyPage(
  store: LibraryStore,
  workId: string,
  pageIndex: number,
  header: PageHeader
): V2PreprocessedPage {
  return {
    id: header.id,
    title: header.title,
    sectionCount: header.sectionCount,
    citationRange: header.citationRange,
    get singleHtml(): string {
      return store.selectPassage(workId, pageIndex)?.single_html ?? "";
    },
    get notesHtml(): string | undefined {
      return store.selectPassage(workId, pageIndex)?.notes_html ?? undefined;
    },
    get translationHtml(): string | undefined {
      return (
        store.selectTranslation(workId, pageIndex)?.translation_html ??
        undefined
      );
    },
  };
}

function openLibraryStore(resultDir: string): LibraryStore | undefined {
  const existing = storesByDir.get(resultDir);
  if (existing !== undefined) {
    return existing;
  }

  const dbPath = path.join(resultDir, LIBRARY_DB);
  if (!fs.existsSync(dbPath)) {
    return undefined;
  }

  try {
    const db = ReadOnlyDb.getDatabase(dbPath);
    const selectSummariesStmt = db.prepare(
      "SELECT summary_json FROM works ORDER BY sort_order ASC"
    );
    const selectWorkStmt = db.prepare(
      "SELECT work_json, toc_html FROM works WHERE id = ?"
    );
    const selectPassageStmt = db.prepare(
      "SELECT single_html, notes_html FROM pages WHERE work_id = ? AND page_index = ?"
    );
    const selectTranslationStmt = db.prepare(
      "SELECT translation_html FROM pages WHERE work_id = ? AND page_index = ?"
    );

    const summaryRows: unknown[] = selectSummariesStmt.all();
    const summaries: V2WorkSummary[] = [];
    for (const row of summaryRows) {
      if (!isSummaryRow(row)) continue;
      const parsed: unknown = JSON.parse(row.summary_json);
      if (isV2WorkSummary(parsed)) {
        summaries.push(parsed);
      }
    }

    const slugToWorkId = new Map<string, string>();
    for (const item of summaries) {
      slugToWorkId.set(`${item.urlAuthor}/${item.urlName}`, item.id);
      slugToWorkId.set(item.urlName, item.id);
      slugToWorkId.set(item.id, item.id);
    }
    // Retired author slugs resolve too, unless a work now owns that slug.
    for (const item of summaries) {
      for (const legacy of LEGACY_AUTHOR_SLUGS.get(item.urlAuthor) ?? []) {
        const slug = `${legacy}/${item.urlName}`;
        if (!slugToWorkId.has(slug)) {
          slugToWorkId.set(slug, item.id);
        }
      }
    }
    // Retired ids (old URLs, saved spots) resolve to their successors.
    for (const [oldId, newId] of Object.entries(WORK_ID_ALIASES)) {
      if (slugToWorkId.has(newId) && !slugToWorkId.has(oldId)) {
        slugToWorkId.set(oldId, newId);
      }
    }

    let lastPassageWorkId = "";
    let lastPassageIndex = -1;
    let lastPassageRow: PassageRow | undefined = undefined;

    const store: LibraryStore = {
      summaries,
      slugToWorkId,
      worksById: new Map<string, V2PreprocessedWork>(),
      selectWork(id: string): WorkRow | undefined {
        const row: unknown = selectWorkStmt.get(id);
        return isWorkRow(row) ? row : undefined;
      },
      selectPassage(workId: string, pageIndex: number): PassageRow | undefined {
        if (workId === lastPassageWorkId && pageIndex === lastPassageIndex) {
          return lastPassageRow;
        }
        const row: unknown = selectPassageStmt.get(workId, pageIndex);
        lastPassageWorkId = workId;
        lastPassageIndex = pageIndex;
        lastPassageRow = isPassageRow(row) ? row : undefined;
        return lastPassageRow;
      },
      selectTranslation(
        workId: string,
        pageIndex: number
      ): TranslationRow | undefined {
        const row: unknown = selectTranslationStmt.get(workId, pageIndex);
        return isTranslationRow(row) ? row : undefined;
      },
      close(): void {
        db.close();
      },
    };

    storesByDir.set(resultDir, store);
    return store;
  } catch (err) {
    console.error(`Error opening V2 library DB at ${dbPath}:`, err);
    return undefined;
  }
}

function removeDbFiles(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = `${dbPath}${suffix}`;
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  }
}

function buildWorkSummary(v2Work: V2PreprocessedWork): V2WorkSummary {
  const rawFirstPageId = v2Work.pages[0]?.id ?? [];
  const firstPageId = Array.isArray(rawFirstPageId)
    ? rawFirstPageId
    : rawFirstPageId
    ? rawFirstPageId.split(".")
    : [];
  return {
    id: v2Work.id,
    title: v2Work.title,
    shortTitle: v2Work.shortTitle,
    author: v2Work.author,
    urlAuthor: v2Work.urlAuthor,
    urlName: v2Work.urlName,
    attribution: v2Work.attribution,
    hasMacra: v2Work.hasMacra,
    hasTranslation: v2Work.hasTranslation,
    translator: v2Work.translator,
    editor: v2Work.editor,
    textParts: v2Work.textParts,
    paginationDepth: v2Work.paginationDepth,
    citationStyle: v2Work.citationStyle,
    pageCount: v2Work.pages.length,
    firstPageId,
  };
}

/**
 * Streaming writer for `library.db`. Writes each work and its pages directly
 * into a temporary SQLite database inside a single transaction, retaining only
 * lightweight `V2WorkSummary` metadata in memory until `commit()` assigns final
 * `sort_order` values, compacts via `VACUUM INTO` for byte-reproducible B-tree
 * layout regardless of insertion order, and atomically renames into place.
 */
export class V2LibraryDbWriter {
  readonly #outputDir: string;
  readonly #dbPath: string;
  readonly #tmpPath: string;
  readonly #vacuumPath: string;
  readonly #db: SqliteDb;
  readonly #insertWork: Statement<unknown[]>;
  readonly #insertPage: Statement<unknown[]>;
  readonly #updateSortOrder: Statement<unknown[]>;
  readonly #summaries: V2WorkSummary[] = [];
  readonly #seenIds = new Set<string>();
  #inTransaction = false;
  #closed = false;
  #finalized = false;

  constructor(outputDir: string) {
    this.#outputDir = outputDir;
    fs.mkdirSync(outputDir, { recursive: true });
    this.#dbPath = path.join(outputDir, LIBRARY_DB);
    this.#tmpPath = `${this.#dbPath}.tmp`;
    this.#vacuumPath = `${this.#dbPath}.vacuum.tmp`;
    removeDbFiles(this.#tmpPath);
    removeDbFiles(this.#vacuumPath);

    this.#db = SqliteDb.create(this.#tmpPath);
    try {
      this.#db.pragma("journal_mode = WAL");
      this.#db.exec(
        "CREATE TABLE works (" +
          "id TEXT PRIMARY KEY, " +
          "sort_order INTEGER NOT NULL, " +
          "url_author TEXT NOT NULL, " +
          "url_name TEXT NOT NULL, " +
          "summary_json TEXT NOT NULL, " +
          "work_json TEXT NOT NULL, " +
          "toc_html TEXT NOT NULL" +
          ") WITHOUT ROWID; " +
          "CREATE TABLE pages (" +
          "work_id TEXT NOT NULL, " +
          "page_index INTEGER NOT NULL, " +
          "single_html TEXT NOT NULL, " +
          "notes_html TEXT, " +
          "translation_html TEXT, " +
          "PRIMARY KEY (work_id, page_index)" +
          ") WITHOUT ROWID;"
      );

      this.#insertWork = this.#db.prepare(
        "INSERT INTO works (id, sort_order, url_author, url_name, summary_json, work_json, toc_html) VALUES (?, ?, ?, ?, ?, ?, ?)"
      );
      this.#insertPage = this.#db.prepare(
        "INSERT INTO pages (work_id, page_index, single_html, notes_html, translation_html) VALUES (?, ?, ?, ?, ?)"
      );
      this.#updateSortOrder = this.#db.prepare(
        "UPDATE works SET sort_order = ? WHERE id = ?"
      );

      this.#db.exec("BEGIN");
      this.#inTransaction = true;
    } catch (err) {
      this.abort();
      throw err;
    }
  }

  get workCount(): number {
    return this.#summaries.length;
  }

  addWork(v2Work: V2PreprocessedWork): V2WorkSummary {
    if (this.#finalized) {
      throw new Error("V2LibraryDbWriter is already finalized");
    }
    if (this.#seenIds.has(v2Work.id)) {
      throw new Error(`Duplicate work ID found in library index: ${v2Work.id}`);
    }
    const summary = buildWorkSummary(v2Work);
    const { pages, tocHtml } = v2Work;
    const pageHeaders: PageHeader[] = pages.map((p) => ({
      id: p.id,
      title: p.title,
      sectionCount: p.sectionCount,
      citationRange: p.citationRange,
    }));
    const workJson = JSON.stringify({
      ...v2Work,
      navTree: undefined,
      tocHtml: undefined,
      pages: pageHeaders,
    });
    const tocHtmlStr =
      tocHtml ??
      preRenderTocItemsHtml({
        pages,
        work: v2Work,
      });

    // Insert with a placeholder sort_order; commit() assigns the final order.
    this.#insertWork.run(
      v2Work.id,
      this.#summaries.length,
      v2Work.urlAuthor,
      v2Work.urlName,
      JSON.stringify(summary),
      workJson,
      tocHtmlStr
    );

    for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
      const p = pages[pageIdx];
      this.#insertPage.run(
        v2Work.id,
        pageIdx,
        p.singleHtml,
        p.notesHtml ?? null,
        p.translationHtml ?? null
      );
    }

    this.#seenIds.add(v2Work.id);
    this.#summaries.push(summary);
    return summary;
  }

  commit(): V2WorkSummary[] {
    if (this.#finalized) {
      throw new Error("V2LibraryDbWriter is already finalized");
    }
    try {
      this.#summaries.sort((a, b) => {
        const authorCmp = a.author.localeCompare(b.author);
        if (authorCmp !== 0) return authorCmp;
        const titleCmp = a.title.localeCompare(b.title);
        if (titleCmp !== 0) return titleCmp;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });

      for (let sortOrder = 0; sortOrder < this.#summaries.length; sortOrder++) {
        this.#updateSortOrder.run(sortOrder, this.#summaries[sortOrder].id);
      }

      if (this.#inTransaction) {
        this.#db.exec("COMMIT");
        this.#inTransaction = false;
      }

      // Rewrite into a fresh compacted file in deterministic PK order so
      // library.db is byte-reproducible regardless of worker completion order.
      this.#db.prepare("VACUUM INTO ?").run(this.#vacuumPath);

      this.#db.close();
      this.#closed = true;
      removeDbFiles(this.#tmpPath);

      // `VACUUM INTO` emits a rollback-journal DB; switch its header back to
      // WAL so `ReadOnlyDb.getDatabase()` (which issues `PRAGMA journal_mode = WAL`
      // on a readonly connection) opens it cleanly without SQLITE_READONLY.
      const vacuumDb = SqliteDb.create(this.#vacuumPath);
      try {
        vacuumDb.pragma("journal_mode = WAL");
      } finally {
        vacuumDb.close();
      }
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${this.#vacuumPath}${suffix}`;
        if (fs.existsSync(sidecar)) {
          fs.unlinkSync(sidecar);
        }
      }

      const existingStore = storesByDir.get(this.#outputDir);
      if (existingStore !== undefined) {
        existingStore.close();
        storesByDir.delete(this.#outputDir);
      }

      // Remove any stale WAL/SHM sidecars of the previous target DB before
      // atomically replacing it.
      for (const suffix of ["-wal", "-shm"]) {
        const oldSidecar = `${this.#dbPath}${suffix}`;
        if (fs.existsSync(oldSidecar)) {
          fs.unlinkSync(oldSidecar);
        }
      }

      fs.renameSync(this.#vacuumPath, this.#dbPath);
      this.#finalized = true;
      return this.#summaries;
    } catch (err) {
      this.abort();
      throw err;
    }
  }

  abort(): void {
    if (this.#finalized) {
      return;
    }
    this.#finalized = true;
    if (this.#inTransaction && !this.#closed) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors during cleanup.
      }
      this.#inTransaction = false;
    }
    if (!this.#closed) {
      try {
        this.#db.close();
      } catch {
        // Ignore close errors during cleanup.
      }
      this.#closed = true;
    }
    removeDbFiles(this.#tmpPath);
    removeDbFiles(this.#vacuumPath);
  }
}

/**
 * Writes the preprocessed V2 Latin library works and pages into a single
 * SQLite database (`library.db`) inside `outputDir`.
 */
export function saveV2LibraryDb(
  outputDir: string,
  works: V2PreprocessedWork[]
): V2WorkSummary[] {
  const writer = new V2LibraryDbWriter(outputDir);
  try {
    for (const work of works) {
      writer.addWork(work);
    }
    return writer.commit();
  } catch (err) {
    writer.abort();
    throw err;
  }
}

export function getV2LibrarySummaries(
  resultDir: string = LIB_DEFAULT_DIR
): Promise<V2WorkSummary[]> {
  const store = openLibraryStore(resultDir);
  return Promise.resolve(store ? store.summaries : []);
}

export function getV2Work(
  queryOrSlug: string,
  resultDir: string = LIB_DEFAULT_DIR
): Promise<V2PreprocessedWork | null> {
  const store = openLibraryStore(resultDir);
  if (!store) {
    return Promise.resolve(null);
  }

  const normalized = queryOrSlug.trim();
  const targetId = store.slugToWorkId.get(normalized) ?? normalized;

  const cached = store.worksById.get(targetId);
  if (cached !== undefined) {
    return Promise.resolve(cached);
  }

  const row = store.selectWork(targetId);
  if (!row) {
    return Promise.resolve(null);
  }

  const rawShell: unknown = JSON.parse(row.work_json);
  if (!isWorkShell(rawShell)) {
    return Promise.resolve(null);
  }

  const work: V2PreprocessedWork = {
    ...rawShell,
    tocHtml: row.toc_html,
    pages: rawShell.pages.map((header, idx) =>
      createLazyPage(store, rawShell.id, idx, header)
    ),
  };

  store.worksById.set(targetId, work);
  store.worksById.set(work.id, work);
  return Promise.resolve(work);
}
