/**
 * @jest-environment jsdom
 */
import "@/web/ui/dict/search/dict_search.client";
import { ComboboxController } from "@/web/ui/core/index.client";
import { enhanceEntryWords } from "@/web/ui/dict/entry/entry_links.client";
import { MorcusDictSearch } from "@/web/ui/dict/search/dict_search.client";
import type { CompletionItem } from "@/web/ui/dict/search/dict_completions.common";
import { DICT_SETTINGS_DIALOG_ID } from "@/web/ui/dict/search/search_bar.common";
import {
  DEFAULT_DICT_KEYS,
  encodeDictBitmask,
} from "@/web/ui/dict/settings/dict_bitmask.common";
import type { DictSettingsCommit } from "@/web/ui/dict/settings/dict_settings.client";

/** What `<morcus-dict-settings>` emits when its dialog closes with changes. */
function commitSettings(
  el: HTMLElement,
  dictKeys: readonly string[],
  isInflected: boolean
) {
  const detail: DictSettingsCommit = {
    dictKeys: [...dictKeys],
    bitmask: encodeDictBitmask(dictKeys),
    isInflected,
  };
  el.dispatchEvent(
    new CustomEvent("dict-settings-commit", { bubbles: true, detail })
  );
}

/** The server-rendered listbox the autocomplete combobox renders into. */
function suggestionsList(el: HTMLElement): HTMLUListElement {
  return el.querySelector<HTMLUListElement>("#dict-suggestions-list")!;
}

/** The suggestions currently shown, read back from the rendered rows. */
function shownSuggestions(el: HTMLElement): CompletionItem[] {
  return Array.from(
    suggestionsList(el).querySelectorAll<HTMLLIElement>(".suggestion-item"),
    (li) => ({
      lang: li.querySelector(".lang-chip")!
        .textContent as CompletionItem["lang"],
      word: li.querySelector(".suggestion-word")!.textContent!,
    })
  );
}

/**
 * Shows exactly `items` through the element's real combobox, for items no
 * cached chunk would cluster to (e.g. a homograph number or markup).
 */
function showSuggestions(el: HTMLElement, items: CompletionItem[]) {
  const input = el.querySelector<HTMLInputElement>("input.input")!;
  // Clearing the input clears the suggestions: a call on the combobox.
  const setItems = jest.spyOn(ComboboxController.prototype, "setItems");
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const combobox = setItems.mock
    .contexts[0] as ComboboxController<CompletionItem>;
  setItems.mockRestore();
  combobox.setItems(items);
}

/** Shows `item` as the only suggestion, then clicks (`mousedown`) it. */
function pickSuggestion(el: HTMLElement, item: CompletionItem) {
  showSuggestions(el, [item]);
  suggestionsList(el)
    .querySelector(".suggestion-item")!
    .dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    );
}

describe("MorcusDictSearch client progressive enhancement", () => {
  const originalLocation = window.location;

  beforeEach(() => {
    (window as any).location = originalLocation;
    window.history.replaceState(null, "", "/dicts");
    localStorage.clear();
    document.body.innerHTML = "";
    global.fetch = jest.fn().mockImplementation(() =>
      Promise.resolve({
        ok: true,
        text: () =>
          Promise.resolve('<div class="new-results">New Results</div>'),
        json: () => Promise.resolve([]),
      } as unknown as Response)
    );
  });

  afterEach(() => {
    (window as any).location = originalLocation;
    window.history.replaceState(null, "", "/dicts");
    document.body.innerHTML = "";
    jest.restoreAllMocks();
  });

  /** `formAttrs`: the resolved state the server renders onto the form (`data-d`, `data-o`). */
  function createDictSearch(
    resultsHtml: string = "",
    formAttrs: string = "",
    { flushWords = true }: { flushWords?: boolean } = {}
  ): MorcusDictSearch {
    const el = document.createElement("morcus-dict-search") as MorcusDictSearch;
    el.innerHTML = `
      <form class="search-form" action="/dicts" method="GET" ${formAttrs}>
        <div class="input-wrapper">
          <input type="text" name="q" id="dict-q" class="input" value="habeo" />
          <ul id="dict-suggestions-list" class="suggestions" role="listbox" hidden data-js-only></ul>
        </div>
      </form>
      <output id="dict-results" class="results">
        ${resultsHtml}
      </output>
    `;
    document.body.appendChild(el);
    // Tokenizing is deferred until after the first paint (tested separately
    // below); run it now so these tests see the enhanced words. It is
    // idempotent, so the deferred run later finds nothing left to do.
    if (flushWords) {
      enhanceEntryWords(el.querySelector<HTMLElement>("#dict-results"));
    }
    return el;
  }

  test("progressively enhances Latin words in entry content while respecting denylist", () => {
    const resultsHtml = `
      <article class="entry">
        <div class="entry-content">
          <p>
            <b class="lsOrth">habeo</b>,
            <span class="lsHover" title="verb">v.</span>,
            <span class="lsQuote">Gallia est omnis</span>,
            <b class="lsEmph">important note</b>,
            <span lang="el">&#x1F35;&#x3C0;&#x3C0;&#x3BF;&#x3C2;</span>,
            <a class="dLink" href="/dicts?q=facio">facio</a>,
            <a href="#sense-1" class="section-anchor">1</a>
          </p>
        </div>
      </article>
    `;

    const el = createDictSearch(resultsHtml);

    // Enhanced words inside .lsQuote are wrapped in .lat-word
    const words = Array.from(el.querySelectorAll<HTMLElement>(".lat-word"));
    const wordTexts = words.map((w) => w.textContent);

    expect(wordTexts).toContain("Gallia");
    expect(wordTexts).toContain("est");
    expect(wordTexts).toContain("omnis");

    // Denylist check: lsOrth (headwords) is NOT wrapped
    const orthEl = el.querySelector(".lsOrth")!;
    expect(orthEl.querySelector(".lat-word")).toBeNull();
    expect(orthEl.textContent).toBe("habeo");

    // Denylist check: lsHover (abbreviations with popovers) is NOT wrapped
    const hoverEl = el.querySelector(".lsHover")!;
    expect(hoverEl.querySelector(".lat-word")).toBeNull();

    // Denylist check: lsEmph (emphasized bold) is NOT wrapped
    const emphEl = el.querySelector(".lsEmph")!;
    expect(emphEl.querySelector(".lat-word")).toBeNull();

    // Greek text in dictionary entries is wrapped for Logeion lookup
    const greekEl = el.querySelector('[lang="el"]')!;
    const greekWord = greekEl.querySelector<HTMLElement>(".lat-word");
    expect(greekWord?.textContent).toBe("ἵππος");
    expect(greekWord?.dataset.word).toBe("ἵππος");

    // Denylist check: existing anchors are NOT wrapped
    const anchorEl = el.querySelector(".section-anchor")!;
    expect(anchorEl.querySelector(".lat-word")).toBeNull();

    // Denylist check: dLink is preserved
    const dLinkEl = el.querySelector(".dLink")!;
    expect(dLinkEl.querySelector(".lat-word")).toBeNull();
  });

  test("does not tokenize Mateo embed toggle text and clicking it does not trigger word lookup", () => {
    const resultsHtml = `
      <article class="entry">
        <div class="entry-content">
          <p>
            Proprie Pars aquae
            <span class="mateo-wrapper">
              <a href="https://mateo.uni-mannheim.de/camenaref/gesner/gesner1/v4/jpg/s1077.html" target="_blank" rel="noopener noreferrer">[…]</a>
              <details class="mateo-embed-pane" data-js-only>
                <summary class="action-btn mateo-toggle-btn" role="button" title="Toggle embedded page scan">
                  <span class="action-btn-icon" aria-hidden="true">&#x1F5C1;</span>
                  <span class="action-btn-text">Page Scan</span>
                </summary>
                <span class="mateo-frame-wrapper">
                  <iframe data-deferred-src="https://mateo.uni-mannheim.de/camenaref/gesner/gesner1/v4/jpg/s1077.html" class="mateo-frame"></iframe>
                </span>
              </details>
            </span>
          </p>
        </div>
      </article>
    `;

    const el = createDictSearch(resultsHtml);
    const summaryText = el.querySelector<HTMLElement>(
      ".mateo-toggle-btn .action-btn-text"
    )!;
    expect(summaryText).not.toBeNull();
    expect(summaryText.querySelector(".lat-word")).toBeNull();

    summaryText.click();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test("handles words with macra and cleans data-word attribute", () => {
    const resultsHtml = `
      <article class="entry">
        <div class="entry-content">
          <p>causa\u0304s me\u0304mora\u0304</p>
        </div>
      </article>
    `;

    const el = createDictSearch(resultsHtml);
    const words = Array.from(el.querySelectorAll<HTMLElement>(".lat-word"));

    expect(words.length).toBe(2);
    // Display text preserves macra
    expect(words[0].textContent).toBe("causa\u0304s");
    expect(words[1].textContent).toBe("me\u0304mora\u0304");

    // data-word has diacritics stripped for lookup
    expect(words[0].dataset.word).toBe("causas");
    expect(words[1].dataset.word).toBe("memora");
  });

  describe("deferred tokenization", () => {
    const RESULTS = `
      <article class="entry">
        <div class="entry-content"><p><span class="lsQuote">Gallia est</span></p></div>
      </article>
    `;

    let frames: FrameRequestCallback[] = [];
    function runFrame() {
      const callbacks = frames;
      frames = [];
      callbacks.forEach((cb) => cb(performance.now()));
    }

    beforeEach(() => {
      frames = [];
      jest.useFakeTimers({
        doNotFake: ["requestAnimationFrame", "cancelAnimationFrame"],
      });
      jest.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        frames.push(cb);
        return frames.length;
      });
    });
    afterEach(() => jest.useRealTimers());

    test("tokenizes after the first paint, not during connect", () => {
      const el = createDictSearch(RESULTS, "", { flushWords: false });
      // The load task leaves the results as plain text...
      expect(el.querySelectorAll(".lat-word")).toHaveLength(0);
      // ...and so does the frame that paints them (and scrolls to them).
      runFrame();
      expect(el.querySelectorAll(".lat-word")).toHaveLength(0);
      // The task after that paint tokenizes.
      jest.runOnlyPendingTimers();
      expect(
        Array.from(el.querySelectorAll(".lat-word"), (w) => w.textContent)
      ).toEqual(["Gallia", "est"]);
    });

    test("does nothing if disconnected before it runs", () => {
      const el = createDictSearch(RESULTS, "", { flushWords: false });
      runFrame();
      el.remove();
      jest.runOnlyPendingTimers();
      expect(el.querySelectorAll(".lat-word")).toHaveLength(0);
    });
  });

  test("clicking an enhanced word triggers search for that word", () => {
    const resultsHtml = `
      <article class="entry">
        <div class="entry-content">
          <p><span class="lsQuote">Gallia est</span></p>
        </div>
      </article>
    `;

    const el = createDictSearch(resultsHtml);

    const galliaSpan = el.querySelector<HTMLElement>(
      '.lat-word[data-word="Gallia"]'
    )!;
    expect(galliaSpan).not.toBeNull();

    galliaSpan.click();

    const input = el.querySelector<HTMLInputElement>("input.input")!;
    expect(input.value).toBe("Gallia");
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("q=Gallia"),
      expect.anything()
    );
  });

  test("clicking a dLink triggers search for the target word", () => {
    const resultsHtml = `
      <article class="entry">
        <div class="entry-content">
          <p><a class="dLink" href="/dicts?q=facio">see facio</a></p>
        </div>
      </article>
    `;

    const el = createDictSearch(resultsHtml);

    const dLink = el.querySelector<HTMLElement>(".dLink")!;
    dLink.click();

    const input = el.querySelector<HTMLInputElement>("input.input")!;
    expect(input.value).toBe("facio");
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("q=facio"),
      expect.anything()
    );
  });

  /**
   * Moves the mouse onto `word`, as the browser would before any middle-click,
   * Ctrl+click or context menu on it. jsdom has no `PointerEvent`, so this is a
   * bubbling `MouseEvent` with the pointer fields the handler reads.
   */
  function hoverWord(
    word: HTMLElement,
    init: { pointerType?: string; buttons?: number } = {}
  ): void {
    const e = new MouseEvent("pointerover", {
      bubbles: true,
      buttons: init.buttons ?? 0,
    });
    Object.defineProperty(e, "pointerType", {
      value: init.pointerType ?? "mouse",
    });
    word.dispatchEvent(e);
  }

  test("renders words as plain spans, not links or controls", () => {
    const resultsHtml = `
      <article class="entry">
        <div class="entry-content">
          <p><span class="lsQuote">Gallia est</span></p>
        </div>
      </article>
    `;
    const el = createDictSearch(resultsHtml);
    const words = Array.from(el.querySelectorAll<HTMLElement>(".lat-word"));
    expect(words).toHaveLength(2);
    for (const w of words) {
      expect(w.localName).toBe("span");
      expect(w.hasAttribute("href")).toBe(false);
      expect(w.hasAttribute("role")).toBe(false);
      expect(w.hasAttribute("tabindex")).toBe(false);
    }
  });

  test("hovering a word with the mouse makes it a link whose href preserves the dictionary state", () => {
    // `embedded` still comes from the page URL; dictionaries come from the rendered form state.
    window.history.replaceState({}, "", "/dicts?q=habeo&dict=L%26S&embedded=1");

    const resultsHtml = `
      <article class="entry">
        <div class="entry-content">
          <p><span class="lsQuote">Gallia est</span></p>
        </div>
      </article>
    `;

    const el = createDictSearch(resultsHtml, 'data-d="1" data-o="1"');
    const results = el.querySelector<HTMLElement>("#dict-results")!;
    const galliaSpan = results.querySelector<HTMLElement>(
      '.lat-word[data-word="Gallia"]'
    )!;
    hoverWord(galliaSpan);

    const galliaLink = results.querySelector<HTMLElement>(
      '.lat-word[data-word="Gallia"]'
    )!;
    expect(galliaLink.tagName.toLowerCase()).toBe("a");
    expect(galliaLink.textContent).toBe("Gallia");
    // Still out of the tab order.
    expect(galliaLink.getAttribute("tabindex")).toBe("-1");
    // L&S bit is 1
    expect(galliaLink.getAttribute("href")).toBe(
      "/dicts?q=Gallia&d=1&o=1&embedded=1"
    );
    // Only the hovered word changed.
    expect(
      results.querySelector('.lat-word[data-word="est"]')?.tagName.toLowerCase()
    ).toBe("span");
    // Hovering it again is a no-op.
    hoverWord(galliaLink);
    expect(results.querySelector('.lat-word[data-word="Gallia"]')).toBe(
      galliaLink
    );

    // Clean up history state
    window.history.replaceState({}, "", "/dicts");
  });

  test("does not make a word a link for touch, mid-drag, or with a selection", () => {
    const resultsHtml = `
      <article class="entry">
        <div class="entry-content">
          <p><span class="lsQuote">Gallia est omnis</span></p>
        </div>
      </article>
    `;
    const el = createDictSearch(resultsHtml);
    const results = el.querySelector<HTMLElement>("#dict-results")!;
    const word = (w: string) =>
      results.querySelector<HTMLElement>(`.lat-word[data-word="${w}"]`)!;

    // A finger reaching the word before a tap.
    hoverWord(word("Gallia"), { pointerType: "touch" });
    expect(word("Gallia").localName).toBe("span");

    // The mouse sweeping across the word during a drag-select.
    hoverWord(word("est"), { buttons: 1 });
    expect(word("est").localName).toBe("span");

    // Hovering a word that is part of a selection must not replace its nodes,
    // which would collapse the selection.
    const range = document.createRange();
    range.selectNodeContents(word("omnis"));
    document.getSelection()!.addRange(range);
    try {
      hoverWord(word("omnis"));
      expect(word("omnis").localName).toBe("span");
      // A selection elsewhere doesn't stop middle-click on another word.
      hoverWord(word("Gallia"));
      expect(word("Gallia").localName).toBe("a");
      expect(document.getSelection()!.toString()).toBe("omnis");
    } finally {
      document.getSelection()!.removeAllRanges();
    }
  });

  test("re-hovering a swapped word refreshes its href after a settings change the results did not re-fetch", () => {
    const resultsHtml = `
      <article class="entry">
        <div class="entry-content"><p><span class="lsQuote">Gallia</span></p></div>
      </article>
    `;
    // Entry permalink pages render results with an empty search box, so a
    // settings commit updates the state but has no query to re-fetch.
    const el = createDictSearch(resultsHtml, 'data-d="1" data-o="1"');
    el.querySelector<HTMLInputElement>("input.input")!.value = "";
    const word = () => el.querySelector<HTMLAnchorElement>(".lat-word")!;

    hoverWord(word());
    expect(word().getAttribute("href")).toBe("/dicts?q=Gallia&d=1&o=1");

    commitSettings(el, ["GAF"], false);
    expect(global.fetch).not.toHaveBeenCalled();
    // Still the old link until the mouse comes back to it...
    expect(word().getAttribute("href")).toBe("/dicts?q=Gallia&d=1&o=1");
    // ...and then it reflects the new settings, without being replaced.
    const before = word();
    hoverWord(before);
    expect(word()).toBe(before);
    expect(word().getAttribute("href")).toBe("/dicts?q=Gallia&d=2&o=0");
  });

  test("adopts the server-rendered state over a disagreeing URL and localStorage", () => {
    // Adopts the server-rendered state rather than re-resolving URL → localStorage → default.
    window.history.replaceState({}, "", "/dicts?q=habeo&d=an&o=1");
    localStorage.setItem("SEARCH_SETTINGS_KEY", "L&S;GAF;GRG");
    localStorage.setItem(
      "GlobalSettings",
      JSON.stringify({ inflectedSearch: true })
    );

    const resultsHtml = `
      <article class="entry">
        <div class="entry-content"><p><span class="lsQuote">Gallia</span></p></div>
      </article>
    `;
    // GAF only (bit 1 → 2), exact headwords.
    const el = createDictSearch(resultsHtml, 'data-d="2" data-o="0"');
    hoverWord(el.querySelector<HTMLElement>(".lat-word")!);
    const link = el.querySelector<HTMLAnchorElement>(".lat-word")!;
    expect(link.getAttribute("href")).toBe("/dicts?q=Gallia&d=2&o=0");

    window.history.replaceState({}, "", "/dicts");
  });

  test("allows native new-tab opening on middle click or modifier clicks (Ctrl, Cmd, Shift, Alt)", () => {
    const resultsHtml = `
      <article class="entry">
        <div class="entry-content">
          <p>
            <span class="lsQuote">Gallia est</span>
            <a class="dLink" href="/dicts?q=facio">facio</a>
          </p>
        </div>
      </article>
    `;

    const el = createDictSearch(resultsHtml);
    // The mouse is over the word before any of these clicks, so it is a link.
    hoverWord(el.querySelector<HTMLElement>('.lat-word[data-word="Gallia"]')!);
    const galliaLink = el.querySelector<HTMLAnchorElement>(
      '.lat-word[data-word="Gallia"]'
    )!;
    expect(galliaLink.localName).toBe("a");
    const dLink = el.querySelector<HTMLAnchorElement>(".dLink")!;

    // Normal left-click should be prevented for AJAX swap
    const normalClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    galliaLink.dispatchEvent(normalClick);
    expect(normalClick.defaultPrevented).toBe(true);

    let unpreventedClicks = 0;
    const onWindowClick = (e: MouseEvent) => {
      if (!e.defaultPrevented) {
        unpreventedClicks++;
      }
      // Prevent jsdom's async navigation timer
      e.preventDefault();
    };
    window.addEventListener("click", onWindowClick);

    try {
      // Middle click (button 1) should NOT be prevented by component
      const middleClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 1,
      });
      galliaLink.dispatchEvent(middleClick);
      expect(unpreventedClicks).toBe(1);

      // Ctrl+click should NOT be prevented by component
      const ctrlClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        ctrlKey: true,
      });
      galliaLink.dispatchEvent(ctrlClick);
      expect(unpreventedClicks).toBe(2);

      // Cmd/Meta+click should NOT be prevented by component
      const metaClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        metaKey: true,
      });
      galliaLink.dispatchEvent(metaClick);
      expect(unpreventedClicks).toBe(3);

      // Modifier click on dLink should also NOT be prevented by component
      const dLinkCtrlClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        ctrlKey: true,
      });
      dLink.dispatchEvent(dLinkCtrlClick);
      expect(unpreventedClicks).toBe(4);
    } finally {
      window.removeEventListener("click", onWindowClick);
    }
  });

  test("sanitizes query by trimming quotes, punctuation, and whitespace on form submission", () => {
    const el = createDictSearch();
    const form = el.querySelector<HTMLFormElement>("form.search-form")!;
    const input = el.querySelector<HTMLInputElement>("input.input")!;

    input.value = '  "habeo,"  ';
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    );

    // Fetch should be called with sanitized query
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("q=habeo"),
      expect.anything()
    );
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining("q=%22habeo"),
      expect.anything()
    );
  });

  test("fetches 2-letter chunk when prefix is not cached", () => {
    delete (window as any).location;
    (window as any).location = new URL("http://localhost/dicts");

    jest.useFakeTimers();
    const el = createDictSearch();
    const input = el.querySelector<HTMLInputElement>("input.input")!;

    input.value = "amo";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    jest.advanceTimersByTime(200);

    // Queries 2-letter prefix "am"
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/completions?prefix=am")
    );
    jest.useRealTimers();
  });

  test("a failed chunk fetch clears the previous prefix's suggestions", async () => {
    delete (window as any).location;
    (window as any).location = new URL("http://localhost/dicts");
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    jest.useFakeTimers();
    try {
      const el = createDictSearch();
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      input.focus();
      el.chunkCache.set("am", { "L&S": ["amo"], GAF: ["ămō"] });

      input.value = "amo";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(shownSuggestions(el)).not.toHaveLength(0);

      // "be" isn't cached and its fetch fails (e.g. offline).
      (global.fetch as jest.Mock).mockRejectedValueOnce(new Error("offline"));
      input.value = "bello";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      jest.advanceTimersByTime(200);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/api/completions?prefix=be")
      );
      jest.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(shownSuggestions(el)).toEqual([]);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
      errorSpy.mockRestore();
    }
  });

  test("forwards the active dicts for suffix queries", () => {
    delete (window as any).location;
    (window as any).location = new URL("http://localhost/dicts");

    jest.useFakeTimers();
    // L&S + GAF = 3, as the server would render it.
    const el = createDictSearch("", 'data-d="3" data-o="1"');
    const input = el.querySelector<HTMLInputElement>("input.input")!;

    input.value = "-arum";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    jest.advanceTimersByTime(200);

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/completions?q=-arum&d=3"),
      expect.anything()
    );
    jest.useRealTimers();
  });

  describe("autocomplete in a lang= view suggests what a typed search will query", () => {
    // A typed search there leaves the scope, so it uses the saved selection, not the narrowed one.
    const SAVED = ["L&S", "S&H", "GRG"];

    beforeEach(() => {
      delete (window as any).location;
      (window as any).location = new URL(
        "http://localhost/dicts?q=arma&lang=La&o=1&embedded=1"
      );
      document.cookie = `morcus_d=${encodeDictBitmask(SAVED)}; Path=/`;
    });

    afterEach(() => {
      document.cookie = "morcus_d=; Max-Age=0; Path=/";
      delete (window as any).location;
      (window as any).location = new URL("http://localhost/dicts");
    });

    test("prefix suggestions come from the saved dictionaries, in every language", () => {
      // The server narrowed the view to L&S + GAF.
      const el = createDictSearch("", 'data-d="3" data-o="1"');
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      el.chunkCache.set("am", {
        "L&S": ["amabilis"],
        GAF: ["ămīcĭtĭa"],
        "S&H": ["amber"],
        GRG: ["Ameise"],
      });

      input.value = "am";
      input.dispatchEvent(new Event("input", { bubbles: true }));

      expect(
        shownSuggestions(el)
          .map((i) => `${i.lang}:${i.word}`)
          .sort()
      ).toEqual(["De:Ameise", "En:amber", "La:amabilis"]);
    });

    test("suffix suggestions query the saved dictionaries without lang", () => {
      jest.useFakeTimers();
      const el = createDictSearch("", 'data-d="3" data-o="1"');
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      input.value = "-arum";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      jest.advanceTimersByTime(200);

      expect(global.fetch).toHaveBeenCalledWith(
        `/api/completions?q=-arum&d=${encodeDictBitmask(SAVED)}`,
        expect.anything()
      );
      jest.useRealTimers();
    });

    test("with nothing saved, suggestions use the defaults", () => {
      document.cookie = "morcus_d=; Max-Age=0; Path=/";
      jest.useFakeTimers();
      const el = createDictSearch("", 'data-d="3" data-o="1"');
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      input.value = "-arum";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      jest.advanceTimersByTime(200);

      expect(global.fetch).toHaveBeenCalledWith(
        `/api/completions?q=-arum&d=${encodeDictBitmask(DEFAULT_DICT_KEYS)}`,
        expect.anything()
      );
      jest.useRealTimers();
    });
  });

  test("renders suggestions instantly from chunkCache without network fetch when cached", () => {
    const el = createDictSearch();
    const input = el.querySelector<HTMLInputElement>("input.input")!;

    // Pre-populate chunk cache for "am"
    el.chunkCache.set("am", {
      "L&S": ["amabilis", "amator", "amo", "amor"],
      GAF: ["ămābĭlis", "ămātŏr", "ămō", "ămŏr"],
    });

    (global.fetch as jest.Mock).mockClear();

    input.value = "amo";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    // Instant synchronous hit: 0 network calls!
    expect(global.fetch).not.toHaveBeenCalled();

    expect(shownSuggestions(el)).toEqual([
      { lang: "La", word: "ămō" },
      { lang: "La", word: "ămŏr" },
    ]);
  });

  test("re-clusters suggestions on dict-settings-commit from cache with 0 network calls", () => {
    const el = createDictSearch();
    const input = el.querySelector<HTMLInputElement>("input.input")!;

    // Pre-populate chunk cache with items from both default active dicts (L&S and GAF)
    el.chunkCache.set("am", {
      "L&S": ["amabilis"],
      GAF: ["ămīcĭtĭa"],
    });

    input.value = "am";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    expect(shownSuggestions(el).map((i) => i.word)).toEqual([
      "amabilis",
      "ămīcĭtĭa",
    ]);

    (global.fetch as jest.Mock).mockClear();

    // Fire dict-settings-commit to only include GAF
    commitSettings(el, ["GAF"], true);

    // Suggestions immediately update with only GAF words
    expect(shownSuggestions(el).map((i) => i.word)).toEqual(["ămīcĭtĭa"]);
    // Zero completion network calls made for suggestions
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining("/api/completions")
    );
  });

  test("dict-settings-commit does not reopen suggestions closed by blur", () => {
    const el = createDictSearch();
    const input = el.querySelector<HTMLInputElement>("input.input")!;
    el.chunkCache.set("am", {
      "L&S": ["amabilis"],
      GAF: ["ămīcĭtĭa"],
    });
    input.value = "am";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    const listbox = suggestionsList(el);
    expect(listbox.hidden).toBe(false);

    // e.g. focus moves to the settings popover.
    input.dispatchEvent(new Event("blur"));
    expect(listbox.hidden).toBe(true);

    commitSettings(el, ["GAF"], true);

    expect(shownSuggestions(el)).toEqual([]);
    expect(listbox.hidden).toBe(true);
    expect(input.getAttribute("aria-expanded")).toBe("false");
  });

  test("updates landing welcome message and badges on dict-settings-commit when query is empty", () => {
    const landingHtml = `
      <div id="landing-welcome">Initial Welcome</div>
      <div class="dict-list-item dict-enabled" data-dict-key="GRG">
        <span class="lexicon-badge dict-enabled">GRG</span>
      </div>
      <div class="dict-list-item dict-disabled" data-dict-key="EGL">
        <span class="lexicon-badge dict-disabled">EGL</span>
      </div>
    `;

    const el = createDictSearch(landingHtml);
    const input = el.querySelector<HTMLInputElement>("input.input")!;
    input.value = ""; // Empty search query (landing state)

    // Fire dict-settings-commit with only L&S and S&H (disabling Georges)
    commitSettings(el, ["L&S", "S&H"], true);

    const welcomeEl = el.querySelector<HTMLElement>("#landing-welcome")!;
    expect(welcomeEl.textContent).toBe(
      "Welcome to the dictionary. You can search Latin headwords and inflected forms, and words in English."
    );

    const grgItem = el.querySelector<HTMLElement>(
      '.dict-list-item[data-dict-key="GRG"]'
    )!;
    expect(grgItem.classList.contains("dict-disabled")).toBe(true);
    expect(grgItem.classList.contains("dict-enabled")).toBe(false);

    // Re-enable Georges
    commitSettings(el, ["L&S", "S&H", "GRG"], true);
    expect(welcomeEl.textContent).toBe(
      "Welcome to the dictionary. You can search Latin headwords and inflected forms, and words in English and German."
    );
    expect(grgItem.classList.contains("dict-enabled")).toBe(true);
  });

  test("synchronizes d and o query parameters on dict-settings-commit", () => {
    delete (window as any).location;
    (window as any).location = new URL("http://localhost/dicts?q=habeo");
    const replaceStateSpy = jest.spyOn(window.history, "replaceState");

    const el = createDictSearch();

    // Toggle dict selection
    commitSettings(el, ["L&S", "GAF"], true);

    expect(replaceStateSpy).toHaveBeenCalledWith(
      null,
      "",
      expect.stringContaining("d=3")
    );

    // Toggle inflection
    commitSettings(el, ["L&S", "GAF"], false);

    expect(replaceStateSpy).toHaveBeenCalledWith(
      null,
      "",
      expect.stringContaining("o=0")
    );

    replaceStateSpy.mockRestore();
  });

  test("on an entry page, a settings commit keeps the server's ID title", () => {
    delete (window as any).location;
    (window as any).location = new URL("http://localhost/dicts/id/n20077");
    document.title = "ID n20077 | Dictionaries | Morcus Latin Tools";

    const el = createDictSearch();
    el.querySelector<HTMLInputElement>("input.input")!.value = "";
    commitSettings(el, ["L&S", "GAF"], false);

    expect(document.title).toBe(
      "ID n20077 | Dictionaries | Morcus Latin Tools"
    );
  });

  test("Back to an entry page restores its ID title", () => {
    delete (window as any).location;
    (window as any).location = new URL("http://localhost/dicts?q=amo");
    createDictSearch();

    (window as any).location = new URL("http://localhost/dicts/id/n20077");
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(document.title).toBe(
      "ID n20077 | Dictionaries | Morcus Latin Tools"
    );
  });

  test("dict-settings-commit updates the search form's hidden d/o and dataset, and keeps lang in the URL", () => {
    delete (window as any).location;
    (window as any).location = new URL(
      "http://localhost/dicts?q=habeo&lang=La"
    );
    const replaceStateSpy = jest.spyOn(window.history, "replaceState");

    const el = createDictSearch("", 'data-d="an" data-o="1"');
    const form = el.querySelector<HTMLFormElement>("form.search-form")!;
    form.insertAdjacentHTML(
      "afterbegin",
      '<input type="hidden" name="d" value="an" /><input type="hidden" name="o" value="1" />'
    );

    commitSettings(el, ["GRG"], false);

    const fields = new FormData(form);
    expect(fields.get("d")).toBe(encodeDictBitmask(["GRG"]));
    expect(fields.get("o")).toBe("0");
    expect(form.dataset.d).toBe(encodeDictBitmask(["GRG"]));
    expect(form.dataset.o).toBe("0");
    // The new `d=` is narrowed to `lang`, so the two must stay together.
    expect(replaceStateSpy).toHaveBeenCalledWith(
      null,
      "",
      `/dicts?q=habeo&lang=La&d=${encodeDictBitmask(["GRG"])}&o=0`
    );

    replaceStateSpy.mockRestore();
  });

  test("popstate navigation fetches with current active d and o without mutating the restored history entry", () => {
    delete (window as any).location;
    (window as any).location = new URL("http://localhost/dicts?q=amo&d=an&o=1");
    const replaceStateSpy = jest.spyOn(window.history, "replaceState");
    const pushStateSpy = jest.spyOn(window.history, "pushState");

    const el = createDictSearch("", 'data-d="an" data-o="1"');
    el.querySelector<HTMLInputElement>("input.input")!.value = "amo";
    commitSettings(el, ["GAF"], false);
    replaceStateSpy.mockClear();
    pushStateSpy.mockClear();
    (global.fetch as jest.Mock).mockClear();

    // Simulate browser Back restoring an older URL
    (window as any).location = new URL(
      "http://localhost/dicts?q=bellum&d=an&o=1"
    );
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(replaceStateSpy).not.toHaveBeenCalled();
    expect(pushStateSpy).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/dicts?q=bellum&format=partial&d=2&o=0"),
      expect.anything()
    );

    replaceStateSpy.mockRestore();
    pushStateSpy.mockRestore();
  });

  test("popstate to an article permalink (/dicts/id/:id#sense) fetches the ID route without q=, preserves hash, and scrolls to target", async () => {
    window.history.replaceState(null, "", "/dicts?q=amo&d=an&o=1");
    const replaceStateSpy = jest.spyOn(window.history, "replaceState");
    const pushStateSpy = jest.spyOn(window.history, "pushState");
    const scrollMock = jest.fn();
    window.scrollTo = scrollMock;

    (global.fetch as jest.Mock).mockImplementationOnce(() =>
      Promise.resolve({
        ok: true,
        text: () =>
          Promise.resolve(
            '<article id="n2280"><div id="n2280-sense3">Sense 3</div></article>'
          ),
      } as unknown as Response)
    );

    const el = createDictSearch("", 'data-d="an" data-o="1"');
    const input = el.querySelector<HTMLInputElement>("input.input")!;

    window.history.replaceState(null, "", "/dicts/id/n2280#n2280-sense3");
    replaceStateSpy.mockClear();
    pushStateSpy.mockClear();
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(input.value).toBe("");
    expect(replaceStateSpy).not.toHaveBeenCalled();
    expect(pushStateSpy).not.toHaveBeenCalled();
    expect(window.location.hash).toBe("#n2280-sense3");
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const fetchedUrl = (global.fetch as jest.Mock).mock.calls[0][0] as string;
    expect(fetchedUrl).toBe("/dicts/id/n2280?format=partial&d=an&o=1");
    expect(fetchedUrl).not.toContain("q=");

    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => requestAnimationFrame(resolve));

    expect(scrollMock).toHaveBeenCalledWith({
      top: expect.any(Number),
      behavior: "instant",
    });

    replaceStateSpy.mockRestore();
    pushStateSpy.mockRestore();
  });

  test("popstate to /dicts?q=amo#sense-2 preserves #sense-2 without replaceState and scrolls to the sense", async () => {
    window.history.replaceState(null, "", "/dicts?q=ut&d=an&o=1");
    const replaceStateSpy = jest.spyOn(window.history, "replaceState");
    const scrollMock = jest.fn();
    window.scrollTo = scrollMock;

    (global.fetch as jest.Mock).mockImplementationOnce(() =>
      Promise.resolve({
        ok: true,
        text: () =>
          Promise.resolve(
            '<article class="entry"><div id="sense-2">Sense 2</div></article>'
          ),
      } as unknown as Response)
    );

    const el = createDictSearch("", 'data-d="an" data-o="1"');
    const input = el.querySelector<HTMLInputElement>("input.input")!;

    window.history.replaceState(null, "", "/dicts?q=amo&d=an&o=1#sense-2");
    replaceStateSpy.mockClear();
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(input.value).toBe("amo");
    expect(replaceStateSpy).not.toHaveBeenCalled();
    expect(window.location.hash).toBe("#sense-2");
    expect(global.fetch).toHaveBeenCalledWith(
      "/dicts?q=amo&format=partial&d=an&o=1",
      expect.anything()
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => requestAnimationFrame(resolve));

    expect(scrollMock).toHaveBeenCalledWith({
      top: expect.any(Number),
      behavior: "instant",
    });

    replaceStateSpy.mockRestore();
  });

  test("popstate clears open autocomplete suggestions and aborts in-flight completions (DICT-06)", () => {
    window.history.replaceState(null, "", "/dicts?q=ut&d=an&o=1");
    jest.useFakeTimers();
    const el = createDictSearch("", 'data-d="an" data-o="1"');
    const input = el.querySelector<HTMLInputElement>("input.input")!;
    const listbox = suggestionsList(el);

    // 1. Open suggestions from cache
    el.chunkCache.set("qu", { "L&S": ["qui", "quis"] });
    input.focus();
    input.value = "qu";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(listbox.hidden).toBe(false);
    expect(shownSuggestions(el)).toHaveLength(2);

    // 2. Also start an in-flight suffix completion fetch
    let completionSignal: AbortSignal | undefined;
    (global.fetch as jest.Mock).mockImplementation(
      (url: string, init?: RequestInit) => {
        if (url.includes("/api/completions")) {
          completionSignal = init?.signal ?? undefined;
          return new Promise(() => {});
        }
        return Promise.resolve({
          ok: true,
          text: () => Promise.resolve("<div>amo</div>"),
        } as unknown as Response);
      }
    );
    input.value = "-arum";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    jest.advanceTimersByTime(200);
    jest.useRealTimers();
    expect(completionSignal).toBeDefined();
    expect(completionSignal!.aborted).toBe(false);

    // 3. Navigate Back via popstate
    window.history.replaceState(null, "", "/dicts?q=amo&d=an&o=1");
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(shownSuggestions(el)).toEqual([]);
    expect(listbox.hidden).toBe(true);
    expect(completionSignal!.aborted).toBe(true);
  });

  test("dict-settings-commit with unsubmitted input query pushes new q, updates title and settings form, and fetches it (DICT-04)", () => {
    window.history.replaceState(null, "", "/dicts?q=ut");
    const pushStateSpy = jest.spyOn(window.history, "pushState");
    const replaceStateSpy = jest.spyOn(window.history, "replaceState");

    const el = createDictSearch("", 'data-d="an" data-o="1"');
    const settingsForm = document.createElement("form");
    settingsForm.className = "dict-settings-form";
    settingsForm.innerHTML = '<input type="hidden" name="q" value="ut" />';
    el.appendChild(settingsForm);

    const input = el.querySelector<HTMLInputElement>("input.input")!;
    input.value = "  qui  ";
    (global.fetch as jest.Mock).mockClear();
    pushStateSpy.mockClear();
    replaceStateSpy.mockClear();

    commitSettings(el, ["GAF"], true);

    expect(pushStateSpy).toHaveBeenCalledTimes(1);
    expect(replaceStateSpy).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get("q")).toBe("qui");
    expect(document.title).toBe("qui | Dictionaries | Morcus Latin Tools");
    expect(
      settingsForm.querySelector<HTMLInputElement>('input[name="q"]')!.value
    ).toBe("qui");
    expect(global.fetch).toHaveBeenCalledWith(
      "/dicts?q=qui&format=partial&d=2&o=1",
      expect.anything()
    );

    // Subsequent settings commit when input matches rendered q uses replaceState only
    pushStateSpy.mockClear();
    replaceStateSpy.mockClear();
    input.value = "qui";
    commitSettings(el, ["GAF"], false);

    expect(pushStateSpy).not.toHaveBeenCalled();
    expect(replaceStateSpy).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams(window.location.search).get("q")).toBe("qui");

    pushStateSpy.mockRestore();
    replaceStateSpy.mockRestore();
  });

  test("dict-settings-commit with unsubmitted input query in embedded=1 uses replaceState instead of pushState", () => {
    window.history.replaceState(null, "", "/dicts?q=ut&embedded=1");
    const pushStateSpy = jest.spyOn(window.history, "pushState");
    const replaceStateSpy = jest.spyOn(window.history, "replaceState");

    const el = createDictSearch("", 'data-d="an" data-o="1"');
    const input = el.querySelector<HTMLInputElement>("input.input")!;
    input.value = "qui";
    pushStateSpy.mockClear();
    replaceStateSpy.mockClear();

    commitSettings(el, ["GAF"], true);

    expect(pushStateSpy).not.toHaveBeenCalled();
    expect(replaceStateSpy).toHaveBeenCalledWith(
      { q: "qui" },
      "",
      "/dicts?q=qui&embedded=1&d=2&o=1"
    );

    pushStateSpy.mockRestore();
    replaceStateSpy.mockRestore();
  });

  test("keeps guest mode a.guest-return href in sync across AJAX search, settings commit, and popstate (DICT-02)", () => {
    window.history.replaceState(null, "", "/dicts?q=ut&d=2&o=0");
    const el = createDictSearch(
      '<div class="entry-content"><span class="lsQuote">Gallia</span></div>',
      'data-d="2" data-o="0"'
    );
    const form = el.querySelector<HTMLFormElement>("form.search-form")!;
    form.insertAdjacentHTML(
      "beforeend",
      '<div class="search-tray"><a class="guest-return" href="/dicts?q=ut">Restore saved</a></div>'
    );
    const guestLink = el.querySelector<HTMLAnchorElement>("a.guest-return")!;
    const input = el.querySelector<HTMLInputElement>("input.input")!;

    // 1. AJAX search for "qui" updates a.guest-return (strips d and o)
    input.value = "qui";
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    );
    expect(guestLink.getAttribute("href")).toBe("/dicts?q=qui");

    // 2. Popstate back to /dicts?q=ut&d=2&o=0 restores /dicts?q=ut
    window.history.replaceState(null, "", "/dicts?q=ut&d=2&o=0");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(guestLink.getAttribute("href")).toBe("/dicts?q=ut");

    // 3. In a lang=La view, following a word keeps o in a.guest-return
    window.history.replaceState(
      null,
      "",
      "/dicts?q=arma&lang=La&o=0&embedded=1&d=2"
    );
    el.querySelector<HTMLElement>(".lat-word")!.click();
    expect(guestLink.getAttribute("href")).toBe(
      "/dicts?q=Gallia&lang=La&o=0&embedded=1"
    );
  });

  test("popstate back to the initial URL after a search re-fetches the initial query", () => {
    delete (window as any).location;
    (window as any).location = new URL("http://localhost/dicts?q=amo&d=an&o=1");

    const el = createDictSearch("", 'data-d="an" data-o="1"');
    const form = el.querySelector<HTMLFormElement>("form.search-form")!;
    const input = el.querySelector<HTMLInputElement>("input.input")!;

    // Submit a new search (pushes ?q=bellum&d=an&o=1)
    input.value = "bellum";
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    );
    (global.fetch as jest.Mock).mockClear();

    // Press Back to the exact connect-time URL
    (window as any).location = new URL("http://localhost/dicts?q=amo&d=an&o=1");
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(input.value).toBe("amo");
    expect(document.title).toBe("amo | Dictionaries | Morcus Latin Tools");
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/dicts?q=amo&format=partial&d=an&o=1"),
      expect.anything()
    );
  });

  describe("in a lang= view (the reader's dictionary)", () => {
    const READER_URL =
      "http://localhost/dicts?q=arma&lang=La&o=1&embedded=1&scale=120";
    let assign: jest.Mock;

    beforeEach(() => {
      delete (window as any).location;
      assign = jest.fn();
      (window as any).location = Object.assign(new URL(READER_URL), {
        assign,
      });
    });

    test("a typed search leaves the scope with a full load, dropping lang and d", () => {
      const pushStateSpy = jest.spyOn(window.history, "pushState");
      // The narrowed selection the server rendered for `lang=La`.
      const el = createDictSearch("", 'data-d="3" data-o="1"');
      const form = el.querySelector<HTMLFormElement>("form.search-form")!;
      el.querySelector<HTMLInputElement>("input.input")!.value = "love";
      (global.fetch as jest.Mock).mockClear();

      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );

      expect(assign).toHaveBeenCalledWith(
        "/dicts?q=love&o=1&embedded=1&scale=120"
      );
      expect(pushStateSpy).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining("/dicts?"),
        expect.anything()
      );
    });

    test("an autocomplete pick also leaves the scope", () => {
      const el = createDictSearch("", 'data-d="3" data-o="1"');
      pickSuggestion(el, { word: "love", lang: "En" });
      expect(assign).toHaveBeenCalledWith(
        "/dicts?q=love&o=1&embedded=1&scale=120&focus=En"
      );
    });

    test("following a word in the results stays in scope", () => {
      const pushStateSpy = jest.spyOn(window.history, "pushState");
      const replaceStateSpy = jest.spyOn(window.history, "replaceState");
      const el = createDictSearch(
        '<div class="entry-content"><span class="lsQuote">Gallia</span></div>',
        'data-d="3" data-o="1"'
      );
      el.querySelector<HTMLElement>(".lat-word")!.click();

      expect(assign).not.toHaveBeenCalled();
      expect(pushStateSpy).not.toHaveBeenCalled();
      expect(replaceStateSpy).toHaveBeenCalledWith(
        { q: "Gallia" },
        "",
        "/dicts?q=Gallia&lang=La&o=1&embedded=1&scale=120&d=3"
      );
    });

    test("submitting a search in embedded=1 after leaving lang= uses replaceState instead of pushState", () => {
      delete (window as any).location;
      (window as any).location = new URL(
        "http://localhost/dicts?q=love&o=1&embedded=1&scale=120"
      );
      const pushStateSpy = jest.spyOn(window.history, "pushState");
      const replaceStateSpy = jest.spyOn(window.history, "replaceState");

      const el = createDictSearch("", 'data-d="3" data-o="1"');
      const form = el.querySelector<HTMLFormElement>("form.search-form")!;
      el.querySelector<HTMLInputElement>("input.input")!.value = "war";

      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );

      expect(pushStateSpy).not.toHaveBeenCalled();
      expect(replaceStateSpy).toHaveBeenCalledWith(
        { q: "war" },
        "",
        "/dicts?q=war&o=1&embedded=1&scale=120&d=3"
      );
    });
  });

  test("search execution explicitly syncs q, d, and o parameters in history and document title", async () => {
    delete (window as any).location;
    (window as any).location = new URL("http://localhost/dicts");
    const pushStateSpy = jest.spyOn(window.history, "pushState");

    const el = createDictSearch();
    const form = el.querySelector<HTMLFormElement>("form.search-form")!;
    const input = el.querySelector<HTMLInputElement>("input.input")!;

    input.value = "equus";
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    );

    expect(pushStateSpy).toHaveBeenCalledWith(
      { q: "equus" },
      "",
      expect.stringContaining("q=equus")
    );
    expect(pushStateSpy).toHaveBeenCalledWith(
      { q: "equus" },
      "",
      expect.stringContaining("d=an")
    );
    expect(pushStateSpy).toHaveBeenCalledWith(
      { q: "equus" },
      "",
      expect.stringContaining("o=1")
    );
    expect(document.title).toBe("equus | Dictionaries | Morcus Latin Tools");

    pushStateSpy.mockRestore();
  });

  test("landing welcome message reacts live to dict-settings-commit", () => {
    const landingHtml = `
      <div id="landing-welcome">Initial Welcome</div>
    `;

    const el = createDictSearch(landingHtml);
    const welcomeEl = el.querySelector<HTMLElement>("#landing-welcome")!;

    // Initial state with default dicts: Latin headwords and inflected forms
    commitSettings(el, DEFAULT_DICT_KEYS, false);

    expect(welcomeEl.textContent).toBe(
      "Welcome to the dictionary. You can search Latin headwords, and words in English and German."
    );
    expect(welcomeEl.textContent).not.toContain("inflected forms");

    // Toggle back to inflected on
    commitSettings(el, DEFAULT_DICT_KEYS, true);

    expect(welcomeEl.textContent).toBe(
      "Welcome to the dictionary. You can search Latin headwords and inflected forms, and words in English and German."
    );
  });

  test("status tray updates language chips and inflection badge on settings change events", () => {
    const searchBarHtml = `
      <div class="search-tray">
        <div class="lang-chips">
          <span class="lang-chip lang-chip-la">La</span>
        </div>
        <span class="inflect-chip is-on">On</span>
      </div>
    `;

    const el = createDictSearch(searchBarHtml);
    const chipsContainer = el.querySelector<HTMLElement>(".lang-chips")!;
    const inflectChip = el.querySelector<HTMLElement>(".inflect-chip")!;
    expect(inflectChip.classList.contains("is-on")).toBe(true);

    // 1. Dispatch dict-settings-commit with only German (GRG)
    commitSettings(el, ["GRG"], true);

    expect(chipsContainer.innerHTML).toContain(
      'class="lang-chip lang-chip-de"'
    );
    expect(chipsContainer.innerHTML).not.toContain(
      'class="lang-chip lang-chip-la"'
    );
    expect(chipsContainer.textContent).toContain("De");

    // 2. Dispatch dict-settings-commit to false
    commitSettings(el, ["GRG"], false);

    const updatedInflectChip = el.querySelector<HTMLElement>(".inflect-chip")!;
    expect(updatedInflectChip.classList.contains("is-off")).toBe(true);
    expect(updatedInflectChip.classList.contains("is-on")).toBe(false);
    expect(updatedInflectChip.textContent).toContain("Off");
  });

  test("scrolls past search bar to results when loading with a search query and no hash", (done) => {
    const el = document.createElement("morcus-dict-search") as MorcusDictSearch;
    el.innerHTML = `
      <form class="search-form" action="/dicts" method="GET">
        <div class="input-wrapper">
          <input type="text" name="q" id="dict-q" class="input" value="habeo" />
          <ul id="dict-suggestions-list" class="suggestions" role="listbox" hidden data-js-only></ul>
        </div>
      </form>
      <output id="dict-results" class="results">
        <div>Results for habeo</div>
      </output>
    `;
    const scrollMock = jest.fn();
    window.scrollTo = scrollMock;

    document.body.appendChild(el);

    requestAnimationFrame(() => {
      expect(scrollMock).toHaveBeenCalledWith({
        top: expect.any(Number),
        behavior: "instant",
      });
      done();
    });
  });

  test("does not yank scroll position on hydration if user has already scrolled (window.scrollY > 0)", (done) => {
    Object.defineProperty(window, "scrollY", {
      value: 420,
      writable: true,
      configurable: true,
    });

    const el = document.createElement("morcus-dict-search") as MorcusDictSearch;
    el.innerHTML = `
      <form class="search-form" action="/dicts" method="GET">
        <div class="input-wrapper">
          <input type="text" name="q" id="dict-q" class="input" value="habeo" />
          <ul id="dict-suggestions-list" class="suggestions" role="listbox" hidden data-js-only></ul>
        </div>
      </form>
      <output id="dict-results" class="results">
        <div>Results for habeo</div>
      </output>
    `;
    const scrollMock = jest.fn();
    window.scrollTo = scrollMock;

    document.body.appendChild(el);

    requestAnimationFrame(() => {
      expect(scrollMock).not.toHaveBeenCalled();
      Object.defineProperty(window, "scrollY", {
        value: 0,
        writable: true,
        configurable: true,
      });
      done();
    });
  });

  test("does not yank scroll position if user scrolls between connect and rAF", (done) => {
    Object.defineProperty(window, "scrollY", {
      value: 0,
      writable: true,
      configurable: true,
    });

    const el = document.createElement("morcus-dict-search") as MorcusDictSearch;
    el.innerHTML = `
      <form class="search-form" action="/dicts" method="GET">
        <div class="input-wrapper">
          <input type="text" name="q" id="dict-q" class="input" value="habeo" />
          <ul id="dict-suggestions-list" class="suggestions" role="listbox" hidden data-js-only></ul>
        </div>
      </form>
      <output id="dict-results" class="results">
        <div>Results for habeo</div>
      </output>
    `;
    const scrollMock = jest.fn();
    window.scrollTo = scrollMock;

    document.body.appendChild(el);

    // User scrolls before the scheduled rAF fires
    Object.defineProperty(window, "scrollY", {
      value: 280,
      writable: true,
      configurable: true,
    });

    requestAnimationFrame(() => {
      expect(scrollMock).not.toHaveBeenCalled();
      Object.defineProperty(window, "scrollY", {
        value: 0,
        writable: true,
        configurable: true,
      });
      done();
    });
  });

  test("focuses search input and does not auto-scroll on empty query landing page", (done) => {
    const el = document.createElement("morcus-dict-search") as MorcusDictSearch;
    el.innerHTML = `
      <form class="search-form" action="/dicts" method="GET">
        <div class="input-wrapper">
          <input type="text" name="q" class="input" value="" />
        </div>
      </form>
      <output id="dict-results" class="results"></output>
    `;
    const scrollMock = jest.fn();
    window.scrollTo = scrollMock;

    document.body.appendChild(el);

    requestAnimationFrame(() => {
      expect(scrollMock).not.toHaveBeenCalled();
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      expect(document.activeElement).toBe(input);
      done();
    });
  });

  test("does not autofocus the landing input if the user has scrolled", () => {
    Object.defineProperty(window, "scrollY", {
      value: 350,
      writable: true,
      configurable: true,
    });
    const el = document.createElement("morcus-dict-search") as MorcusDictSearch;
    el.innerHTML = `
      <form class="search-form" action="/dicts" method="GET">
        <div class="input-wrapper">
          <input type="text" name="q" class="input" value="" />
        </div>
      </form>
      <output id="dict-results" class="results"></output>
    `;
    try {
      document.body.appendChild(el);
      expect(document.activeElement).not.toBe(el.querySelector("input.input"));
    } finally {
      Object.defineProperty(window, "scrollY", {
        value: 0,
        writable: true,
        configurable: true,
      });
    }
  });

  test("treats text typed before upgrade as a search in progress", (done) => {
    const el = document.createElement("morcus-dict-search") as MorcusDictSearch;
    el.innerHTML = `
      <form class="search-form" action="/dicts" method="GET">
        <div class="input-wrapper">
          <input type="text" name="q" class="input" value="" />
        </div>
      </form>
      <output id="dict-results" class="results"></output>
    `;
    const scrollMock = jest.fn();
    window.scrollTo = scrollMock;
    const input = el.querySelector<HTMLInputElement>("input.input")!;

    // Landing page (no ?q=); the user types before v2.js arrives.
    const container = document.createElement("div");
    container.appendChild(el);
    input.value = "hab";

    document.body.appendChild(container);

    requestAnimationFrame(() => {
      // Not mistaken for a server-rendered results page.
      expect(scrollMock).not.toHaveBeenCalled();
      // The typed text is kept.
      expect(input.value).toBe("hab");
      done();
    });
  });

  test("still reacts to a suggestion pick after the element is re-attached", () => {
    const el = createDictSearch();
    const input = el.querySelector<HTMLInputElement>("input.input")!;

    // Establish that the handler runs at all on the first attach.
    pickSuggestion(el, { word: "habeo", lang: "La" });
    expect(input.value).toBe("habeo");

    // Moving an element in the DOM disconnects and reconnects it, which runs
    // BaseElement's dispose(). The combobox is created once, so it has to
    // rebind to the listbox and input on every connect.
    el.remove();
    document.body.appendChild(el);
    expect(suggestionsList(el).hidden).toBe(true);

    pickSuggestion(el, { word: "habeo", lang: "La" });
    expect(input.value).toBe("habeo");
  });

  test("re-attaching with a focused, edited input and a warm chunk cache shows its suggestions", () => {
    const el = createDictSearch();
    const input = el.querySelector<HTMLInputElement>("input.input")!;
    el.chunkCache.set("am", { "L&S": ["amo", "amor"] });

    el.remove();
    input.value = "amo";
    // Moving a focused element blurs it, so stand in for one that kept focus.
    const activeElement = jest
      .spyOn(document, "activeElement", "get")
      .mockReturnValue(input);
    document.body.appendChild(el);
    activeElement.mockRestore();

    // Rendered synchronously from the cache, into a combobox already bound to
    // the live listbox and input.
    const listbox = suggestionsList(el);
    expect(shownSuggestions(el)).toEqual([
      { lang: "La", word: "amo" },
      { lang: "La", word: "amor" },
    ]);
    expect(listbox.hidden).toBe(false);
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);
    expect(input.getAttribute("aria-expanded")).toBe("true");

    listbox
      .querySelector(".suggestion-item")!
      .dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, cancelable: true })
      );
    expect(input.value).toBe("amo");
  });

  test("renders suggestion rows with escaped text and combobox-managed attributes", () => {
    const el = createDictSearch();
    const word = '<img src=x onerror="alert(1)">&';

    showSuggestions(el, [
      { word, lang: "En" },
      { word: "amo", lang: "La" },
    ]);

    const listbox = suggestionsList(el);
    expect(listbox.querySelector("img")).toBeNull();
    const rows = listbox.querySelectorAll<HTMLLIElement>(".suggestion-item");
    expect(rows).toHaveLength(2);
    expect(rows[0].dataset.word).toBe(word);
    expect(rows[0].querySelector(".suggestion-word")!.textContent).toBe(word);
    const chip = rows[0].querySelector(".lang-chip")!;
    expect(chip.className).toBe("lang-chip lang-chip-en");
    expect(chip.textContent).toBe("En");
    expect(rows[1].id).toBe("dict-suggestions-list-1");
    expect(rows[1].getAttribute("role")).toBe("option");
    expect(rows[1].getAttribute("aria-selected")).toBe("false");
  });

  describe("stale response handling", () => {
    /**
     * Replaces fetch with one that never settles on its own, so tests can
     * resolve responses in whatever order they like. Honors AbortSignal the way
     * the real fetch does, which is the whole point: without that, nothing here
     * would be testing anything.
     */
    function controllableFetch() {
      const pending: {
        url: string;
        signal?: AbortSignal;
        respond: (html: string) => void;
      }[] = [];
      global.fetch = jest
        .fn()
        .mockImplementation((url: string, init?: RequestInit) => {
          return new Promise((resolve, reject) => {
            const signal = init?.signal ?? undefined;
            signal?.addEventListener("abort", () => {
              const error = new Error("The operation was aborted.");
              error.name = "AbortError";
              reject(error);
            });
            pending.push({
              url,
              signal,
              respond: (html: string) =>
                resolve({
                  ok: true,
                  text: () => Promise.resolve(html),
                  json: () => Promise.resolve([]),
                } as unknown as Response),
            });
          });
        });
      return pending;
    }

    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    function submit(el: MorcusDictSearch, query: string) {
      const form = el.querySelector<HTMLFormElement>("form.search-form")!;
      el.querySelector<HTMLInputElement>("input.input")!.value = query;
      form.dispatchEvent(new Event("submit", { bubbles: true }));
    }

    test("a superseded search does not overwrite the results of a newer one", async () => {
      const pending = controllableFetch();
      const el = createDictSearch();

      submit(el, "alpha");
      submit(el, "beta");
      await flush();

      expect(pending).toHaveLength(2);
      expect(pending[0].url).toContain("q=alpha");
      expect(pending[1].url).toContain("q=beta");
      // The first request is cancelled the moment the second one starts.
      expect(pending[0].signal?.aborted).toBe(true);
      expect(pending[1].signal?.aborted).toBe(false);

      // The newer response lands first, then the stale one arrives late.
      pending[1].respond('<div class="results">beta results</div>');
      await flush();
      pending[0].respond('<div class="results">alpha results</div>');
      await flush();

      const results = el.querySelector<HTMLElement>("#dict-results")!;
      expect(results.textContent).toContain("beta results");
      expect(results.textContent).not.toContain("alpha results");
    });

    test("a superseded search leaves the loading state of the live one intact", async () => {
      const pending = controllableFetch();
      const el = createDictSearch();
      const results = el.querySelector<HTMLElement>("#dict-results")!;

      submit(el, "alpha");
      submit(el, "beta");
      await flush();

      // The cancelled request must not clear the dim that the live request set,
      // and the live request must not be left permanently dimmed afterwards.
      expect(results.style.opacity).toBe("0.5");
      expect(results.getAttribute("aria-busy")).toBe("true");
      pending[1].respond('<div class="results">beta results</div>');
      await flush();
      expect(results.style.opacity).toBe("");
      expect(results.hasAttribute("aria-busy")).toBe(false);
    });

    test("abandoning the query cancels the in-flight completions request", async () => {
      const pending = controllableFetch();
      jest.useFakeTimers();
      const el = createDictSearch();
      const input = el.querySelector<HTMLInputElement>("input.input")!;

      // A suffix query goes straight to /api/completions. A prefix query
      // would instead hit the shared chunk cache, which is deliberately not
      // cancellable.
      input.value = "-arum";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      jest.advanceTimersByTime(200);
      jest.useRealTimers();

      const completions = pending.find((p) => p.url.includes("/completions"));
      expect(completions).toBeDefined();
      expect(completions!.signal?.aborted).toBe(false);

      // Deleting back below the completion threshold dismisses the dropdown,
      // so nothing is left to display the response.
      input.value = "-";
      input.dispatchEvent(new Event("input", { bubbles: true }));

      expect(completions!.signal?.aborted).toBe(true);
    });

    test("does not autofocus search input when embedded in an iframe (embedded=1)", () => {
      delete (window as any).location;
      (window as any).location = new URL("http://localhost/dicts?embedded=1");
      const el = document.createElement(
        "morcus-dict-search"
      ) as MorcusDictSearch;
      el.innerHTML = `
        <form class="search-form" action="/dicts" method="GET">
          <div class="input-wrapper">
            <input type="text" name="q" class="input" value="" />
          </div>
        </form>
        <output id="dict-results" class="results"></output>
      `;
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      const focusSpy = jest.spyOn(input, "focus");
      document.body.appendChild(el);

      expect(focusSpy).not.toHaveBeenCalled();
    });

    test("autofocuses search input on landing when not embedded and query is empty", () => {
      delete (window as any).location;
      (window as any).location = new URL("http://localhost/dicts");
      const el = document.createElement(
        "morcus-dict-search"
      ) as MorcusDictSearch;
      el.innerHTML = `
        <form class="search-form" action="/dicts" method="GET">
          <div class="input-wrapper">
            <input type="text" name="q" class="input" value="" />
          </div>
        </form>
        <output id="dict-results" class="results"></output>
      `;
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      const focusSpy = jest.spyOn(input, "focus");
      document.body.appendChild(el);

      expect(focusSpy).toHaveBeenCalled();
    });
  });

  describe("combobox ARIA and keyboard navigation", () => {
    test("initializes combobox ARIA and controls listbox on input", () => {
      const el = createDictSearch();
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      const listbox = suggestionsList(el);

      expect(input.getAttribute("role")).toBe("combobox");
      expect(input.getAttribute("aria-autocomplete")).toBe("list");
      expect(input.getAttribute("aria-expanded")).toBe("false");
      expect(input.getAttribute("aria-controls")).toBe(listbox.id);
      expect(listbox.hidden).toBe(true);

      el.chunkCache.set("am", {
        "L&S": ["amo", "amor"],
      });
      input.value = "amo";
      input.dispatchEvent(new Event("input", { bubbles: true }));

      expect(input.getAttribute("aria-expanded")).toBe("true");
      expect(listbox.hidden).toBe(false);

      const items = listbox.querySelectorAll<HTMLLIElement>(".suggestion-item");
      expect(items.length).toBe(2);
      expect(items[0].getAttribute("role")).toBe("option");
      expect(items[0].getAttribute("aria-selected")).toBe("false");
      expect(items[0].id).toBeTruthy();
    });

    test("navigates suggestions with ArrowDown / ArrowUp and selects with Enter", () => {
      const el = createDictSearch();
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      const listbox = suggestionsList(el);

      el.chunkCache.set("am", {
        "L&S": ["amo", "amor"],
      });
      input.value = "amo";
      input.dispatchEvent(new Event("input", { bubbles: true }));

      const items = listbox.querySelectorAll<HTMLLIElement>(".suggestion-item");

      // ArrowDown selects first item
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
          cancelable: true,
        })
      );
      expect(input.getAttribute("aria-activedescendant")).toBe(items[0].id);
      expect(items[0].getAttribute("aria-selected")).toBe("true");
      expect(items[0].classList.contains("active")).toBe(true);

      // ArrowDown wraps to second item
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
          cancelable: true,
        })
      );
      expect(input.getAttribute("aria-activedescendant")).toBe(items[1].id);
      expect(items[1].getAttribute("aria-selected")).toBe("true");
      expect(items[0].getAttribute("aria-selected")).toBe("false");

      // Enter picks the second item ("amor")
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      );
      expect(input.value).toBe("amor");
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("q=amor"),
        expect.anything()
      );
      expect(input.getAttribute("aria-expanded")).toBe("false");
    });

    test("Escape closes suggestions and resets aria-expanded", () => {
      const el = createDictSearch();
      const input = el.querySelector<HTMLInputElement>("input.input")!;

      el.chunkCache.set("am", {
        "L&S": ["amo"],
      });
      input.value = "amo";
      input.dispatchEvent(new Event("input", { bubbles: true }));

      expect(input.getAttribute("aria-expanded")).toBe("true");

      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        })
      );

      expect(input.getAttribute("aria-expanded")).toBe("false");
    });

    test("removing dict search element tears down combobox attributes from input", () => {
      const el = createDictSearch();
      const input = el.querySelector<HTMLInputElement>("input.input")!;

      expect(input.hasAttribute("role")).toBe(true);
      expect(input.hasAttribute("aria-controls")).toBe(true);

      el.remove();

      expect(input.hasAttribute("role")).toBe(false);
      expect(input.hasAttribute("aria-controls")).toBe(false);
      expect(input.hasAttribute("aria-expanded")).toBe(false);
      expect(input.hasAttribute("aria-autocomplete")).toBe(false);
    });

    test("folds macrons and breves into 2-char chunk key (ămo -> am) and ignores single-letter NFD input", async () => {
      jest.useFakeTimers();
      const el = createDictSearch();
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      const listbox = suggestionsList(el);
      const loadSpy = jest
        .spyOn(el.chunkCache, "load")
        .mockImplementation((key: string) => {
          const data: Record<string, string[]> =
            key === "am" ? { "L&S": ["amo", "amor"] } : {};
          el.chunkCache.set(key, data);
          return Promise.resolve(data);
        });

      input.focus();

      // Single letter with combining breve in NFD (2 UTF-16 code units) must not fetch
      input.value = "a\u0306";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      jest.advanceTimersByTime(200);
      expect(loadSpy).not.toHaveBeenCalled();
      expect(listbox.hidden).toBe(true);

      // Typing "ămo" fetches chunk "am" (not "ăm") and renders matching completions
      input.value = "ămo";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      jest.advanceTimersByTime(200);
      jest.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(loadSpy).toHaveBeenCalledWith("am");
      expect(listbox.hidden).toBe(false);
      const items = Array.from(
        listbox.querySelectorAll<HTMLLIElement>(".suggestion-item"),
        (li) => li.dataset.word
      );
      expect(items).toEqual(["amo", "amor"]);

      // NFD "a\u0306mo" and "amō" also resolve against cached chunk "am"
      for (const query of ["a\u0306mo", "amō"]) {
        input.value = query;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        expect(listbox.hidden).toBe(false);
        expect(
          Array.from(
            listbox.querySelectorAll<HTMLLIElement>(".suggestion-item"),
            (li) => li.dataset.word
          )
        ).toEqual(["amo", "amor"]);
      }
    });
  });

  describe("keyboard '/' search shortcut", () => {
    afterEach(() => {
      window.getSelection()?.removeAllRanges();
    });

    test("pressing '/' focuses and selects the search input without changing value when nothing is selected", () => {
      const el = createDictSearch("habeo");
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      input.blur();
      const focusSpy = jest.spyOn(input, "focus");
      const selectSpy = jest.spyOn(input, "select");

      const ev = new KeyboardEvent("keydown", {
        key: "/",
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ev);

      expect(ev.defaultPrevented).toBe(true);
      expect(input.value).toBe("habeo");
      expect(focusSpy).toHaveBeenCalled();
      expect(selectSpy).toHaveBeenCalled();
    });

    test("pressing '/' pre-fills the first word of a non-collapsed selection and closes suggestions", () => {
      const el = createDictSearch("habeo");
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      const results = el.querySelector<HTMLElement>("#dict-results")!;
      results.innerHTML = "<p>«Gallia,» est omnis divisa</p>";

      // Open suggestions first to verify `/` closes them
      el.chunkCache.set("ha", { "L&S": ["habeo"] });
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(input.getAttribute("aria-expanded")).toBe("true");
      input.blur();

      const range = document.createRange();
      range.selectNodeContents(results.querySelector("p")!);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);

      const selectSpy = jest.spyOn(input, "select");
      const ev = new KeyboardEvent("keydown", {
        key: "/",
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ev);

      expect(ev.defaultPrevented).toBe(true);
      expect(input.value).toBe("Gallia");
      expect(document.activeElement).toBe(input);
      expect(selectSpy).toHaveBeenCalled();
      expect(input.getAttribute("aria-expanded")).toBe("false");
    });

    test("pressing '/' ignores a collapsed caret selection", () => {
      const el = createDictSearch("habeo");
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      const results = el.querySelector<HTMLElement>("#dict-results")!;
      results.innerHTML = "<p>Gallia est omnis</p>";
      input.blur();

      const range = document.createRange();
      range.setStart(results.querySelector("p")!.firstChild!, 2);
      range.collapse(true);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);

      const ev = new KeyboardEvent("keydown", {
        key: "/",
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ev);

      expect(ev.defaultPrevented).toBe(true);
      expect(input.value).toBe("habeo");
      expect(document.activeElement).toBe(input);
    });

    test("pressing '/' is ignored when focus is inside an input, an open dialog is present, or modifiers are held", () => {
      const el = createDictSearch("habeo");
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      input.focus();

      const inInputEv = new KeyboardEvent("keydown", {
        key: "/",
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(inInputEv);
      expect(inInputEv.defaultPrevented).toBe(false);

      input.blur();
      const ctrlEv = new KeyboardEvent("keydown", {
        key: "/",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ctrlEv);
      expect(ctrlEv.defaultPrevented).toBe(false);

      const dialog = document.createElement("dialog");
      dialog.setAttribute("open", "");
      document.body.appendChild(dialog);
      const dialogEv = new KeyboardEvent("keydown", {
        key: "/",
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(dialogEv);
      expect(dialogEv.defaultPrevented).toBe(false);
      dialog.remove();
    });
  });

  describe("DICT-07, DICT-08, DICT-11 regressions", () => {
    test("DICT-07: strips leading/trailing homograph digits on form submit and word click while preserving standalone numbers", async () => {
      delete (window as any).location;
      (window as any).location = new URL("http://localhost/dicts");

      const el = createDictSearch("");
      const form = el.querySelector<HTMLFormElement>("form.search-form")!;
      const input = el.querySelector<HTMLInputElement>("input.input")!;

      input.value = "1 ab";
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
      await Promise.resolve();

      expect(input.value).toBe("ab");
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/dicts?q=ab&format=partial"),
        expect.anything()
      );

      input.value = "1";
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
      await Promise.resolve();

      expect(input.value).toBe("1");
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/dicts?q=1&format=partial"),
        expect.anything()
      );
    });

    test("DICT-11: selecting an autocomplete suggestion blurs #dict-q inside requestAnimationFrame", () => {
      const rafCallbacks: FrameRequestCallback[] = [];
      const rafSpy = jest
        .spyOn(window, "requestAnimationFrame")
        .mockImplementation((cb) => {
          rafCallbacks.push(cb);
          return rafCallbacks.length;
        });

      const el = createDictSearch("");
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      input.focus();
      const blurSpy = jest.spyOn(input, "blur");

      pickSuggestion(el, { word: "1 fero", lang: "La" });

      expect(input.value).toBe("fero");
      blurSpy.mockClear();

      for (const cb of rafCallbacks) {
        cb(16);
      }
      expect(blurSpy).toHaveBeenCalled();

      blurSpy.mockRestore();
      rafSpy.mockRestore();
    });
  });

  describe("focus= from autocomplete picks (#598)", () => {
    test("picking an English suggestion adds focus=En to the URL and the results fetch", async () => {
      const el = createDictSearch("", 'data-d="an" data-o="1"');

      pickSuggestion(el, { word: "ago", lang: "En" });
      await Promise.resolve();

      expect(new URLSearchParams(window.location.search).get("focus")).toBe(
        "En"
      );
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("focus=En"),
        expect.anything()
      );
    });

    test("a suggestion without a concrete language adds no focus", async () => {
      const el = createDictSearch("", 'data-d="an" data-o="1"');

      pickSuggestion(el, { word: "ago", lang: "*" });
      await Promise.resolve();

      expect(window.location.search).not.toContain("focus=");
      expect(global.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining("focus="),
        expect.anything()
      );
    });

    test("a typed search drops an earlier pick's focus", async () => {
      window.history.replaceState(null, "", "/dicts?q=ago&d=an&o=1&focus=En");
      const el = createDictSearch("", 'data-d="an" data-o="1"');
      const form = el.querySelector<HTMLFormElement>("form.search-form")!;
      el.querySelector<HTMLInputElement>("input.input")!.value = "amo";
      (global.fetch as jest.Mock).mockClear();

      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
      await Promise.resolve();

      expect(window.location.search).not.toContain("focus=");
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/dicts?q=amo&format=partial"),
        expect.anything()
      );
      expect(global.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining("focus="),
        expect.anything()
      );
    });

    test("following a word in the results drops focus", () => {
      window.history.replaceState(null, "", "/dicts?q=ago&d=an&o=1&focus=En");
      const el = createDictSearch(
        '<div class="entry-content"><span class="lsQuote">Gallia</span></div>',
        'data-d="an" data-o="1"'
      );
      const word = el.querySelector<HTMLAnchorElement>(".lat-word")!;

      word.click();
      expect(window.location.search).toContain("q=Gallia");
      expect(window.location.search).not.toContain("focus=");
    });

    test("a settings commit with an edited, unsubmitted query drops focus", () => {
      window.history.replaceState(null, "", "/dicts?q=ago&d=an&o=1&focus=En");
      const el = createDictSearch("", 'data-d="an" data-o="1"');
      el.querySelector<HTMLInputElement>("input.input")!.value = "amo";
      (global.fetch as jest.Mock).mockClear();

      commitSettings(el, ["GAF"], true);

      expect(window.location.search).toContain("q=amo");
      expect(window.location.search).not.toContain("focus=");
      expect(global.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining("focus="),
        expect.anything()
      );
    });

    test("a settings commit for the same query keeps its focus", () => {
      window.history.replaceState(null, "", "/dicts?q=ago&d=an&o=1&focus=En");
      const el = createDictSearch("", 'data-d="an" data-o="1"');
      el.querySelector<HTMLInputElement>("input.input")!.value = "ago";

      commitSettings(el, ["GAF"], true);

      expect(new URLSearchParams(window.location.search).get("focus")).toBe(
        "En"
      );
    });
  });

  describe("lookupEmbeddedWord, #leaving, and scroll policy", () => {
    const EMBEDDED_LA_URL = "/dicts?q=arma&lang=La&o=1&embedded=1&scale=93&d=3";

    function controllableFetch() {
      const pending: {
        url: string;
        signal?: AbortSignal;
        respond: (html: string, ok?: boolean) => void;
        fail: (err: Error) => void;
      }[] = [];
      global.fetch = jest
        .fn()
        .mockImplementation((url: string, init?: RequestInit) => {
          return new Promise((resolve, reject) => {
            const signal = init?.signal ?? undefined;
            signal?.addEventListener("abort", () => {
              const error = new Error("The operation was aborted.");
              error.name = "AbortError";
              reject(error);
            });
            pending.push({
              url,
              signal,
              respond: (html: string, ok = true) =>
                resolve({
                  ok,
                  status: ok ? 200 : 500,
                  text: () => Promise.resolve(html),
                  json: () => Promise.resolve([]),
                } as unknown as Response),
              fail: (err: Error) => reject(err),
            });
          });
        });
      return pending;
    }

    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    test("lookupEmbeddedWord swaps in place: returns 'swapped', replaces URL without push, fetches partial with embedded=1&lang=La&d=…&o=1, and clears autocomplete", async () => {
      window.history.replaceState(null, "", EMBEDDED_LA_URL);
      const pushStateSpy = jest.spyOn(window.history, "pushState");
      const replaceStateSpy = jest.spyOn(window.history, "replaceState");

      const el = createDictSearch("", 'data-d="3" data-o="1"');
      const input = el.querySelector<HTMLInputElement>("input.input")!;
      const listbox = suggestionsList(el);

      // Open autocomplete suggestions first
      el.chunkCache.set("am", { "L&S": ["amo", "amor"] });
      input.focus();
      input.value = "am";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(listbox.hidden).toBe(false);

      pushStateSpy.mockClear();
      replaceStateSpy.mockClear();
      (global.fetch as jest.Mock).mockClear();

      const res = el.lookupEmbeddedWord({
        q: "virumque",
        lang: "La",
        inflected: true,
      });

      expect(res).toBe("swapped");
      expect(listbox.hidden).toBe(true);
      expect(shownSuggestions(el)).toEqual([]);
      expect(input.value).toBe("virumque");
      expect(pushStateSpy).not.toHaveBeenCalled();
      expect(replaceStateSpy).toHaveBeenCalledWith(
        { q: "virumque" },
        "",
        "/dicts?q=virumque&lang=La&o=1&embedded=1&scale=93&d=3"
      );
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(global.fetch).toHaveBeenCalledWith(
        "/dicts?q=virumque&format=partial&embedded=1&lang=La&d=3&o=1",
        expect.anything()
      );
    });

    test("lookupEmbeddedWord returns 'unchanged' for the shown query and for a query still in flight, with no new fetch", () => {
      const pending = controllableFetch();
      window.history.replaceState(null, "", EMBEDDED_LA_URL);
      const el = createDictSearch("", 'data-d="3" data-o="1"');

      // 1. Seeded from initial URL (?q=arma) -> unchanged
      expect(
        el.lookupEmbeddedWord({ q: "arma", lang: "La", inflected: true })
      ).toBe("unchanged");
      expect(pending).toHaveLength(0);

      // 2. Start in-flight lookup for "cano", then re-request "cano" while still in flight -> unchanged
      expect(
        el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
      ).toBe("swapped");
      expect(pending).toHaveLength(1);

      expect(
        el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
      ).toBe("unchanged");
      expect(pending).toHaveLength(1);
    });

    test("concurrency: A shown -> B starts -> A again returns 'swapped', aborts B, and renders A", async () => {
      const pending = controllableFetch();
      window.history.replaceState(null, "", EMBEDDED_LA_URL);
      const el = createDictSearch(
        "<div>arma initial</div>",
        'data-d="3" data-o="1"'
      );
      const results = el.querySelector<HTMLElement>("#dict-results")!;

      // Start B ("virumque") while A ("arma") is shown
      expect(
        el.lookupEmbeddedWord({ q: "virumque", lang: "La", inflected: true })
      ).toBe("swapped");
      expect(pending).toHaveLength(1);
      expect(pending[0].url).toContain("q=virumque");
      expect(pending[0].signal?.aborted).toBe(false);

      // Click A ("arma") again before B finishes -> must swap back to A and abort B
      expect(
        el.lookupEmbeddedWord({ q: "arma", lang: "La", inflected: true })
      ).toBe("swapped");
      expect(pending).toHaveLength(2);
      expect(pending[0].signal?.aborted).toBe(true);
      expect(pending[1].url).toContain("q=arma");

      pending[1].respond('<div class="results">arma fresh</div>');
      await flush();
      expect(results.textContent).toContain("arma fresh");
    });

    test("concurrency: B's aborted completion after C does not clear #shownQuery", async () => {
      // Custom fetch that resolves with ok:false even after abort, exercising the
      // `!success && !signal.aborted` guard when a superseded fetch settles late.
      let resolveB!: (r: Response) => void;
      let resolveC!: (r: Response) => void;
      global.fetch = jest
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((res) => {
              resolveB = res;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise<Response>((res) => {
              resolveC = res;
            })
        );

      window.history.replaceState(null, "", EMBEDDED_LA_URL);
      const el = createDictSearch("", 'data-d="3" data-o="1"');

      expect(
        el.lookupEmbeddedWord({ q: "virumque", lang: "La", inflected: true })
      ).toBe("swapped");
      expect(
        el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
      ).toBe("swapped");

      // B resolves late after C has already aborted B's signal
      resolveB({
        ok: true,
        text: () => Promise.resolve("<div>virumque</div>"),
      } as unknown as Response);
      await flush();

      // #shownQuery is still "cano", so re-requesting "cano" is "unchanged"
      expect(
        el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
      ).toBe("unchanged");

      resolveC({
        ok: true,
        text: () => Promise.resolve("<div>cano</div>"),
      } as unknown as Response);
      await flush();
    });

    test("concurrency: after a real failure, the same word returns 'swapped' (a retry)", async () => {
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      try {
        const pending = controllableFetch();
        window.history.replaceState(null, "", EMBEDDED_LA_URL);
        const el = createDictSearch("", 'data-d="3" data-o="1"');

        expect(
          el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
        ).toBe("swapped");
        expect(pending).toHaveLength(1);

        // Fail with non-abort HTTP 500
        pending[0].respond("Server error", false);
        await flush();

        // Retry the same word -> must return "swapped" and issue a new fetch
        expect(
          el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
        ).toBe("swapped");
        expect(pending).toHaveLength(2);
      } finally {
        errorSpy.mockRestore();
      }
    });

    test("lookupEmbeddedWord returns 'declined' with no state change and no fetch when preconditions fail", () => {
      const replaceStateSpy = jest.spyOn(window.history, "replaceState");
      const pushStateSpy = jest.spyOn(window.history, "pushState");

      // 1. lang missing
      window.history.replaceState(null, "", "/dicts?q=love&o=1&embedded=1");
      let el = createDictSearch("", 'data-d="3" data-o="1"');
      (global.fetch as jest.Mock).mockClear();
      replaceStateSpy.mockClear();
      expect(
        el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
      ).toBe("declined");
      expect(global.fetch).not.toHaveBeenCalled();
      expect(replaceStateSpy).not.toHaveBeenCalled();
      expect(pushStateSpy).not.toHaveBeenCalled();

      // 2. inflection mismatch
      document.body.innerHTML = "";
      window.history.replaceState(
        null,
        "",
        "/dicts?q=arma&lang=La&o=0&embedded=1"
      );
      replaceStateSpy.mockClear();
      el = createDictSearch("", 'data-d="3" data-o="0"');
      expect(
        el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
      ).toBe("declined");
      expect(global.fetch).not.toHaveBeenCalled();
      expect(replaceStateSpy).not.toHaveBeenCalled();

      // 3. /dicts/id/… pathname
      document.body.innerHTML = "";
      window.history.replaceState(
        null,
        "",
        "/dicts/id/n20077?lang=La&o=1&embedded=1"
      );
      replaceStateSpy.mockClear();
      el = createDictSearch("", 'data-d="3" data-o="1"');
      expect(
        el.lookupEmbeddedWord({ q: "arma", lang: "La", inflected: true })
      ).toBe("declined");
      expect(global.fetch).not.toHaveBeenCalled();
      expect(replaceStateSpy).not.toHaveBeenCalled();

      // 4. settings dialog open
      document.body.innerHTML = "";
      window.history.replaceState(null, "", EMBEDDED_LA_URL);
      replaceStateSpy.mockClear();
      el = createDictSearch("", 'data-d="3" data-o="1"');
      const dialog = document.createElement("dialog");
      dialog.id = DICT_SETTINGS_DIALOG_ID;
      dialog.setAttribute("open", "");
      el.appendChild(dialog);
      expect(
        el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
      ).toBe("declined");
      expect(global.fetch).not.toHaveBeenCalled();
      expect(replaceStateSpy).not.toHaveBeenCalled();
      dialog.remove();

      // 5. empty query (after cleaning)
      expect(
        el.lookupEmbeddedWord({ q: "  ...  ", lang: "La", inflected: true })
      ).toBe("declined");
      expect(global.fetch).not.toHaveBeenCalled();
      expect(replaceStateSpy).not.toHaveBeenCalled();

      replaceStateSpy.mockRestore();
      pushStateSpy.mockRestore();
    });

    test("#leaving: set by out-of-scope typed search and plain click on a.guest-return; not set by intercepted entry-link, target=_blank, hash link, or modified click; cleared by persisted pageshow", () => {
      delete (window as any).location;
      const replaceMock = jest.fn();
      (window as any).location = Object.assign(
        new URL("http://localhost" + EMBEDDED_LA_URL),
        { replace: replaceMock, assign: jest.fn() }
      );

      const el = createDictSearch(
        `
          <div class="entry-content">
            <span class="lsQuote">Gallia</span>
            <a id="blank-link" href="/dicts?q=amor" target="_blank">blank</a>
            <a id="hash-link" href="#sense-1">hash</a>
            <a id="same-doc-hash" href="/dicts?q=arma&lang=La&o=1&embedded=1&scale=93&d=3#sense-2">same doc hash</a>
            <a id="mailto-link" href="mailto:test@example.com">mailto</a>
          </div>
          <a class="guest-return" href="/dicts?q=arma&o=1&embedded=1">Return</a>
        `,
        'data-d="3" data-o="1"'
      );

      // Prevent jsdom's default link navigation after bubble listeners run
      const preventNav = (e: MouseEvent) => e.preventDefault();
      window.addEventListener("click", preventNav);

      try {
        // Not set by intercepted entry word click
        el.querySelector<HTMLElement>(".lat-word")!.click();
        expect(
          el.lookupEmbeddedWord({ q: "Gallia", lang: "La", inflected: true })
        ).toBe("unchanged");

        // Not set by target="_blank" link
        el.querySelector<HTMLAnchorElement>("#blank-link")!.click();
        expect(
          el.lookupEmbeddedWord({ q: "Gallia", lang: "La", inflected: true })
        ).toBe("unchanged");

        // Not set by hash link, same-document hash URL, or non-http(s) protocol link
        el.querySelector<HTMLAnchorElement>("#hash-link")!.click();
        el.querySelector<HTMLAnchorElement>("#same-doc-hash")!.click();
        el.querySelector<HTMLAnchorElement>("#mailto-link")!.click();
        expect(
          el.lookupEmbeddedWord({ q: "Gallia", lang: "La", inflected: true })
        ).toBe("unchanged");

        // Not set by modified click (Ctrl+click) on a.guest-return
        const guestLink =
          el.querySelector<HTMLAnchorElement>("a.guest-return")!;
        guestLink.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            button: 0,
            ctrlKey: true,
          })
        );
        expect(
          el.lookupEmbeddedWord({ q: "Gallia", lang: "La", inflected: true })
        ).toBe("unchanged");

        // Set by plain, non-prevented click on a.guest-return
        guestLink.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            button: 0,
          })
        );
        expect(
          el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
        ).toBe("declined");

        // Non-persisted pageshow does NOT clear #leaving
        const nonPersisted = Object.assign(new Event("pageshow"), {
          persisted: false,
        });
        window.dispatchEvent(nonPersisted);
        expect(
          el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
        ).toBe("declined");

        // Persisted pageshow (bfcache restore) clears #leaving
        const persisted = Object.assign(new Event("pageshow"), {
          persisted: true,
        });
        window.dispatchEvent(persisted);
        expect(
          el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
        ).toBe("swapped");

        // Set by out-of-scope typed search
        const form = el.querySelector<HTMLFormElement>("form.search-form")!;
        el.querySelector<HTMLInputElement>("input.input")!.value = "love";
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true })
        );
        expect(replaceMock).toHaveBeenCalled();
        expect(
          el.lookupEmbeddedWord({ q: "virumque", lang: "La", inflected: true })
        ).toBe("declined");
      } finally {
        window.removeEventListener("click", preventNav);
      }
    });

    test("scroll policy: clicked word and lookupEmbeddedWord scroll instantly before and after the fetch", async () => {
      const pending = controllableFetch();
      window.history.replaceState(null, "", EMBEDDED_LA_URL);
      const scrollMock = jest.fn();
      window.scrollTo = scrollMock;

      let rafCallbacks: FrameRequestCallback[] = [];
      const rafSpy = jest
        .spyOn(window, "requestAnimationFrame")
        .mockImplementation((cb) => {
          rafCallbacks.push(cb);
          return rafCallbacks.length;
        });

      const runRaf = () => {
        const cbs = rafCallbacks;
        rafCallbacks = [];
        cbs.forEach((cb) => cb(16));
      };

      try {
        const el = createDictSearch(
          '<div class="entry-content"><span class="lsQuote">Gallia</span></div>',
          'data-d="3" data-o="1"'
        );
        runRaf();
        scrollMock.mockClear();

        // 1. Clicked word inside entry
        el.querySelector<HTMLElement>(".lat-word")!.click();

        // Instant scroll BEFORE the fetch resolves
        expect(scrollMock).toHaveBeenCalledTimes(1);
        expect(scrollMock).toHaveBeenLastCalledWith({
          top: expect.any(Number),
          behavior: "instant",
        });

        pending[0].respond('<div class="entry-content">Gallia entry</div>');
        await flush();
        runRaf();

        // Instant scroll again AFTER the swap
        expect(scrollMock).toHaveBeenCalledTimes(2);
        expect(scrollMock).toHaveBeenLastCalledWith({
          top: expect.any(Number),
          behavior: "instant",
        });

        scrollMock.mockClear();

        // 2. lookupEmbeddedWord from host
        expect(
          el.lookupEmbeddedWord({ q: "cano", lang: "La", inflected: true })
        ).toBe("swapped");
        expect(scrollMock).toHaveBeenCalledTimes(1);
        expect(scrollMock).toHaveBeenLastCalledWith({
          top: expect.any(Number),
          behavior: "instant",
        });

        pending[1].respond('<div class="entry-content">cano entry</div>');
        await flush();
        runRaf();

        expect(scrollMock).toHaveBeenCalledTimes(2);
        expect(scrollMock).toHaveBeenLastCalledWith({
          top: expect.any(Number),
          behavior: "instant",
        });
      } finally {
        rafSpy.mockRestore();
      }
    });

    test("scroll policy: typed search and autocomplete pick scroll smoothly after the fetch only, or instantly with prefers-reduced-motion: reduce", async () => {
      const pending = controllableFetch();
      window.history.replaceState(null, "", "/dicts?q=arma&d=3&o=1");
      const scrollMock = jest.fn();
      window.scrollTo = scrollMock;
      const origMatchMedia = window.matchMedia;

      let reducedMotion = false;
      window.matchMedia = ((query: string) => ({
        matches:
          query === "(prefers-reduced-motion: reduce)" ? reducedMotion : false,
        media: query,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      })) as unknown as typeof window.matchMedia;

      let rafCallbacks: FrameRequestCallback[] = [];
      const rafSpy = jest
        .spyOn(window, "requestAnimationFrame")
        .mockImplementation((cb) => {
          rafCallbacks.push(cb);
          return rafCallbacks.length;
        });

      const runRaf = () => {
        const cbs = rafCallbacks;
        rafCallbacks = [];
        cbs.forEach((cb) => cb(16));
      };

      try {
        const el = createDictSearch("", 'data-d="3" data-o="1"');
        runRaf();
        scrollMock.mockClear();

        // 1. Typed search (normal motion): no scroll before fetch, smooth scroll after
        const form = el.querySelector<HTMLFormElement>("form.search-form")!;
        el.querySelector<HTMLInputElement>("input.input")!.value = "bellum";
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true })
        );

        expect(scrollMock).not.toHaveBeenCalled();

        pending[0].respond("<div>bellum</div>");
        await flush();
        runRaf();

        expect(scrollMock).toHaveBeenCalledTimes(1);
        expect(scrollMock).toHaveBeenLastCalledWith({
          top: expect.any(Number),
          behavior: "smooth",
        });

        // 2. Autocomplete pick (normal motion): no scroll before fetch, smooth scroll after
        scrollMock.mockClear();
        pickSuggestion(el, { word: "pax", lang: "La" });
        expect(scrollMock).not.toHaveBeenCalled();

        pending[1].respond("<div>pax</div>");
        await flush();
        runRaf();

        expect(scrollMock).toHaveBeenCalledTimes(1);
        expect(scrollMock).toHaveBeenLastCalledWith({
          top: expect.any(Number),
          behavior: "smooth",
        });

        // 3. Typed search with prefers-reduced-motion: reduce -> instant scroll after
        scrollMock.mockClear();
        reducedMotion = true;
        el.querySelector<HTMLInputElement>("input.input")!.value = "virtus";
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true })
        );
        expect(scrollMock).not.toHaveBeenCalled();

        pending[2].respond("<div>virtus</div>");
        await flush();
        runRaf();

        expect(scrollMock).toHaveBeenCalledTimes(1);
        expect(scrollMock).toHaveBeenLastCalledWith({
          top: expect.any(Number),
          behavior: "instant",
        });
      } finally {
        window.matchMedia = origMatchMedia;
        rafSpy.mockRestore();
      }
    });
  });

  describe("post-swap .inflected-hint save=1 synchronization", () => {
    const ZERO_RESULTS_PARTIAL = `
      <div class="no-results">
        <p>No dictionary entries found for "<strong>amavi</strong>".</p>
        <p class="no-results-sub inflected-hint">
          Exact headword search is active.
          <a href="/dicts?q=amavi&amp;d=2&amp;o=1" class="link">Enable inflected search</a> to find conjugated verbs and declined nouns.
        </p>
      </div>
    `;

    async function submitAndSettle(el: MorcusDictSearch, query = "amavi") {
      const form = el.querySelector<HTMLFormElement>("form.search-form")!;
      el.querySelector<HTMLInputElement>("input.input")!.value = query;
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    test("adds save=1 to a swapped .inflected-hint link when neither guest nor scoped, and is idempotent", async () => {
      window.history.replaceState(null, "", "/dicts?q=amo&d=2&o=0");
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(ZERO_RESULTS_PARTIAL),
      });

      const el = createDictSearch("", 'data-d="2" data-o="0"');
      await submitAndSettle(el);

      const hintLink =
        el.querySelector<HTMLAnchorElement>(".inflected-hint a")!;
      expect(hintLink.getAttribute("href")).toBe(
        "/dicts?q=amavi&d=2&o=1&save=1"
      );

      // Even if server markup already carried save=1, re-running does not duplicate it.
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        text: () =>
          Promise.resolve(
            ZERO_RESULTS_PARTIAL.replace("o=1", "o=1&amp;save=1")
          ),
      });
      await submitAndSettle(el);
      const hintLinkAfter =
        el.querySelector<HTMLAnchorElement>(".inflected-hint a")!;
      expect(hintLinkAfter.getAttribute("href")).toBe(
        "/dicts?q=amavi&d=2&o=1&save=1"
      );
    });

    test("leaves the hint without save=1 in guest mode, embedded=1, or lang= views", async () => {
      // 1. Guest mode (a.guest-return present)
      window.history.replaceState(null, "", "/dicts?q=amo&d=2&o=0");
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(ZERO_RESULTS_PARTIAL),
      });
      const guestEl = createDictSearch("", 'data-d="2" data-o="0"');
      guestEl
        .querySelector("form.search-form")!
        .insertAdjacentHTML(
          "beforeend",
          '<a class="guest-return" href="/dicts?q=amo">Restore saved</a>'
        );
      await submitAndSettle(guestEl);
      expect(
        guestEl
          .querySelector<HTMLAnchorElement>(".inflected-hint a")
          ?.getAttribute("href")
      ).toBe("/dicts?q=amavi&d=2&o=1");

      // 2. embedded=1 view
      document.body.innerHTML = "";
      window.history.replaceState(null, "", "/dicts?q=amo&d=2&o=0&embedded=1");
      const embeddedEl = createDictSearch("", 'data-d="2" data-o="0"');
      await submitAndSettle(embeddedEl);
      expect(
        embeddedEl
          .querySelector<HTMLAnchorElement>(".inflected-hint a")
          ?.getAttribute("href")
      ).toBe("/dicts?q=amavi&d=2&o=1");

      // 3. lang= view (popstate / word click stays in scope and fetches partial)
      document.body.innerHTML = "";
      window.history.replaceState(null, "", "/dicts?q=amo&d=2&o=0&lang=La");
      const langEl = createDictSearch(
        '<div class="entry-content"><span class="lsQuote">amavi</span></div>',
        'data-d="2" data-o="0"'
      );
      langEl.querySelector<HTMLElement>(".lat-word")!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(
        langEl
          .querySelector<HTMLAnchorElement>(".inflected-hint a")
          ?.getAttribute("href")
      ).toBe("/dicts?q=amavi&d=2&o=1");
    });

    test("a swap without a hint is a no-op and continues post-swap enhancement cleanly", async () => {
      window.history.replaceState(null, "", "/dicts?q=amo&d=2&o=1");
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        text: () =>
          Promise.resolve(
            '<article class="entry"><div class="entry-content"><p><span class="lsQuote">Gallia</span></p></div></article>'
          ),
      });
      const el = createDictSearch("", 'data-d="2" data-o="1"');
      await submitAndSettle(el, "bellum");
      // Wait for the post-swap rAF + timeout tokenization scheduled right after #syncInflectedHint()
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(el.querySelector(".inflected-hint")).toBeNull();
      expect(el.querySelector(".lat-word")?.textContent).toBe("Gallia");
    });
  });

  describe("build-versioned partial fetches", () => {
    afterEach(() => {
      delete document.documentElement.dataset.version;
    });

    test("the results fetch URL carries v=<data-version> while keeping the page URL unversioned", async () => {
      document.documentElement.dataset.version = "abc123";
      window.history.replaceState(null, "", "/dicts?q=amo&d=2&o=1");
      const el = createDictSearch("", 'data-d="2" data-o="1"');
      const form = el.querySelector<HTMLFormElement>("form.search-form")!;
      el.querySelector<HTMLInputElement>("input.input")!.value = "bellum";

      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(global.fetch).toHaveBeenCalledWith(
        "/dicts?q=bellum&format=partial&d=2&o=1&v=abc123",
        expect.anything()
      );
      expect(window.location.search).toBe("?q=bellum&d=2&o=1");
    });
  });

  describe("What's New pre-paint recording", () => {
    function readPrepaint(): Record<string, string> {
      return JSON.parse(
        localStorage.getItem("morcus_prepaint") ?? "{}"
      ) as Record<string, string>;
    }

    beforeEach(() => {
      localStorage.clear();
      document.documentElement.removeAttribute("data-wn-seen");
    });

    afterEach(() => {
      localStorage.clear();
      document.documentElement.removeAttribute("data-wn-seen");
    });

    test("records data-wn-seen from #whats-new[data-wn-date] on connect without modifying <html>", () => {
      window.history.replaceState(null, "", "/dicts");
      createDictSearch(
        '<p id="landing-welcome" class="landing-welcome">Welcome.</p>' +
          '<p id="whats-new" class="whats-new" data-wn-date="2026-10-25">New</p>'
      );
      expect(readPrepaint()["data-wn-seen"]).toBe("2026-10-25");
      expect(document.documentElement.hasAttribute("data-wn-seen")).toBe(false);
    });

    test("seeds data-wn-seen='0' on a quiet-period landing visit when <html> has no data-wn-seen", () => {
      window.history.replaceState(null, "", "/dicts");
      createDictSearch(
        '<p id="landing-welcome" class="landing-welcome">Welcome.</p>'
      );
      expect(readPrepaint()["data-wn-seen"]).toBe("0");
      expect(document.documentElement.hasAttribute("data-wn-seen")).toBe(false);
    });

    test("preserves an existing data-wn-seen attribute on <html> during a quiet-period landing visit", () => {
      localStorage.setItem(
        "morcus_prepaint",
        JSON.stringify({ "data-wn-seen": "2026-04-11" })
      );
      document.documentElement.setAttribute("data-wn-seen", "2026-04-11");
      window.history.replaceState(null, "", "/dicts");
      createDictSearch(
        '<p id="landing-welcome" class="landing-welcome">Welcome.</p>'
      );
      expect(readPrepaint()["data-wn-seen"]).toBe("2026-04-11");
    });

    test("leaves <html> and the banner alone when the landing page is swapped out by a search", async () => {
      document.documentElement.setAttribute("data-wn-seen", "0");
      window.history.replaceState(null, "", "/dicts");
      const el = createDictSearch(
        '<p id="landing-welcome" class="landing-welcome">Welcome.</p>' +
          '<p id="whats-new" class="whats-new" data-wn-date="2026-10-25">New</p>'
      );

      const form = el.querySelector<HTMLFormElement>("form.search-form")!;
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
      await new Promise((resolve) => setTimeout(resolve, 0));

      // The banner is additive: nothing hides the welcome line, so a Back to
      // the (banner-less) partial landing needs no fix-up on <html>.
      expect(document.documentElement.getAttribute("data-wn-seen")).toBe("0");
      expect(readPrepaint()["data-wn-seen"]).toBe("2026-10-25");
    });
  });

  describe("clear search button", () => {
    function createSearchWithClearButton(): MorcusDictSearch {
      const el = document.createElement(
        "morcus-dict-search"
      ) as MorcusDictSearch;
      el.innerHTML = `
        <form class="search-form" action="/dicts" method="GET">
          <div class="input-wrapper">
            <input type="text" name="q" id="dict-q" class="input" value="odore" />
            <span class="search-icon" aria-hidden="true" data-js-only></span>
            <button type="button" class="search-clear-btn" aria-label="Clear search" data-js-only></button>
            <button type="submit" class="search-btn" aria-label="Search" data-nojs-only></button>
            <ul id="dict-suggestions-list" class="suggestions" role="listbox" hidden data-js-only></ul>
          </div>
        </form>
        <output id="dict-results" class="results"><div>Results for odore</div></output>
      `;
      document.body.appendChild(el);
      return el;
    }

    test("clears input and suggestions, focuses input, and leaves URL, results, and fetch untouched", () => {
      window.history.replaceState(null, "", "/dicts?q=odore&d=an&o=1");
      const fetchMock = jest.fn();
      global.fetch = fetchMock;

      const el = createSearchWithClearButton();
      const input = el.querySelector<HTMLInputElement>("#dict-q")!;
      const clearBtn =
        el.querySelector<HTMLButtonElement>(".search-clear-btn")!;
      const results = el.querySelector<HTMLElement>("#dict-results")!;
      const originalResultsHtml = results.innerHTML;

      showSuggestions(el, [{ lang: "La", word: "odor" }]);
      expect(shownSuggestions(el)).toHaveLength(1);
      expect(suggestionsList(el).hidden).toBe(false);

      clearBtn.click();

      expect(input.value).toBe("");
      expect(shownSuggestions(el)).toEqual([]);
      expect(suggestionsList(el).hidden).toBe(true);
      expect(document.activeElement).toBe(input);
      expect(window.location.search).toBe("?q=odore&d=an&o=1");
      expect(results.innerHTML).toBe(originalResultsHtml);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test("prevents default on primary mousedown only", () => {
      const el = createSearchWithClearButton();
      const clearBtn =
        el.querySelector<HTMLButtonElement>(".search-clear-btn")!;

      const leftEvent = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      clearBtn.dispatchEvent(leftEvent);
      expect(leftEvent.defaultPrevented).toBe(true);

      const rightEvent = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 2,
      });
      clearBtn.dispatchEvent(rightEvent);
      expect(rightEvent.defaultPrevented).toBe(false);
    });
  });
});
