//! Reads an edit and checks all of it before anything is used. yrs takes the bytes at their word: text is
//! text, and room is made for as many things as they announce.
use std::collections::HashMap;
use std::sync::Arc;
use yrs::{
    encoding::read::{Cursor, Error, Read},
    updates::decoder::{Decode, Decoder, DecoderV1},
    Any, StateVector, Update, ID,
};

/// Boxes in boxes in one value, and in a whole file.
pub(super) const MAX_DEPTH: usize = 64;
/// Shared lists, maps and texts in one edit. A presentation as full as we allow has fewer. A stored file is
/// never refused for it: what it holds was looked at and isn't deep.
const MAX_TYPES: usize = 100_000;
/// yrs counts with a sign in places.
const MAX_CLOCK: u64 = i32::MAX as u64;
const MAP: u8 = 118;
const ARRAY: u8 = 117;

type Reading<T> = Result<T, Error>;

/// Up to where an edit deletes, for each writer.
pub(super) struct Deleted(HashMap<u64, u32>);
impl Deleted {
    /// Whether that is something a file in this state doesn't have. yrs forgets it without a word
    /// when it doesn't know the writer at all.
    pub(super) fn beyond(&self, state: &StateVector) -> bool {
        self.0.iter().any(|(client, end)| state.get(client) < *end)
    }
}
/// Something stored.
pub(super) fn update(bytes: &[u8]) -> Option<Update> {
    Some(read(bytes, usize::MAX)?.0)
}
/// Something new.
pub(super) fn edit(bytes: &[u8]) -> Option<(Update, Deleted)> {
    read(bytes, MAX_TYPES)
}
fn read(bytes: &[u8], types: usize) -> Option<(Update, Deleted)> {
    if !fits(bytes, 1) {
        return None;
    }
    let mut reader = Reader { inner: DecoderV1::from(bytes), wrong: false, types, clock: 0, writer: 0, deleted: HashMap::new() };
    let update = Update::decode(&mut reader).ok()?;
    (!reader.wrong).then_some((update, Deleted(reader.deleted)))
}
pub(super) fn state(bytes: &[u8]) -> Option<StateVector> {
    if !fits(bytes, 2) {
        return None;
    }
    StateVector::decode_v1(bytes).ok()
}
/// Whether as many things follow as the first number says, each of them at least `size` bytes long.
fn fits(bytes: &[u8], size: usize) -> bool {
    let mut ahead = Cursor::new(bytes);
    ahead.read_var::<u32>().is_ok_and(|many| many as usize <= (bytes.len() - ahead.next) / size)
}

struct Reader<'a> {
    inner: DecoderV1<'a>,
    /// Found where no answer is possible. The next read gives it.
    wrong: bool,
    /// How many shared lists, maps and texts may still come.
    types: usize,
    clock: u64,
    /// Whose deleted ranges are being read.
    writer: u64,
    deleted: HashMap<u64, u32>,
}
impl Reader<'_> {
    fn counted(&mut self, more: u32) -> Reading<u32> {
        self.clock += more as u64;
        if self.clock > MAX_CLOCK {
            return Err(Error::UnexpectedValue);
        }
        Ok(more)
    }
    /// Like `Any::decode`, but with an end to the depth, and it makes room for what came, not for what is announced.
    fn value(&mut self, depth: usize) -> Reading<Any> {
        if depth > MAX_DEPTH {
            return Err(Error::UnexpectedValue);
        }
        match self.inner.read_to_end()?.first() {
            Some(&MAP) => {
                self.read_u8()?;
                let many: usize = self.read_var()?;
                let mut map = HashMap::new();
                for _ in 0..many {
                    let key = self.read_string()?.to_owned();
                    map.insert(key, self.value(depth + 1)?);
                }
                Ok(Any::Map(Arc::new(map)))
            }
            Some(&ARRAY) => {
                self.read_u8()?;
                let many: usize = self.read_var()?;
                let mut array = Vec::new();
                for _ in 0..many {
                    array.push(self.value(depth + 1)?);
                }
                Ok(Any::Array(array.into()))
            }
            _ => Any::decode(self),
        }
    }
}
impl Read for Reader<'_> {
    fn read_exact(&mut self, len: usize) -> Reading<&[u8]> {
        if self.wrong {
            return Err(Error::UnexpectedValue);
        }
        self.inner.read_exact(len)
    }
    fn read_u8(&mut self) -> Reading<u8> {
        if self.wrong {
            return Err(Error::UnexpectedValue);
        }
        self.inner.read_u8()
    }
    /// Every text in an edit comes through here: titles, words, names and cells.
    fn read_string(&mut self) -> Reading<&str> {
        std::str::from_utf8(self.read_buf()?).map_err(|_| Error::UnexpectedValue)
    }
}
impl Decoder for Reader<'_> {
    /// What was deleted of one writer follows: who, how many ranges, then the ranges.
    fn reset_ds_cur_val(&mut self) {
        let Ok(left) = self.inner.read_to_end() else { return };
        let mut ahead = Cursor::new(left);
        match ahead.read_var::<u32>() {
            Ok(writer) if fits(&left[ahead.next..], 2) => self.writer = writer as u64,
            _ => self.wrong = true,
        }
        self.inner.reset_ds_cur_val();
    }
    fn read_ds_clock(&mut self) -> Reading<u32> {
        let clock = self.read_var()?;
        self.clock = 0;
        self.counted(clock)
    }
    fn read_ds_len(&mut self) -> Reading<u32> {
        let len = self.read_var()?;
        self.counted(len)?;
        let end = self.deleted.entry(self.writer).or_default();
        *end = (*end).max(self.clock as u32);
        Ok(len)
    }
    fn read_left_id(&mut self) -> Reading<ID> {
        self.inner.read_left_id()
    }
    fn read_right_id(&mut self) -> Reading<ID> {
        self.inner.read_right_id()
    }
    /// The clock the writer's first piece has comes right after.
    fn read_client(&mut self) -> Reading<u64> {
        let client = self.inner.read_client()?;
        let first: u32 = Cursor::new(self.inner.read_to_end()?).read_var()?;
        self.clock = 0;
        self.counted(first)?;
        Ok(client)
    }
    /// Our pages write no files in files, nothing moved and none of the oldest format.
    fn read_info(&mut self) -> Reading<u8> {
        let info = self.read_u8()?;
        match info & 0b1111 {
            2 | 9 | 11 => Err(Error::UnexpectedValue),
            _ => Ok(info),
        }
    }
    fn read_parent_info(&mut self) -> Reading<bool> {
        self.inner.read_parent_info()
    }
    /// Lists, maps and texts. Nothing of ours is written as XML.
    fn read_type_ref(&mut self) -> Reading<u8> {
        let kind = self.read_u8()?;
        if kind > 2 || self.types == 0 {
            return Err(Error::UnexpectedValue);
        }
        self.types -= 1;
        Ok(kind)
    }
    fn read_len(&mut self) -> Reading<u32> {
        let len = self.read_var()?;
        self.counted(len)
    }
    fn read_any(&mut self) -> Reading<Any> {
        self.value(1)
    }
    fn read_json(&mut self) -> Reading<Any> {
        Any::from_json(self.read_string()?)
    }
    fn read_key(&mut self) -> Reading<Arc<str>> {
        Ok(self.read_string()?.into())
    }
    fn read_to_end(&mut self) -> Reading<&[u8]> {
        self.inner.read_to_end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// An edit has a limit to its parts. A file has collected them over years, and it opens.
    #[test]
    fn only_a_new_edit_can_have_too_many_parts() {
        let lists = |many: usize| {
            let mut bytes = vec![1, many as u8 | 128, (many >> 7) as u8 | 128, (many >> 14) as u8, 9, 0];
            for _ in 0..many {
                bytes.extend(b"\x07\x01\x04data\x00");
            }
            bytes.push(0);
            bytes
        };
        assert!(edit(&lists(MAX_TYPES)).is_some());
        assert!(edit(&lists(MAX_TYPES + 1)).is_none());
        assert!(update(&lists(MAX_TYPES + 1)).is_some());
    }
}
