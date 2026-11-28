import { convertIntegerChapters } from "@/scripts/thelatinlibrary/converters/integer_chapters";
import { ConversionError } from "@/scripts/thelatinlibrary/converters/page";

function page(body: string, title = "FRONTINUS"): string {
  return `<html><body>
    <p class=pagehead>${title}</p>
    <p class=border></p>
    ${body}
    <div class="footer"><p><a href="/index.html">The Latin Library</a></p></div>
  </body></html>`;
}

describe("convertIntegerChapters", () => {
  it("converts sequential integer chapters and excludes a configured trailing legend", () => {
    const html = page(`
      <p>1. Cum omnis res ab imperatore delegata.</p>
      <p>2. Neque enim ullum omnis actus.</p>
      <p>Continuation of chapter two.</p>
      <p><b><i>SIGNORUM CONSPECTUS:</i></b></p>
      <p>*** (lacuna) - (uncia) = (sextans)</p>
    `);
    const result = convertIntegerChapters(html, {
      trailingLegendHeading: "SIGNORUM CONSPECTUS:",
    });
    expect(result.rows).toEqual([
      [["1"], "Cum omnis res ab imperatore delegata."],
      [["2"], "Neque enim ullum omnis actus. Continuation of chapter two."],
    ]);
    expect(result.report[0]).toBe("chapters: 1..2 in order");
    expect(result.report[1]).toContain("excluded 2 trailing paragraph(s)");
  });

  it("supports continuation pages with startChapter > 1", () => {
    const html = page(`
      <p>64. Persecutus ea quae de modulis.</p>
      <p>65. Appiae in commentariis adscriptus est.</p>
    `);
    const result = convertIntegerChapters(html, { startChapter: 64 });
    expect(result.rows).toEqual([
      [["64"], "Persecutus ea quae de modulis."],
      [["65"], "Appiae in commentariis adscriptus est."],
    ]);
    expect(result.report[0]).toBe("chapters: 64..65 in order");
  });

  it("rejects out-of-order chapter numbers", () => {
    const html = page(`
      <p>1. First.</p>
      <p>3. Skipped two.</p>
    `);
    expect(() => convertIntegerChapters(html)).toThrow(
      /where '2\.' was expected/
    );
  });

  it("rejects text before startChapter when allowLeadingPr is false", () => {
    const html = page(`
      <p>Stray preamble.</p>
      <p>1. First.</p>
    `);
    expect(() => convertIntegerChapters(html)).toThrow(ConversionError);
  });

  it("fails if trailingLegendHeading is configured but missing", () => {
    const html = page(`<p>1. Only chapter.</p>`);
    expect(() =>
      convertIntegerChapters(html, {
        trailingLegendHeading: "SIGNORUM CONSPECTUS:",
      })
    ).toThrow(/expected trailing legend heading/);
  });

  it("rejects empty chapters", () => {
    const html = page(`
      <p>1.</p>
      <p>2. Second.</p>
    `);
    expect(() => convertIntegerChapters(html)).toThrow(/empty chapter 1/);
  });
});
