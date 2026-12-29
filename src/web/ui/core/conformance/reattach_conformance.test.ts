/**
 * Conformance test: every V2 custom element must survive being moved in the DOM.
 *
 * `BaseElement.disconnectedCallback` calls `dispose()`, which unregisters every
 * listener added through `listen()` / `delegate()`. Moving an element fires
 * disconnect and then connect, so `onConnect()` is responsible for putting all
 * of them back. Anything registered behind a "do this only once" guard — a
 * cached field, a `data-` marker, or the constructor — is dropped on the first
 * move and never returns.
 *
 * That mistake has been made three times in this codebase, in three different
 * disguises, and it is invisible in review because the guarded code reads as a
 * sensible optimization. So rather than trusting inspection, this test moves
 * every registered element and fails if a listener that was torn down is not
 * put back.
 *
 * @jest-environment jsdom
 */
import "@/web/ui/testing/all_entries.client";
import { getRegisteredElementTags } from "@/web/ui/core/dom/base_element.client";
import { renderDictSearchBar } from "@/web/ui/dict/search/search_bar.server";
import { renderAppBar } from "@/web/ui/shell/page_shell.server";
import { renderPageWidthHandles } from "@/web/ui/shell/page_width.server";
import { renderExperimentalTextReaderHostHtml } from "@/web/ui/experimental_texts/experimental_texts_contract.common";
import {
  FIXTURE_PL_ENTRY,
  FIXTURE_PL_SOURCE,
} from "@/web/ui/experimental_texts/experimental_texts_reader_fixtures";
import { SEED_EXPERIMENTAL_TEXTS_CATALOG_BUNDLE } from "@/common/experimental_texts/catalog_loader";
import { renderExperimentalTextsCatalogContentHtml } from "@/web/ui/experimental_texts/experimental_texts.server";
import * as fs from "node:fs";
import * as path from "node:path";

interface ListenerRecord {
  target: EventTarget;
  type: string;
}

const originalAdd = EventTarget.prototype.addEventListener;
const originalRemove = EventTarget.prototype.removeEventListener;
const originalWinAdd: EventTarget["addEventListener"] = window.addEventListener;
const originalWinRemove: EventTarget["removeEventListener"] =
  window.removeEventListener;

let added: ListenerRecord[] = [];
let removed: ListenerRecord[] = [];
let recording = false;

/** Runs `fn` and reports the listeners registered and unregistered during it. */
function record(fn: () => void): {
  added: ListenerRecord[];
  removed: ListenerRecord[];
} {
  added = [];
  removed = [];
  recording = true;
  try {
    fn();
  } finally {
    recording = false;
  }
  return { added, removed };
}

function describeTarget(target: EventTarget): string {
  if (target === window) return "window";
  if (target === document) return "document";
  if (target instanceof Element) {
    const classes =
      typeof target.className === "string" && target.className.trim()
        ? "." + target.className.trim().split(/\s+/).slice(0, 2).join(".")
        : "";
    return `${target.tagName.toLowerCase()}${classes}`;
  }
  return String(target);
}

/**
 * Fixtures mirror the shape of the SSR markup each element enhances — enough of
 * it that the element finds what it queries for and registers its listeners.
 */
const FIXTURES: Record<string, string> = {
  "morcus-appearance-menu": renderAppBar("dicts"),

  "morcus-page-width": renderPageWidthHandles("reader"),

  "morcus-dict-settings": renderDictSearchBar({
    action: "/dicts",
  }),

  "morcus-dict-toc": `
    <morcus-dict-toc class="drawer drawer-toc">
      <details class="toc-details" open>
        <summary class="drawer-bar toc-bar">Contents</summary>
        <div class="toc-body">Outline</div>
      </details>
    </morcus-dict-toc>`,

  "morcus-dict-search": `
    <morcus-dict-search>
      <form class="search-form" action="/dicts" method="GET">
        <div class="input-wrapper">
          <input type="text" name="q" id="dict-q" class="input" value="habeo" />
          <button type="button" class="search-clear-btn" data-js-only></button>
          <ul id="dict-suggestions-list" class="suggestions" role="listbox" hidden data-js-only></ul>
        </div>
      </form>
      <output id="dict-results" class="results"></output>
    </morcus-dict-search>`,

  "morcus-greek-embed": `
    <morcus-greek-embed>
      <details class="greek-details">
        <summary>
          <span class="greek-toggle-icon" aria-hidden="true">&#x25B8;</span>
          <span class="action-btn-text">Logeion Embed</span>
        </summary>
        <input type="checkbox" class="greek-auto-open-checkbox" />
      </details>
    </morcus-greek-embed>`,

  "morcus-external-loader": `
    <morcus-external-loader data-page="landing">
      <input type="radio" name="external-source" id="external-source-paste" value="paste" checked />
      <input type="radio" name="external-source" id="external-source-url" value="url" />
      <form id="external-form">
        <div class="external-for-paste">
          <input id="external-title" class="external-input" />
          <textarea id="external-text" class="external-input"></textarea>
        </div>
        <input id="external-url" name="url" class="external-input" />
      </form>
      <ul id="external-saved-list"></ul>
      <p id="external-saved-empty"></p>
    </morcus-external-loader>`,

  "morcus-corpus-view": `
    <morcus-corpus-view class="corpus-page">
      <form class="search-form corpus-form" action="/corpus" method="GET">
        <input type="text" name="q" class="input" value="amoris" />
        <a href="#corpus-settings" id="corpus-settings-btn" class="settings-btn">Settings</a>
        <dialog id="corpus-settings" class="dialog settings-modal">
          <input type="number" name="contextLen" value="20" />
        </dialog>
      </form>
      <section class="corpus-results" data-slot="results"></section>
      <nav class="corpus-pager" data-slot="pager">
        <a href="/corpus?q=amoris&amp;cursor=1-2-3" data-corpus-nav>Next</a>
      </nav>
    </morcus-corpus-view>`,

  // The host finds its input by id, so after the move to <body> it must bind
  // the input and form listeners again, not just the listbox's.
  "morcus-corpus-suggestions": `
    <form class="search-form corpus-form" action="/corpus" method="GET">
      <div class="input-wrapper">
        <input type="text" name="q" id="corpus-q" class="input" value="@case:" />
        <morcus-corpus-suggestions data-js-only data-input="corpus-q">
          <ul id="corpus-suggestions" class="suggestions corpus-suggestions" role="listbox" hidden></ul>
        </morcus-corpus-suggestions>
      </div>
    </form>`,

  "morcus-library-view": `
    <morcus-library-view class="library-view">
      <input id="library-search-input" />
      <button class="filter-pill" data-filter="all">All</button>
      <div class="library-author-group">
        <div class="work-card"><h2 class="work-card-title">x</h2></div>
      </div>
    </morcus-library-view>`,

  "morcus-report-dialog": `
    <morcus-report-dialog>
      <button class="report-btn">Report</button>
      <dialog class="report-dialog">
        <form class="report-form">
          <textarea class="report-textarea"></textarea>
          <input class="report-reporter" />
          <div class="report-status"></div>
          <button class="report-submit-btn">Send</button>
        </form>
      </dialog>
    </morcus-report-dialog>`,

  "morcus-reader-view": `
    <morcus-reader-view class="reader-view">
      <dialog id="reader-toc-drawer" class="reader-toc-drawer">
        <button type="button" id="reader-toc-close-btn">&times;</button>
        <div id="reader-toc-list" class="reader-toc-list">
          <a href="#sec-1" class="reader-toc-item">Section 1</a>
        </div>
      </dialog>
      <div class="reader-sticky-bar">
        <button type="button" id="reader-toc-btn" aria-expanded="false">Contents</button>
      </div>
      <div class="reader-split-layout">
        <section class="reader-text-panel">
          <div class="reader-text-card">
            <article class="reader-passage" id="reader-passage">
              <div class="reader-section" id="sec-1">
                <span class="reader-line">arma virumque cano</span>
              </div>
            </article>
          </div>
        </section>
        <div class="reader-splitter" role="separator" tabindex="0"></div>
        <aside class="reader-dict-panel">
          <div class="reader-sheet-bar">
            <div class="reader-sheet-teaser">
              <span class="reader-sheet-label">Tap any word</span>
            </div>
          </div>
          <div class="dict-iframe-container">
            <iframe id="dict-frame" src="/dicts?embedded=1"></iframe>
          </div>
          <button type="button" class="reader-dict-back-to-top" data-js-only></button>
        </aside>
        <dialog id="reader-settings-popover">
          <input type="checkbox" id="toggle-macra" checked />
        </dialog>
      </div>
    </morcus-reader-view>`,

  "morcus-reader-settings": `
    <morcus-reader-settings>
      <button id="reader-settings-btn"></button>
      <dialog class="reader-settings-popover" id="reader-settings-popover">
        <button id="reader-size-dec">-</button>
        <span id="reader-size-label">100%</span>
        <button id="reader-size-inc">+</button>
        <button id="dict-size-dec">-</button>
        <span id="dict-size-label">100%</span>
        <button id="dict-size-inc">+</button>
        <input type="checkbox" id="toggle-macra" checked />
        <input type="checkbox" id="toggle-gutter" checked />
        <select id="font-select">
          <option value="serif">Serif</option>
          <option value="sans">Sans</option>
        </select>
        <select id="line-height-select">
          <option value="compact">Compact</option>
          <option value="normal">Normal</option>
          <option value="relaxed">Relaxed</option>
        </select>
        <button id="reader-settings-reset-btn">Reset</button>
        <button id="reader-settings-close-btn">&times;</button>
      </dialog>
    </morcus-reader-settings>`,

  "morcus-macronizer-view": `
    <morcus-macronizer-view class="mac-root">
      <div class="mac-workspace mac-workspace-result" data-slot="macronizer-workspace">
        <div class="mac-split">
          <div class="mac-left">
            <form id="mac-form" class="mac-input-form" method="post" action="/macronizer">
              <textarea id="mac-text" name="text" class="mac-textarea">malum</textarea>
              <button type="submit" id="mac-submit-btn">Macronize</button>
            </form>
            <div class="mac-passage" id="mac-passage">
              <a class="mac-word mac-ambig" id="t0" href="#w0" data-w="0" data-tier="1">malum</a>
            </div>
            <button type="button" id="mac-sheet-peek" data-js-only></button>
          </div>
          <aside class="mac-right" id="mac-drawer">
            <div class="drawer-handle" data-js-only><span class="drawer-pill"></span></div>
            <div class="mac-inspector" id="mac-inspector">
              <details class="mac-card" open id="w0" data-w="0" data-orig="malum" data-tier="1">
                <summary class="mac-card-summary">malum</summary>
              </details>
            </div>
            <div class="mac-dict-wrap">
              <iframe class="mac-dict-frame" id="mac-dict-frame" name="mac-dict" src="/dicts?embedded=1"></iframe>
            </div>
          </aside>
        </div>
      </div>
    </morcus-macronizer-view>`,

  "morcus-experimental-text-reader": renderExperimentalTextReaderHostHtml({
    entry: FIXTURE_PL_ENTRY,
    sourceMeta: FIXTURE_PL_SOURCE,
    backHref: "/experimentalTexts",
  }),

  "morcus-experimental-texts-view": renderExperimentalTextsCatalogContentHtml(
    SEED_EXPERIMENTAL_TEXTS_CATALOG_BUNDLE
  ),
};

beforeAll(() => {
  // The TOC only builds its DrawerController below 1080px, so report a mobile
  // viewport to exercise the branch that actually registers listeners.
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });

  EventTarget.prototype.addEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ) {
    if (recording) added.push({ target: this, type });
    originalAdd.call(this, type, listener, options);
  };
  EventTarget.prototype.removeEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ) {
    if (recording) removed.push({ target: this, type });
    originalRemove.call(this, type, listener, options);
  };
  window.addEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ) {
    if (recording) added.push({ target: window, type });
    originalWinAdd.call(window, type, listener, options);
  };
  window.removeEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ) {
    if (recording) removed.push({ target: window, type });
    originalWinRemove.call(window, type, listener, options);
  };
});

afterAll(() => {
  EventTarget.prototype.addEventListener = originalAdd;
  EventTarget.prototype.removeEventListener = originalRemove;
  window.addEventListener = originalWinAdd;
  window.removeEventListener = originalWinRemove;
});

function findCustomElementFiles(dir: string): string[] {
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") {
        results.push(...findCustomElementFiles(fullPath));
      }
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".client.ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith("_entry.client.ts") &&
      entry.name !== "base_element.client.ts" &&
      entry.name !== "all_entries.client.ts"
    ) {
      const content = fs.readFileSync(fullPath, "utf-8");
      if (content.includes("registerElement(")) {
        const rel = path
          .relative(path.resolve(__dirname, "../../../.."), fullPath)
          .replace(/\\/g, "/")
          .replace(/\.ts$/, "");
        results.push(`@/${rel}`);
      }
    }
  }
  return results;
}

const ENTRY_MANIFEST_FILES = [
  "shell/common_entry.client.ts",
  "dict/dict_entry.client.ts",
  "reader/reader_entry.client.ts",
  "external/external_entry.client.ts",
  "corpus/corpus_entry.client.ts",
  "macronizer/macronizer_entry.client.ts",
] as const;

describe("V2 custom elements survive being moved in the DOM", () => {
  test("every registered element has a conformance fixture", () => {
    const registered = Array.from(getRegisteredElementTags()).sort();
    const configured = Object.keys(FIXTURES).sort();
    expect(configured).toEqual(registered);
  });

  test("all custom element files are imported in an entry manifest (*_entry.client.ts)", () => {
    const v2Dir = path.resolve(__dirname, "../..");
    const elementFiles = findCustomElementFiles(v2Dir).sort();
    const combinedEntriesContent = ENTRY_MANIFEST_FILES.map((relPath) =>
      fs.readFileSync(path.resolve(v2Dir, relPath), "utf-8")
    ).join("\n");

    expect(elementFiles.length).toBeGreaterThan(0);
    for (const file of elementFiles) {
      expect(combinedEntriesContent).toContain(`import "${file}";`);
    }
  });

  test("testing/all_entries.client.ts imports all entry manifests", () => {
    const v2Dir = path.resolve(__dirname, "../..");
    const barrelPath = path.resolve(v2Dir, "testing/all_entries.client.ts");
    const barrelContent = fs.readFileSync(barrelPath, "utf-8");
    for (const relPath of ENTRY_MANIFEST_FILES) {
      const importSpec = `@/web/ui/${relPath.replace(/\.ts$/, "")}`;
      expect(barrelContent).toContain(`import "${importSpec}";`);
    }
  });

  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = "";
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve(""),
      json: () => Promise.resolve([]),
    } as unknown as Response);
  });

  afterEach(() => {
    document.body.innerHTML = "";
    jest.restoreAllMocks();
  });

  for (const [tag, fixture] of Object.entries(FIXTURES)) {
    test(`${tag} re-registers every listener it tears down`, () => {
      const firstConnect = record(() => {
        document.body.innerHTML = fixture;
      });
      const element = document.querySelector(tag);
      expect(element).not.toBeNull();
      // Keeps the fixtures honest: an element that registers nothing would
      // satisfy every assertion below without exercising anything.
      expect(firstConnect.added.length).toBeGreaterThan(0);

      // A move is a disconnect immediately followed by a connect.
      const disconnect = record(() => element!.remove());
      // An element that tears down nothing would pass both assertions below:
      // `dead` would be empty, and the second connect would register exactly
      // as many listeners as the first. That is what a misspelled or broken
      // disconnectedCallback looks like, so require real teardown.
      expect(disconnect.removed.length).toBeGreaterThan(0);
      const secondConnect = record(() => document.body.appendChild(element!));

      // A target that is no longer in the document was replaced rather than
      // abandoned — re-rendering an element's own markup is legitimate, and the
      // listener moved to the replacement.
      const stillInUse = (target: EventTarget) =>
        target === window ||
        target === document ||
        (target instanceof Node && document.contains(target));

      const dead = disconnect.removed.filter(
        (torn) =>
          stillInUse(torn.target) &&
          !secondConnect.added.some(
            (fresh) => fresh.target === torn.target && fresh.type === torn.type
          )
      );

      expect({
        dead: dead.map((d) => `${describeTarget(d.target)} "${d.type}"`),
      }).toEqual({ dead: [] });

      // Guards against the opposite failure: re-registering without tearing
      // down would leak a duplicate listener on every move.
      expect(secondConnect.added.length).toBeLessThanOrEqual(
        firstConnect.added.length
      );
    });
  }
});

describe("open-state popovers survive being moved in the DOM", () => {
  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = "";
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve(""),
      json: () => Promise.resolve([]),
    } as unknown as Response);
  });

  afterEach(() => {
    document.body.innerHTML = "";
    jest.restoreAllMocks();
  });

  test("morcus-reader-settings resets open state on move, tears down open-state listeners, and re-binds trigger listener", () => {
    document.body.innerHTML = FIXTURES["morcus-reader-settings"];
    const settingsEl = document.querySelector<
      HTMLElement & { isOpen(): boolean; open(): void }
    >("morcus-reader-settings")!;
    const triggerBtn = settingsEl.querySelector<HTMLButtonElement>(
      "#reader-settings-btn"
    )!;
    const popoverEl = settingsEl.querySelector<HTMLElement>(
      "#reader-settings-popover"
    )!;

    // Open settings popover and record transient open-state listeners
    const opened = record(() => settingsEl.open());
    expect(opened.added.length).toBeGreaterThan(0);
    expect(settingsEl.isOpen()).toBe(true);
    expect(popoverEl.hasAttribute("open")).toBe(true);
    expect(triggerBtn.getAttribute("aria-expanded")).toBe("true");

    // Move in DOM (disconnect then reconnect)
    const disconnected = record(() => settingsEl.remove());
    expect(settingsEl.isOpen()).toBe(false);
    expect(popoverEl.hasAttribute("open")).toBe(false);
    expect(triggerBtn.getAttribute("aria-expanded")).toBe("false");

    // Every listener added by open() must be removed on disconnect
    const leakedOpenListeners = opened.added.filter(
      (a) =>
        !disconnected.removed.some(
          (r) => r.target === a.target && r.type === a.type
        )
    );
    expect(leakedOpenListeners).toEqual([]);

    document.body.appendChild(settingsEl);
    expect(settingsEl.isOpen()).toBe(false);
    expect(popoverEl.hasAttribute("open")).toBe(false);
    expect(triggerBtn.getAttribute("aria-expanded")).toBe("false");

    // Re-trigger opens popover cleanly
    triggerBtn.click();
    expect(settingsEl.isOpen()).toBe(true);
    expect(popoverEl.hasAttribute("open")).toBe(true);
    expect(triggerBtn.getAttribute("aria-expanded")).toBe("true");
  });

  test("morcus-dict-settings resets open state on move and re-binds trigger listener", () => {
    document.body.innerHTML = FIXTURES["morcus-dict-settings"];
    const settingsEl = document.querySelector<HTMLElement>(
      "morcus-dict-settings"
    )!;
    // The trigger lives in the search form, outside the element; the dialog inside it.
    const triggerBtn =
      document.querySelector<HTMLElement>("#dict-settings-btn")!;
    const dialogEl = settingsEl.querySelector<HTMLDialogElement>(
      "dialog#dict-settings"
    )!;

    // Open the settings dialog
    triggerBtn.click();
    expect(dialogEl.open).toBe(true);
    expect(triggerBtn.getAttribute("aria-expanded")).toBe("true");

    // Move in DOM (disconnect then reconnect)
    settingsEl.remove();
    expect(dialogEl.open).toBe(false);
    expect(triggerBtn.getAttribute("aria-expanded")).toBe("false");

    document.body.appendChild(settingsEl);
    expect(dialogEl.open).toBe(false);
    expect(triggerBtn.getAttribute("aria-expanded")).toBe("false");

    // Re-trigger opens the dialog cleanly
    triggerBtn.click();
    expect(dialogEl.open).toBe(true);
    expect(triggerBtn.getAttribute("aria-expanded")).toBe("true");
  });

  test("morcus-dict-settings and morcus-dict-search preserve committed state across a DOM move", () => {
    document.body.innerHTML = `<morcus-dict-search>${renderDictSearchBar({
      action: "/dicts",
      activeDicts: ["L&S"],
      isInflected: true,
    })}<output id="dict-results" class="results"></output></morcus-dict-search>`;

    const searchEl = document.querySelector<HTMLElement>("morcus-dict-search")!;
    const settingsEl = document.querySelector<HTMLElement>(
      "morcus-dict-settings"
    )!;
    const triggerBtn =
      document.querySelector<HTMLElement>("#dict-settings-btn")!;
    const gafCb = settingsEl.querySelector<HTMLInputElement>(
      '.dict-checkbox[data-key="GAF"]'
    )!;
    const inflectedCb =
      settingsEl.querySelector<HTMLInputElement>("#toggle-inflected")!;
    const doneBtn = settingsEl.querySelector<HTMLElement>(
      ".dict-settings-done"
    )!;

    // Commit a settings change (enable GAF, disable inflection)
    triggerBtn.click();
    gafCb.checked = true;
    inflectedCb.checked = false;
    doneBtn.click();

    const searchForm =
      searchEl.querySelector<HTMLFormElement>("form.search-form")!;
    expect(searchForm.dataset.d).toBe("3");
    expect(searchForm.dataset.o).toBe("0");
    expect(gafCb.defaultChecked).toBe(true);
    expect(inflectedCb.defaultChecked).toBe(false);

    // Move the entire <morcus-dict-search> subtree in the DOM
    searchEl.remove();
    document.body.appendChild(searchEl);

    // Committed state must survive the disconnect/reconnect cycle
    expect(gafCb.checked).toBe(true);
    expect(inflectedCb.checked).toBe(false);
    expect(searchForm.dataset.d).toBe("3");
    expect(searchForm.dataset.o).toBe("0");
  });

  test("ReaderTocController resets open state on move, tears down open-state listeners, and re-binds trigger listener", () => {
    document.body.innerHTML = FIXTURES["morcus-reader-view"];
    const readerView =
      document.querySelector<HTMLElement>("morcus-reader-view")!;
    const tocBtn =
      readerView.querySelector<HTMLButtonElement>("#reader-toc-btn")!;
    const tocDrawer =
      readerView.querySelector<HTMLElement>("#reader-toc-drawer")!;

    const opened = record(() => tocBtn.click());
    expect(opened.added.length).toBeGreaterThan(0);

    expect(tocDrawer.hasAttribute("open")).toBe(true);
    expect(tocBtn.getAttribute("aria-expanded")).toBe("true");

    // Move in DOM (disconnect then reconnect)
    const disconnected = record(() => readerView.remove());
    expect(tocDrawer.hasAttribute("open")).toBe(false);
    expect(tocBtn.getAttribute("aria-expanded")).toBe("false");

    const leakedOpenListeners = opened.added.filter(
      (a) =>
        !disconnected.removed.some(
          (r) => r.target === a.target && r.type === a.type
        )
    );
    expect(leakedOpenListeners).toEqual([]);

    document.body.appendChild(readerView);
    expect(tocDrawer.hasAttribute("open")).toBe(false);
    expect(tocBtn.getAttribute("aria-expanded")).toBe("false");

    // Re-trigger opens drawer cleanly
    tocBtn.click();
    expect(tocDrawer.hasAttribute("open")).toBe(true);
    expect(tocBtn.getAttribute("aria-expanded")).toBe("true");
  });
});
