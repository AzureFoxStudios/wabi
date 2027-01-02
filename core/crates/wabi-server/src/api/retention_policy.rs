//! How long each room keeps its messages, and the clean-up that follows from it.
//!
//! The choices are in the small file `channel_retention.json` and nowhere else.
//! A room that is not in it keeps its messages for a day.

use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::PathBuf, sync::{Mutex, OnceLock}};
use wabidb::projections::messages::{MessageRecord, MessagesProjection};

/// The keep time of a room nobody gave one.
pub const WITHOUT_A_CHOICE: &str = "24h";
/// How many expired messages go in one save.
pub const TOGETHER: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RetentionOverrides {
    channels: HashMap<String, String>,
    /// A policy change affects messages created from this boundary onward.
    /// Old files have no epochs; their one current label applies from time 0.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    epochs: HashMap<String, Vec<RetentionEpoch>>,
    /// Breakout room -> the voice room it was opened from, whose time it takes on
    /// until somebody gives it a time of its own. No other room is ever in here.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    follows: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RetentionEpoch {
    pub from_micros: i64,
    pub label: String,
}

fn lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn path(data_dir: &str) -> PathBuf { PathBuf::from(data_dir).join("channel_retention.json") }

const RECOVERY_ERROR: &str = "Retention policy could not be read. Preserve channel_retention.json and restore it from a matching backup; do not delete it to resume startup.";
const MAX_EPOCHS_PER_CHANNEL: usize = 2048;

pub(crate) fn canonical_label(label: &str) -> anyhow::Result<String> {
    let label = label.trim().to_ascii_lowercase();
    match label.as_str() {
        "live" | "forever" => Ok(label),
        "never" | "off" => Ok("forever".into()),
        _ if timed_ms(&label).is_some_and(|ms| ms > 0 && ms <= 365 * 86_400_000) => Ok(label),
        _ => anyhow::bail!(RECOVERY_ERROR),
    }
}

fn read_unlocked(data_dir: &str) -> anyhow::Result<RetentionOverrides> {
    let bytes = match std::fs::read(path(data_dir)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(RetentionOverrides::default()),
        Err(_) => anyhow::bail!(RECOVERY_ERROR),
    };
    let mut data: RetentionOverrides = serde_json::from_slice(&bytes)
        .map_err(|_| anyhow::anyhow!(RECOVERY_ERROR))?;
    for (channel, label) in &mut data.channels {
        anyhow::ensure!(!channel.trim().is_empty(), RECOVERY_ERROR);
        *label = canonical_label(label)?;
    }
    for (channel, epochs) in &mut data.epochs {
        anyhow::ensure!(!channel.trim().is_empty() && data.channels.contains_key(channel), RECOVERY_ERROR);
        anyhow::ensure!(!epochs.is_empty() && epochs[0].from_micros == 0, RECOVERY_ERROR);
        anyhow::ensure!(epochs.len() <= MAX_EPOCHS_PER_CHANNEL, RECOVERY_ERROR);
        let mut previous = -1;
        for epoch in epochs.iter_mut() {
            anyhow::ensure!(epoch.from_micros > previous, RECOVERY_ERROR);
            epoch.label = canonical_label(&epoch.label)?;
            previous = epoch.from_micros;
        }
        anyhow::ensure!(epochs.last().is_some_and(|epoch| Some(&epoch.label) == data.channels.get(channel)), RECOVERY_ERROR);
    }
    Ok(data)
}

fn write_unlocked(data_dir: &str, data: &RetentionOverrides) -> anyhow::Result<()> {
    use std::io::Write;
    let path = path(data_dir);
    crate::seen_files::before_a_save(&path)?;
    let parent = path.parent().ok_or_else(|| anyhow::anyhow!("retention path has no parent"))?;
    std::fs::create_dir_all(parent)?;
    let bytes = serde_json::to_vec_pretty(data)?;
    let temporary = parent.join(format!(".channel-retention-{}.tmp", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let mut file = options.open(&temporary)?;
    let result = (|| -> anyhow::Result<()> {
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, &path)?;
        Ok(())
    })();
    if result.is_err() { let _ = std::fs::remove_file(&temporary); }
    result
}

pub fn set(data_dir: &str, channel_id: &str, label: &str) -> anyhow::Result<()> {
    set_with_previous(data_dir, channel_id, label, "24h")
}

/// `previous_label` is used only when a channel has no exact override yet.
/// Caller serializes this transition against message writes with
/// `retention_policy_lock`.
pub fn set_with_previous(data_dir: &str, channel_id: &str, label: &str, previous_label: &str) -> anyhow::Result<()> {
    set_at(data_dir, channel_id, label, previous_label, chrono::Utc::now().timestamp_micros())
}

fn set_at(data_dir: &str, channel_id: &str, label: &str, previous_label: &str, now_micros: i64) -> anyhow::Result<()> {
    let _guard = lock().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut data = read_unlocked(data_dir)?;
    anyhow::ensure!(!channel_id.trim().is_empty() && now_micros > 0, RECOVERY_ERROR);
    let label = canonical_label(label)?;
    let old = data.channels.get(channel_id).cloned().unwrap_or(canonical_label(previous_label)?);
    if old != label {
        let epochs = data.epochs.entry(channel_id.to_string()).or_insert_with(|| vec![RetentionEpoch {
            from_micros: 0, label: old,
        }]);
        anyhow::ensure!(epochs.len() < MAX_EPOCHS_PER_CHANNEL, "Retention history is full; remove older messages before changing this policy again");
        let boundary = now_micros.max(epochs.last().unwrap().from_micros.saturating_add(1));
        epochs.push(RetentionEpoch { from_micros: boundary, label: label.clone() });
    }
    data.channels.insert(channel_id.to_string(), label);
    write_unlocked(data_dir, &data)
}

/// Prune past generations that contain no active durable messages. The caller
/// holds the async policy lock, so no message can be written into a past epoch
/// while its indexed range is checked. Live generations are retained because
/// their session messages are not in the durable projection.
pub fn compact_empty_epochs(
    data_dir: &str,
    channel_id: &str,
    mut contains_messages: impl FnMut(i64, i64) -> anyhow::Result<bool>,
) -> anyhow::Result<usize> {
    let _guard = lock().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut data = read_unlocked(data_dir)?;
    let Some(epochs) = data.epochs.get_mut(channel_id) else { return Ok(0); };
    let mut removed = 0;
    let mut index = 0;
    while index + 1 < epochs.len() {
        if epochs[index].label == "live" {
            index += 1;
            continue;
        }
        let from = epochs[index].from_micros;
        let through = epochs[index + 1].from_micros.saturating_sub(1);
        if contains_messages(from, through)? {
            index += 1;
            continue;
        }
        if index == 0 { epochs[1].from_micros = 0; }
        epochs.remove(index);
        removed += 1;
    }
    if epochs.len() == 1 { data.epochs.remove(channel_id); }
    if removed > 0 { write_unlocked(data_dir, &data)?; }
    Ok(removed)
}

pub fn remove(data_dir: &str, channel_id: &str) -> anyhow::Result<()> {
    let _guard = lock().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut data = read_unlocked(data_dir)?;
    data.channels.remove(channel_id);
    data.epochs.remove(channel_id);
    data.follows.retain(|room, above| room != channel_id && above != channel_id);
    write_unlocked(data_dir, &data)
}

/// These breakout rooms take on the time of `above` from now on, also after a restart.
pub fn follow(data_dir: &str, above: &str, rooms: &[String]) -> anyhow::Result<()> {
    let _guard = lock().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut data = read_unlocked(data_dir)?;
    data.follows.extend(rooms.iter().map(|room| (room.clone(), above.to_owned())));
    write_unlocked(data_dir, &data)
}

/// These rooms have a time of their own now. Nothing is written when none followed.
pub fn stop_following(data_dir: &str, rooms: &[&str]) -> anyhow::Result<()> {
    let _guard = lock().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut data = read_unlocked(data_dir)?;
    let before = data.follows.len();
    data.follows.retain(|room, _| !rooms.contains(&room.as_str()));
    if data.follows.len() == before { return Ok(()); }
    write_unlocked(data_dir, &data)
}

pub fn followers(data_dir: &str, above: &str) -> anyhow::Result<Vec<String>> {
    let _guard = lock().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut rooms: Vec<String> = read_unlocked(data_dir)?.follows.into_iter()
        .filter_map(|(room, its)| (its == above).then_some(room)).collect();
    rooms.sort();
    Ok(rooms)
}

pub fn label(data_dir: &str, channel_id: &str) -> anyhow::Result<Option<String>> {
    let _guard = lock().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    Ok(read_unlocked(data_dir)?.channels.get(channel_id).cloned())
}

pub fn all(data_dir: &str) -> anyhow::Result<HashMap<String, String>> {
    let _guard = lock().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    Ok(read_unlocked(data_dir)?.channels)
}

/// Full immutable policy history for one channel. `None` means that no exact
/// override exists and the legacy WabiDB/default policy remains in force.
pub fn epochs(data_dir: &str, channel_id: &str) -> anyhow::Result<Option<Vec<RetentionEpoch>>> {
    let _guard = lock().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let data = read_unlocked(data_dir)?;
    let Some(label) = data.channels.get(channel_id) else { return Ok(None); };
    Ok(Some(data.epochs.get(channel_id).cloned().unwrap_or_else(|| vec![RetentionEpoch {
        from_micros: 0, label: label.clone(),
    }])))
}

pub fn deadline_for_message(epochs: &[RetentionEpoch], created_at_micros: i64) -> Option<i64> {
    let label = epochs.iter().rev().find(|epoch| epoch.from_micros <= created_at_micros)?.label.as_str();
    timed_ms(label).map(|ms| created_at_micros.saturating_add((ms as i64).saturating_mul(1_000)))
}

/// Index bounds for each timed generation's expired messages. Untimed
/// generations never enter the query, even if they are older than the cutoff.
pub fn expired_ranges(epochs: &[RetentionEpoch], now_micros: i64) -> Vec<(i64, i64)> {
    epochs.iter().enumerate().filter_map(|(index, epoch)| {
        let duration = timed_ms(&epoch.label)? as i64 * 1_000;
        let end = epochs.get(index + 1).map_or(i64::MAX, |next| next.from_micros.saturating_sub(1));
        let through = end.min(now_micros.saturating_sub(duration));
        (through >= epoch.from_micros).then_some((epoch.from_micros, through))
    }).collect()
}

/// How long a room's rule of today keeps a message. `None`: until somebody deletes it.
pub async fn channel_expiry_micros(state: &crate::state::AppState, channel_id: &str) -> Option<i64> {
    exact_micros(timed_ms(&crate::api::channels::retention_label(state, channel_id).await))
}

/// Delete every message in one channel whose retention ran out by
/// `now_micros`, at most `batch_limit` of them in one save, until each expired
/// range is empty. Whether anything is due is looked up first without holding
/// anybody up. Then `retention_policy_lock` is taken for each batch (policy
/// selection and deletion stay together) and released between batches, so
/// message sends are not held up while a large backlog drains. A message whose
/// delete fails is skipped for the rest of the sweep and the others are still
/// deleted; any policy, lookup or delete failure is then returned, never
/// swallowed, so a caller that must not serve unchecked history can refuse.
/// Returns the number of messages deleted.
pub async fn sweep_expired_channel(
    state: &crate::state::AppState,
    channel_id: &str,
    now_micros: i64,
    batch_limit: usize,
) -> anyhow::Result<usize> {
    // Without the list a room that keeps everything looks like one that keeps a day.
    anyhow::ensure!(!state.seen_files.waits_for("channel_retention.json"), "how long rooms keep their messages is not known: channel_retention.json is missing");
    sweep_expired_channel_with(state, channel_id, now_micros, batch_limit, |message_ids: Vec<String>| async move {
        state.wdb.erase_messages(channel_id, &message_ids, 0).await.map_err(anyhow::Error::from)
    }).await
}

/// What a sweep of one room knows between its batches.
#[derive(Default)]
struct Swept {
    failed: std::collections::HashSet<String>,
    /// Per range start: a range is listed newest first, so everything after this time is
    /// deleted already or could not be, and later batches do not scan it again.
    resume: HashMap<i64, i64>,
}

/// The next expired messages of a room, all from one range, and the start of that range.
async fn due(
    state: &crate::state::AppState, channel_id: &str, now_micros: i64, batch_limit: usize, swept: &Swept,
) -> anyhow::Result<Option<(i64, Vec<MessageRecord>)>> {
    let mut ranges = match epochs(&state.config.data_dir, channel_id)? {
        Some(epochs) => expired_ranges(&epochs, now_micros),
        None => match channel_expiry_micros(state, channel_id).await {
            Some(micros) => vec![(0, now_micros.saturating_sub(micros))],
            None => Vec::new(),
        },
    };
    // What everyone in a DM deleted for themselves is over too, whatever
    // the policy says. Nobody can see it any more.
    if let Some(unseen) = crate::conversation_erase::unseen(state, channel_id).await? {
        let through = unseen.saturating_sub(1);
        match ranges.iter_mut().find(|(from, _)| *from == 0) {
            Some(first) => first.1 = first.1.max(through),
            None => ranges.push((0, through)),
        }
    }
    for (from, through) in ranges {
        let end = swept.resume.get(&from).map_or(through, |cursor| (*cursor).min(through));
        // Failed messages are still listed; fetch past them so a full
        // batch always holds at least one message not yet tried.
        let limit = batch_limit + swept.failed.len();
        let mut listed = MessagesProjection::list_messages_in_time_range(
            state.wdb.engine().projection_state(), channel_id, from, end, limit,
        )?;
        listed.retain(|message| !swept.failed.contains(&message.message_id));
        if !listed.is_empty() { return Ok(Some((from, listed))); }
    }
    Ok(None)
}

async fn sweep_expired_channel_with<F, Fut>(
    state: &crate::state::AppState,
    channel_id: &str,
    now_micros: i64,
    batch_limit: usize,
    mut delete: F,
) -> anyhow::Result<usize>
where
    F: FnMut(Vec<String>) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<()>>,
{
    let batch_limit = batch_limit.max(1);
    let mut deleted = std::collections::HashSet::new();
    let mut swept = Swept::default();
    let mut first_error: Option<anyhow::Error> = None;
    while due(state, channel_id, now_micros, batch_limit, &swept).await?.is_some() {
        let policy_guard = state.retention_policy_lock.write().await;
        // The rule can have changed since the look.
        let Some((range, batch)) = due(state, channel_id, now_micros, batch_limit, &swept).await? else { break };
        if let Some(last) = batch.last() { swept.resume.insert(range, last.created_at_micros); }
        let ids: Vec<String> = batch.iter().map(|message| message.message_id.clone()).collect();
        for id in &ids {
            // A message that is still listed after its delete committed
            // would make this loop spin; fail instead.
            anyhow::ensure!(deleted.insert(id.clone()), "retention sweep made no progress in {channel_id}");
        }
        if let Err(error) = delete(ids.clone()).await {
            // One of them may be the reason. Alone, the others still go.
            for id in &ids {
                if ids.len() > 1 && delete(vec![id.clone()]).await.is_ok() { continue; }
                deleted.remove(id);
                swept.failed.insert(id.clone());
            }
            first_error.get_or_insert(error);
        }
        if let Some(messages) = state.session_messages.write().await.get_mut(channel_id) {
            messages.retain(|item| !item.get("id").and_then(|id| id.as_str()).is_some_and(|id| deleted.contains(id)));
        }
        if let Some(io) = state.socket_io() {
            for message in batch.iter().filter(|message| deleted.contains(&message.message_id)) {
                crate::socketio::emit_to_who_sees(
                    &io, state, channel_id, message.created_at_micros, "message-deleted",
                    &serde_json::json!({"channelId": channel_id, "messageId": message.message_id}),
                ).await;
            }
        }
        drop(policy_guard);
    }
    if let Some(error) = first_error {
        return Err(error.context(format!(
            "retention sweep of {channel_id} could not delete {} message(s); {} deleted",
            swept.failed.len(), deleted.len(),
        )));
    }
    Ok(deleted.len())
}

/// Channels the full retention sweep visits: the listed channels plus every
/// channel with an exact retention entry, so a deleted DM or group whose
/// entry remains is still swept. No duplicates; listed order first.
pub(crate) fn sweep_ids(listed: Vec<String>, sidecar_keys: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut ids: Vec<String> = listed.into_iter().filter(|id| seen.insert(id.clone())).collect();
    let mut extra: Vec<String> = sidecar_keys.into_iter().filter(|id| seen.insert(id.clone())).collect();
    extra.sort();
    ids.extend(extra);
    ids
}

/// Milliseconds for timed labels. `live` and `forever` intentionally return
/// None because they are distinct modes, not "no configured timer" aliases.
pub fn timed_ms(label: &str) -> Option<u64> {
    let normalized = label.trim().to_ascii_lowercase();
    if matches!(normalized.as_str(), "live" | "forever" | "never" | "off") { return None; }
    let split = normalized.find(|c: char| c.is_ascii_alphabetic()).unwrap_or(normalized.len());
    let (number, unit) = normalized.split_at(split);
    let amount = number.parse::<u64>().ok()?;
    let multiplier = match unit {
        "ms" | "millisecond" | "milliseconds" => 1,
        "s" | "sec" | "secs" | "second" | "seconds" => 1_000,
        "m" | "min" | "mins" | "minute" | "minutes" => 60_000,
        "h" | "hr" | "hrs" | "hour" | "hours" => 3_600_000,
        "d" | "day" | "days" => 86_400_000,
        _ => return None,
    };
    Some(amount.saturating_mul(multiplier))
}

/// Sub-minute policies need a fast sweep. Longer policies continue through the
/// regular minute sweep so idle servers do not scan every channel each second.
pub fn fast_sweep_channels(data_dir: &str) -> anyhow::Result<Vec<String>> {
    let _guard = lock().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let data = read_unlocked(data_dir)?;
    Ok(data.channels.iter().filter_map(|(channel, current)| {
        let short = |label: &str| timed_ms(label).is_some_and(|ms| ms > 0 && ms <= 60_000);
        if short(current) || data.epochs.get(channel).is_some_and(|epochs| epochs.iter().any(|epoch| short(&epoch.label))) {
            Some(channel.clone())
        } else {
            None
        }
    }).collect())
}

/// The milliseconds of a rule in the unit of the database. `None`: no timer.
fn exact_micros(ms: Option<u64>) -> Option<i64> {
    ms.filter(|ms| *ms > 0).map(|ms| i64::try_from(ms).unwrap_or(i64::MAX).saturating_mul(1_000))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_modes_survive_reload() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        set(root, "live-room", "live").unwrap();
        set(root, "short-room", "1h").unwrap();
        assert_eq!(label(root, "live-room").unwrap().as_deref(), Some("live"));
        assert_eq!(label(root, "short-room").unwrap().as_deref(), Some("1h"));
        assert_eq!(timed_ms("1h"), Some(3_600_000));
        assert_eq!(timed_ms("1250ms"), Some(1_250));
        assert_eq!(timed_ms("live"), None);
    }
    #[test]
    fn breakout_rooms_are_still_known_after_a_reload_and_forgotten_with_either_room() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let rooms = ["one", "two", "three"].map(String::from);
        follow(root, "stage", &rooms).unwrap();
        assert_eq!(followers(root, "stage").unwrap(), ["one", "three", "two"]);
        assert!(followers(root, "elsewhere").unwrap().is_empty());
        stop_following(root, &["one", "never listed"]).unwrap();
        remove(root, "two").unwrap();
        assert_eq!(followers(root, "stage").unwrap(), ["three"]);
        remove(root, "stage").unwrap();
        assert!(followers(root, "stage").unwrap().is_empty());
    }

    #[test]
    fn exact_milliseconds_use_microseconds_without_thousandfold_extension() {
        assert_eq!(exact_micros(timed_ms("5s")), Some(5_000_000));
        assert_eq!(exact_micros(timed_ms("1h")), Some(3_600_000_000));
        assert_eq!(exact_micros(timed_ms("1250ms")), Some(1_250_000));
        assert_eq!(exact_micros(timed_ms(WITHOUT_A_CHOICE)), Some(86_400_000_000));
        assert_eq!(exact_micros(None), None);
        assert_eq!(exact_micros(Some(0)), None);
        assert_eq!(exact_micros(Some(u64::MAX)), Some(i64::MAX));
    }

    #[test]
    fn fast_sweep_includes_short_timers_and_excludes_long_or_disabled_channels() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        set_at(root, "five-seconds", "5s", "24h", 1_000_000).unwrap();
        set_at(root, "thirty-seconds", "30s", "24h", 1_000_000).unwrap();
        set_at(root, "one-minute", "1m", "24h", 1_000_000).unwrap();
        set_at(root, "five-minutes", "5m", "24h", 1_000_000).unwrap();
        set_at(root, "forever", "forever", "24h", 1_000_000).unwrap();
        set_at(root, "five-seconds", "forever", "24h", 2_000_000).unwrap();
        let mut fast = fast_sweep_channels(root).unwrap();
        fast.sort();
        assert_eq!(fast, ["five-seconds", "one-minute", "thirty-seconds"]);
    }

    #[test]
    fn policy_changes_only_affect_messages_created_after_each_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        set_at(root, "room", "forever", "24h", 1_000_000).unwrap();
        set_at(root, "room", "5s", "24h", 2_000_000).unwrap();
        set_at(root, "room", "1h", "24h", 4_000_000).unwrap();
        let timeline = epochs(root, "room").unwrap().unwrap();
        assert_eq!(deadline_for_message(&timeline, 1_500_000), None);
        assert_eq!(deadline_for_message(&timeline, 2_500_000), Some(7_500_000));
        assert_eq!(deadline_for_message(&timeline, 4_500_000), Some(3_604_500_000));
        assert_eq!(expired_ranges(&timeline, 8_000_000), vec![(2_000_000, 3_000_000)]);
        assert_eq!(epochs(root, "room").unwrap().unwrap(), timeline);
        set_at(root, "room", "1h", "24h", 5_000_000).unwrap();
        assert_eq!(epochs(root, "room").unwrap().unwrap(), timeline, "same-value saves do not move the boundary");
    }

    #[test]
    fn legacy_one_label_file_preserves_old_policy_when_first_changed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::write(path(root), br#"{"channels":{"room":"forever"}}"#).unwrap();
        set_at(root, "room", "5s", "24h", 10_000_000).unwrap();
        let epochs = epochs(root, "room").unwrap().unwrap();
        assert_eq!(epochs, [
            RetentionEpoch { from_micros: 0, label: "forever".into() },
            RetentionEpoch { from_micros: 10_000_000, label: "5s".into() },
        ]);
        assert_eq!(deadline_for_message(&epochs, 9_000_000), None);
        assert_eq!(deadline_for_message(&epochs, 11_000_000), Some(16_000_000));
        assert_eq!(expired_ranges(&epochs, 14_000_000), Vec::<(i64, i64)>::new());
        assert_eq!(expired_ranges(&epochs, 16_000_000), vec![(10_000_000, 11_000_000)]);
    }

    #[test]
    fn corrupt_epoch_history_fails_closed_without_overwriting_it() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        for bytes in [
            br#"{"channels":{"room":"5s"},"epochs":{"room":[{"fromMicros":1,"label":"5s"}]}}"#.as_slice(),
            br#"{"channels":{"room":"5s"},"epochs":{"room":[{"fromMicros":0,"label":"forever"}]}}"#,
            br#"{"channels":{"room":"5s"},"epochs":{"room":[{"fromMicros":0,"label":"forever"},{"fromMicros":0,"label":"5s"}]}}"#,
        ] {
            std::fs::write(path(root), bytes).unwrap();
            assert!(all(root).is_err());
            assert!(set(root, "room", "forever").is_err());
            assert_eq!(std::fs::read(path(root)).unwrap(), bytes);
        }
    }

    #[test]
    fn empty_past_epochs_compact_without_changing_retained_message_policy() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::write(path(root), br#"{"channels":{"room":"forever"}}"#).unwrap();
        set_at(root, "room", "5s", "24h", 2_000_000).unwrap();
        set_at(root, "room", "1h", "24h", 3_000_000).unwrap();
        let removed = compact_empty_epochs(root, "room", |from, _| Ok(from == 0)).unwrap();
        assert_eq!(removed, 1);
        let timeline = epochs(root, "room").unwrap().unwrap();
        assert_eq!(timeline.len(), 2);
        assert_eq!(deadline_for_message(&timeline, 1_500_000), None);
        assert_eq!(deadline_for_message(&timeline, 3_500_000), Some(3_603_500_000));
    }

    #[test]
    fn damaged_or_unknown_policy_is_preserved_and_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        for bytes in [b"{".as_slice(), b"{}", b"null", b"{\"channels\":{\"room\":\"unknown\"}}", b"{\"channels\":{\"room\":\"0s\"}}"] {
            std::fs::write(path(root), bytes).unwrap();
            assert!(all(root).is_err());
            assert!(label(root, "room").is_err());
            assert!(set(root, "new", "forever").is_err());
            assert!(remove(root, "room").is_err());
            assert_eq!(std::fs::read(path(root)).unwrap(), bytes);
        }
    }

    #[test]
    fn unreadable_file_fails_but_missing_file_remains_a_fresh_install() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        assert!(all(root).unwrap().is_empty());
        std::fs::create_dir(path(root)).unwrap();
        assert!(all(root).is_err());
        assert!(set(root, "room", "live").is_err());
        assert!(path(root).is_dir());
    }

    async fn sweep_state() -> (tempfile::TempDir, std::sync::Arc<crate::state::AppState>) {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_string_lossy().to_string();
        let uploads_dir = dir.path().join("uploads");
        std::fs::create_dir_all(&uploads_dir).unwrap();
        let config = crate::config::ServerConfig {
            host: "127.0.0.1".into(),
            port: 3001,
            data_dir,
            uploads_dir: uploads_dir.to_string_lossy().to_string(),
            jwt_secret: "test-secret".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "test-node".into(),
            is_primary: true,
            server_role: crate::config::ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![],
            blacklist_file: dir.path().join("blacklist.txt").to_string_lossy().to_string(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: Default::default(),
        };
        let state = std::sync::Arc::new(crate::state::AppState::new(config).await.unwrap());
        (dir, state)
    }

    #[tokio::test]
    async fn sweep_loops_past_the_batch_limit_and_keeps_unexpired_messages() {
        use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};
        let (_dir, state) = sweep_state().await;
        let user = state.wdb.create_user("sweeper", None, "registered-test-hash").await.unwrap();
        let room = state.wdb.create_channel("timed", ChannelKind::Text, user, false).await.unwrap();
        state.wdb.add_channel_member(&room, user, MemberRole::Member).await.unwrap();
        set(&state.config.data_dir, &room, "5s").unwrap();
        let mut expired = Vec::new();
        for index in 0..5 {
            expired.push(state.wdb.send_message(&room, user, &format!("old {index}"), false, &[]).await.unwrap());
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let cutoff = chrono::Utc::now().timestamp_micros();
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let kept = state.wdb.send_message(&room, user, "new", false, &[]).await.unwrap();
        let now = cutoff + 5_000_000;
        let saved = || state.wdb.engine().projection_state().applied_commit_seq();
        let before = saved();
        assert_eq!(sweep_expired_channel(&state, &room, now, 2).await.unwrap(), 5);
        assert_eq!(saved() - before, 3, "two, two and one, each batch in one save");
        for id in &expired {
            assert!(state.wdb.get_message_typed(id).await.unwrap().unwrap().is_deleted, "{id} survived");
        }
        assert!(!state.wdb.get_message_typed(&kept).await.unwrap().unwrap().is_deleted);
        assert_eq!(sweep_expired_channel(&state, &room, now, 2).await.unwrap(), 0);
    }

    /// A channel with a 5s policy and `count` messages that are expired at
    /// the returned `now`, oldest first.
    async fn expired_room(state: &crate::state::AppState, count: usize) -> (String, Vec<String>, i64) {
        use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};
        let user = state.wdb.create_user("sweeper", None, "registered-test-hash").await.unwrap();
        let room = state.wdb.create_channel("timed", ChannelKind::Text, user, false).await.unwrap();
        state.wdb.add_channel_member(&room, user, MemberRole::Member).await.unwrap();
        set(&state.config.data_dir, &room, "5s").unwrap();
        let mut expired = Vec::new();
        for index in 0..count {
            expired.push(state.wdb.send_message(&room, user, &format!("old {index}"), false, &[]).await.unwrap());
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        (room, expired, chrono::Utc::now().timestamp_micros() + 5_000_000)
    }

    /// Also when it was in one save with the others.
    #[tokio::test]
    async fn one_failing_delete_does_not_stop_the_rest_of_the_channel() {
        for poison_index in [0, 3] {
            one_failing_delete_case(poison_index, 1).await;
            one_failing_delete_case(poison_index, 3).await;
        }
    }

    async fn one_failing_delete_case(poison_index: usize, together: usize) {
        use wabidb::engine::wabi_store::WabiStore;
        let (_dir, state) = sweep_state().await;
        let (room, expired, now) = expired_room(&state, 4).await;
        let poison = expired[poison_index].clone();
        let attempts = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        for _pass in 0..2 {
            let (poison, attempts, st) = (poison.clone(), attempts.clone(), state.clone());
            let result = sweep_expired_channel_with(&state, &room, now, together, move |ids: Vec<String>| {
                let (poison, attempts, st) = (poison.clone(), attempts.clone(), st.clone());
                async move {
                    attempts.lock().unwrap().push(ids.clone());
                    anyhow::ensure!(!ids.contains(&poison), "undecodable record");
                    for id in &ids { st.wdb.delete_message(id, 0).await?; }
                    Ok(())
                }
            }).await;
            let error = result.expect_err("a failed delete must still be reported").to_string();
            assert!(error.contains("1 message"), "{error}");
        }
        for id in expired.iter().filter(|id| **id != poison) {
            assert!(state.wdb.get_message_typed(id).await.unwrap().unwrap().is_deleted, "{id} survived behind the failed one");
        }
        assert!(!state.wdb.get_message_typed(&poison).await.unwrap().unwrap().is_deleted);
        let alone = attempts.lock().unwrap().iter().filter(|ids| **ids == [poison.clone()]).count();
        let tried = attempts.lock().unwrap().iter().filter(|ids| ids.contains(&poison)).count();
        assert_eq!(alone, 2, "each pass tries the failed message alone once, then skips it");
        assert!(tried <= 4, "at most once more in each pass, with the others: {tried}");
    }

    #[tokio::test]
    async fn a_waiting_sender_gets_the_policy_lock_between_batches() {
        use wabidb::engine::wabi_store::WabiStore;
        let (_dir, state) = sweep_state().await;
        let (room, expired, now) = expired_room(&state, 3).await;
        let sender_ran = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen_at_delete = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let (flag, seen, st) = (sender_ran.clone(), seen_at_delete.clone(), state.clone());
        let deleted = sweep_expired_channel_with(&state, &room, now, 1, move |ids: Vec<String>| {
            let (flag, seen, st) = (flag.clone(), seen.clone(), st.clone());
            async move {
                let first = seen.lock().unwrap().is_empty();
                seen.lock().unwrap().push(flag.load(std::sync::atomic::Ordering::SeqCst));
                if first {
                    // A message send queues for the lock during the first batch.
                    let (flag, sender) = (flag.clone(), st.clone());
                    tokio::spawn(async move {
                        let _guard = sender.retention_policy_lock.read().await;
                        flag.store(true, std::sync::atomic::Ordering::SeqCst);
                    });
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                for id in &ids { st.wdb.delete_message(id, 0).await?; }
                Ok(())
            }
        }).await.unwrap();
        assert_eq!(deleted, expired.len());
        assert_eq!(*seen_at_delete.lock().unwrap(), [false, true, true], "the sender waited for the whole drain");
    }

    #[tokio::test]
    async fn sweep_fails_when_the_retention_file_is_damaged() {
        let (_dir, state) = sweep_state().await;
        std::fs::write(path(&state.config.data_dir), b"{ not json").unwrap();
        let now = chrono::Utc::now().timestamp_micros();
        assert!(sweep_expired_channel(&state, "dm-user-1-user-2", now, 1000).await.is_err());
    }

    #[test]
    fn sweep_ids_is_a_union_without_duplicates() {
        let ids = sweep_ids(
            vec!["a".into(), "b".into(), "a".into()],
            vec!["c".to_string(), "b".into(), "d".into(), "c".into()],
        );
        assert_eq!(ids, ["a", "b", "c", "d"]);
    }

}
