//! A save that says only what changed on a board (`whiteboard:save`), put into the stored board. The app does the same
//! with what others saved (`frontend/src/lib/whiteboard/boardChange.ts`); both run the cases in `boardChange.cases.json`.
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Mutex, MutexGuard, OnceLock, PoisonError},
};

const LISTS: [&str; 2] = ["elements", "layers"];
/// What a change may not say about the board as a whole.
const NOT_BY_CHANGE: [&str; 4] = ["boardId", "version", "elements", "layers"];

/// Whether this is a change as the app sends it: for each thing all of it (`put`), only the fields that differ
/// (`set`, `unset`), or that it is gone.
pub(crate) fn is_change(change: &Value) -> bool {
    let fields = |of: &Map<String, Value>, not: &[&str]| {
        of.get("set").is_none_or(|set| set.as_object().is_some_and(|set| !set.keys().any(|name| not.contains(&name.as_str()))))
            && of.get("unset").is_none_or(|unset| {
                unset.as_array().is_some_and(|names| names.iter().all(|name| name.as_str().is_some_and(|name| !not.contains(&name))))
            })
    };
    let Some(change) = change.as_object() else { return false };
    let board = change.get("board").is_none_or(|board| board.as_object().is_some_and(|board| fields(board, &NOT_BY_CHANGE)));
    board && LISTS.iter().all(|list| match change.get(*list) {
        None => true,
        Some(Value::Array(things)) => {
            let mut named = HashSet::new();
            things.iter().all(|thing| {
                let Some(thing) = thing.as_object() else { return false };
                let Some(id) = thing.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()) else { return false };
                let how = [
                    thing.get("put").map(|put| put.get("id").and_then(Value::as_str) == Some(id)),
                    thing.get("set").map(|_| fields(thing, &["id"])),
                    thing.get("gone").map(|gone| *gone == json!(true)),
                ];
                named.insert(id) && how.iter().flatten().count() == 1 && how.iter().flatten().all(|good| *good)
            })
        }
        Some(_) => false,
    })
}

fn set_fields(thing: &mut Map<String, Value>, change: &Value) {
    for (name, value) in change.get("set").and_then(Value::as_object).into_iter().flatten() {
        thing.insert(name.clone(), value.clone());
    }
    for name in change.get("unset").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        thing.remove(name);
    }
}

fn says_something(change: &Value) -> bool {
    change["set"].as_object().is_some_and(|set| !set.is_empty()) || change["unset"].as_array().is_some_and(|unset| !unset.is_empty())
}

/// The board with this change in it. None if it does not fit: it has fields for something that is not there. A changed
/// thing keeps its place, a new one goes to the end.
pub(crate) fn apply(mut board: Value, change: &Value) -> Option<Value> {
    let fields = board.as_object_mut()?;
    if let Some(own) = change.get("board") {
        set_fields(fields, own);
    }
    for list in LISTS {
        let changes: Vec<(&str, &Value)> = change[list].as_array().into_iter().flatten()
            .filter_map(|one| Some((one["id"].as_str()?, one))).collect();
        let by_id: HashMap<&str, &Value> = changes.iter().copied().collect();
        let things = match fields.get_mut(list).map(Value::take) {
            Some(Value::Array(things)) => things,
            _ => vec![],
        };
        let mut there = HashSet::new();
        let mut next = Vec::with_capacity(things.len() + changes.len());
        for mut thing in things {
            let Some((id, change)) = thing.get("id").and_then(Value::as_str).and_then(|id| by_id.get_key_value(id)) else {
                next.push(thing);
                continue;
            };
            there.insert(*id);
            if let Some(put) = change.get("put") {
                next.push(put.clone());
            } else if change.get("gone").is_none() {
                if let Some(fields) = thing.as_object_mut() {
                    set_fields(fields, change);
                }
                next.push(thing);
            }
        }
        for (id, change) in changes {
            if there.contains(id) { continue; }
            if let Some(put) = change.get("put") {
                next.push(put.clone());
            } else if says_something(change) {
                return None;
            }
        }
        fields.insert(list.into(), Value::Array(next));
    }
    Some(board)
}

/// The things a change is about.
pub(crate) fn keys(change: &Value) -> HashSet<String> {
    LISTS.iter().flat_map(|list| change[*list].as_array().into_iter().flatten().filter_map(move |one| Some(format!("{list}:{}", one["id"].as_str()?)))).collect()
}

/// Whether one of these things is not the same on both boards.
pub(crate) fn differ(keys: &HashSet<String>, one: &Value, other: &Value) -> bool {
    if keys.is_empty() { return false; }
    let found = |board: &Value| -> HashMap<String, Value> {
        LISTS.iter().flat_map(|list| board[*list].as_array().into_iter().flatten().filter_map(move |thing| Some((format!("{list}:{}", thing["id"].as_str()?), thing))))
            .filter(|(key, _)| keys.contains(key)).map(|(key, thing)| (key, thing.clone())).collect()
    };
    found(one) != found(other)
}

/// Everything on a board has a name of its own, for a change says what it is about by name. Our apps always give one. The
/// same board gets the same names each time, so it does not matter whether it was saved since.
pub(crate) fn with_names(mut board: Value) -> Value {
    const OTHERS: [&str; 3] = ["layerId", "fromId", "toId"];
    for list in LISTS {
        let Some(things) = board.get_mut(list).and_then(Value::as_array_mut) else { continue };
        let name = |thing: &Value| match &thing["id"] {
            Value::String(id) => id.trim().to_owned(),
            Value::Number(id) => id.to_string(),
            _ => String::new(),
        };
        let number = |thing: &Value| OTHERS.iter().any(|field| thing[*field].is_number());
        if things.iter().all(|thing| thing["id"].as_str().is_some_and(|id| !id.is_empty() && id.trim() == id) && !number(thing)) { continue; }
        let mut taken: HashSet<String> = things.iter().map(name).collect();
        for (at, thing) in things.iter_mut().enumerate() {
            let mut id = name(thing);
            if id.is_empty() {
                id = format!("unnamed-{at}");
                while !taken.insert(id.clone()) { id.push('-'); }
            }
            let Some(thing) = thing.as_object_mut() else { continue };
            thing.insert("id".into(), json!(id));
            // What says the name of something else says it the same way.
            for field in OTHERS {
                if let Some(Value::Number(id)) = thing.get(field) { let id = id.to_string(); thing.insert(field.into(), json!(id)); }
            }
        }
    }
    board
}

/// Which things the last saves of each board touched. It is only in memory: what is missing here is a conflict, after which
/// the app puts its change on top of the board as it is now.
#[derive(Default)]
pub(crate) struct Touched {
    boards: HashMap<String, VecDeque<(u64, HashSet<String>)>>,
    /// About what all of them take in memory.
    bytes: usize,
}
/// So many saves of one board are kept, and so many bytes of one board and of all.
const SAVES: usize = 512;
const BYTES: usize = 2_000_000;
const ALL_BYTES: usize = 50_000_000;

/// A name has no longest length, so it is not enough to count them.
fn weight(keys: &HashSet<String>) -> usize {
    200 + keys.iter().map(|key| key.len() + 50).sum::<usize>()
}

pub(crate) fn touched() -> MutexGuard<'static, Touched> {
    static TOUCHED: OnceLock<Mutex<Touched>> = OnceLock::new();
    TOUCHED.get_or_init(Mutex::default).lock().unwrap_or_else(PoisonError::into_inner)
}

impl Touched {
    /// What was touched after version `base`, up to `now`. None if that is not known, or there never was such a board.
    pub(crate) fn since(&self, board: &str, base: u64, now: u64) -> Option<HashSet<String>> {
        let missing = usize::try_from(now.checked_sub(base)?).ok()?;
        if missing == 0 { return Some(HashSet::new()); }
        let saves = self.boards.get(board)?;
        let after: Vec<_> = saves.iter().filter(|(version, _)| *version > base && *version <= now).collect();
        (after.len() == missing).then(|| after.into_iter().flat_map(|(_, keys)| keys.iter().cloned()).collect())
    }

    pub(crate) fn note(&mut self, board: &str, version: u64, keys: HashSet<String>) {
        // Another way to save came between, which does not say what it touched.
        if self.boards.get(board).and_then(VecDeque::back).is_some_and(|(last, _)| last + 1 != version) { self.forget(board); }
        let more = weight(&keys);
        if more > BYTES { return self.forget(board); }
        if self.bytes + more > ALL_BYTES { *self = Self::default(); }
        let saves = self.boards.entry(board.to_owned()).or_default();
        saves.push_back((version, keys));
        self.bytes += more;
        let mut bytes: usize = saves.iter().map(|(_, keys)| weight(keys)).sum();
        while saves.len() > SAVES || bytes > BYTES {
            let least = saves.pop_front().map_or(0, |(_, keys)| weight(&keys));
            bytes -= least;
            self.bytes -= least;
        }
    }

    pub(crate) fn forget(&mut self, board: &str) {
        if let Some(saves) = self.boards.remove(board) {
            self.bytes -= saves.iter().map(|(_, keys)| weight(keys)).sum::<usize>();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_cases_as_in_the_app() {
        let cases: Vec<Value> = serde_json::from_str(include_str!("../../../../../frontend/src/lib/whiteboard/boardChange.cases.json")).unwrap();
        assert!(cases.len() > 9);
        for case in cases {
            assert!(is_change(&case["change"]), "{}", case["it"]);
            let next = apply(case["board"].clone(), &case["change"]).map(|mut board| { board.as_object_mut().unwrap().remove("version"); board });
            assert_eq!(next.unwrap_or(Value::Null), case["then"], "{}", case["it"]);
        }
    }

    #[test]
    fn only_what_the_app_sends_is_a_change() {
        for good in [json!({}), json!({"elements": []}), json!({"layers": [{"id":"a", "gone":true}, {"id":"b", "put":{"id":"b"}}, {"id":"c", "set":{}}], "board": {"set": {"viewport": 1}}})] {
            assert!(is_change(&good), "{good}");
        }
        for bad in [
            json!(null), json!([]), json!("x"), json!({"elements": {}}), json!({"elements": [1]}), json!({"elements": [{"put": {}}]}), json!({"elements": [{"id": ""}]}),
            json!({"elements": [{"id": "a"}]}), json!({"elements": [{"id": 1, "gone": true}]}), json!({"elements": [{"id": "a", "gone": false}]}),
            json!({"elements": [{"id": "a", "put": {"id": "b"}}]}), json!({"elements": [{"id": "a", "put": 1}]}), json!({"elements": [{"id": "a", "set": {"id": "b"}}]}),
            json!({"elements": [{"id": "a", "set": {}, "unset": ["id"]}]}), json!({"elements": [{"id": "a", "set": {}, "unset": [1]}]}), json!({"elements": [{"id": "a", "set": 1}]}),
            json!({"elements": [{"id": "a", "set": {}, "gone": true}]}), json!({"elements": [{"id": "a", "gone": true}, {"id": "a", "gone": true}]}),
            json!({"board": 1}), json!({"board": {"set": {"version": 9}}}), json!({"board": {"set": {"elements": []}}}), json!({"board": {"unset": ["layers"]}}), json!({"board": {"set": {"boardId": "x"}}}),
        ] {
            assert!(!is_change(&bad), "{bad}");
        }
    }

    #[test]
    fn it_knows_what_was_touched_or_says_that_it_does_not() {
        let keys = |names: &[&str]| names.iter().map(|name| name.to_string()).collect::<HashSet<_>>();
        let mut touched = Touched::default();
        assert_eq!(touched.since("a", 3, 3), Some(keys(&[])));
        assert_eq!(touched.since("a", 3, 4), None);
        assert_eq!(touched.since("a", 5, 4), None);
        touched.note("a", 4, keys(&["x"]));
        touched.note("a", 5, keys(&["y"]));
        touched.note("b", 5, keys(&["z"]));
        assert_eq!(touched.since("a", 3, 5), Some(keys(&["x", "y"])));
        assert_eq!(touched.since("a", 4, 5), Some(keys(&["y"])));
        assert_eq!(touched.since("a", 2, 5), None);
        // Version 6 was a whole board.
        assert_eq!(touched.since("a", 4, 6), None);
        touched.note("a", 7, keys(&["w"]));
        assert_eq!(touched.since("a", 5, 7), None);
        assert_eq!(touched.since("a", 6, 7), Some(keys(&["w"])));
        for version in 8..2000 { touched.note("a", version, keys(&["v"])); }
        assert_eq!(touched.boards["a"].len(), SAVES);
        assert_eq!(touched.since("a", 7, 1999), None);
        // Much at once, or with long names, is not kept.
        touched.note("a", 2000, (0..40_000).map(|n| n.to_string()).collect());
        assert_eq!(touched.since("a", 1999, 2000), None);
        for version in 1..100 { touched.note("long", version, keys(&[&"x".repeat(100_000)])); }
        assert_eq!(touched.since("long", 98, 99).map(|keys| keys.len()), Some(1));
        assert_eq!(touched.since("long", 1, 99), None);
        // When all boards together have too much, all of it goes and it starts anew.
        let mut most = 0;
        for board in 0..2_000 {
            touched.note(&format!("many {board}"), 1, keys(&[&"x".repeat(100_000)]));
            most = most.max(touched.bytes);
        }
        assert!(most > ALL_BYTES / 2 && most <= ALL_BYTES, "{most}");
        assert_eq!(touched.boards.values().flatten().map(|(_, keys)| weight(keys)).sum::<usize>(), touched.bytes);
        touched.forget("many 1999");
        assert_eq!(touched.since("many 1999", 0, 1), None);
    }

    #[test]
    fn everything_gets_a_name_and_keeps_it() {
        let board = json!({"elements": [{"x": 1}, {"id": "unnamed-0"}, {"id": ""}, {"id": 7}, 5], "layers": [{"id": " a "}, {"id": null}], "version": 3});
        let named = with_names(board.clone());
        assert_eq!(named, json!({"elements": [{"id": "unnamed-0-", "x": 1}, {"id": "unnamed-0"}, {"id": "unnamed-2"}, {"id": "7"}, 5], "layers": [{"id": "a"}, {"id": "unnamed-1"}], "version": 3}));
        assert_eq!(with_names(board), named);
        assert_eq!(with_names(named.clone()), named);
        assert_eq!(with_names(json!({"elements": {}})), json!({"elements": {}}));
        assert_eq!(with_names(json!({"elements": [{"id": "a", "layerId": 7}], "layers": [{"id": 7}]})), json!({"elements": [{"id": "a", "layerId": "7"}], "layers": [{"id": "7"}]}));
    }
}
