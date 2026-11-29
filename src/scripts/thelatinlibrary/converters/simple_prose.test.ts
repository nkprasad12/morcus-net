import {
  convertParagraphSections,
  convertSlicedFragments,
} from "@/scripts/thelatinlibrary/converters/simple_prose";

function wrapPage(title: string, body: string): string {
  return `<html><head><title>${title}</title></head><body>
<p class="pagehead">${title}</p>
<p class="border"></p>
${body}
<div class="footer"><p><a href="/index.html">The Latin Library</a></p></div>
</body></html>`;
}

describe("convertParagraphSections", () => {
  it("numbers unnumbered paragraphs under an optional prefix id", () => {
    const html = wrapPage(
      "VITA AULI PERSI FLACCI",
      `<p>AULUS PERSIUS FLACCUS natus est.</p>
<p>Fuit frugi, pudicus.</p>`
    );

    const res = convertParagraphSections(html, { prefixId: "1" });
    expect(res.rows).toEqual([
      [["1", "1"], "AULUS PERSIUS FLACCUS natus est."],
      [["1", "2"], "Fuit frugi, pudicus."],
    ]);
  });

  it("numbers paragraphs directly when prefixId is omitted", () => {
    const html = wrapPage("TITLE", `<p>First.</p><p>Second.</p>`);
    const res = convertParagraphSections(html);
    expect(res.rows).toEqual([
      [["1"], "First."],
      [["2"], "Second."],
    ]);
  });
});

describe("convertSlicedFragments", () => {
  it("slices Part I with editorial rubrics and excludes Part II", () => {
    const html = wrapPage(
      "FRAGMENTA CORNELI NEPOTIS",
      `<p><b>I. Verba ex epistula Corneliae.</b></p>
<p>Dices pulchrum esse inimicos ulcisci.</p>
<p><b>Eadem alio loco</b></p>
<p>Verbis conceptis deierare ausim.</p>
<p><b>II. Cornelius Nepos de laude Ciceronis.</b></p>
<p>Non ignorare debes.</p>`
    );

    const res = convertSlicedFragments(html, {
      startHeadingPrefix: "I. Verba ex epistula Corneliae",
      stopHeadingPrefix: "II. ",
    });

    expect(res.rows).toEqual([
      [
        ["1"],
        [
          { editorial: "I. Verba ex epistula Corneliae.", style: "smallcaps" },
          "Dices pulchrum esse inimicos ulcisci.",
        ],
      ],
      [
        ["2"],
        [
          { editorial: "Eadem alio loco", style: "smallcaps" },
          "Verbis conceptis deierare ausim.",
        ],
      ],
    ]);
    expect(res.bodyText).toContain("Dices pulchrum");
    expect(res.bodyText).not.toContain("Non ignorare");
  });

  it("throws when start heading is missing", () => {
    const html = wrapPage("TITLE", `<p><b>II. Other</b></p><p>Text.</p>`);
    expect(() =>
      convertSlicedFragments(html, { startHeadingPrefix: "I. " })
    ).toThrow(/start heading 'I. ' not found/);
  });
});
