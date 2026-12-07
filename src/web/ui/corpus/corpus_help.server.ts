/**
 * Starter query examples and reference links for `/corpus`.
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

interface Example {
  readonly query: string;
  readonly description: SafeHtml;
}

const EXAMPLES: readonly Example[] = [
  {
    query: "#Caesar @lemma:bellum",
    description: html`Any inflection of <i>bellum</i> in works by Caesar`,
  },
  {
    query: "@lemma:do @case:dat",
    description: html`Any form of <i>do</i> followed by a dative word`,
  },
  {
    query: "(@lemma:do or @lemma:habeo) ~ @case:acc",
    description: html`<i>do</i> or <i>habeo</i> near an accusative word`,
  },
  {
    query: "amoris",
    description: html`Exact occurrences of <i>amoris</i>`,
  },
  {
    query: "in*bilis",
    description: html`Words starting with <i>in-</i> and ending with
      <i>-bilis</i>`,
  },
];

function exampleHref(q: string): string {
  return `${CORPUS_PATH}?${new URLSearchParams({ q }).toString()}`;
}

/**
 * Clickable starter queries and a link to the full search reference, shown on
 * the `/corpus` landing and zero-results views.
 */
export function renderCorpusExamples(): SafeHtml {
  const rows = EXAMPLES.map(
    (ex) => html`<li>
      <a
        href="${exampleHref(ex.query)}"
        class="corpus-example-row"
        data-corpus-nav>
        <code class="corpus-example-query">${ex.query}</code>
        <span class="corpus-example-desc">${raw(ex.description)}</span>
      </a>
    </li>`
  );
  return html`<div class="corpus-examples">
    <div class="corpus-examples-header">
      <h2 class="corpus-examples-heading">Try a query</h2>
      <a href="${CORPUS_REFERENCE_PATH}" class="guide-ref-link"
        >Search reference</a
      >
    </div>
    <ul class="corpus-example-list">
      ${joinHtml(rows)}
    </ul>
  </div>`;
}

/**
 * Direct link to `/corpus/reference` shown inline in the results summary line.
 */
export function renderInlineReferenceLink(): SafeHtml {
  return html`<a href="${CORPUS_REFERENCE_PATH}" class="corpus-syntax-link"
    >Search reference</a
  >`;
}
