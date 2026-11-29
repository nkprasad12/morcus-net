import fs from "fs";
import os from "os";
import path from "path";
import type {
  SnapshotManifest,
  SnapshotPageEntry,
  SnapshotWorkEntry,
} from "@/common/thelatinlibrary/snapshot_types";
import {
  buildWorkIndex,
  comparePagePaths,
  slugify,
} from "@/scripts/thelatinlibrary/crawl/build_work_index";
import {
  buildManifestFromRaw,
  computeSha256,
  crawlLatinLibrary,
} from "@/scripts/thelatinlibrary/crawl/crawler";

function page(
  pagePath: string,
  extra: Partial<SnapshotPageEntry> = {}
): SnapshotPageEntry {
  return {
    url: `https://www.thelatinlibrary.com/${pagePath}`,
    retrieved: "2026-10-30",
    sha256: "0",
    provenance: "noStatement",
    provenanceStatements: [],
    ...extra,
  };
}

function previousWork(
  workId: string,
  pages: string[],
  extra: Partial<SnapshotWorkEntry> = {}
): SnapshotWorkEntry {
  return {
    workId,
    author: "x",
    title: "x",
    period: "classical",
    pages,
    status: "candidate",
    ...extra,
  };
}

describe("build_work_index", () => {
  it("slugifies author and title deterministically", () => {
    expect(slugify("Abbo of Fleury")).toBe("abbo-of-fleury");
    expect(slugify("Apicius (M. Gavius Apicius)")).toBe("apicius");
    expect(slugify("De Re Coquinaria (Books I-V)")).toBe("de-re-coquinaria");
  });

  it("orders pages naturally with praefatio first and numeric book order", () => {
    const pages = [
      "justin/10.html",
      "justin/2.html",
      "justin/praefatio.html",
      "justin/1.html",
    ];
    expect([...pages].sort(comparePagePaths)).toEqual([
      "justin/praefatio.html",
      "justin/1.html",
      "justin/2.html",
      "justin/10.html",
    ]);
  });

  it("classifies in_library, partial, excluded, and candidate works and strips duplicates", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ll-work-index-"));
    try {
      // Create a promoted work JSON in works/
      fs.mkdirSync(path.join(tmpRoot, "works"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "works", "thelatinlibrary-augustus-resgestae.json"),
        JSON.stringify({
          workId: "thelatinlibrary-augustus-resgestae",
          author: "Augustus",
          title: "Res Gestae Divi Augusti",
          source: { url: "https://www.thelatinlibrary.com/resgestae.html" },
        })
      );

      const manifest: SnapshotManifest = {
        "resgestae.html": {
          url: "https://www.thelatinlibrary.com/resgestae.html",
          retrieved: "2026-10-30",
          sha256: "abc",
          workId: "thelatinlibrary-augustus-resgestae",
          provenance: "noStatement",
          provenanceStatements: [],
        },
        "apicius.html": {
          url: "https://www.thelatinlibrary.com/apicius.html",
          retrieved: "2026-10-30",
          sha256: "def",
          provenance: "noStatement",
          provenanceStatements: [],
        },
        "jfkhonor.html": {
          url: "https://www.thelatinlibrary.com/jfkhonor.html",
          retrieved: "2026-10-30",
          sha256: "ghi",
          provenance: "statementFound",
          provenanceClassification: "post1930_or_copyright",
          provenanceStatements: ["1963"],
          excluded: true,
          exclusionReason: "1963 diploma",
        },
        "solinus1a.html": {
          url: "https://www.thelatinlibrary.com/solinus1a.html",
          retrieved: "2026-10-30",
          sha256: "jkl",
          provenance: "noStatement",
          provenanceStatements: [],
        },
        "solinus5.html": {
          url: "https://www.thelatinlibrary.com/solinus5.html",
          retrieved: "2026-10-30",
          sha256: "mno",
          provenance: "noStatement",
          provenanceStatements: [],
        },
      };

      const libraryUrlMap = new Map<string, string>([
        ["phi2003.phi001.perseus-lat1", "/work/apicius/de_re_coquinaria"],
      ]);

      const index = buildWorkIndex({
        rootDir: tmpRoot,
        manifest,
        libraryUrlMap,
        duplicates: [
          {
            smaller: "solinus1a.txt",
            larger: "solinus5.txt",
            same_audit_entry: true,
          },
        ],
        audit: {
          classical_and_late_antique_missing: [
            {
              ll_author: "Augustus",
              ll_title: "Res Gestae Divi Augusti",
              ll_paths: ["resgestae.txt"],
              era: "classical",
            },
            {
              ll_author: "C. Iulius Solinus",
              ll_title: "Collectanea Rerum Memorabilium",
              ll_paths: ["solinus1a.txt", "solinus5.txt"],
              era: "late_antique",
            },
          ],
          partial_coverage_works: [
            {
              ll_author: "Apicius",
              ll_title: "De Re Coquinaria",
              ll_paths: ["apicius.txt"],
              perseus_id: "phi2003.phi001.perseus-lat1",
              perseus_author: "Apicius",
              perseus_title: "De Re Coquinaria",
              era: "classical",
              notes: "Perseus has Books I-X; LL has Books I-V.",
            },
          ],
          neolatin_works: [
            {
              ll_author: "Free University of Berlin",
              ll_title: "JFK Honor",
              ll_paths: ["jfkhonor.txt"],
              era: "neolatin",
            },
          ],
        },
      });

      expect(index.version).toBe(1);
      expect(index.works).toHaveLength(4);

      const augustus = index.works.find(
        (w) => w.workId === "thelatinlibrary-augustus-resgestae"
      )!;
      expect(augustus.status).toBe("in_library");
      expect(augustus.libraryWorkIds).toContain(
        "thelatinlibrary-augustus-resgestae"
      );

      const apicius = index.works.find((w) => w.author === "Apicius")!;
      expect(apicius.status).toBe("partial");
      expect(apicius.partialCoverage).toEqual({
        libraryWorkId: "phi2003.phi001.perseus-lat1",
        libraryAuthor: "Apicius",
        libraryTitle: "De Re Coquinaria",
        libraryUrl: "/work/apicius/de_re_coquinaria",
        note: "Perseus has Books I-X; LL has Books I-V.",
      });

      const jfk = index.works.find((w) => w.pages.includes("jfkhonor.html"))!;
      expect(jfk.status).toBe("excluded");
      expect(jfk.exclusionReason).toContain("1963");

      const solinus = index.works.find(
        (w) => w.author === "C. Iulius Solinus"
      )!;
      expect(solinus.status).toBe("candidate");
      expect(solinus.period).toBe("late_antique");
      expect(solinus.pages).toEqual(["solinus5.html"]);
      expect(solinus.redundantOrAlternatePages).toEqual(["solinus1a.html"]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("keeps previous work ids and never reuses retired ones", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ll-work-ids-"));
    try {
      const manifest: SnapshotManifest = {
        "comp.html": page("comp.html"),
        "aetna.html": page("aetna.html"),
        "new.html": page("new.html"),
      };
      const index = buildWorkIndex({
        rootDir: tmpRoot,
        manifest,
        previousIndex: {
          version: 1,
          generatedAt: "2026-01-01",
          works: [
            previousWork("ll/appendix-aetna", ["aetna.html", "comp.html"]),
            previousWork("ll/appendix-copa", ["comp.html"]),
            previousWork("ll/anon-novum", ["gone.html"]),
          ],
        },
        audit: {
          medieval_works: [
            // Processed first, but must not take Aetna's id via comp.html.
            { ll_author: "Appendix", ll_title: "Copa", ll_paths: ["comp.txt"] },
            {
              ll_author: "Appendix",
              ll_title: "Aetna Carmen",
              ll_paths: ["aetna.txt", "comp.txt"],
            },
            // Would slugify to the retired id of a different work.
            { ll_author: "Anon", ll_title: "Novum", ll_paths: ["new.txt"] },
          ],
        },
      });
      const idOf = (title: string) =>
        index.works.find((w) => w.title === title)!.workId;
      expect(idOf("Copa")).toBe("ll/appendix-copa");
      expect(idOf("Aetna Carmen")).toBe("ll/appendix-aetna");
      expect(idOf("Novum")).toBe("ll/anon-novum-2");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("never gives in_library works an exclusionReason, and dates the index from its inputs", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ll-work-inlib-"));
    try {
      const manifest: SnapshotManifest = {
        "sen/herc.html": page("sen/herc.html", {
          retrieved: "2026-10-31",
          excluded: true,
          provenanceClassification: "post1930_or_copyright",
          exclusionReason: "modern edition",
        }),
      };
      const index = buildWorkIndex({
        rootDir: tmpRoot,
        manifest,
        audit: {
          present_same_works: [
            {
              ll_author: "Seneca",
              ll_title: "Hercules",
              ll_paths: ["sen/herc.txt"],
            },
          ],
        },
      });
      expect(index.works[0].status).toBe("in_library");
      expect(index.works[0].exclusionReason).toBeUndefined();
      expect(index.generatedAt).toBe("2026-10-31");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("applies the overrides file", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ll-work-ovr-"));
    try {
      const manifest: SnapshotManifest = {
        "victor/victor.origio.html": page("victor/victor.origio.html"),
        "gellius/gellius1.shtml": page("gellius/gellius1.shtml"),
        "gellius/gellius12.shtml": page("gellius/gellius12.shtml"),
        "festus.shtml": page("festus.shtml"),
      };
      const index = buildWorkIndex({
        rootDir: tmpRoot,
        manifest,
        overrides: {
          auditPathAliases: {
            "victor.origio.txt": "victor/victor.origio.html",
          },
          extraAuditPages: [
            { llAuthor: "Aulus Gellius", page: "gellius/gellius12.shtml" },
          ],
          unauditedWorks: {
            "festus.shtml": {
              author: "Sextus Pompeius Festus",
              title: "De Verborum Significatu",
              period: "classical",
            },
          },
        },
        audit: {
          present_same_works: [
            {
              ll_author: "Victor",
              ll_title: "Origo",
              ll_paths: ["victor.origio.txt"],
            },
            {
              ll_author: "Aulus Gellius",
              ll_title: "Noctes",
              ll_paths: ["gellius/gellius1.txt"],
            },
          ],
        },
      });
      const byAuthor = (a: string) => index.works.find((w) => w.author === a)!;
      expect(byAuthor("Victor").pages).toEqual(["victor/victor.origio.html"]);
      expect(byAuthor("Aulus Gellius").pages).toEqual([
        "gellius/gellius1.shtml",
        "gellius/gellius12.shtml",
      ]);
      expect(byAuthor("Sextus Pompeius Festus").title).toBe(
        "De Verborum Significatu"
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("splits bundled audit entries into one work per split", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ll-work-split-"));
    try {
      const manifest: SnapshotManifest = {
        "erasmus/moriae.shtml": page("erasmus/moriae.shtml"),
        "erasmus/querela.shtml": page("erasmus/querela.shtml"),
        "erasmus/coll.shtml": page("erasmus/coll.shtml"),
      };
      const audit = {
        neolatin_works: [
          {
            ll_author: "Erasmus",
            ll_title: "Opera Selecta",
            ll_paths: ["erasmus/moriae.txt", "erasmus/querela.txt"],
            ll_words: 999,
          },
        ],
      };
      const splitOverrides = {
        extraAuditPages: [{ llAuthor: "Erasmus", page: "erasmus/coll.shtml" }],
        splitAuditEntries: {
          Erasmus: [
            { title: "Moriae Encomium", pages: ["erasmus/moriae.shtml"] },
            {
              title: "Querela Pacis & Colloquia",
              pages: ["erasmus/querela.shtml", "erasmus/coll.shtml"],
            },
          ],
        },
      };
      const index = buildWorkIndex({
        rootDir: tmpRoot,
        manifest,
        overrides: splitOverrides,
        // The bundle's id stays retired instead of going to the first split.
        previousIndex: {
          version: 1,
          generatedAt: "2026-01-01",
          works: [
            previousWork("ll/erasmus-opera-selecta", [
              "erasmus/moriae.shtml",
              "erasmus/querela.shtml",
            ]),
          ],
        },
        audit,
      });
      expect(
        index.works.map((w) => [w.workId, w.title, w.period, w.pages])
      ).toEqual([
        [
          "ll/erasmus-moriae-encomium",
          "Moriae Encomium",
          "neolatin",
          ["erasmus/moriae.shtml"],
        ],
        [
          "ll/erasmus-querela-pacis-colloquia",
          "Querela Pacis & Colloquia",
          "neolatin",
          ["erasmus/coll.shtml", "erasmus/querela.shtml"],
        ],
      ]);

      // Rebuilding from that index keeps the split ids.
      const rebuilt = buildWorkIndex({
        rootDir: tmpRoot,
        manifest,
        overrides: splitOverrides,
        previousIndex: index,
        audit,
      });
      expect(rebuilt.works.map((w) => w.workId)).toEqual(
        index.works.map((w) => w.workId)
      );

      // A stale split that misses a page fails loudly.
      expect(() =>
        buildWorkIndex({
          rootDir: tmpRoot,
          manifest,
          overrides: {
            splitAuditEntries: {
              Erasmus: [{ title: "Moria", pages: ["erasmus/moriae.shtml"] }],
            },
          },
          audit,
        })
      ).toThrow(/splitAuditEntries\["Erasmus"\]/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("infers an unaudited work's period through the hub -> author page -> work chain", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ll-work-hub-"));
    try {
      const write = (p: string, html: string) => {
        const bytes = Buffer.from(`<html><body>${html}</body></html>`);
        const file = path.join(tmpRoot, "raw", p);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes);
        fs.writeFileSync(
          `${file}.meta.json`,
          JSON.stringify({
            url: `https://www.thelatinlibrary.com/${p}`,
            retrieved: "2026-10-31",
            sha256: computeSha256(bytes),
          })
        );
      };
      write("index.html", '<a href="medieval.html">Medieval</a>');
      write("medieval.html", '<a href="abbo.html">Abbo</a>');
      write("abbo.html", '<h1>ABBO</h1><a href="abbo/passio.html">Passio</a>');
      write("abbo/passio.html", "<h1>PASSIO</h1><p>Textus.</p>");

      const { links } = await crawlLatinLibrary({
        rootDir: tmpRoot,
        seedPaths: ["index.html", "medieval.html"],
        offline: true,
      });
      const { manifest } = buildManifestFromRaw(tmpRoot, { links });
      expect(manifest["abbo.html"].hubPage).toBe("medieval.html");
      expect(manifest["abbo/passio.html"].authorPage).toBe("abbo.html");

      const index = buildWorkIndex({ rootDir: tmpRoot, manifest, audit: {} });
      expect(index.works).toHaveLength(1);
      expect(index.works[0]).toMatchObject({
        author: "ABBO",
        title: "PASSIO",
        period: "medieval",
        pages: ["abbo/passio.html"],
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("splits shared composite entries via splitAuditEntriesByTitle without clobbering siblings or candidates", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tll-shared-"));
    try {
      const worksDir = path.join(tmpRoot, "works");
      fs.mkdirSync(worksDir, { recursive: true });
      fs.writeFileSync(
        path.join(worksDir, "thelatinlibrary-av-aetna.json"),
        JSON.stringify({
          workId: "thelatinlibrary-av-aetna",
          author: "Appendix Vergiliana",
          title: "Aetna",
          source: { url: "https://www.thelatinlibrary.com/appvergcomp.html" },
        })
      );
      fs.writeFileSync(
        path.join(worksDir, "thelatinlibrary-av-priapeum.json"),
        JSON.stringify({
          workId: "thelatinlibrary-av-priapeum",
          author: "Appendix Vergiliana",
          title: "Priapeum 'Quid Hoc Novi Est?'",
          source: { url: "https://www.thelatinlibrary.com/appvergcomp.html" },
        })
      );
      fs.writeFileSync(
        path.join(worksDir, "thelatinlibrary-cornelia-epistula.json"),
        JSON.stringify({
          workId: "thelatinlibrary-cornelia-epistula",
          author: "Cornelia",
          title: "Epistula",
          source: {
            url: "https://www.thelatinlibrary.com/nepos/nepos.fragmenta.shtml",
          },
        })
      );

      const manifest: SnapshotManifest = {
        "appvergcomp.html": {
          url: "https://www.thelatinlibrary.com/appvergcomp.html",
          retrieved: "2026-10-31",
          sha256: "abc",
          provenance: "noStatement",
          provenanceStatements: [],
        },
        "appverg.aetna.html": {
          url: "https://www.thelatinlibrary.com/appverg.aetna.html",
          retrieved: "2026-10-31",
          sha256: "def",
          provenance: "noStatement",
          provenanceStatements: [],
        },
        "appverg.catalepton.html": {
          url: "https://www.thelatinlibrary.com/appverg.catalepton.html",
          retrieved: "2026-10-31",
          sha256: "ghi",
          provenance: "noStatement",
          provenanceStatements: [],
        },
        "nepos/nepos.fragmenta.shtml": {
          url: "https://www.thelatinlibrary.com/nepos/nepos.fragmenta.shtml",
          retrieved: "2026-10-31",
          sha256: "jkl",
          provenance: "noStatement",
          provenanceStatements: [],
        },
      };

      const index = buildWorkIndex({
        rootDir: tmpRoot,
        manifest,
        audit: {
          present_same_works: [
            {
              ll_author: "Appendix Vergiliana",
              ll_title: "Copa",
              ll_paths: ["appvergcomp.txt"],
              perseus_id: "phi0692.phi005.perseus-lat1",
            },
          ],
          classical_and_late_antique_missing: [
            {
              ll_author: "Appendix Vergiliana",
              ll_title: "Aetna",
              ll_paths: ["appverg.aetna.txt", "appvergcomp.txt"],
            },
            {
              ll_author: "Cornelius Nepos",
              ll_title: "Fragmenta (Cornelia & Nepos)",
              ll_paths: ["nepos/nepos.fragmenta.txt"],
            },
          ],
          partial_coverage_works: [
            {
              ll_author: "Appendix Vergiliana",
              ll_title: "Catalepton (incl. Priapeum 'Quid hoc novi est?')",
              ll_paths: ["appverg.catalepton.txt", "appvergcomp.txt"],
              perseus_id: "phi0692.phi009.perseus-lat1",
            },
          ],
        },
        overrides: {
          promotedWorkPages: {
            "thelatinlibrary-av-aetna": {
              pages: ["appvergcomp.html"],
              redundantOrAlternatePages: ["appverg.aetna.html"],
            },
          },
          splitAuditEntriesByTitle: {
            "Catalepton (incl. Priapeum 'Quid hoc novi est?')": [
              {
                title: "Catalepton",
                pages: ["appverg.catalepton.html", "appvergcomp.html"],
                status: "in_library",
              },
              {
                title: "Priapeum 'Quid Hoc Novi Est?'",
                pages: ["appvergcomp.html"],
                perseusId: null,
                wordCount: 233,
              },
            ],
            "Fragmenta (Cornelia & Nepos)": [
              {
                author: "Cornelia",
                title: "Epistula",
                pages: ["nepos/nepos.fragmenta.shtml"],
                wordCount: 263,
              },
              {
                title: "De Historicis Latinis (Fragmenta)",
                pages: ["nepos/nepos.fragmenta.shtml"],
                wordCount: 115,
              },
            ],
          },
        },
      });

      const byTitle = new Map(index.works.map((w) => [w.title, w]));
      expect(byTitle.get("Copa")?.workId).toBe("ll/appendix-vergiliana-copa");
      expect(byTitle.get("Copa")?.status).toBe("in_library");

      expect(byTitle.get("Aetna")?.workId).toBe("thelatinlibrary-av-aetna");
      expect(byTitle.get("Aetna")?.status).toBe("in_library");
      expect(byTitle.get("Aetna")?.redundantOrAlternatePages).toEqual([
        "appverg.aetna.html",
      ]);

      expect(byTitle.get("Catalepton")?.workId).toBe(
        "ll/appendix-vergiliana-catalepton"
      );
      expect(byTitle.get("Catalepton")?.status).toBe("in_library");
      expect(byTitle.get("Catalepton")?.libraryWorkIds).toEqual([
        "phi0692.phi009.perseus-lat1",
      ]);

      expect(byTitle.get("Priapeum 'Quid Hoc Novi Est?'")?.workId).toBe(
        "thelatinlibrary-av-priapeum"
      );
      expect(byTitle.get("Priapeum 'Quid Hoc Novi Est?'")?.status).toBe(
        "in_library"
      );
      expect(byTitle.get("Priapeum 'Quid Hoc Novi Est?'")?.pages).toEqual([
        "appvergcomp.html",
      ]);
      expect(
        byTitle.get("Priapeum 'Quid Hoc Novi Est?'")?.libraryWorkIds
      ).toEqual(["thelatinlibrary-av-priapeum"]);
      expect(byTitle.get("Priapeum 'Quid Hoc Novi Est?'")?.wordCount).toBe(233);

      expect(byTitle.get("Epistula")?.workId).toBe(
        "thelatinlibrary-cornelia-epistula"
      );
      expect(byTitle.get("Epistula")?.status).toBe("in_library");
      expect(byTitle.get("Epistula")?.wordCount).toBe(263);

      expect(byTitle.get("De Historicis Latinis (Fragmenta)")?.status).toBe(
        "candidate"
      );
      expect(byTitle.get("De Historicis Latinis (Fragmenta)")?.wordCount).toBe(
        115
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
