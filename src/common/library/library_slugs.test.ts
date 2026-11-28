import {
  authorCodeFromSlug,
  RETIRED_AUTHOR_SLUGS,
  shortWorkTitle,
  toWorkCorpusCode,
  urlifyAuthor,
  urlifyWork,
} from "@/common/library/library_slugs";

describe("authorCodeFromSlug", () => {
  it.each([
    ["nepos", "Nepos"],
    ["pliny_elder", "PlinyElder"],
    ["historia_augusta", "HistoriaAugusta"],
    ["pseudo-caesar", "PseudoCaesar"],
    ["vulgate", "Vulgate"],
  ])("maps %s to %s", (slug, code) => {
    expect(authorCodeFromSlug(slug)).toBe(code);
  });
});

describe("urlifyAuthor", () => {
  it.each([
    ["Cornelius Nepos", "nepos"],
    ["Seneca the Elder", "seneca_elder"],
    ["Seneca, Lucius Annaeus", "seneca_younger"],
    ["Minucius Felix", "minucius_felix"],
    ["Vulgata Clementina", "vulgate"],
    ["M. Terentius Varro", "varro"],
    ["Publius Rutilius Lupus", "rutilius_lupus"],
    ["Philumenus medicus", "philumenus"],
    ["Pseudo-Cicero", "pseudo_cicero"],
  ])("maps %s to %s", (author, slug) => {
    expect(urlifyAuthor(author)).toBe(slug);
  });
});

describe("Clementine Vulgate slugs and titles", () => {
  const workId = "clementine-vulgate";
  const rawTitle = "Biblia Sacra Vulgata (Clementina, 1592)";

  it("pins urlifyAuthor, urlifyWork, shortWorkTitle, and corpus codes", () => {
    expect(urlifyAuthor("Vulgata Clementina")).toBe("vulgate");
    expect(urlifyWork(workId, rawTitle)).toBe("biblia_sacra");
    expect(shortWorkTitle(workId, rawTitle)).toBe("Biblia Sacra Vulgata");
    expect(
      `${authorCodeFromSlug(
        urlifyAuthor("Vulgata Clementina")
      )}/${toWorkCorpusCode(workId, rawTitle)}`
    ).toBe("Vulgate/BibliaSacra");
  });
});

describe("RETIRED_AUTHOR_SLUGS", () => {
  const current = new Set(RETIRED_AUTHOR_SLUGS.keys());
  const retired = [...RETIRED_AUTHOR_SLUGS.values()].flat();

  it("never retires a slug that is still current", () => {
    expect(retired.filter((slug) => current.has(slug))).toEqual([]);
  });

  it("retires each slug only once", () => {
    expect(new Set(retired).size).toBe(retired.length);
  });
});
