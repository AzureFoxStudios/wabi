//! `projections/snapshot.json` of older versions: every table but messages,
//! channels and channel members, as they were after one change. Keys and values
//! are hex. The file can be large, so it is read row by row.

use super::log;
use crate::error::{Result, WabiError};
use serde::de::{DeserializeSeed, Deserializer, Error as _, IgnoredAny, MapAccess, SeqAccess, Visitor};
use std::collections::BTreeMap;
use std::fmt;
use std::fs::File;
use std::io::{BufReader, ErrorKind};
use std::path::Path;

/// What the file says about itself, beside its rows.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Header {
    /// The number of the last change that is in the rows.
    pub watermark: u64,
    /// The log has lost what is below this change.
    pub incomplete_log_below: Option<u64>,
    /// Domain modules with rows in the file, with their versions.
    pub domains: BTreeMap<String, u32>,
    /// Which way of counting the votes in the forum were counted with. Nothing
    /// from before there were two, and when that version could not count the
    /// votes from before again and kept what it had.
    pub forum_version: Option<u32>,
}

/// `None`: there is no file.
pub(super) fn read_header(path: &Path) -> Result<Option<Header>> {
    read(path, None)
}

/// Hands every row to `each`: the name of its table, its key and its value.
pub(super) fn each_row(path: &Path, mut each: impl FnMut(&str, &[u8], &[u8]) -> Result<()>) -> Result<()> {
    read(path, Some(&mut each)).map(drop)
}

type Each<'a> = &'a mut dyn FnMut(&str, &[u8], &[u8]) -> Result<()>;

fn read(path: &Path, rows: Option<Each<'_>>) -> Result<Option<Header>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(log::cannot_read(path, error)),
    };
    let mut json = serde_json::Deserializer::from_reader(BufReader::with_capacity(1 << 18, file));
    let mut state = State { rows, failed: None };
    let read = json.deserialize_map(Snapshot(&mut state)).and_then(|header| json.end().map(|()| header));
    match (read, state.failed) {
        (_, Some(error)) => Err(error),
        (Ok(header), None) => Ok(Some(header)),
        (Err(error), None) if error.is_io() => Err(log::cannot_read(path, error.into())),
        (Err(error), None) => Err(WabiError::Corrupt {
            location: path.display().to_string(),
            detail: format!("it cannot be read: {error}"),
        }),
    }
}

struct State<'a> {
    /// `None`: only the header is wanted.
    rows: Option<Each<'a>>,
    /// Why the caller did not want to go on.
    failed: Option<WabiError>,
}

struct Snapshot<'s, 'a>(&'s mut State<'a>);

impl<'de> Visitor<'de> for Snapshot<'_, '_> {
    type Value = Header;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a snapshot of the tables")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<Header, A::Error> {
        #[derive(serde::Deserialize)]
        struct Mark {
            version: u32,
            kept_saved_below: Option<u64>,
        }
        let state = self.0;
        let (mut header, mut watermark, mut tables) = (Header::default(), None, false);
        while let Some(name) = map.next_key::<String>()? {
            match name.as_str() {
                "watermark" => watermark = Some(map.next_value()?),
                "incomplete_log_below" => header.incomplete_log_below = map.next_value()?,
                "domains" => header.domains = map.next_value()?,
                "core_projections" => {
                    let marks: BTreeMap<String, Mark> = map.next_value()?;
                    let counted = marks.get("forum").filter(|mark| mark.kept_saved_below.is_none());
                    header.forum_version = counted.map(|mark| mark.version);
                }
                "indexes" => {
                    tables = true;
                    if state.rows.is_some() {
                        map.next_value_seed(Tables(&mut *state))?;
                    } else {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
                _ => drop(map.next_value::<IgnoredAny>()?),
            }
        }
        if !tables {
            return Err(A::Error::missing_field("indexes"));
        }
        header.watermark = watermark.ok_or_else(|| A::Error::missing_field("watermark"))?;
        Ok(header)
    }
}

/// `[["users", [row, …]], …]`
struct Tables<'s, 'a>(&'s mut State<'a>);

impl<'de> DeserializeSeed<'de> for Tables<'_, '_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, json: D) -> std::result::Result<(), D::Error> {
        json.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for Tables<'_, '_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a list of tables")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut tables: A) -> std::result::Result<(), A::Error> {
        while tables.next_element_seed(Table(&mut *self.0))?.is_some() {}
        Ok(())
    }
}

/// `["users", [row, …]]`
struct Table<'s, 'a>(&'s mut State<'a>);

impl<'de> DeserializeSeed<'de> for Table<'_, '_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, json: D) -> std::result::Result<(), D::Error> {
        json.deserialize_tuple(2, self)
    }
}

impl<'de> Visitor<'de> for Table<'_, '_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("the name of a table and its rows")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut pair: A) -> std::result::Result<(), A::Error> {
        let name: String = pair.next_element()?.ok_or_else(|| A::Error::custom("a table without a name"))?;
        pair.next_element_seed(Rows { name: &name, state: self.0 })?
            .ok_or_else(|| A::Error::custom("a table without rows"))
    }
}

/// `[{"key": "…", "value": "…"}, …]`
struct Rows<'n, 's, 'a> {
    name: &'n str,
    state: &'s mut State<'a>,
}

impl<'de> DeserializeSeed<'de> for Rows<'_, '_, '_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, json: D) -> std::result::Result<(), D::Error> {
        json.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for Rows<'_, '_, '_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a list of rows")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut rows: A) -> std::result::Result<(), A::Error> {
        #[derive(serde::Deserialize)]
        struct Row {
            key: Hex,
            value: Hex,
        }
        let each = self.state.rows.as_mut().expect("the rows are only read when they are wanted");
        while let Some(Row { key, value }) = rows.next_element()? {
            if let Err(error) = each(self.name, &key.0, &value.0) {
                self.state.failed = Some(error);
                return Err(A::Error::custom("the row was not wanted"));
            }
        }
        Ok(())
    }
}

struct Hex(Vec<u8>);

impl<'de> serde::Deserialize<'de> for Hex {
    fn deserialize<D: Deserializer<'de>>(json: D) -> std::result::Result<Self, D::Error> {
        struct Digits;
        impl Visitor<'_> for Digits {
            type Value = Hex;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("bytes in hex")
            }
            fn visit_str<E: serde::de::Error>(self, digits: &str) -> std::result::Result<Hex, E> {
                hex::decode(digits).map(Hex).map_err(E::custom)
            }
        }
        json.deserialize_str(Digits)
    }
}
