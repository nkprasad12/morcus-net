import type { ApiCallData } from "@/web/telemetry/telemetry";
import {
  hasBotHeaders,
  isBotRequest,
  TrafficCounterAccumulator,
} from "@/web/telemetry/traffic_counters";

const MODERN_CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const ANCIENT_CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/48.0.2564.116 Safari/537.36";
const SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15";

function v2Call(
  extras: Record<string, unknown>,
  overrides: Partial<ApiCallData> = {}
): ApiCallData {
  return {
    name: "/dicts",
    status: 200,
    latencyMs: 12,
    userAgent: MODERN_CHROME_UA,
    extras: { ui: "v2", ...extras },
    ...overrides,
  };
}

describe("hasBotHeaders and isBotRequest", () => {
  it("ignores header coherence rules when extras.ui is not v2", () => {
    expect(
      hasBotHeaders({
        name: "/dicts",
        status: 200,
        latencyMs: 5,
        userAgent: ANCIENT_CHROME_UA,
      })
    ).toBe(false);
    expect(
      hasBotHeaders({
        name: "/dicts",
        status: 200,
        latencyMs: 5,
        userAgent: MODERN_CHROME_UA,
        extras: { noAcceptLang: true, noChUa: true },
      })
    ).toBe(false);
  });

  it("flags fetchMode without fetchSite, but allows both or fetchSite-only WebViews", () => {
    expect(hasBotHeaders(v2Call({ fetchMode: "navigate" }))).toBe(true);
    expect(
      hasBotHeaders(v2Call({ fetchMode: "navigate", fetchSite: "   " }))
    ).toBe(true);
    expect(
      hasBotHeaders(v2Call({ fetchMode: "navigate", fetchSite: "none" }))
    ).toBe(false);
    // In-app WebViews sometimes send Sec-Fetch-Site without Sec-Fetch-Mode.
    expect(hasBotHeaders(v2Call({ fetchSite: "cross-site" }))).toBe(false);
    // Whitespace-only fetchMode is treated as absent.
    expect(hasBotHeaders(v2Call({ fetchMode: "   " }))).toBe(false);
  });

  it("allows noChUa alone when Sec-Fetch headers are both present", () => {
    expect(
      hasBotHeaders(
        v2Call({ fetchMode: "navigate", fetchSite: "none", noChUa: true })
      )
    ).toBe(false);
  });

  it("flags missing Sec-Fetch-* combined with noAcceptLang or noChUa", () => {
    expect(
      hasBotHeaders(v2Call({ noAcceptLang: true }, { userAgent: SAFARI_UA }))
    ).toBe(true);
    expect(hasBotHeaders(v2Call({ noChUa: true }))).toBe(true);
    expect(hasBotHeaders(v2Call({ noAcceptLang: true, noChUa: true }))).toBe(
      true
    );
  });

  it("flags Chrome < 76 without Sec-Fetch-* while allowing non-Chrome or Chrome >= 76", () => {
    expect(hasBotHeaders(v2Call({}, { userAgent: ANCIENT_CHROME_UA }))).toBe(
      true
    );
    expect(
      hasBotHeaders(
        v2Call(
          {},
          {
            userAgent:
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/76.0.3809.100 Safari/537.36",
          }
        )
      )
    ).toBe(false);
    expect(hasBotHeaders(v2Call({}, { userAgent: SAFARI_UA }))).toBe(false);
    expect(hasBotHeaders(v2Call({}, { userAgent: undefined }))).toBe(false);
  });

  it("combines crawler UA checks with header checks in isBotRequest", () => {
    expect(
      isBotRequest(
        v2Call(
          { fetchMode: "navigate", fetchSite: "none" },
          { userAgent: "Googlebot/2.1" }
        )
      )
    ).toBe(true);
    expect(
      isBotRequest(v2Call({ fetchMode: "navigate", fetchSite: "none" }))
    ).toBe(false);
  });
});

describe("TrafficCounterAccumulator", () => {
  it("counts header-flagged bots as bot/botHeavy and excludes them from ApiCalls", () => {
    const acc = new TrafficCounterAccumulator();

    // Human request
    expect(
      acc.record(v2Call({ fetchMode: "navigate", fetchSite: "same-origin" }))
    ).toBe(true);

    // Light bot caught by partial Sec-Fetch-*
    expect(
      acc.record(v2Call({ fetchMode: "navigate" }, { latencyMs: 5 }))
    ).toBe(false);

    // Heavy bot caught by missing Sec-Fetch-* + noAcceptLang
    expect(
      acc.record(
        v2Call(
          { noAcceptLang: true },
          {
            name: "/externalReader",
            params: { url: "https://example.com" },
            latencyMs: 20,
          }
        )
      )
    ).toBe(false);

    const { snapshot } = acc.takeWindow();
    expect(snapshot).toEqual({
      humanRequests: 1,
      humanLatencyMs: 12,
      botRequests: 2,
      botLatencyMs: 25,
      botHeavyRequests: 1,
      botHeavyLatencyMs: 20,
    });
  });
});
