import { convertBoldRomanChapters } from "@/scripts/thelatinlibrary/converters/bold_roman_chapters";
import { ConversionError } from "@/scripts/thelatinlibrary/converters/page";

function page(body: string, title = "TEST WORK"): string {
  return `<html><body>
    <p class=pagehead>${title}</p>
    <p class=border></p>
    ${body}
    <div class="footer"><p><a href="/index.html">The Latin Library</a></p></div>
  </body></html>`;
}

describe("convertBoldRomanChapters", () => {
  it("converts standalone bold Roman headings (Pliny Panegyricus layout)", () => {
    const html = page(`
      <p><b>I.</b></p>
      <p>Bene ac sapienter, Patres Conscripti.</p>
      <p><br><b>II.</b></p>
      <p>Equidem non Consuli modo.</p>
      <p>Second paragraph of chapter two.</p>
    `);
    const result = convertBoldRomanChapters(html);
    expect(result.rows).toEqual([
      [["1"], "Bene ac sapienter, Patres Conscripti."],
      [["2"], "Equidem non Consuli modo. Second paragraph of chapter two."],
    ]);
    expect(result.report[0]).toBe("chapters: I..II in order");
  });

  it("handles inline bold Roman markers with titles, sentence-initial words, subheadings, and preface (Hyginus layout)", () => {
    const html = page(`
      <p>Preface paragraph one.</p>
      <p>Preface paragraph two.</p>
      <p><b>I. DE MUNDO.</b> Mundus appellatur is qui constat.</p>
      <p><b>DE SPHAERA.</b> Sphaera est species quaedam.</p>
      <p><b>II. CORONAM</b> humero sinistro contingere videtur.</p>
      <p><b>III.</b> Tertium caput.</p>
    `);
    const result = convertBoldRomanChapters(html, {
      book: 1,
      allowLeadingPr: true,
    });
    expect(result.rows).toEqual([
      [["1", "pr"], "Preface paragraph one. Preface paragraph two."],
      [
        ["1", "1"],
        "DE MUNDO. Mundus appellatur is qui constat. DE SPHAERA. Sphaera est species quaedam.",
      ],
      [["1", "2"], "CORONAM humero sinistro contingere videtur."],
      [["1", "3"], "Tertium caput."],
    ]);
    expect(result.report[0]).toBe("chapters: pr + I..III in order");
  });

  it("supports footer tables containing The Latin Library", () => {
    const html = `<html><body>
      <p class=pagehead>TEST</p>
      <p><b>I.</b> Primus locus.</p>
      <p><table border=0><tr><td><a href="index.html">The Latin Library</a></td></tr></table></p>
    </body></html>`;
    const result = convertBoldRomanChapters(html);
    expect(result.rows).toEqual([[["1"], "Primus locus."]]);
  });

  it("rejects text before chapter I when allowLeadingPr is false", () => {
    const html = page(`
      <p>Unexpected preamble.</p>
      <p><b>I.</b> Primus locus.</p>
    `);
    expect(() => convertBoldRomanChapters(html)).toThrow(ConversionError);
  });

  it("rejects out-of-order or duplicate Roman chapter numerals", () => {
    const html = page(`
      <p><b>I.</b> First.</p>
      <p><b>I.</b> Duplicate.</p>
    `);
    expect(() => convertBoldRomanChapters(html)).toThrow(
      /where 'II\.' was expected/
    );
  });

  it("rejects empty chapters", () => {
    const html = page(`
      <p><b>I.</b></p>
      <p><b>II.</b> Second.</p>
    `);
    expect(() => convertBoldRomanChapters(html)).toThrow(/empty chapter 1/);
  });

  it("rejects pages with no chapters", () => {
    const html = page(`<p>Only unnumbered text.</p>`);
    expect(() =>
      convertBoldRomanChapters(html, { allowLeadingPr: true })
    ).toThrow(/no chapters found/);
  });
});
