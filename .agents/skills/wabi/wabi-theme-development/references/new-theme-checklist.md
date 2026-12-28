# New theme checklist (palette-only or reuse existing effect)

## Paths (from Wabi repo root)

- Palette: `frontend/src/lib/theme/palettes.ts`
- Type + derive: `frontend/src/lib/theme/buildTokens.ts` (`BasePalette`, `buildTheme`)
- Registry: `frontend/src/lib/theme/themes.ts` (`ALL_PALETTES` → `THEMES`)
- Runtime CSS: `frontend/src/lib/theme/themeManager.ts` (usually no edit)
- Identity: `references/theme-identity-map.md` (update when adding)

## Do not touch unless asked

- `src-tauri/`, backend crates, deploy
- `tokens.css` global refactor (use `wabi-frontend-polish`)
- Detached effect lists in `Login.svelte` (login already uses full `ALL_PALETTES`)

## Skeleton (dark theme — must have ambient)

```typescript
export const myThemePalette: BasePalette = {
  id: 'my-theme',           // kebab-case; unique
  name: 'My Theme',         // product UI name
  description: 'One sentence: surface mood + motion.',
  bgBase: '#0a0a12',
  bgRaised: '#141428',
  bgSunken: '#05050a',
  bgPrimary: 'linear-gradient(160deg, #05050a 0%, #141428 100%)',
  textPrimary: '#e8e8ff',
  textSecondary: '#b0b0e0',
  textMuted: '#8888b0',
  accent: '#7c6af0',
  accentSecondary: '#a78bfa',
  statusOnline: '#22c55e',
  statusAway: '#f59e0b',
  statusBusy: '#ef4444',
  statusOffline: '#6b7280',
  success: '#22c55e',
  info: '#3b82f6',
  warning: '#f59e0b',
  danger: '#ef4444',
  ambient: {
    effect: 'constellations', // MUST be registered id — see identity map
    color: '#7c6af0',
    color2: '#a78bfa',        // if effect supports multi-color
    intensity: 0.55,
    size: 1,
    speed: 1,
    frostOpacity: 0.85,
    frostBlur: 10,
  },
};
```

**Never default new dark themes to `effect: 'none'`.** Only `wabi-ink`, `light`, `high-contrast`, `riso` and `khaoma` intentionally use none.

## Steps

1. **Uniqueness** — open identity map; pick accent + effect that don’t collide with blue family / nearest neighbor.
2. **Add palette** in `palettes.ts` next to peers.
3. **Append** to `ALL_PALETTES` array (the theme list) and to one group in `THEME_GROUPS` (`lib/theme/themePicker.ts`; a test fails when a theme is in none).
4. **Named export** in `themes.ts` (keeps direct imports working):
   ```typescript
   export const myThemeTheme = allThemes.find(t => t.id === 'my-theme')!;
   ```
   Note: `THEMES` already rebuilds from `ALL_PALETTES.map(buildTheme)` — export is convenience + consistency.
5. **If renaming an id**, add `THEME_ALIASES` entry so old prefs resolve.
6. **If ambient effect is brand-new**, stop — follow `new-effect-checklist.md` first (four wires).
7. **Give it a look** (DESIGN_CONTRACT §4.8), or it is only another color variant:
   - a drawing `frontend/scripts/look-art/<id>.js`; render it with `xvfb-run -a node scripts/render-look-art.mjs <id>`, which prints the `scene` pair;
   - `character` and `look: { side, stage, scene, paints }` on the palette;
   - the id in `LookCharacter` (`themeTypes.ts`), `LOOKS` and `SHEETS` (`looks.ts`) and `CHARACTER_METRICS` (`themePicker.ts`);
   - a block in `styles/character.css`, a sheet `styles/looks/<id>.css`, the title face in `styles/looks/faces.css`, the `--tp-art` line in `settings-appearance.css`;
   - a light theme also goes in the boot list in `src/app.html`;
   - what moves in the picture: a few shader lines in `frontend/src/lib/effects/sceneMotion.ts`, in the picture's own 1920 × 1200 pixels, the same numbers the drawing uses. Slow. Keep things that have a shape in one piece (`whole()`), and do not sample beyond the edge of the picture, which smears.
   `bun test src/lib/theme/looks.test.ts` fails until all of it is there and the text reads over the picture.
8. **Update** the `theme-identity-map.md` row.
9. **Verify:**
   ```bash
   cd frontend && bun run check
   STATIC_BUILD=1 bun run build
   rg "id: 'my-theme'|myThemePalette" src/lib/theme
   ```
10. Visual: a real browser, or Chromium with a graphics card behind it (`headless: false` with `--headless=new --use-gl=angle --use-angle=gl-egl`) on the `/showcase` route, where a theme picked in Settings now really paints. Headless Chromium without one cannot paint the moving pictures.
11. Deploy only on explicit user “deploy” — use deploy skills, not this checklist.

## Contrast

Check roughly WCAG AA (4.5:1) for `bgBase` vs `textPrimary` and usable accent on `bgBase`.

## Settings / cards

No Appearance code required for a new preset if it lands in `ALL_PALETTES` / `THEMES`. Cards derive accent from theme. If Custom card or Tune theme regresses, see `settings-taste-rules.md`.
