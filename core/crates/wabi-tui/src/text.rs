//! Fitting text into cells: wrapping, cutting, padding. Widths are terminal cells, not characters
//! (a CJK letter takes two), and control characters never reach the screen.

use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

pub fn width(s: &str) -> usize {
    UnicodeWidthStr::width(s)
}

fn clean(c: char) -> Option<char> {
    match c {
        '\t' => Some(' '),
        c if c.is_control() => None,
        c => Some(c),
    }
}

/// `s` without control characters; its line ends stay.
pub fn plain(s: &str) -> String {
    s.chars()
        .filter_map(|c| if c == '\n' { Some(c) } else { clean(c) })
        .collect()
}

/// `s` in at most `max` cells, ending in `…` when something was cut.
pub fn cut(s: &str, max: usize) -> String {
    let s: String = s.chars().filter_map(clean).collect();
    if width(&s) <= max {
        return s;
    }
    if max == 0 {
        return String::new();
    }
    let mut out = String::new();
    let mut used = 0;
    for c in s.chars() {
        let w = c.width().unwrap_or(0);
        if used + w > max - 1 {
            break;
        }
        used += w;
        out.push(c);
    }
    out.push('…');
    out
}

/// `s` cut or padded to exactly `cells`.
pub fn fit(s: &str, cells: usize) -> String {
    let s = cut(s, cells);
    let pad = cells.saturating_sub(width(&s));
    s + &" ".repeat(pad)
}

/// Breaks `s` into lines of at most `max` cells: at its own line ends, then between words, and
/// inside a word only when the word alone is wider than a line. Always returns at least one line.
pub fn wrap(s: &str, max: usize) -> Vec<String> {
    let max = max.max(1);
    let mut lines = Vec::new();
    for raw in s.split('\n') {
        let mut line = String::new();
        let mut used = 0;
        for word in raw.split_inclusive(' ') {
            let word: String = word.chars().filter_map(clean).collect();
            let solid = width(word.trim_end());
            if used > 0 && used + solid > max {
                lines.push(line.trim_end().to_string());
                line = String::new();
                used = 0;
            }
            for c in word.chars() {
                let w = c.width().unwrap_or(0);
                if used + w > max {
                    if c == ' ' {
                        continue;
                    }
                    lines.push(std::mem::take(&mut line));
                    used = 0;
                }
                line.push(c);
                used += w;
            }
        }
        lines.push(line.trim_end().to_string());
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_between_words_and_keeps_line_breaks() {
        assert_eq!(wrap("one two three", 7), ["one two", "three"]);
        assert_eq!(wrap("a\n\nb", 10), ["a", "", "b"]);
        assert_eq!(wrap("", 10), [""]);
    }

    #[test]
    fn breaks_only_words_wider_than_a_line() {
        assert_eq!(wrap("hi abcdefghij", 4), ["hi", "abcd", "efgh", "ij"]);
    }

    #[test]
    fn counts_cells_not_letters() {
        assert_eq!(wrap("日本語です", 4), ["日本", "語で", "す"]);
        assert_eq!(cut("日本語", 5), "日本…");
        assert_eq!(width(&fit("日本", 7)), 7);
    }

    #[test]
    fn no_line_is_ever_too_wide() {
        for max in 1..24 {
            for text in [
                "The quick brown fox, jumps over: 日本語の文章 and  double  spaces",
                "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
            ] {
                for line in wrap(text, max.max(2)) {
                    assert!(width(&line) <= max.max(2), "{max}: {line:?}");
                }
            }
        }
    }

    #[test]
    fn escape_sequences_from_messages_lose_their_teeth() {
        assert_eq!(wrap("a\x1b[2Jb\rc", 20), ["a[2Jbc"]);
        assert!(!cut("\x1b]0;title\x07x", 40).contains('\x1b'));
    }
}
