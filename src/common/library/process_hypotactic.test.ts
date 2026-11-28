import { setupFakeHypotacticData } from "@/common/library/hypotactic_test_helper";
import { processHypotactic } from "@/common/library/process_hypotactic";
import fs from "fs";
import path from "path";
import zlib from "zlib";

describe("Hypotactic Library Processing", () => {
  setupFakeHypotacticData();

  let works: ReturnType<typeof processHypotactic>;

  beforeAll(() => {
    works = processHypotactic();
  });

  test("processes Book / Line work correctly", async () => {
    const work = works[2];
    expect(work.info.title).toBe("Metamorphoses");
    expect(work.info.author).toBe("P. Ovidius Naso");

    // The fake data has 2 books of 2 lines each.
    expect(work.pages).toHaveLength(2);
    expect(work.rows).toHaveLength(4);
    expect(work.rows[0][0]).toEqual(["1", "1"]);
    expect(work.rows[1][0]).toEqual(["1", "2"]);
    expect(work.rows[2][0]).toEqual(["2", "1"]);
    expect(work.rows[3][0]).toEqual(["2", "2"]);
  });

  test("processes Book / Poem / Line work correctly", async () => {
    const work = works[1];
    expect(work.info.title).toBe("Odes");
    expect(work.info.author).toBe("Horace");

    // The fake data has 1 book with 2 poems, each with 1 line.
    expect(work.pages).toHaveLength(2);
    expect(work.rows).toHaveLength(2);
    expect(work.rows[0][0]).toEqual(["1", "1", "1"]);
    expect(work.rows[1][0]).toEqual(["1", "2", "1"]);
    expect(work.textParts).toEqual(["book", "poem", "line"]);
  });

  test("processes Book / Poem / Line work with `poems` subsections correctly", async () => {
    const work = works[0];
    expect(work.info.author).toBe("Calpurnius Siculus");
    expect(work.info.title).toBe("Eclogues");

    // The fake data has 2 poems each with 2 lines
    expect(work.pages).toHaveLength(2);
    expect(work.rows).toHaveLength(4);
    expect(work.rows[0][0]).toEqual(["1", "1"]);
    expect(work.rows[1][0]).toEqual(["1", "2"]);
    expect(work.rows[2][0]).toEqual(["2", "1"]);
    expect(work.rows[3][0]).toEqual(["2", "2"]);
    expect(work.textParts).toEqual(["poem", "line"]);
  });
});

describe("Hypotactic Library Processing with duplicate poem numbers", () => {
  const originalRoot = process.env.HYPOTACTIC_ROOT;
  let testDataRoot: string;

  beforeAll(() => {
    testDataRoot = fs.mkdtempSync("hypotactic-dup-testdata-");
    process.env.HYPOTACTIC_ROOT = testDataRoot;
    // The Odes fixture has one book with poems "1" and "2"; relabel the
    // second as "1", as the upstream data once did for Tristia 1.8.
    const horace = JSON.parse(
      fs.readFileSync("testdata/hypotactic/horace.json", "utf8")
    );
    horace["Horace"]["Odes"]["Odes 1"][1]["poem number"] = "1";
    fs.writeFileSync(
      path.join(testDataRoot, "horace.json.gz"),
      zlib.gzipSync(JSON.stringify(horace))
    );
  });

  afterAll(() => {
    process.env.HYPOTACTIC_ROOT = originalRoot;
    fs.rmSync(testDataRoot, { recursive: true, force: true });
  });

  test("rejects a work whose poems share an id", () => {
    expect(() => processHypotactic()).toThrow(/Duplicate page id 1\.1/);
  });
});

describe("Hypotactic manifest-based file filtering", () => {
  let originalRoot: string | undefined;
  let tmpDir: string;

  beforeEach(() => {
    originalRoot = process.env.HYPOTACTIC_ROOT;
    tmpDir = fs.mkdtempSync("hypotactic-manifest-testdata-");
    process.env.HYPOTACTIC_ROOT = tmpDir;
    const horace = fs.readFileSync("testdata/hypotactic/horace.json");
    fs.writeFileSync(
      path.join(tmpDir, "horace.json.gz"),
      zlib.gzipSync(horace)
    );
  });

  afterEach(() => {
    if (originalRoot === undefined) {
      delete process.env.HYPOTACTIC_ROOT;
    } else {
      process.env.HYPOTACTIC_ROOT = originalRoot;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("skips unsupported-only files before gunzipping (including recombined multi-book works)", () => {
    // Not valid gzip — would throw if processHypotactic tried to decompress them.
    fs.writeFileSync(path.join(tmpDir, "plautus.json.gz"), "not-gzip-bytes");
    fs.writeFileSync(path.join(tmpDir, "manilius.json.gz"), "not-gzip-bytes");
    fs.writeFileSync(
      path.join(tmpDir, "manifest.json"),
      JSON.stringify({
        "horace.json.gz": [["Horace", "Epodes"]],
        "plautus.json.gz": [["Plautus", "Amphitruo"]],
        "manilius.json.gz": [
          ["Manilius", "Astronomica 1"],
          ["Manilius", "Astronomica 2"],
        ],
      })
    );

    const works = processHypotactic();
    expect(works).toHaveLength(1);
    expect(works[0].info.author).toBe("Horace");
  });

  test("rejects unknown works listed in manifest.json", () => {
    fs.writeFileSync(path.join(tmpDir, "plautus.json.gz"), "not-gzip-bytes");
    fs.writeFileSync(
      path.join(tmpDir, "manifest.json"),
      JSON.stringify({
        "horace.json.gz": [["Horace", "Epodes"]],
        "plautus.json.gz": [["Plautus", "New Unknown Play"]],
      })
    );

    expect(() => processHypotactic()).toThrow(
      /Unknown Hypotactic work Plautus \/ New_Unknown_Play in plautus\.json\.gz/
    );
  });

  test("rejects .json.gz files missing from manifest.json", () => {
    fs.writeFileSync(path.join(tmpDir, "plautus.json.gz"), "not-gzip-bytes");
    fs.writeFileSync(
      path.join(tmpDir, "manifest.json"),
      JSON.stringify({
        "horace.json.gz": [["Horace", "Epodes"]],
      })
    );

    expect(() => processHypotactic()).toThrow(
      /plautus\.json\.gz is missing from manifest\.json/
    );
  });

  test("rejects manifest.json entries for files missing on disk", () => {
    fs.writeFileSync(
      path.join(tmpDir, "manifest.json"),
      JSON.stringify({
        "horace.json.gz": [["Horace", "Epodes"]],
        "missing.json.gz": [["Catullus", "Poems"]],
      })
    );

    expect(() => processHypotactic()).toThrow(
      /manifest\.json lists missing file missing\.json\.gz/
    );
  });
});
