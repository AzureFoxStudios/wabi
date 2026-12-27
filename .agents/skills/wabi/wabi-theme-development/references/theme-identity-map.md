# Theme identity map (disk truth)

Regenerate from `palettes.ts` + `AmbientBackground.svelte` when adding themes.
Repo root: `<wabi-root>` (or `$WABI_ROOT`).

## 23 presets

Every one but Wabi Ink and High Contrast is a **look**: material, title face and scenery in `styles/looks/<character>.css`, listed in `lib/theme/looks.ts` (rules: DESIGN_CONTRACT §4.8). Newer looks are in `lookPalettes.ts`, the rest in `palettes.ts`.

| UI name | palette `id` | ambient `effect` | Signature | Notes |
|---|---|---|---|---|
| Wabi Ink | `wabi-ink` | `none` | Washi grain, one gold brush stroke, Shippori Mincho | Default. Not a look: no downloads (`styles/ink.css`) |
| Daylight | `light` | `none` | Window light and leaf shadows on paper; the selected row is a paper slip | No ambient OK (readability) |
| Midnight Violet | `dark` | `constellations` | Page of a star atlas: rings, constellations, graduated edge |  |
| Midnight Blue | `blue` | `cyberpunk-grid` | Sonar room: depth chart, corner marks, Chakra Petch | Blue family #1 |
| High Contrast | `high-contrast` | `none` | Pure black + electric amber | A11y; never a look, no ambient |
| Forest | `forest` | `fireflies` | Firs in mist, leaf-shaped keys and faces, canopy trim, Young Serif |  |
| Embers | `ember` | `embers` | Charcoal with fire in the cracks, hot-iron row, Zilla Slab | Two-tone color/color2 |
| Sakura | `sakura` | `sakura` | Cherry branches at dusk, garland trim, Kaisei Decol | Uniqueness bar (motion) |
| Space | `space` | `stars` | Ringed planet, orbit-ring faces with a moon, Michroma | Not constellations |
| Joker | `joker` | `joker` | Red/blue swirl, thick card edges, suits trim, Pixelify | Character is `pixel`. **Never label Balatro** |
| The Spire | `spire` | `spire` | Lit tower and climb map, banner row, gold frames, Cinzel |  |
| Matrix | `matrix` | `matrix` | Phosphor terminal: inverse row, scan lines, VT323 | Uniqueness bar (glyphs) |
| Warp Speed | `warp` | `warp` | Star streaks, everything leans, Exo 2 italic | Blue family #2 |
| Storm | `storm` | `storm` | Weather chart: isobars, fronts, rain on steel, Barlow Condensed | Blue family #3 |
| Synapse | `synapse` | `synapse` | Stained neurons, signal on the row, Comfortaa | Blue family #4 |
| Longcat | `longcat` | `longcat` | A very long cat, ears on every face, paw row, Mochiy Pop One | Playful neon pink/cyan |
| Diamonds | `diamonds` | `shimmer` | Cut stones on velvet, facets, octagon faces, Bodoni Moda |  |
| Frutiger Aero | `aero` | `bubbles` | Glass, sky and grass, Open Sans | `glass`, light |
| Grunge | `grunge` | `dust` | Torn paper, tape, grit, Anton + Special Elite | `grit` |
| Riso Zine | `riso` | `none` | Two misregistered inks, halftone, Dela Gothic One + Space Mono | `print`, light |
| Loy Krathong · ลอยกระทง | `krathong` | `lanterns` | Full moon over the river, floating krathong, Fahkwang | `night`, Thai |
| Pha Khao Ma · ผ้าขาวม้า | `khaoma` | `none` | Woven check cloth, fringe, Mali | `cloth`, light, Thai |
| Ngan Wat · งานวัด | `nganwat` | `fireworks` | Temple fair at night, Ferris wheel, bulbs, Pattaya | `neon`, Thai |

Aliases (old stored ids → current): see `THEME_ALIASES` in `themes.ts` (`midnight-blue`→`blue`, etc.).

## Registered ambient effects

| effect id | class | file | notes |
|-----------|-------|------|--------|
| `constellations` | ConstellationsEffect | `constellations.ts` | |
| `synapse` | SynapseEffect | `synapse.ts` | |
| `stars` | StarsEffect | `stars.ts` | lifecycle fade-in/out |
| `sakura` | SakuraEffect | `sakura.ts` | |
| `embers` | EmbersEffect | `embers.ts` | prefer sprite cache |
| `fireflies` | FirefliesEffect | `fireflies.ts` | forest |
| `cyberpunk-grid` | CyberpunkGridEffect | `cyberpunk-grid.ts` | |
| `storm` | StormEffect | `storm.ts` | |
| `joker` | JokerEffect | `balatro.ts` | file name legacy; id=`joker` |
| `spire` | SpireEffect | `spire.ts` | 2D; stars turning around the tower's tip, own sky and ridge without a look |
| `warp` | WarpEffect | `warp.ts` | 2D streaks from one point ahead |
| `matrix` | MatrixRainEffect | `matrix.ts` | glitch-flicker via color2 |
| `longcat` | LongcatEffect | `longcat.ts` | 2D striped tail that follows its own path |
| `shimmer` | ShimmerEffect | `shimmer.ts` | Diamonds; gem sprites + glint band |
| `bubbles` | BubblesEffect | `bubbles.ts` | Frutiger Aero |
| `dust` | DustEffect | `dust.ts` | Grunge |
| `lanterns` | LanternsEffect | `lanterns.ts` | Loy Krathong |
| `fireworks` | FireworksEffect | `fireworks.ts` | Ngan Wat |
| `none` | — | — | skip canvas |

Shared helpers: `webgl.ts`, `cpu.ts` (not effects).

## Uniqueness glance test

Before shipping a palette, answer:

1. **Accent family** — does it collide with nearest neighbor? (especially blue/cyan/indigo cluster)
2. **Motion language** — grid vs rain vs petals vs rising sparks vs radial streaks vs neural pulses vs stars breath
3. **Surface temperature** — warm ash / cold void / parchment / pure black / emerald

Fail if two dark themes share both a similar accent *and* a similar ambient.

## Blue family split (mandatory)

| id | must read as |
|----|----------------|
| `blue` | submerged navy + neon **grid** |
| `warp` | **outward streaks**, calm center |
| `storm` | **overcast** steel, muted pulses |
| `synapse` | **neural** cyan/indigo network |
| `space` | near-black void + **stars** only (no grid) |

## Pending vs live

Code may be ahead of <host> binary. Skill encodes **repo contracts**. Do not claim “live on wabi.chat” without bake+deploy proof. Deploy is out of scope for this skill.
