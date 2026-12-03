# Phase 2 H — editorial themes and contrast

**Status: PASS WITH LIMITATIONS**

## Themes

| Requested | Theme | Note |
| --- | --- | --- |
| Professional Light | Light | existing, look unchanged |
| Professional Dark | Default and Dark | existing, unchanged |
| Midnight / Presentation | Midnight | new, `archflow-midnight` |
| Minimal Monochrome | Monochrome | new, `archflow-mono` |

Blueprint and High contrast remain. The default engine document is byte-identical, and no golden display list changed.

## Persistence

Canonical minor 4 adds optional `presentation { theme, dimInactive }`. Download JSON writes it when it differs from the default; opening that file restores it. Nothing is stored in the browser, so reloading the page returns to the default.

## Contrast checks

`renderer-adapter/src/contrast.ts` checks only what the document uses, against the effective background: titles, subtitles, connector and packet labels, timer text, connectors, arrowheads, async links, warning and down rings, the highlight outline (3:1 or 4.5:1 as WCAG 2 requires) and component outlines (info). It reports the two colours, the ratio, the minimum and a suggestion. It never changes a colour.

Findings on the order-flow fixture:

| Theme | Findings |
| --- | --- |
| Default, Dark | 3 subtitle warnings (3.22 to 4.24) |
| Light | 4 subtitle, 6 packet label on the engine's dark chip (2.08 to 3.52), 2 outline notes |
| Blueprint | 2 subtitle warnings |
| High contrast, Midnight, Monochrome | none |

**Decision for the owner:** these are real engine colours, so the default look now shows readability warnings on almost every document. Correcting Default would change goldens; correcting Light would change its look. Neither was done without approval.

## Tests

`contrast.test.ts`, extended `themes.test.ts`, and the existing browser test, which confirms that the engine paints the new palettes. `story.browser.test.ts` switches themes and restores one from a saved file.

## Limitations

- Fixed engine colours (packet chip, port dots, timer ring, note cards) cannot be themed, so Monochrome is not strictly greyscale.
- Dimmed components, overlaps between elements and note cards are not checked.
- With the current highlight colours the highlight finding cannot trigger.
- No new shadow or typography properties beyond what the engine's design systems offer; selection and error colours of the page itself are unchanged.
