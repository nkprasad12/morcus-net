/**
 * SSR for `/corpus`: the full page, and each slot on its own for the
 * partial response. Both come from the same slot renderers, which a parity
 * test pins (`testing/slot_parity.ts`).
 */

import {
  html,
  joinHtml,
  raw,
  type RawHtml,
  type SafeHtml,
} from "@/web/ui/core/dom/html.common";
import {
  renderCopyPillHtml,
  renderIconSvg,
} from "@/web/ui/core/widgets/icons.common";
import {
  liveSlot,
  renderSlotTemplates,
  slotAttr,
} from "@/web/ui/core/nav/slots.common";
import {
  renderCorpusHelp,
  renderInlineHelpDisclosure,
} from "@/web/ui/corpus/corpus_help.server";
import {
  CONTEXT_LEN,
  CORPUS_PATH,
  PAGE_SIZE,
  corpusUrl,
} from "@/web/ui/corpus/corpus_params.common";
import {
  type CorpusResultView,
  type CorpusSearchView,
} from "@/web/ui/corpus/corpus_query.server";
import {
  CORPUS_SLOTS,
  type CorpusSlot,
} from "@/web/ui/corpus/corpus_slots.common";
import { renderDialog } from "@/web/ui/dialog/dialog.server";
import { renderPageShell } from "@/web/ui/shell/page_shell.server";

const SEARCH_PLACEHOLDER = "Enter corpus query";
/** The query input; `<morcus-corpus-suggestions data-input>` points at it. */
const QUERY_INPUT_ID = "corpus-q";
const CORPUS_SETTINGS_DIALOG_ID = "corpus-settings";
const CORPUS_SETTINGS_TRIGGER_ID = "corpus-settings-btn";

// // // // // // //
// Slots          //
// // // // // // //

function renderSettingsSummary(view: CorpusSearchView): SafeHtml {
  const { contextLen, pageSize, strictMode } = view.params;
  return html`<div
    class="search-tray-left"
    ${raw(slotAttr("settings-summary"))}>
    <span class="tray-label">Context</span>
    <span class="inflect-chip is-off">${contextLen}</span>
    <span class="tray-dot" aria-hidden="true">•</span>
    <span class="tray-label">Page size</span>
    <span class="inflect-chip is-off">${pageSize}</span>
    <span class="tray-dot" aria-hidden="true">•</span>
    <span class="tray-label">Inflections</span>
    <span class="inflect-chip ${strictMode ? "is-on" : "is-off"}"
      >${strictMode ? "Strict" : "Relaxed"}</span
    >
  </div>`;
}

function renderSummary(view: CorpusSearchView): SafeHtml {
  const outcome = view.outcome;
  if (outcome.kind !== "results") {
    return html`<div class="corpus-summary" ${raw(slotAttr("summary"))}></div>`;
  }
  const { estimatedTotal, isExact, pageStart, results } = outcome;
  const headline =
    estimatedTotal === 0
      ? html`No results found for`
      : html`Found
        ${isExact ? "" : "about "}${estimatedTotal.toLocaleString("en-US")}
        results matching`;

  const items: SafeHtml[] = [];
  if (estimatedTotal === 0 || results.length === 0) {
    items.push(html`<span>Showing 0 results</span>`);
  } else {
    items.push(
      html`<span
        >Showing results ${pageStart + 1} to ${pageStart + results.length}</span
      >`
    );
  }
  if (results.length > 0) {
    items.push(renderInlineHelpDisclosure());
  }

  const detailHtml = joinHtml(
    items,
    ' <span class="corpus-summary-dot" aria-hidden="true">•</span> '
  );

  return html`<div class="corpus-summary" ${raw(slotAttr("summary"))}>
    <div class="corpus-summary-headline">
      ${raw(headline)}
      <span class="corpus-query-echo">${view.params.q}</span>
      ${raw(
        renderCopyPillHtml({
          href: corpusUrl(view.params),
          title: "Copy link to this search",
          extraClass: "corpus-copy-pill",
        })
      )}
    </div>
    <div class="corpus-summary-detail">${detailHtml}</div>
  </div>`;
}

function renderSnippet(snippet: CorpusResultView["snippet"]): RawHtml {
  return joinHtml(
    snippet.map(([text, isMatch]) =>
      isMatch ? html`<mark class="corpus-match">${text}</mark>` : html`${text}`
    )
  );
}

function renderResult(result: CorpusResultView): SafeHtml {
  const heading =
    result.href === undefined
      ? html`<span class="corpus-result-heading">${result.heading}</span>`
      : html`<a class="corpus-result-heading" href="${result.href}"
          >${result.heading}</a
        >`;
  return html`<li class="corpus-result">
    ${raw(heading)}
    <p class="corpus-snippet">${renderSnippet(result.snippet)}</p>
  </li>`;
}

function renderDisclaimers(view: CorpusSearchView): SafeHtml {
  if (!view.showInflectionDisclaimer) {
    return html``;
  }
  return html`<details class="corpus-inflection-notice">
    <summary class="corpus-inflection-summary">
      ${raw(
        renderIconSvg("strokeChevronRight", {
          className: "corpus-inflection-chevron",
          strokeWidth: 2.5,
        })
      )}
      <span>Inflected match may include false positives</span>
    </summary>
    <div class="corpus-inflection-body">
      <p class="corpus-inflection-lead">
        <i
          >Inflections and lemmas are not hand-tagged and may frequently include
          false positives.</i
        >
      </p>
      <p>
        For example, <code>puellae</code> matches <code>dative</code>,
        <code>genitive</code>, and <code>plural</code> filters simultaneously.
      </p>
    </div>
  </details>`;
}

function renderResultsBody(view: CorpusSearchView): SafeHtml {
  const outcome = view.outcome;
  switch (outcome.kind) {
    case "landing":
      return html`<p class="corpus-welcome">
          Search classical Latin literature by exact word (<code>amoris</code>),
          inflection (<code>@case:genitive</code>), proximity (<code>~3</code>),
          or author (<code>#Caesar</code>). Try an example below or enter a
          query to start.
        </p>
        ${raw(renderCorpusHelp())}`;
    case "error":
      return html`<div class="corpus-error" role="alert">
        <p>
          Couldn't run
          <span class="corpus-query-echo">${view.params.q}</span>:
          ${outcome.message}
        </p>
      </div>`;
    case "results":
      if (outcome.results.length === 0) {
        return html`${raw(renderDisclaimers(view))} ${raw(renderCorpusHelp())}`;
      }
      return html`${raw(renderDisclaimers(view))}
        <ol class="corpus-result-list" start="${outcome.pageStart + 1}">
          ${joinHtml(outcome.results.map(renderResult))}
        </ol>`;
  }
}

function renderResults(view: CorpusSearchView): SafeHtml {
  return html`<section
    class="corpus-results"
    ${raw(slotAttr("results"))}
    tabindex="-1"
    aria-label="Results">
    ${raw(renderResultsBody(view))}
  </section>`;
}

function renderPager(view: CorpusSearchView): SafeHtml {
  const outcome = view.outcome;
  const next =
    outcome.kind === "results" &&
    outcome.next !== undefined &&
    outcome.results.length > 0
      ? html`<a
          class="btn btn-secondary corpus-next"
          href="${corpusUrl({ ...view.params, cursor: outcome.next })}"
          rel="next"
          data-corpus-nav
          data-focus-key="corpus-next"
          aria-label="Next page"
          title="Next page">
          ${raw(renderIconSvg("arrowForward"))}
        </a>`
      : html``;
  return html`<nav
    class="corpus-pager"
    ${raw(slotAttr("pager"))}
    aria-label="Result pages">
    ${raw(next)}
  </nav>`;
}

function renderCorpusSlot(view: CorpusSearchView, slot: CorpusSlot): SafeHtml {
  switch (slot) {
    case "summary":
      return renderSummary(view);
    case "results":
      return renderResults(view);
    case "pager":
      return renderPager(view);
    case "settings-summary":
      return renderSettingsSummary(view);
  }
}

// // // // // // //
// Page           //
// // // // // // //

function renderSettingsTrigger(): SafeHtml {
  return html`<a
    href="#${CORPUS_SETTINGS_DIALOG_ID}"
    id="${CORPUS_SETTINGS_TRIGGER_ID}"
    class="settings-btn"
    role="button"
    aria-haspopup="dialog"
    aria-controls="${CORPUS_SETTINGS_DIALOG_ID}"
    aria-expanded="false"
    aria-label="Corpus query settings"
    title="Corpus query settings">
    ${raw(renderIconSvg("tune"))}
  </a>`;
}

function renderSettingsDialog(view: CorpusSearchView): SafeHtml {
  const { contextLen, pageSize, strictMode } = view.params;
  const bodyHtml = html`<div class="settings-section-title">Results</div>
    <label class="corpus-setting">
      <span class="settings-label">
        Context words
        <span class="settings-hint"
          >${CONTEXT_LEN.min}–${CONTEXT_LEN.max} words around each match</span
        >
      </span>
      <input
        type="number"
        name="contextLen"
        class="corpus-number"
        min="${CONTEXT_LEN.min}"
        max="${CONTEXT_LEN.max}"
        value="${contextLen}"
        autocomplete="off" />
    </label>
    <label class="corpus-setting">
      <span class="settings-label">
        Page size
        <span class="settings-hint"
          >${PAGE_SIZE.min}–${PAGE_SIZE.max} results per page</span
        >
      </span>
      <input
        type="number"
        name="pageSize"
        class="corpus-number"
        min="${PAGE_SIZE.min}"
        max="${PAGE_SIZE.max}"
        value="${pageSize}"
        autocomplete="off" />
    </label>

    <div class="settings-divider" role="separator"></div>

    <div class="settings-section-title">Inflections</div>
    <label class="dict-item">
      <input
        type="checkbox"
        name="strictMode"
        value="1"
        autocomplete="off"
        ${strictMode ? "checked" : ""} />
      <span class="dict-name">Strict mode</span>
    </label>
    <p class="settings-caption">
      For queries filtering lemmas or inflection categories, return only results
      that unambiguously match the query.
    </p>`;

  return renderDialog({
    id: CORPUS_SETTINGS_DIALOG_ID,
    title: "Query settings",
    jsOnlyCloseButton: true,
    bodyHtml,
    actionsHtml: html`<button
      type="submit"
      class="btn btn-primary corpus-settings-done">
      Apply
    </button>`,
    customClass: "settings-modal",
  });
}

/**
 * The autocomplete host. The listbox is server-rendered and
 * empty; `<morcus-corpus-suggestions>` fills in only its options. The host
 * finds the input through `data-input`, so it doesn't depend on where it
 * sits in the form.
 */
function renderSuggestions(): SafeHtml {
  return html`<morcus-corpus-suggestions
    data-js-only
    data-input="${QUERY_INPUT_ID}"
    ><ul
      id="corpus-suggestions"
      class="suggestions corpus-suggestions"
      role="listbox"
      aria-label="Query suggestions"
      hidden></ul
  ></morcus-corpus-suggestions>`;
}

function renderForm(view: CorpusSearchView): SafeHtml {
  return html`<form
    class="search-form corpus-form"
    role="search"
    action="${CORPUS_PATH}"
    method="GET"
    novalidate>
    <div class="input-wrapper">
      <input
        type="text"
        name="q"
        id="${QUERY_INPUT_ID}"
        class="input"
        value="${view.params.q}"
        placeholder="${SEARCH_PLACEHOLDER}"
        aria-label="${SEARCH_PLACEHOLDER}"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        enterkeyhint="search" />
      ${raw(renderSuggestions())}
      <button
        type="submit"
        class="search-btn"
        aria-label="Search"
        title="Search">
        ${raw(renderIconSvg("search"))}
      </button>
    </div>
    <div class="search-tray">
      ${raw(renderCorpusSlot(view, "settings-summary"))}
      <div class="search-tray-right">${raw(renderSettingsTrigger())}</div>
    </div>
    ${raw(renderSettingsDialog(view))}
  </form>`;
}

/** The page content inside the shell (exported for conformance fixtures). */
export function renderCorpusContentHtml(view: CorpusSearchView): SafeHtml {
  return html`<morcus-corpus-view class="corpus-page">
    ${raw(renderForm(view))}
    ${raw(
      liveSlot(renderCorpusSlot(view, "summary"), {
        className: "corpus-summary-live",
      })
    )}
    ${raw(renderCorpusSlot(view, "results"))}
    ${raw(renderCorpusSlot(view, "pager"))}
  </morcus-corpus-view>`;
}

const CORPUS_PAGE_TITLE = "Corpus";

export function renderCorpusPageHtml(view: CorpusSearchView): string {
  const canonicalPath = view.params.q
    ? `${CORPUS_PATH}?${new URLSearchParams({ q: view.params.q }).toString()}`
    : CORPUS_PATH;
  return renderPageShell({
    title: CORPUS_PAGE_TITLE,
    description:
      "Search a Latin corpus by inflected form, word proximity, and flexible query combinations.",
    canonicalPath,
    activePage: "corpus",
    widthSurface: "corpus",
    contentHtml: renderCorpusContentHtml(view),
  });
}

/** The partial response: every slot, as `<template data-slot>`s. */
export function renderCorpusPartialHtml(view: CorpusSearchView): SafeHtml {
  return renderSlotTemplates(
    CORPUS_SLOTS.map((slot) => [slot, renderCorpusSlot(view, slot)])
  );
}

/** A full page for when the corpus engine can't run at all (503). */
export function renderCorpusUnavailableHtml(): string {
  return renderPageShell({
    title: CORPUS_PAGE_TITLE,
    activePage: "corpus",
    contentHtml: html`<div class="not-found-state">
      <h1>Corpus unavailable</h1>
      <p>
        The corpus search engine isn't available right now. Please try again
        later.
      </p>
    </div>`,
  });
}
