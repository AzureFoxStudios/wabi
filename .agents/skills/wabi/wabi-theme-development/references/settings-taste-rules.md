# Settings taste rules (Appearance)

Durable UX rules for theme-related Settings. Not a ship log.

## Files

- `frontend/src/lib/components/settings/AppearanceSettingsTab.svelte`
- `frontend/src/styles/components/settings-appearance.css`
- Customizer / effects: `ThemeCustomizer.svelte`, `effects/EffectsTab.svelte`
- Preview: `ThemePreview.svelte` (derive from real theme colors)

The contract is `docs/design/DESIGN_CONTRACT.md` §8.9; this is the short version.

## Hierarchy

Somebody who wants a simple theme picks one and is done. Everything finer is one step away.

1. **On show:** six themes (`FRONT_THEME_IDS`), always with the worn one and "Your own". Trying another theme never takes a card off the row.
2. **Folded below them:** "17 more themes", in groups named after what a person looks for (`THEME_GROUPS`; every theme is in exactly one).
3. **Under the themes:** Theme background (Moving / Still / Plain), then the disclosures "Fine-tune the moving background" and "Customize theme", then "Start over".
4. **Other parts of the page** (the strip under its name): Reading, Chat & profiles, Effects.

- A new control goes in the part it is about, not in a new section at the end. A page with more than about one screen of different topics gets parts (`SETTINGS_PARTS`); a long list of one kind of row gets `SettingsFold`.
- What is not on show stays mounted, and "Search settings" must reach it: add the search entry with its `part`.
- What an effect needs (sliders, colors) shows while that effect is on.

## Theme cards

- The preview is drawn from the theme's own roles (`themePreviewStyle`), its own title face and a thumbnail of its own picture. No colors picked for the card.
- Active: outline + SVG check before the name.
- Names wrap; they are never cut off.

## Controls

| Kind | UI |
|------|-----|
| 2–4 fixed options | **Segmented** pill buttons |
| Boolean | Toggle |
| Long / dynamic lists | Select OK |

## Copy

Human language descriptions (“How tightly messages pack together”), not telegraphic labels only (“Spacing density”).

## Preview fidelity

- Surfaces from the actual theme, not generic gray panels.
- Badges/status from theme success/danger tokens — no hard-coded Discord greens/reds that fight the palette.
- Prefer showing ambient influence where possible (frosted surfaces over canvas).

## Login coupling (related, not Settings)

- Login and boot wear the theme the person selected (Wabi Ink before one is). Never a random palette or a detached list of effects.

## Do not confuse

**Settings polish ≠ new theme content.** Layout/copy changes do not add palettes. If asked “did themes ship?”, check `ALL_PALETTES` + effect registry + binary bake — not Appearance CSS alone.
