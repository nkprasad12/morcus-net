/**
 * SSR for `GET /corpus/reference`: the full reference manual for the corpus
 * query language, inflection categories, settings, limits, and every `#Author`
 * and `#Author/Work` code in the corpus.
 */

import {
  html,
  joinHtml,
  raw,
  type SafeHtml,
} from "@/web/ui/core/dom/html.common";
import {
  CORPUS_PATH,
  CORPUS_REFERENCE_PATH,
} from "@/web/ui/corpus/corpus_params.common";
import {
  INFLECTION_CATEGORIES,
  MAX_AUTHOR_FILTERS,
  MAX_QUERY_SPANS,
  MAX_WILDCARD_TERMS,
  MIN_AFFIX_LETTERS,
  PROXIMITY_DISTANCE,
  type CorpusAuthorList,
} from "@/web/ui/corpus/corpus_syntax.common";
import { getV2LibrarySummaries } from "@/web/ui/reader/reader_loader.server";
import { renderPageShell } from "@/web/ui/shell/page_shell.server";

export const CORPUS_REFERENCE_PAGE_KEY = "page:/corpus/reference";
export const CORPUS_REFERENCE_TITLE = "Corpus search reference";

interface QuickStartExample {
  readonly query: string;
  readonly summary: SafeHtml;
}

const QUICK_START_EXAMPLES: readonly QuickStartExample[] = [
  {
    query: "amoris",
    summary: html`Exact word (case-insensitive)`,
  },
  {
    query: "con*",
    summary: html`Words starting with <i>con-</i> (or <code>*que</code> for
      suffix, <code>in*bilis</code> for both)`,
  },
  {
    query: "gallia est omnis",
    summary: html`Contiguous phrase in exact word order`,
  },
  {
    query: "@lemma:amo",
    summary: html`Every inflected form of the dictionary headword <i>amo</i>`,
  },
  {
    query: "(@lemma:amo and @voice:passive)",
    summary: html`Passive forms of <i>amo</i> (two filters on the same word)`,
  },
  {
    query: "@lemma:do ~3 @case:dat",
    summary: html`Any form of <i>do</i> within 3 words of a dative word`,
  },
  {
    query: "#Caesar/DeBelloGallico omnis",
    summary: html`<i>omnis</i> restricted to Caesar's <i>De Bello Gallico</i>`,
  },
];

const CATEGORY_EXAMPLES: Readonly<Record<string, string>> = {
  case: "@case:genitive",
  tense: "@tense:imperfect",
  voice: "@voice:passive",
  person: "@person:3rd",
  number: "@number:plural",
  gender: "@gender:neuter",
  mood: "@mood:subjunctive",
};

function corpusSearchHref(q: string): string {
  return `${CORPUS_PATH}?${new URLSearchParams({ q }).toString()}`;
}

function renderExampleCode(query: string): SafeHtml {
  return html`<code class="corpus-ref-code" data-example="${query}"
    >${query}</code
  >`;
}

/**
 * Resolves full author display names (e.g. `Caesar` → `Julius Caesar`) by
 * joining each author's work IDs against the V2 library summaries.
 */
export async function resolveAuthorDisplayNames(
  authors: CorpusAuthorList
): Promise<ReadonlyMap<string, string>> {
  const summaries = await getV2LibrarySummaries();
  const authorByWorkId = new Map<string, string>();
  for (const s of summaries) {
    authorByWorkId.set(s.id, s.author);
  }
  const result = new Map<string, string>();
  for (const [authorCode, works] of Object.entries(authors)) {
    for (const work of works) {
      const fullAuthor = authorByWorkId.get(work.id);
      if (fullAuthor !== undefined) {
        result.set(authorCode, fullAuthor);
        break;
      }
    }
  }
  return result;
}

function renderInflectionCategoryRows(): SafeHtml {
  const rows: SafeHtml[] = [];
  for (const [category, values] of INFLECTION_CATEGORIES) {
    const shortKey = category[0];
    const valuePairs = [...values.entries()].map(([longVal, shortVal]) =>
      longVal === shortVal
        ? html`<span class="corpus-ref-val-pair"
            ><code class="corpus-ref-code">${longVal}</code></span
          >`
        : html`<span class="corpus-ref-val-pair"
            ><code class="corpus-ref-code">${longVal}</code> (<code
              class="corpus-ref-code"
              >${shortVal}</code
            >)</span
          >`
    );
    const example =
      CATEGORY_EXAMPLES[category] ??
      `@${category}:${[...values.keys()][0] ?? ""}`;
    rows.push(html`<tr>
      <td>
        <code class="corpus-ref-code">@${category}</code>
      </td>
      <td>
        <code class="corpus-ref-code">@${shortKey}</code>
      </td>
      <td class="corpus-ref-values-cell">${joinHtml(valuePairs, ", ")}</td>
      <td>${raw(renderExampleCode(example))}</td>
    </tr>`);
  }
  return html`${joinHtml(rows)}`;
}

function normalizeAuthorLabel(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function renderAuthorsSubsection(
  authors: CorpusAuthorList | undefined,
  authorDisplayNames?: ReadonlyMap<string, string>
): SafeHtml {
  if (authors === undefined) {
    return html`<div id="authors">
      <h3>Authors and works</h3>
      <p class="corpus-ref-unavailable">
        The corpus author and work list is not available on this server.
      </p>
    </div>`;
  }

  const authorCodes = Object.keys(authors).sort((a, b) => a.localeCompare(b));

  const authorCards = authorCodes.map((code) => {
    const works = [...authors[code]].sort((a, b) =>
      a.code.localeCompare(b.code)
    );
    const fullName = authorDisplayNames?.get(code);
    const fullNameHtml =
      fullName !== undefined &&
      normalizeAuthorLabel(fullName) !== normalizeAuthorLabel(code)
        ? html`<span class="corpus-ref-author-name">${fullName}</span>`
        : html``;
    const workItems = works.map(
      (w) => html`<li class="corpus-ref-work-item">
        <code class="corpus-ref-code">#${code}/${w.code}</code>
        <span class="corpus-ref-work-title">${w.name}</span>
      </li>`
    );
    return html`<div
      id="author-${code.toLowerCase()}"
      class="corpus-ref-author-card">
      <div class="corpus-ref-author-header">
        <code class="corpus-ref-code corpus-ref-author-code">#${code}</code>
        ${raw(fullNameHtml)}
        <span class="corpus-ref-author-count"
          >(${works.length} ${works.length === 1 ? "work" : "works"})</span
        >
      </div>
      <ul class="corpus-ref-work-list">
        ${joinHtml(workItems)}
      </ul>
    </div>`;
  });

  return html`<div id="authors">
    <h3>Authors and works</h3>
    <div class="corpus-ref-author-list">${joinHtml(authorCards)}</div>
  </div>`;
}

/**
 * Renders the `<article>` content of `/corpus/reference` (exported for SSR
 * conformance fixtures and unit tests).
 */
export function renderCorpusReferenceContentHtml(
  authors: CorpusAuthorList | undefined,
  authorDisplayNames?: ReadonlyMap<string, string>
): SafeHtml {
  const quickStartRows = QUICK_START_EXAMPLES.map(
    (ex) => html`<tr>
      <td>
        <a
          href="${corpusSearchHref(ex.query)}"
          class="guide-example-link"
          data-example="${ex.query}"
          >${ex.query}</a
        >
      </td>
      <td>${raw(ex.summary)}</td>
    </tr>`
  );

  return html`<article class="corpus-ref-article">
    <header class="corpus-ref-header">
      <a href="${CORPUS_PATH}" class="corpus-ref-back"
        >&larr; Back to corpus search</a
      >
      <h1>${CORPUS_REFERENCE_TITLE}</h1>
    </header>

    <nav class="corpus-ref-toc" aria-label="On this page">
      <div class="corpus-ref-toc-title">On this page</div>
      <ol class="corpus-ref-toc-list">
        <li><a href="#quick-start">Quick start</a></li>
        <li><a href="#words">Words</a></li>
        <li><a href="#lemmas">Lemmata</a></li>
        <li><a href="#inflections">Inflection categories</a></li>
        <li><a href="#combining">Combining filters</a></li>
        <li><a href="#proximity">Word order and proximity</a></li>
        <li><a href="#scope">Author and work scope</a></li>
        <li><a href="#authors">Authors and works</a></li>
      </ol>
    </nav>

    <section id="quick-start" class="corpus-ref-section">
      <h2>Quick start</h2>
      <p>
        A corpus query is a sequence of word terms separated by spaces (adjacent
        words) or <code>~</code> (proximity), optionally preceded by one or more
        <code>#Author</code> or <code>#Author/Work</code> filters.
      </p>
      <div class="corpus-ref-table-scroll">
        <table class="corpus-ref-table">
          <thead>
            <tr>
              <th>Query</th>
              <th>What it matches</th>
            </tr>
          </thead>
          <tbody>
            ${joinHtml(quickStartRows)}
          </tbody>
        </table>
      </div>
    </section>

    <section id="words" class="corpus-ref-section">
      <h2>Words</h2>
      <p>
        Type a plain word to match that exact form in the text: for example,
        ${raw(renderExampleCode("amoris"))} matches every occurrence of
        <i>amoris</i>.
      </p>
      <ul>
        <li>
          <em>Case-insensitive:</em> ${raw(renderExampleCode("amoris"))},
          ${raw(renderExampleCode("Amoris"))}, and
          ${raw(renderExampleCode("AMORIS"))} all return the same matches.
        </li>
        <li>
          <em>No macra or breves:</em> Write query words with plain Latin
          letters, without vowel length marks.
        </li>
        <li>
          <em>Edition spelling (<code>u</code> / <code>v</code>):</em>
          Exact words match the spelling printed in the edition. To match every
          spelling and inflected form of a word across editions, use a
          <a href="#lemmas"><code>@lemma:</code> filter</a> instead.
        </li>
      </ul>
      <h3>Wildcards (<code>*</code>)</h3>
      <p>
        Include a <code>*</code> in a word to match zero or more characters at
        the start, end, or middle:
      </p>
      <ul>
        <li>
          ${raw(renderExampleCode("con*"))} matches words starting with
          <i>con-</i> (including <i>con</i> itself, <i>contra</i>,
          <i>consilium</i>, and so on).
        </li>
        <li>
          ${raw(renderExampleCode("*que"))} matches words ending with
          <i>-que</i> (such as <i>atque</i>, <i>populusque</i>, and
          <i>ubique</i>).
        </li>
        <li>
          ${raw(renderExampleCode("in*bilis"))} matches words starting with
          <i>in-</i> and ending with <i>-bilis</i> (such as
          <i>incredibilis</i> and <i>innumerabilis</i>).
        </li>
      </ul>
      <p>
        Wildcards can be combined with <code>and</code> or
        <code>or</code> inside parentheses like any other word filter, for
        example ${raw(renderExampleCode("(con* and @voice:passive)"))} or
        ${raw(renderExampleCode("(con* or per*)"))}. Each wildcard must include
        at least ${MIN_AFFIX_LETTERS} plain Latin letters (no macra) and at most
        one <code>*</code> (patterns like
        <code class="corpus-ref-code">*mor*</code> are not supported), with at
        most ${MAX_WILDCARD_TERMS} wildcard terms per query. Wildcards apply
        only to plain words, not to <code>@lemma:</code> or
        <code>@case:</code> values; very broad wildcard queries may be rejected
        unless narrowed with more letters or an <code>#Author</code> filter.
      </p>
    </section>

    <section id="lemmas" class="corpus-ref-section">
      <h2>Lemmata (<code>@lemma</code> / <code>@l</code>)</h2>
      <p>
        Prefix a dictionary headword with <code>@lemma:</code> (or the short
        form <code>@l:</code>) to match every inflected form of that headword:
      </p>
      <ul>
        <li>
          ${raw(renderExampleCode("@lemma:amo"))} or
          ${raw(renderExampleCode("@l:amo"))} matches <i>amo</i>, <i>amas</i>,
          <i>amavit</i>, <i>amatus</i>, <i>amandi</i>, and all other forms of
          <i>amo</i>.
        </li>
        <li>
          ${raw(renderExampleCode("@lemma:fero"))} includes irregular and
          suppletive stems (<i>fero</i>, <i>tulit</i>, <i>latum</i>).
        </li>
        <li>
          <em>Capitalization:</em> Case matters only when two headwords differ
          in capitalization; otherwise lowercase works too (so
          ${raw(renderExampleCode("@lemma:caesar"))} matches
          <code>Caesar</code>).
        </li>
        <li>
          <em>Homographs:</em> Distinct headwords that share a spelling are
          numbered with <code>#N</code> (for example,
          <code>@lemma:edo#1</code> &ldquo;eat&rdquo; vs.
          <code>@lemma:edo#2</code> &ldquo;put forth&rdquo;). If a lemma is
          ambiguous, the search error lists the choices.
        </li>
      </ul>
    </section>

    <section id="inflections" class="corpus-ref-section">
      <h2>Inflection categories</h2>
      <p>
        Filter words by grammatical feature with
        <code>@&lt;category&gt;:&lt;value&gt;</code>. Categories and values both
        have short forms: ${raw(renderExampleCode("@case:genitive"))},
        ${raw(renderExampleCode("@case:gen"))},
        ${raw(renderExampleCode("@c:genitive"))}, and
        ${raw(renderExampleCode("@c:gen"))} are all equivalent.
      </p>
      <div class="corpus-ref-table-scroll">
        <table class="corpus-ref-table">
          <thead>
            <tr>
              <th>Category</th>
              <th>Short</th>
              <th>Values (long &amp; short)</th>
              <th>Example</th>
            </tr>
          </thead>
          <tbody>
            ${raw(renderInflectionCategoryRows())}
          </tbody>
        </table>
      </div>
      <h3>Morphological ambiguity and false positives</h3>
      <p>
        Words in the corpus are tagged automatically rather than by hand in
        context. Because many Latin endings are shared across cases, numbers, or
        parts of speech, a single word can have multiple possible analyses:
      </p>
      <ul>
        <li>
          <code>puellae</code> can be genitive singular, dative singular, or
          nominative/vocative plural of <i>puella</i>. In default
          (<em>Relaxed</em>) mode, <code>puellae</code> matches
          <code>@case:gen</code>, <code>@case:dat</code>, and
          <code>@number:plur</code>.
        </li>
        <li>
          When you combine filters on the same word with <code>and</code>,
          <em>one analysis</em> of the word must satisfy all of them together.
          For instance, <code>amoris</code> can be a noun (genitive singular of
          <i>amor</i>) or a verb (2nd singular present passive indicative of
          <i>amo</i>), so it does <em>not</em> match
          ${raw(renderExampleCode("(@lemma:amo and @case:gen)"))}.
        </li>
        <li>
          <em>Strict mode</em> (in Query settings) requires
          <em>every</em> possible analysis of a matched word to satisfy the
          query&rsquo;s <code>@lemma</code> and
          <code>@inflection</code> constraints.
        </li>
      </ul>
    </section>

    <section id="combining" class="corpus-ref-section">
      <h2>Combining filters on one word (<code>and</code>, <code>or</code>)</h2>
      <p>
        Join two or more word, <code>@lemma</code>, or
        <code>@inflection</code> filters with <code>and</code> or
        <code>or</code> inside parentheses to match a <em>single word</em>:
      </p>
      <ul>
        <li>
          <code>and</code>: every filter must hold on the same morphological
          analysis of the word, for example
          ${raw(renderExampleCode("(@lemma:amo and @voice:passive)"))},
          ${raw(renderExampleCode("(@c:abl and @n:plur and @g:fem)"))}, or
          ${raw(renderExampleCode("(amoris and @lemma:amor)"))}.
        </li>
        <li>
          <code>or</code>: any of the filters may match the word, for example
          ${raw(renderExampleCode("(@case:dat or @case:abl)"))} or
          ${raw(renderExampleCode("(@lemma:do or @lemma:habeo)"))}.
        </li>
      </ul>
      <p>
        <code>and</code> and <code>or</code> apply only to a single word (not
        across multi-word phrases), cannot be mixed on the same word, and
        parentheses cannot be nested.
      </p>
    </section>

    <section id="proximity" class="corpus-ref-section">
      <h2>Word order and proximity (<code>~</code>)</h2>
      <p>
        By default, spaces between terms require adjacent words in exact order.
        Use <code>~</code> to search for words or phrases near each other:
      </p>
      <div class="corpus-ref-table-scroll">
        <table class="corpus-ref-table">
          <thead>
            <tr>
              <th>Operator</th>
              <th>Meaning</th>
              <th>Example</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><code>A B</code> (space)</td>
              <td>
                <code>A</code> immediately followed by <code>B</code>, with no
                sentence break (<code>.</code>) or section boundary in between.
              </td>
              <td>${raw(renderExampleCode("@l:do @c:dat"))}</td>
            </tr>
            <tr>
              <td><code>A ~ B</code></td>
              <td>
                <code>A</code> and <code>B</code> within
                ${PROXIMITY_DISTANCE.default} words of each other, in
                <em>either order</em>.
              </td>
              <td>${raw(renderExampleCode("@lemma:do ~ @case:dat"))}</td>
            </tr>
            <tr>
              <td>
                <code>A ~N B</code>
              </td>
              <td>
                <code>A</code> and <code>B</code> within <code>N</code> words
                (${PROXIMITY_DISTANCE.min}&ndash;${PROXIMITY_DISTANCE.max}) of
                each other, in <em>either order</em>.
              </td>
              <td>${raw(renderExampleCode("bellum ~3 causa"))}</td>
            </tr>
            <tr>
              <td><code>A ~&gt; B</code></td>
              <td>
                <code>A</code> within ${PROXIMITY_DISTANCE.default} words
                <em>strictly before</em> <code>B</code>.
              </td>
              <td>${raw(renderExampleCode("@lemma:do ~> @case:dat"))}</td>
            </tr>
            <tr>
              <td><code>A ~N&gt; B</code></td>
              <td>
                <code>A</code> within <code>N</code> words
                (${PROXIMITY_DISTANCE.min}&ndash;${PROXIMITY_DISTANCE.max})
                <em>strictly before</em> <code>B</code>.
              </td>
              <td>${raw(renderExampleCode("arma ~5> virumque"))}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p>
        <em>Multi-word phrases:</em> Each side of <code>~</code> can be a
        multi-word phrase (for example,
        ${raw(renderExampleCode("gallia est ~5 partes tres"))}), and a query can
        chain up to ${MAX_QUERY_SPANS} phrases with <code>~</code>.
      </p>
    </section>

    <section id="scope" class="corpus-ref-section">
      <h2>
        Author and work scope (<code>#Author</code>,
        <code>#Author/Work</code>)
      </h2>
      <p>
        Place one or more <code>#Author</code> or
        <code>#Author/Work</code> filters (case-insensitive) at the start of the
        query to restrict which texts are searched:
      </p>
      <ul>
        <li>
          <em>Single author:</em>
          ${raw(renderExampleCode("#Caesar @lemma:bellum"))} searches all works
          by Caesar.
        </li>
        <li>
          <em>Single work:</em>
          ${raw(renderExampleCode("#Caesar/DeBelloGallico omnis"))} searches
          only Caesar&rsquo;s <i>De Bello Gallico</i>.
        </li>
        <li>
          <em>Multiple authors or works:</em> List up to ${MAX_AUTHOR_FILTERS}
          filters, for example
          ${raw(renderExampleCode("#Caesar #Cicero @lemma:res"))} or
          ${raw(renderExampleCode("#Caesar #Cicero/DeOratore eloquentia"))}.
          Results from any of the listed authors or works are included.
        </li>
      </ul>
      ${raw(renderAuthorsSubsection(authors, authorDisplayNames))}
    </section>
  </article>`;
}

/**
 * Renders the full standalone `/corpus/reference` document with App Bar.
 * Highlights the Corpus tab (`activePage: "corpus"`) and loads only `common.js`
 * (`route: "static"`), since the reference page has no `<morcus-corpus-*>`
 * custom elements.
 */
export function renderCorpusReferencePageHtml(
  authors: CorpusAuthorList | undefined,
  authorDisplayNames?: ReadonlyMap<string, string>
): string {
  return renderPageShell({
    title: CORPUS_REFERENCE_TITLE,
    description:
      "Complete reference for the Morcus Latin corpus search syntax, grammatical inflection filters, proximity operators, and author and work codes.",
    canonicalPath: authors !== undefined ? CORPUS_REFERENCE_PATH : undefined,
    activePage: "corpus",
    route: "static",
    widthSurface: "corpus",
    contentHtml: renderCorpusReferenceContentHtml(authors, authorDisplayNames),
  });
}

/**
 * Resolves full author display names from the V2 library summaries and renders
 * the full `/corpus/reference` page HTML.
 */
export async function buildCorpusReferencePageHtml(
  authors: CorpusAuthorList | undefined
): Promise<string> {
  const displayNames =
    authors !== undefined
      ? await resolveAuthorDisplayNames(authors)
      : undefined;
  return renderCorpusReferencePageHtml(authors, displayNames);
}
