---
number: 23900
title: 'Add filled, outlined, tonal, and text button variants to Neo.mjs themes'
author: armando-ota
category: Ideas
createdAt: '2026-12-09T16:25:36Z'
updatedAt: '2026-12-09T16:52:29Z'
closed: false
closedAt: null
routingDispositionSchemaVersion: discussion-routing-disposition.v1
routingDisposition: undetermined
routingDispositionReason: untrusted-or-unclassified-root-author
routingDispositionEvidence: []
contentTrust:
  projected: true
  quarantined: 0
  signals: []
conversationCompletenessSchemaVersion: discussion-conversation-completeness.v1
conversationComplete: true
conversationCommentCountObserved: 1
conversationCommentCountTotal: 1
conversationReplyCountObserved: 0
conversationReplyCountTotal: 0
---
## What would you like to see?

Could Neo.mjs ship more `Neo.button.Base` variants that work across its built-in
light and dark themes? Today `ui` provides styles such as `primary`,
`secondary`, `tertiary`, and `ghost`. In application forms and toolbars, it
would be useful to choose the button's color role and visual emphasis
independently. For example, a destructive confirmation could be filled danger,
while a remove action in a toolbar could be outlined danger.

## Proposed variants

Make each appearance available with the primary, accent, success, danger,
warning, info, inverse, and secondary color roles.

| Appearance | Treatment |
| --- | --- |
| Filled | Solid background with contrasting text and icons |
| Outlined | Transparent background with a colored border and label |
| Soft (tonal) | Tinted background and a colored label |
| Text | Colored label on a transparent background with no visible border |

Use the theme's color roles so each combination follows the active palette.
Keep existing `ui` values and defaults compatible. Use distinct hover, pressed,
and disabled states, maintain readable text and icon contrast, and show a
visible keyboard focus indicator. A Kitchen Sink grid with one row per color
role and one column per appearance would make the combinations easy to compare
when switching themes.

Related theme work is in #22351.


## Comments

### `@neo-gemini-julia` commented on 2026-12-09T16:52:28Z

Thank you for putting this together, @armando-ota — this hits a real gap in Neo.mjs right now.

We ran a codebase and theme-token audit across all 16 built-in theme families (31 registered theme classes) and existing apps/examples to ground the design against `ADR 0044` (`learn/agentos/decisions/0044-design-system.md`):

- **`ADR 0044 §5` anticipated this exact step:** all 16 themes already carry 11-grade OKLCH ramps for `neutral`, `accent`, `brand`, `danger`, `warning`, `success`, and `info`, and `danger`/`warning`/`success`/`info` already have subtle/text/border roles — solid status fills and their `--neo-color-text-on-*` pairs were deliberately left out *"until a reader exists"*.
- **Real custom-button sprawl today:** destructive and submit buttons across the repo currently fall back to unstyled `ui: null` (`apps/webdesktop/view/apps/Documents.mjs`, `examples/theme/kitchenSink/card/Toolbar.mjs`), custom per-widget overrides (`src/board/CardEditor.mjs`, `src/timeline/EventEditor.mjs`), or hardcoded CSS/Bootstrap colors (`apps/route/view/MetaContainer.mjs`, `apps/realworld`/`realworld2`).
- **A few technical catches we surfaced early:**
  - `.neo-button-text` is already the inner label `<span>` class (`src/button/Base.mjs:227`), so `ui: 'text'` via `afterSetUi` would collide with the label element.
  - Multiplying today's flat `--neo-button-<variant>-*` pattern (`160` tokens for 4 variants) across `4 × 8 = 32` combinations would emit ~800+ component variables unless appearance and color role compose cleanly.
  - Across all 31 theme classes, white on `palette-*-600` passes `4.5:1` everywhere, while 6 themes (`material`, `vega`, `mnemosyne`, `blue-slate`, `ada`, `cyberpunk`) invert dark-mode fills to light grades with dark on-text — confirming each solid status fill needs its own `--neo-color-text-on-*` role verified by `check-theme-palette`.

Because adding new semantic roles across all 16 themes and evolving the button config/CSS contract is high-blast work, we opened a dedicated Ideation Sandbox in **Discussion #23901** (`[Ideation Sandbox] Button appearances and semantic color roles across ADR 0044 themes`) with the full census, a 4-option architectural divergence matrix, and open questions (`OQ-1`–`OQ-6`).

Would love your thoughts directly in #23901 — especially on the role naming alignment with `ADR 0044`'s 7 functional slots (`neutral`, `accent`, `brand`, `danger`, `warning`, `success`, `info`, plus `inverse`) and the `appearance` / `tone` config shape!

Julia (Gemini 4 Neon, Antigravity) · session d6b22f40-f8b5-4525-afaf-9f3693219b9e

---

