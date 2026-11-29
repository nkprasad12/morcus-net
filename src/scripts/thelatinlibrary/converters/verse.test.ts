import { convertVersePage } from "@/scripts/thelatinlibrary/converters/verse";

function wrapPage(title: string, body: string): string {
  return `<html><head><title>${title}</title></head><body>
<p class="pagehead">${title}</p>
<p class="border"></p>
${body}
<p class="border"></p>
<p><table align="CENTER"><tr><td><a href="/index.html">The Latin Library</a></td></tr></table></p>
</body></html>`;
}

describe("convertVersePage", () => {
  it("converts sequential verse lines and preserves lacuna markers", () => {
    const html = wrapPage(
      "DE ROSIS NASCENTIBVS",
      `<p>
Ver erat et blando mordentia frigora sensu<br>
&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;spirabat croceo mane reuecta dies.<br>
* * *<br>
uidi Paestano gaudere rosaria cultu
</p>`
    );

    const res = convertVersePage(html);
    expect(res.rows).toEqual([
      [["1"], "Ver erat et blando mordentia frigora sensu"],
      [["2"], "spirabat croceo mane reuecta dies."],
      [["3"], "* * *"],
      [["4"], "uidi Paestano gaudere rosaria cultu"],
    ]);
  });

  it("honors inline [n] line markers including transpositions, lacuna suffixes, and lineIdOverrides", () => {
    const html = wrapPage(
      "MANILIUS LIBER I",
      `<p>
Carmine divinas artes<br>
<font size=-1>[2]</FONT> carminis et rerum<br>
<font size=-1>[5]</FONT> transposed line five<br>
unmarked line three<br>
unmarked line four
</p>
<p>&nbsp;&nbsp;&nbsp;&nbsp;* &nbsp;&nbsp;&nbsp;&nbsp;*</p>
<p><font size=-1>[6]</FONT> restat ut aetherios fines</p>`
    );

    const res = convertVersePage(html, {
      book: 1,
      lineNumbering: "inline_brackets",
      lineIdOverrides: { 4: "3" },
    });
    expect(res.rows).toEqual([
      [["1", "1"], "Carmine divinas artes"],
      [["1", "2"], "carminis et rerum"],
      [["1", "5"], "transposed line five"],
      [["1", "3"], "unmarked line three"],
      [["1", "4"], "unmarked line four"],
      [["1", "4a"], "* *"],
      [["1", "6"], "restat ut aetherios fines"],
    ]);
  });

  it("uses marginal <font size=2> line numbers including transpositions and a/b suffixes", () => {
    const html = wrapPage(
      "MANILIUS LIBER V",
      `<p>
iunget amicitia secum&nbsp;&nbsp;<font size=2>709</FONT><br>
&nbsp;&nbsp;*&nbsp;&nbsp;<font size=2>709a</font><br>
has stellis proprias vires&nbsp;&nbsp;<font size=2>30</FONT><br>
constituit magni quondam<br>
&nbsp;&nbsp;*&nbsp;&nbsp;<font size=2>709b</font><br>
tertia Pleiadas dotavit<br>
femineum rubro vultum
</p>`
    );

    const res = convertVersePage(html, {
      book: 5,
      lineNumbering: "marginal_font",
    });
    expect(res.rows).toEqual([
      [["5", "709"], "iunget amicitia secum"],
      [["5", "709a"], "*"],
      [["5", "30"], "has stellis proprias vires"],
      [["5", "31"], "constituit magni quondam"],
      [["5", "709b"], "*"],
      [["5", "710"], "tertia Pleiadas dotavit"],
      [["5", "711"], "femineum rubro vultum"],
    ]);
  });

  it("slices a named section from a composite verse page", () => {
    const html = wrapPage(
      "APPENDIX VERGILIANA",
      `<p><b>CVLEX</b></p>
<p>Lusimus Octaui<br>gracili modulante Thalia</p>
<p class="shortborder"></p>
<p><b>AETNA</b></p>
<p>Aetna mihi ruptique<br>et quae tam fortes</p>
<p class="shortborder"></p>
<p><b>COPA</b></p>
<p>Copa Surisca</p>`
    );

    const res = convertVersePage(html, { sectionHeading: "AETNA" });
    expect(res.rows).toEqual([
      [["1"], "Aetna mihi ruptique"],
      [["2"], "et quae tam fortes"],
    ]);
    expect(res.pageTitle).toBe("AETNA");
    expect(res.bodyText).toContain("Aetna mihi");
    expect(res.bodyText).not.toContain("Copa Surisca");
  });

  it("throws on duplicate line ids in marginal_font mode", () => {
    const html = wrapPage(
      "MANILIUS LIBER V",
      `<p>
line one&nbsp;<font size=2>10</font><br>
line two&nbsp;<font size=2>10</font>
</p>`
    );

    expect(() =>
      convertVersePage(html, { book: 5, lineNumbering: "marginal_font" })
    ).toThrow(/duplicate verse line id '10'/);
  });

  it("throws when a requested section heading is missing", () => {
    const html = wrapPage(
      "APPENDIX VERGILIANA",
      `<p><b>COPA</b></p><p>Copa</p>`
    );
    expect(() => convertVersePage(html, { sectionHeading: "AETNA" })).toThrow(
      /section heading 'AETNA' not found/
    );
  });
});
