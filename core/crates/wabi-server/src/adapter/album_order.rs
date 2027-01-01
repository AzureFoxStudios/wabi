//! The order of the items of an album, as a person arranged it.
//!
//! A listing sorts by `sort_order`, and items with the same number by age. All
//! are 0 until somebody arranges the album; then the numbers leave gaps, so
//! that moving one item later writes that item and no other.
use super::*;
use std::collections::HashMap;
use wabidb::projections::album_items::{encode_record, AlbumItemRecord, AlbumItemsProjection};

/// The most items an album can have to be arranged. A command writes at most
/// one event per stream, so each item it changes needs a stream of its own:
/// `album_item_order:0` and so on, shared by all albums of the server. Each
/// stays open while the server runs, which is why there are not more.
pub const MAX_ARRANGED_ITEMS: usize = 200;

/// The most that one arrangement writes. Each changed item is stored whole, and
/// a caption can be long: without this a tiny request could keep everybody's
/// writes waiting for very long. Usual items are far below it.
const MAX_ARRANGED_BYTES: usize = 1024 * 1024;

/// What became of an order somebody asked for.
#[derive(Debug, PartialEq, Eq)]
pub enum Arranged {
    /// So many bytes were written for it.
    Saved(usize),
    /// It does not name exactly what the album holds.
    NotTheAlbum,
    /// The texts of the items are too long to store them all again at once.
    TooMuchText,
}

const GAP: i64 = 1 << 20;

/// Where a new item goes: behind the others once the album is arranged.
pub(super) fn place_for_new(items: &[AlbumItemRecord]) -> i64 {
    if items.iter().all(|item| item.sort_order == 0) {
        return 0;
    }
    items.iter().map(|item| item.sort_order).max().unwrap_or(0).saturating_add(GAP)
}

/// A number for every item of `wanted`, which holds, in the new order, the
/// place each item has now and its number now. As many as possible keep theirs.
fn arrange(wanted: &[(usize, i64)]) -> Vec<i64> {
    let kept = longest_in_order(wanted);
    let mut numbers = vec![0; wanted.len()];
    let mut from = 0;
    // The stretches of moved items, each before a kept one or at the end.
    for next in kept.iter().copied().map(Some).chain([None]) {
        let end = next.unwrap_or(wanted.len());
        let moved = (end - from) as i64;
        let before = from.checked_sub(1).map(|at| wanted[at].1);
        let after = next.map(|at| wanted[at].1);
        let room = GAP * (moved + 1);
        let bounds = match (before, after) {
            (Some(low), Some(high)) => Some((low, high)),
            (Some(low), None) => low.checked_add(room).map(|high| (low, high)),
            (None, Some(high)) => high.checked_sub(room).map(|low| (low, high)),
            (None, None) => Some((0, room)),
        };
        let step = bounds.and_then(|(low, high)| high.checked_sub(low)).map_or(0, |width| width / (moved + 1));
        if moved > 0 && step == 0 {
            return (1..=wanted.len() as i64).map(|at| at * GAP).collect();
        }
        for (count, number) in numbers[from..end].iter_mut().enumerate() {
            *number = bounds.map_or(0, |(low, _)| low) + step * (count as i64 + 1);
        }
        if let Some(at) = next {
            numbers[at] = wanted[at].1;
        }
        from = end + 1;
    }
    numbers
}

/// The most items that are in the right order among themselves already.
fn longest_in_order(wanted: &[(usize, i64)]) -> Vec<usize> {
    let mut best: Vec<(usize, Option<usize>)> = Vec::with_capacity(wanted.len());
    for (at, (place, _)) in wanted.iter().enumerate() {
        let previous = (0..at).filter(|&other| wanted[other].0 < *place).max_by_key(|&other| best[other].0);
        best.push((previous.map_or(1, |other| best[other].0 + 1), previous));
    }
    let mut chain = Vec::new();
    let mut at = (0..best.len()).max_by_key(|&at| best[at].0);
    while let Some(here) = at {
        chain.push(here);
        at = best[here].1;
    }
    chain.reverse();
    chain
}

impl WdbAdapter {
    /// Arrange the items of an album in the order of `ids`, all in one command:
    /// after a crash either the whole new order holds or the old one. Only
    /// `Saved` wrote anything.
    pub async fn arrange_album(&self, album_id: &str, ids: &[String], user_id: u64) -> Result<Arranged> {
        // Every write of an item stores its whole record, so none may come between.
        let _writing = self.album_item_write.lock().await;
        let room_id = self.album_parent_room_id(album_id, "arrange_album")?;
        let items = AlbumItemsProjection::list_items(self.engine.projection_state(), album_id, false)?;
        if ids.len() != items.len() || ids.len() > MAX_ARRANGED_ITEMS {
            return Ok(Arranged::NotTheAlbum);
        }
        let mut places: HashMap<&str, usize> = items.iter().enumerate().map(|(at, item)| (item.item_id.as_str(), at)).collect();
        // Taken out as it is found, so an id named twice is not found again.
        let Some(order) = ids.iter().map(|id| places.remove(id.as_str())).collect::<Option<Vec<usize>>>() else {
            return Ok(Arranged::NotTheAlbum);
        };
        let wanted: Vec<(usize, i64)> = order.iter().map(|&at| (at, items[at].sort_order)).collect();
        let changed: Vec<Vec<u8>> = arrange(&wanted)
            .into_iter()
            .zip(&wanted)
            .filter(|(number, (_, now))| number != now)
            .map(|(number, (at, _))| encode_record(&AlbumItemRecord { sort_order: number, ..items[*at].clone() }))
            .collect();
        if changed.is_empty() {
            return Ok(Arranged::Saved(0));
        }
        let bytes = changed.iter().map(Vec::len).sum();
        if bytes > MAX_ARRANGED_BYTES {
            return Ok(Arranged::TooMuchText);
        }
        // One guard for all the files named: a second one could wait for a
        // close that waits for the first.
        let _names_upload = self.upload_writes.begin("album_item_updated", &changed.concat()).await;
        let events = changed
            .into_iter()
            .enumerate()
            .map(|(at, plaintext)| EventToWrite {
                stream_id: format!("album_item_order:{at}"),
                event_type: "album_item_updated".into(),
                stream_kind: 6,
                record_kind: RecordKind::Event,
                plaintext,
            })
            .collect();
        self.commit_events(user_id, "arrange_album", events, Some(&room_id)).await?;
        Ok(Arranged::Saved(bytes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Sorts like a listing does, and says how many numbers changed.
    fn check(numbers: &[i64], order: &[usize]) -> (Vec<i64>, usize) {
        let wanted: Vec<(usize, i64)> = order.iter().map(|&at| (at, numbers[at])).collect();
        let mut next = numbers.to_vec();
        for (&at, number) in order.iter().zip(arrange(&wanted)) {
            next[at] = number;
        }
        let mut listed: Vec<usize> = (0..numbers.len()).collect();
        listed.sort_by_key(|&at| next[at]);
        assert_eq!(listed, order, "{numbers:?} became {next:?}");
        let changed = next.iter().zip(numbers).filter(|(a, b)| a != b).count();
        (next, changed)
    }

    #[test]
    fn a_move_writes_one_item_once_the_album_is_arranged() {
        assert_eq!(check(&[0; 5], &[0, 1, 2, 3, 4]).1, 0, "nothing moved");
        assert_eq!(check(&[0; 5], &[4, 0, 1, 2, 3]).1, 1, "to the front");
        assert_eq!(check(&[0; 5], &[1, 2, 3, 4, 0]).1, 1, "to the end");
        assert_eq!(check(&[0; 5], &[0, 4, 1, 2, 3]).1, 5, "between items without numbers: all get one");
        let arranged: Vec<i64> = (1..=5).map(|at| at * GAP).collect();
        assert_eq!(check(&arranged, &[0, 4, 1, 2, 3]).1, 1);
        assert_eq!(check(&arranged, &[1, 0, 2, 4, 3]).1, 2);
        assert_eq!(check(&[], &[]).1, 0);
        // Numbers without room between them, and at the edges of what fits.
        assert_eq!(check(&[1, 2, 3], &[0, 2, 1]).0, [GAP, 3 * GAP, 2 * GAP]);
        check(&[i64::MIN, 0, i64::MAX], &[2, 0, 1]);
        check(&[i64::MIN, 0, i64::MAX], &[1, 2, 0]);
    }

    #[test]
    fn every_order_of_six_items_comes_out_as_asked() {
        fn orders(rest: Vec<usize>) -> Vec<Vec<usize>> {
            if rest.is_empty() {
                return vec![vec![]];
            }
            rest.iter().flat_map(|&first| {
                orders(rest.iter().copied().filter(|&other| other != first).collect()).into_iter().map(move |mut tail| {
                    tail.insert(0, first);
                    tail
                })
            }).collect()
        }
        for start in [[0; 6], [-GAP, 0, 0, 0, 0, GAP], [1, 1, 2, 3, 5, 8], [GAP, 2 * GAP, 3 * GAP, 4 * GAP, 5 * GAP, 6 * GAP]] {
            for order in orders((0..6).collect()) {
                check(&start, &order);
            }
        }
    }

    #[test]
    fn the_same_drag_again_and_again_stays_right() {
        let mut order: Vec<usize> = (0..8).collect();
        let mut numbers = vec![0; 8];
        for round in 0..400 {
            let last = order.pop().unwrap();
            order.insert(round % 3, last);
            // `check` needs the numbers in the order of the present listing.
            let mut listed: Vec<usize> = (0..8).collect();
            listed.sort_by_key(|&at| numbers[at]);
            let wanted: Vec<(usize, i64)> = order.iter().map(|at| (listed.iter().position(|other| other == at).unwrap(), numbers[*at])).collect();
            for (&at, number) in order.iter().zip(arrange(&wanted)) {
                numbers[at] = number;
            }
            let mut now: Vec<usize> = (0..8).collect();
            now.sort_by_key(|&at| numbers[at]);
            assert_eq!(now, order, "round {round}");
        }
    }
}
