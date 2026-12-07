/**
 * SSR & progressive-enhancement conformance for corpus. The harness, and what it
 * checks, is described in `testing/ssr_conformance_harness.ts`.
 *
 * @jest-environment jsdom
 */

import { describeSsrConformance } from "@/web/ui/testing/ssr_conformance_harness";
import { buildCorpusFixtures } from "@/web/ui/testing/ssr_fixtures";

jest.mock("@/web/ui/shell/asset_manifest.server", () => ({
  getV2AssetHref: (name: string) => `/assets/${name}`,
  getV2CriticalCss: () => "body{background-color:var(--bg)}",
  getV2CriticalJs: () => "/* critical js */",
}));

jest.mock("@/web/ui/reader/reader_loader.server", () =>
  jest.requireActual("@/web/ui/testing/mock_reader_loader")
);

describeSsrConformance("corpus", {
  fixtures: buildCorpusFixtures,
  // 4 instances, 56 sweep activations after removing the inline syntax guide.
  floors: {
    sweptInstances: 3,
    sweepActivations: 50,
    bundleFailureActivations: 50,
  },
});
