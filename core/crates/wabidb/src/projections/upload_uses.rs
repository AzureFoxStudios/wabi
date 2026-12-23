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

impl ProjectionState {
    /// Every stored row whose bytes contain `name`, in every index and in the
    /// channels table, with the name of its index. Messages are left out: ask
    /// `MessagesProjection::live_messages_naming_upload`. `f` returns
    /// `Ok(false)` to stop. An index added later is read like all others.
    pub fn rows_naming(
        &self,
        name: &str,
        mut f: impl FnMut(&str, &[u8], &[u8]) -> Result<bool>,
    ) -> Result<()> {
        let mut going = true;
        self.read_model().read(|conn| {
            read_model::scan(conn, Table::Channels, &[], None, false, |key, value| {
                going = !contains(value, name.as_bytes()) || f("channels", key, value)?;
                Ok(going)
            })
        })?;
        if !going {
            return Ok(());
        }
        self.for_each_index_row(|index, key, value| {
            // Collaborative documents keep their text in base64, so the name
            // cannot be looked for before that is undone.
            if index != crate::projections::workspace::INDEX && !contains(value, name.as_bytes()) && !contains(key, name.as_bytes()) {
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
    fn every_index_is_read_and_an_error_reaches_the_caller() {
        let state = ProjectionState::new();
        state.insert("some_future_index", b"k".to_vec(), b"... /uploads/a.png ...".to_vec(), 1);
        state.insert("another", b"k".to_vec(), b"nothing".to_vec(), 1);
        let mut seen = Vec::new();
        state.rows_naming("a.png", |index, _, _| { seen.push(index.to_owned()); Ok(true) }).unwrap();
        assert_eq!(seen, ["some_future_index"]);
        assert!(state.rows_naming("a.png", |_, _, _| Err(crate::error::WabiError::Corrupt {
            location: "test".into(), detail: "unreadable".into(),
        })).is_err());
    }
}
