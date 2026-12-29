/**
 * Server renderer for the **Texts** section tab bar
 * (**Library · Experimental · Custom**).
 *
 * The top-bar **Texts** link (`page_shell.server.ts`) leads to this section;
 * each of its three pages renders this bar at the top of its content:
 * `/library` (`library.server.ts`), `/experimentalTexts`, and the `/externalReader`
 * landing view (`external.server.ts`). Styled in `library/library.css`, which
 * `app.css` imports for every page.
 *
 * Plain links, so it works without JavaScript.
 */

import {
  html,
  joinHtml,
  raw,
  type SafeHtml,
} from "@/web/ui/core/dom/html.common";
import {
  TEXTS_TABS,
  type TextsTabId,
  type TextsTabSpec,
} from "@/web/ui/shell/texts_tabs.common";

function renderTab(spec: TextsTabSpec, isActive: boolean): SafeHtml {
  // Spelled out so `css_audit_conformance.test.ts` can match the classes.
  const linkAttrs = isActive
    ? 'class="texts-tab active" aria-current="page"'
    : 'class="texts-tab"';
  return html`<a href="${spec.href}" ${raw(linkAttrs)}
    ><span class="texts-tab-label">${spec.label}</span></a
  >`;
}

/**
 * Renders the **Texts** section tab bar with `activeTab` highlighted and
 * marked `aria-current="page"`.
 */
export function renderTextsTabBar(activeTab: TextsTabId): SafeHtml {
  const tabs = TEXTS_TABS.map((spec) => renderTab(spec, spec.id === activeTab));
  return html`<nav class="texts-tabs" aria-label="Texts">
    ${joinHtml(tabs)}
  </nav>`;
}
