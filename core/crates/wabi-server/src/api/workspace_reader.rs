//! Reads an edit and checks all of it before anything is used. yrs takes the bytes at their word: text is
//! text, and room is made for as many things as they announce.
use std::collections::HashMap;
use std::sync::Arc;
use yrs::encoding::write::Write;
use yrs::{
    encoding::{read::{Cursor, Error, Read}, varint::VarInt},
    updates::decoder::{Decode, Decoder, DecoderV1},
    Any, Snapshot, StateVector, Update, ID,
};

/// Boxes in boxes in one value, and in a whole file.
pub(super) const MAX_DEPTH: usize = 64;
/// Shared maps and texts in one edit. A presentation as full as we allow has fewer. A stored file is
/// never refused for it: what it holds was looked at and isn't deep.
const MAX_TYPES: usize = 100_000;
/// Values in one edit. Each takes many times the room it had on the line. A file shows at most 300,000, and
/// what somebody can still undo comes on top.
const MAX_VALUES: usize = 2_000_000;
/// yrs counts with a sign in places.
const MAX_CLOCK: u64 = i32::MAX as u64;
const MAP: u8 = 118;
const ARRAY: u8 = 117;
/// A shared list.
const LIST: u8 = 0;
/// A part that holds plain values.
const VALUES: u8 = 8;

type Reading<T> = Result<T, Error>;

/// What an edit deletes: whose, from where and up to where.
#[derive(Default)]
pub(super) struct Deleted(Vec<(u64, u32, u32)>);
impl Deleted {
    pub(super) fn add(&mut self, more: Deleted) {
        self.0.extend(more.0);
    }
    /// An edit that deletes again what a file in this state doesn't have, or not all of.
    pub(super) fn left(&self, state: &StateVector) -> Option<Update> {
        Self::again(self.0.iter().filter(|(client, _, end)| state.get(client) < *end))
    }
    /// An edit that deletes what a file still shows although it was told to delete it.
    pub(super) fn undone(&self, file: &Snapshot) -> Option<Update> {
        let mut wanted = self.0.clone();
        wanted.sort_unstable();
        let mut left = Vec::new();
        // What is gone of this writer, and how far these ranges were looked at.
        let (mut writer, mut gone, mut seen) = (None, Vec::new(), 0);
        let mut next = 0;
        for (client, from, end) in wanted {
            if writer != Some(client) {
                writer = Some(client);
                gone = file.delete_set.range(&client).map(|ranges| ranges.iter().cloned().collect()).unwrap_or_default();
                (seen, next) = (0, 0);
            }
            let end = end.min(file.state_map.get(&client));
            seen = seen.max(from);
            while seen < end {
                while gone.get(next).is_some_and(|range: &std::ops::Range<u32>| range.end <= seen) {
                    next += 1;
                }
                match gone.get(next) {
                    Some(range) if range.start <= seen => seen = range.end,
                    range => {
                        let until = range.map_or(end, |range| range.start.min(end));
                        left.push((client, seen, until));
                        seen = until;
                    }
                }
            }
        }
        Self::again(left.iter())
    }
    fn again<'a>(ranges: impl Iterator<Item = &'a (u64, u32, u32)>) -> Option<Update> {
        let mut writers = std::collections::BTreeMap::<u64, Vec<(u32, u32)>>::new();
        for (client, from, end) in ranges {
            writers.entry(*client).or_default().push((*from, *end));
        }
        if writers.is_empty() {
            return None;
        }
        let mut bytes = Vec::new();
        bytes.write_var(0u32);
        bytes.write_var(writers.len() as u32);
        for (client, mut ranges) in writers {
            ranges.sort_unstable();
            ranges.dedup();
            bytes.write_var(client as u32);
            bytes.write_var(ranges.len() as u32);
            for (from, end) in ranges {
                bytes.write_var(from);
                bytes.write_var(end - from);
            }
        }
        Update::decode_v1(&bytes).ok()
    }
}
/// Something stored.
pub(super) fn stored(bytes: &[u8]) -> Option<(Update, Deleted)> {
    read(bytes, false, usize::MAX, usize::MAX)
}
/// Something new.
pub(super) fn edit(bytes: &[u8]) -> Option<(Update, Deleted)> {
    read(bytes, true, MAX_TYPES, MAX_VALUES)
}
fn read(bytes: &[u8], new: bool, types: usize, values: usize) -> Option<(Update, Deleted)> {
    if !fits(bytes, 1) {
        return None;
    }
    let mut reader = Reader { inner: DecoderV1::from(bytes), all: bytes, before: 0, kind: 0, wrong: false, new, types, values, clock: 0, writer: 0, deleted: Vec::new() };
    let update = Update::decode(&mut reader).ok()?;
    // Something behind the end: an old server stored that along with the edit, and nobody ever saw it.
    let ends = !new || reader.inner.read_to_end().ok()?.is_empty();
    (!reader.wrong && ends).then_some((update, Deleted(reader.deleted)))
}
pub(super) fn state(bytes: &[u8]) -> Option<StateVector> {
    if !fits(bytes, 2) {
        return None;
    }
    let mut decoder = DecoderV1::from(bytes);
    let state = StateVector::decode(&mut decoder).ok()?;
    decoder.read_to_end().ok()?.is_empty().then_some(state)
}
/// Whether as many things follow as the first number says, each of them at least `size` bytes long.
fn fits(bytes: &[u8], size: usize) -> bool {
    let mut ahead = Cursor::new(bytes);
    ahead.read_var::<u32>().is_ok_and(|many| many as usize <= (bytes.len() - ahead.next) / size)
}

struct Reader<'a> {
    inner: DecoderV1<'a>,
    all: &'a [u8],
    /// Where the last number began.
    before: usize,
    /// What the part being read holds.
    kind: u8,
    /// Found where no answer is possible. The next read gives it.
    wrong: bool,
    new: bool,
    /// How many shared maps and texts, and how many values, may still come.
    types: usize,
    values: usize,
    clock: u64,
    /// Whose deleted ranges are being read.
    writer: u64,
    deleted: Vec<(u64, u32, u32)>,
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
        if depth > MAX_DEPTH || self.values == 0 {
            return Err(Error::UnexpectedValue);
        }
        self.values -= 1;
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
    fn read_var<T: VarInt>(&mut self) -> Reading<T> {
        self.before = self.all.len() - self.inner.read_to_end()?.len();
        T::read(self)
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
        let end = self.clock as u32;
        self.deleted.push((self.writer, end - len, end));
        Ok(len)
    }
    fn read_left_id(&mut self) -> Reading<ID> {
        self.inner.read_left_id()
    }
    fn read_right_id(&mut self) -> Reading<ID> {
        self.inner.read_right_id()
    }
    /// How many parts of this writer follow came right before, the clock of the first one comes right after.
    fn read_client(&mut self) -> Reading<u64> {
        if !fits(&self.all[self.before..], 2) {
            return Err(Error::UnexpectedValue);
        }
        let client = self.inner.read_client()?;
        let first: u32 = Cursor::new(self.inner.read_to_end()?).read_var()?;
        self.clock = 0;
        self.counted(first)?;
        Ok(client)
    }
    /// Our pages write no files in files, nothing moved and none of the oldest format.
    fn read_info(&mut self) -> Reading<u8> {
        let info = self.read_u8()?;
        self.kind = info & 0b1111;
        match self.kind {
            2 | 9 | 11 => Err(Error::UnexpectedValue),
            _ => Ok(info),
        }
    }
    fn read_parent_info(&mut self) -> Reading<bool> {
        self.inner.read_parent_info()
    }
    /// Maps and texts. Our pages write no shared lists and nothing as XML. An older server took a list, though.
    fn read_type_ref(&mut self) -> Reading<u8> {
        let kind = self.read_u8()?;
        if !(matches!(kind, 1 | 2) || kind == LIST && !self.new) || self.types == 0 {
            return Err(Error::UnexpectedValue);
        }
        self.types -= 1;
        Ok(kind)
    }
    fn read_len(&mut self) -> Reading<u32> {
        let len = self.read_var()?;
        if self.kind == VALUES && len as usize > self.inner.read_to_end()?.len() {
            return Err(Error::UnexpectedValue);
        }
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
        let maps = |many: usize| {
            let mut bytes = vec![1, many as u8 | 128, (many >> 7) as u8 | 128, (many >> 14) as u8, 9, 0];
            for _ in 0..many {
                bytes.extend(b"\x07\x01\x04data\x01");
            }
            bytes.push(0);
            bytes
        };
        assert!(edit(&maps(MAX_TYPES)).is_some());
        assert!(edit(&maps(MAX_TYPES + 1)).is_none());
        assert!(stored(&maps(MAX_TYPES + 1)).is_some());
    }
}
