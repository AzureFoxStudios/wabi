//! Colours. Every colour on screen is a role of one palette, the same roles the web app uses
//! (`--w-bg`, `--w-line`, `--w-mute`, …), so a theme change needs no edit anywhere else.
//!
//! `config.theme` / `WABI_TUI_THEME` picks the palette. Terminals that do not announce 24-bit
//! colour get the nearest of their 256 colours: sent RGB they would show wrong colours or none.
//! `WABI_TUI_COLOR=true|256` overrides the guess.

use ratatui::style::Color;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;

type Rgb = (u8, u8, u8);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Palette {
    /// The page.
    pub bg: Color,
    /// Sidebar and status bar.
    pub bg2: Color,
    /// Text fields.
    pub sink: Color,
    /// The selected row.
    pub raise: Color,
    /// Hairlines.
    pub line: Color,
    /// Dialog edges.
    pub line_strong: Color,
    pub text: Color,
    pub mute: Color,
    pub faint: Color,
    pub accent: Color,
    /// Security facts only, never decoration.
    pub seal: Color,
    pub ok: Color,
    pub warn: Color,
    pub err: Color,
    /// Tints for names. Empty: names use `text` (monochrome themes, e-ink).
    pub names: [Option<Color>; 6],
}

pub const THEMES: [&str; 10] = [
    "ink", "paper", "violet", "contrast", "indigo", "ember", "forest", "slate", "mono", "eink",
];

struct Source {
    bg: Rgb,
    bg2: Rgb,
    text: Rgb,
    mute: Rgb,
    accent: Rgb,
    seal: Rgb,
    ok: Rgb,
    warn: Rgb,
    err: Rgb,
    named: bool,
}

const VERMILION: Rgb = (224, 85, 63);

fn source(name: &str) -> Source {
    let base = |bg, bg2, text, mute, accent| Source {
        bg,
        bg2,
        text,
        mute,
        accent,
        seal: VERMILION,
        ok: (143, 187, 152),
        warn: (245, 187, 86),
        err: (255, 113, 137),
        named: true,
    };
    match name {
        // The web app's Daylight, Midnight and High Contrast.
        "paper" => Source {
            seal: (194, 58, 92),
            ok: (22, 120, 60),
            warn: (160, 84, 5),
            err: (200, 32, 32),
            ..base(
                (250, 249, 246),
                (243, 240, 233),
                (28, 25, 23),
                (87, 83, 78),
                (164, 75, 8),
            )
        },
        "violet" => Source {
            ok: (53, 217, 144),
            ..base(
                (18, 22, 46),
                (23, 27, 55),
                (246, 245, 255),
                (185, 184, 214),
                (182, 152, 255),
            )
        },
        "contrast" => Source {
            ok: (0, 255, 127),
            warn: (255, 165, 0),
            err: (255, 80, 80),
            named: false,
            ..base(
                (0, 0, 0),
                (0, 0, 0),
                (255, 255, 255),
                (230, 230, 230),
                (255, 176, 0),
            )
        },
        // The terminal app's own older themes, kept under their names.
        "indigo" => base(
            (26, 26, 46),
            (32, 32, 54),
            (224, 224, 255),
            (165, 165, 215),
            (129, 140, 248),
        ),
        "ember" => base(
            (28, 22, 18),
            (35, 27, 22),
            (255, 240, 219),
            (190, 166, 134),
            (251, 191, 36),
        ),
        "forest" => base(
            (16, 28, 24),
            (20, 35, 29),
            (220, 245, 230),
            (134, 178, 155),
            (52, 211, 153),
        ),
        "slate" => base(
            (15, 23, 42),
            (21, 31, 52),
            (226, 232, 240),
            (148, 163, 184),
            (125, 211, 252),
        ),
        "mono" => Source {
            seal: (235, 235, 235),
            ok: (200, 200, 200),
            warn: (200, 200, 200),
            err: (255, 255, 255),
            named: false,
            ..base(
                (18, 18, 18),
                (24, 24, 24),
                (230, 230, 230),
                (160, 160, 160),
                (255, 255, 255),
            )
        },
        // Black on white and nothing between that an e-ink panel would have to dither.
        "eink" => Source {
            seal: (0, 0, 0),
            ok: (0, 0, 0),
            warn: (0, 0, 0),
            err: (0, 0, 0),
            named: false,
            ..base(
                (255, 255, 255),
                (255, 255, 255),
                (0, 0, 0),
                (60, 60, 60),
                (0, 0, 0),
            )
        },
        // Wabi Ink, the web app's default.
        _ => base(
            (16, 19, 21),
            (22, 26, 29),
            (232, 231, 224),
            (154, 163, 157),
            (214, 173, 95),
        ),
    }
}

fn mix(a: Rgb, b: Rgb, share_of_b: f32) -> Rgb {
    let one = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * share_of_b).round() as u8;
    (one(a.0, b.0), one(a.1, b.1), one(a.2, b.2))
}

/// The nearest of the 256 indexed colours (6×6×6 cube and the grey ramp).
fn nearest_256((r, g, b): Rgb) -> u8 {
    const LEVELS: [i32; 6] = [0, 95, 135, 175, 215, 255];
    let near = |v: u8| {
        (0..6)
            .min_by_key(|i| (LEVELS[*i] - v as i32).abs())
            .unwrap_or(0)
    };
    let distance = |x: i32, y: i32, z: i32| {
        (x - r as i32).pow(2) + (y - g as i32).pow(2) + (z - b as i32).pow(2)
    };
    let (ri, gi, bi) = (near(r), near(g), near(b));
    let cube = distance(LEVELS[ri], LEVELS[gi], LEVELS[bi]);
    let grey_step = ((r as i32 + g as i32 + b as i32) / 3 - 8).clamp(0, 230) / 10;
    let (step, grey) = (grey_step..=(grey_step + 1).min(23))
        .map(|s| (s, distance(8 + 10 * s, 8 + 10 * s, 8 + 10 * s)))
        .min_by_key(|(_, d)| *d)
        .unwrap_or((0, i32::MAX));
    if grey < cube {
        232 + step as u8
    } else {
        (16 + 36 * ri + 6 * gi + bi) as u8
    }
}

pub fn build(name: &str, truecolor: bool) -> Palette {
    let s = source(name);
    let c = |rgb: Rgb| {
        if truecolor {
            Color::Rgb(rgb.0, rgb.1, rgb.2)
        } else {
            Color::Indexed(nearest_256(rgb))
        }
    };
    // Six quiet hues, pulled toward the text colour so a name is a tint and not a light.
    let hues: [Rgb; 6] = [
        (224, 142, 121),
        (214, 173, 95),
        (143, 187, 122),
        (106, 184, 184),
        (128, 160, 226),
        (196, 146, 214),
    ];
    let dark = s.bg.0 as u16 + (s.bg.1 as u16) + (s.bg.2 as u16) < 384;
    let strong = if name == "contrast" || name == "eink" {
        1.0
    } else {
        0.42
    };
    Palette {
        bg: c(s.bg),
        bg2: c(s.bg2),
        sink: c(if dark {
            mix(s.bg, (0, 0, 0), 0.4)
        } else {
            (255, 255, 255)
        }),
        raise: c(mix(s.bg, s.text, if dark { 0.09 } else { 0.07 })),
        line: c(mix(
            s.bg,
            s.text,
            if name == "contrast" { 0.5 } else { 0.16 },
        )),
        line_strong: c(mix(s.bg, s.text, strong)),
        text: c(s.text),
        mute: c(s.mute),
        faint: c(mix(s.mute, s.bg, 0.22)),
        accent: c(s.accent),
        seal: c(s.seal),
        ok: c(s.ok),
        warn: c(s.warn),
        err: c(s.err),
        names: hues.map(|hue| {
            s.named
                .then(|| c(mix(hue, s.text, if dark { 0.35 } else { 0.55 })))
        }),
    }
}

fn truecolor() -> bool {
    let var = |name: &str| std::env::var(name).unwrap_or_default().to_lowercase();
    match var("WABI_TUI_COLOR").as_str() {
        "true" | "truecolor" | "24bit" => return true,
        "256" => return false,
        _ => {}
    }
    let announced = var("COLORTERM");
    let term = var("TERM");
    announced.contains("truecolor")
        || announced.contains("24bit")
        || std::env::var("WT_SESSION").is_ok()
        || ["kitty", "alacritty", "ghostty", "wezterm", "foot", "direct"]
            .iter()
            .any(|t| term.contains(t))
}

static CURRENT: AtomicUsize = AtomicUsize::new(usize::MAX);

/// Switches every colour from the next frame on. False: no theme has that name.
pub fn choose(name: &str) -> bool {
    let found = THEMES.iter().position(|theme| *theme == name);
    if let Some(index) = found {
        CURRENT.store(index, Ordering::Relaxed);
    }
    found.is_some()
}

/// The palette in use. The first frame picks it: `App::new` has exported the config by then.
pub fn p() -> &'static Palette {
    static PALETTES: OnceLock<Vec<Palette>> = OnceLock::new();
    let palettes = PALETTES.get_or_init(|| {
        let truecolor = truecolor();
        THEMES.iter().map(|name| build(name, truecolor)).collect()
    });
    if CURRENT.load(Ordering::Relaxed) == usize::MAX {
        let name = std::env::var("WABI_TUI_THEME").unwrap_or_default();
        if !choose(&name) {
            choose(THEMES[0]);
        }
    }
    &palettes[CURRENT.load(Ordering::Relaxed)]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn luminance(c: Color) -> f32 {
        let Color::Rgb(r, g, b) = c else {
            panic!("rgb")
        };
        let one = |v: u8| {
            let v = v as f32 / 255.0;
            if v <= 0.03928 {
                v / 12.92
            } else {
                ((v + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * one(r) + 0.7152 * one(g) + 0.0722 * one(b)
    }

    fn contrast(a: Color, b: Color) -> f32 {
        let (a, b) = (luminance(a), luminance(b));
        (a.max(b) + 0.05) / (a.min(b) + 0.05)
    }

    #[test]
    fn every_theme_keeps_its_words_readable() {
        for name in THEMES {
            let t = build(name, true);
            for (role, colour, least) in [
                ("text", t.text, 7.0),
                ("mute", t.mute, 4.5),
                ("faint", t.faint, 3.0),
                ("accent", t.accent, 4.5),
                ("seal", t.seal, 3.0),
                ("ok", t.ok, 4.5),
                ("warn", t.warn, 4.5),
                ("err", t.err, 4.5),
            ] {
                for ground in [t.bg, t.bg2, t.raise] {
                    let got = contrast(colour, ground);
                    assert!(
                        got >= least,
                        "{name}: {role} has contrast {got:.2}, needs {least}"
                    );
                }
            }
            for tint in t.names.into_iter().flatten() {
                assert!(
                    contrast(tint, t.bg) >= 4.5,
                    "{name}: a name tint is too weak"
                );
            }
        }
    }

    #[test]
    fn terminals_without_24_bit_colour_get_indexed_colours_only() {
        for name in THEMES {
            let t = build(name, false);
            for colour in [t.bg, t.bg2, t.raise, t.line, t.text, t.accent] {
                assert!(
                    matches!(colour, Color::Indexed(16..=255)),
                    "{name}: {colour:?}"
                );
            }
            assert_ne!(t.bg, t.text);
        }
        assert_eq!(nearest_256((255, 255, 255)), 231);
        assert_eq!(nearest_256((0, 0, 0)), 16);
        assert_eq!(nearest_256((18, 18, 18)), 233);
    }

    #[test]
    fn an_unknown_theme_is_the_default() {
        assert_eq!(build("no-such-theme", true), build("ink", true));
        assert_eq!(build("", true), build("ink", true));
    }
}
