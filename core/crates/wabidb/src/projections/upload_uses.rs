//! Finding where an uploaded file is used, by its name, in what is stored.
//! Read only: no record, key or event belongs to this module.

use crate::{
    engine::locks::ProjectionState,
    error::Result,
    projections::read_model::{self, Table},
};

/// The stored file name behind an address, when the address is one of this
/// server's uploads. Only this server's own `/uploads/<name>` path counts: an
/// address on another host, or one that merely contains `/uploads/` further
/// along, names no upload here. A query or fragment does not change the file.
pub fn upload_name(url: &str) -> Option<&str> {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let name = path.strip_prefix("/uploads/")?;
    (!name.is_empty() && !name.contains('/') && !name.contains("..")).then_some(name)
}

/// Whether the last part of an address is this file name, whatever stands before it: a
/// whole address, or a slash too few or too many. To find out what still shows a file,
/// never to decide what to close.
pub(crate) fn address_ends_in(url: &str, name: &str) -> bool {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    !name.is_empty() && path.rsplit('/').next() == Some(name)
}

/// Whether `needle` occurs in `haystack`. An empty needle occurs nowhere: a
/// file without a name is in no record.
pub fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    let Some((&first, rest)) = needle.split_first() else { return false };
    let mut from = haystack;
    while let Some(at) = from.iter().position(|&byte| byte == first) {
        from = &from[at + 1..];
        if from.starts_with(rest) {
            return true;
        }
    }
    false
}

/// Several names looked for in one pass: the time does not grow with how many
/// there are. A message can carry hundreds of files.
pub struct Names {
    names: Vec<String>,
    finder: aho_corasick::AhoCorasick,
}

impl Names {
    pub fn new(names: Vec<String>) -> Result<Self> {
        let finder = aho_corasick::AhoCorasick::new(&names).map_err(|error| crate::error::WabiError::Validation {
            command: "find_uploads".into(),
            reason: error.to_string(),
        })?;
        Ok(Self { names, finder })
    }

    pub fn all(&self) -> &[String] {
        &self.names
    }

    /// Which names occur in `bytes`, each once. One name can lie inside another.
    pub fn found_in(&self, bytes: &[u8]) -> Vec<usize> {
        let mut found = Vec::new();
        for hit in self.finder.find_overlapping_iter(bytes) {
            let at = hit.pattern().as_usize();
            if !self.names[at].is_empty() && !found.contains(&at) {
                found.push(at);
            }
        }
        found
    }
}

impl ProjectionState {
    /// Every stored row whose bytes contain one of `names`, in every index and in the
    /// channels table, with the name of its index. Messages are left out: ask
    /// `MessagesProjection::live_messages_naming_upload`. `f` returns
    /// `Ok(false)` to stop. An index added later is read like all others.
    pub fn rows_naming(
        &self,
        names: &Names,
        mut f: impl FnMut(&str, &[u8], &[u8]) -> Result<bool>,
    ) -> Result<()> {
        let mut going = true;
        self.read_model().read(|conn| {
            read_model::scan(conn, Table::Channels, &[], None, false, |key, value| {
                going = names.found_in(value).is_empty() || f("channels", key, value)?;
                Ok(going)
            })
        })?;
        if !going {
            return Ok(());
        }
        self.for_each_index_row(|index, key, value| {
            // Collaborative documents keep their text in base64, so the name
            // cannot be looked for before that is undone.
            if index != crate::projections::workspace::INDEX && names.found_in(value).is_empty() && names.found_in(key).is_empty() {
                return Ok(true);
            }
            f(index, key, value)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_this_servers_own_upload_path_names_a_file() {
        for (url, name) in [
            ("/uploads/a.png", Some("a.png")),
            ("/uploads/a.png?lk=1&ls=ab", Some("a.png")),
            ("/uploads/a.png#top", Some("a.png")),
            ("https://elsewhere.example/uploads/a.png", None),
            ("/uploads/", None),
            ("/uploads/x/a.png", None),
            ("/uploads/../a.png", None),
            ("/api/uploads/a.png", None),
        ] {
            assert_eq!(upload_name(url), name, "{url}");
        }
    }

    #[test]
    fn contains_finds_a_name_wherever_it_starts() {
        assert!(contains(b"xx aab", b"aab"), "a false start before the match");
        assert!(contains(b"a.png", b"a.png"));
        assert!(!contains(b"a.pn", b"a.png"));
        assert!(!contains(b"anything", b""));
    }

    #[test]
    fn many_names_are_found_in_one_pass_also_one_inside_another() {
        let names = Names::new(vec!["b.png".into(), "extra-b.png".into(), "c.png".into(), String::new()]).unwrap();
        let found = |text: &str| { let mut found = names.found_in(text.as_bytes()); found.sort(); found };
        assert_eq!(found("x extra-b.png extra-b.png"), [0, 1]);
        assert_eq!(found("b.pngc.png"), [0, 2]);
        assert!(found("nothing").is_empty());
    }

    #[test]
    fn every_index_is_read_and_an_error_reaches_the_caller() {
        let state = ProjectionState::new();
        state.insert("some_future_index", b"k".to_vec(), b"... /uploads/a.png ...".to_vec(), 1);
        state.insert("another", b"k".to_vec(), b"nothing".to_vec(), 1);
        let a = Names::new(vec!["a.png".into()]).unwrap();
        let mut seen = Vec::new();
        state.rows_naming(&a, |index, _, _| { seen.push(index.to_owned()); Ok(true) }).unwrap();
        assert_eq!(seen, ["some_future_index"]);
        assert!(state.rows_naming(&a, |_, _, _| Err(crate::error::WabiError::Corrupt {
            location: "test".into(), detail: "unreadable".into(),
        })).is_err());
    }
}
