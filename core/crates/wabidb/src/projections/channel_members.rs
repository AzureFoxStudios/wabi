//! Channel members projection: who belongs to which channel, and each
//! channel's membership revision.
//!
//! Handles `channel_member_added`, `channel_member_removed` and
//! `channel_members_changed`. The rows live in the tables `channel_members` and
//! `channel_membership_versions`. The user deletion projection removes a deleted
//! user's rows here ([`remove_user`]).

use crate::store::ProjectionState;
use crate::format::versioned::{self, RecordFormat};
use crate::error::Result;
use crate::projections::codec::{readable, RecordCodec};
use crate::projections::handler::{DurableEvent, Projection};
use crate::store::rows::{self, Table};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChannelMemberRecord {
    pub channel_id: String,
    pub user_id: u64,
    pub joined_at_micros: i64,
    pub role: u8,
    pub nick: Option<String>,
}

/// New event payload, not an extension of the historical postcard record.
/// A command may encrypt only one event per stream, so group creation and
/// ownership transfer use one validated membership delta on that stream.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChannelMembersChanged {
    pub channel_id: String,
    pub upserts: Vec<ChannelMemberRecord>,
    pub removals: Vec<u64>,
}

impl ChannelMembersChanged {
    pub fn validate(&self) -> Result<()> {
        let mut ids = std::collections::HashSet::new();
        let valid = !self.channel_id.is_empty()
            && self.upserts.iter().all(|m| {
                m.channel_id == self.channel_id
                    && m.user_id > 0
                    && m.role <= 3
                    && ids.insert(m.user_id)
            })
            && self.removals.iter().all(|id| *id > 0 && ids.insert(*id));
        if !valid {
            return Err(crate::error::WabiError::Validation {
                command: "channel_members_changed".into(),
                reason: "invalid channel, member, role, duplicate or overlapping membership delta"
                    .into(),
            });
        }
        Ok(())
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let change: Self =
            serde_json::from_slice(bytes).map_err(|e| crate::error::WabiError::Corrupt {
                location: "channel_members_changed event".into(),
                detail: e.to_string(),
            })?;
        change.validate()?;
        Ok(change)
    }
}

impl RecordCodec for ChannelMemberRecord {
    fn codec_name() -> &'static str {
        "channel_members"
    }

    fn encode(&self) -> Vec<u8> {
        encode_record(self)
    }

    fn decode(buf: &[u8]) -> Result<Self> {
        decode_record(buf)
    }
}

impl From<ChannelMemberRecord> for crate::domain::ChannelMember {
    fn from(r: ChannelMemberRecord) -> Self {
        use crate::domain::MemberRole;
        Self {
            channel_id: r.channel_id,
            user_id: r.user_id,
            role: match r.role {
                3 => MemberRole::Owner,
                2 => MemberRole::Admin,
                1 => MemberRole::Moderator,
                _ => MemberRole::Member,
            },
            joined_at_micros: r.joined_at_micros,
        }
    }
}

/// Versioned durable layout of [`ChannelMemberRecord`]; see `format::versioned`.
const FORMAT: RecordFormat = RecordFormat::new(*b"CMEM", "channel_members projection");

pub fn encode_record(r: &ChannelMemberRecord) -> Vec<u8> {
    versioned::encode_v1(&FORMAT, r)
}

pub fn decode_record(buf: &[u8]) -> Result<ChannelMemberRecord> {
    versioned::decode_v1(&FORMAT, buf)
}

pub fn encode_key(channel_id: &str, user_id: u64) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
    buf.extend_from_slice(channel_id.as_bytes());
    buf.extend_from_slice(&user_id.to_le_bytes());
    buf
}

/// Key prefix shared by every member row of one channel.
fn channel_prefix(channel_id: &str) -> Vec<u8> {
    let mut prefix = Vec::new();
    prefix.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
    prefix.extend_from_slice(channel_id.as_bytes());
    prefix
}

impl ChannelMembersProjection {
    /// Look up a single channel member.
    pub fn get_member(
        state: &ProjectionState,
        channel_id: &str,
        user_id: u64,
    ) -> Result<Option<ChannelMemberRecord>> {
        let key = encode_key(channel_id, user_id);
        state.read(|conn| rows::get(conn, Table::ChannelMembers, &key))?
            .map(|bytes| decode_record(&bytes))
            .transpose()
    }

    /// List all members of a channel (in key order).
    pub fn list_members(
        state: &ProjectionState,
        channel_id: &str,
    ) -> Result<Vec<ChannelMemberRecord>> {
        let prefix = channel_prefix(channel_id);
        let upper = crate::projections::messages::prefix_successor(&prefix);
        let mut results = Vec::new();
        state.read(|conn| {
            rows::scan(conn, Table::ChannelMembers, &prefix, Some(&upper), false, |_key, value| {
                results.push(decode_record(value)?);
                Ok(true)
            })
        })?;
        Ok(results)
    }

    /// The ids of the channels `user_id` is a member of, in key order. Rows that do not decode are left out. One
    /// indexed lookup (the `user_id` column), not a scan of every membership.
    pub fn channel_ids_of_user(state: &ProjectionState, user_id: u64) -> Result<Vec<String>> {
        let mut channels = Vec::new();
        state.read(|conn| {
            rows::scan_members_of_user(conn, user_id, |key, value| {
                if let Some(record) = readable("channel_members", key, decode_record(value)) {
                    if record.user_id == user_id {
                        channels.push(record.channel_id);
                    }
                }
                Ok(true)
            })
        })?;
        Ok(channels)
    }

    /// Zero is the legacy-checkpoint baseline; the first subsequent membership
    /// event establishes a durable revision. Never use process-local counters.
    pub fn revision(state: &ProjectionState, channel_id: &str) -> Result<u64> {
        state.read(|conn| {
                rows::get(conn, Table::ChannelMembershipVersions, channel_id.as_bytes())
            })?
            .map_or(Ok(0), |bytes| {
                <[u8; 8]>::try_from(bytes.as_slice()).map(u64::from_le_bytes).map_err(|_| {
                    crate::error::WabiError::Corrupt {
                        location: "channel_membership_versions".into(),
                        detail: "invalid revision".into(),
                    }
                })
            })
    }
}

/// The channel whose members an event changes.
pub(crate) fn channel_of(event: &DurableEvent) -> Result<String> {
    if event.event_type == "channel_members_changed" {
        ChannelMembersChanged::decode(&event.payload).map(|change| change.channel_id)
    } else {
        decode_record(&event.payload).map(|record| record.channel_id)
    }
}

/// The `user_deleted` cascade: remove every membership of `user_id`, and set
/// the revision of each channel a row was removed from to `commit_seq`, as a
/// membership event does (consumers compare it to notice that membership
/// changed). Rows that do not decode are left alone.
pub(crate) fn remove_user(
    state: &ProjectionState,
    user_id: u64,
    commit_seq: u64,
) -> Result<()> {
    let revision = commit_seq.to_le_bytes();
    state.write(|conn| {
        let mut rows = Vec::new();
        rows::scan_members_of_user(conn, user_id, |key, value| {
            if let Some(record) = readable("channel_members", key, decode_record(value)) {
                if record.user_id == user_id {
                    rows.push((key.to_vec(), record.channel_id));
                }
            }
            Ok(true)
        })?;
        for (key, channel_id) in rows {
            rows::delete_channel_member(conn, &key)?;
            rows::put_membership_version(conn, channel_id.as_bytes(), &revision)?;
        }
        Ok(())
    })
}

/// Test support: store a member row as it is, also one that no event makes any
/// more. `key` must end with the user id, as [`encode_key`] writes it. It needs
/// the writer's side: `WabiDbEngine::change_tables`.
#[doc(hidden)]
pub fn insert_raw_for_tests(state: &ProjectionState, key: &[u8], record: &[u8]) -> Result<()> {
    let user_id = u64::from_le_bytes(key[key.len() - 8..].try_into().unwrap());
    state.write(|conn| rows::put_channel_member(conn, key, user_id, record))
}

pub struct ChannelMembersProjection;

impl Projection for ChannelMembersProjection {
    fn event_type(&self) -> &str {
        "channel_member_added"
    }

    fn event_types(&self) -> Vec<&str> {
        vec![
            "channel_member_added",
            "channel_member_removed",
            "channel_members_changed",
        ]
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let revision = event.commit_seq.to_le_bytes();
        if event.event_type == "channel_members_changed" {
            // Validate the entire delta before mutating any row.
            let change = ChannelMembersChanged::decode(&event.payload)?;
            if event.stream_id != format!("channel_members:{}", change.channel_id) {
                return Err(crate::error::WabiError::Validation {
                    command: event.event_type.clone(),
                    reason: "membership stream mismatch".into(),
                });
            }
            return state.write(|conn| {
                for id in &change.removals {
                    rows::delete_channel_member(conn, &encode_key(&change.channel_id, *id))?;
                }
                for record in &change.upserts {
                    rows::put_channel_member(
                        conn,
                        &encode_key(&change.channel_id, record.user_id),
                        record.user_id,
                        &encode_record(record),
                    )?;
                }
                rows::put_membership_version(conn, change.channel_id.as_bytes(), &revision)
            });
        }
        let record: ChannelMemberRecord = decode_record(&event.payload)?;
        let key = encode_key(&record.channel_id, record.user_id);
        let added = match event.event_type.as_str() {
            "channel_member_added" => true,
            // A repeated leave is an idempotent no-op. Decode first so
            // malformed removals cannot be acknowledged as successful.
            "channel_member_removed" => false,
            other => {
                return Err(crate::error::WabiError::Validation {
                    command: other.into(),
                    reason: "unexpected channel membership event".into(),
                })
            }
        };
        state.write(|conn| {
            if added {
                rows::put_channel_member(conn, &key, record.user_id, &encode_record(&record))?;
            } else {
                rows::delete_channel_member(conn, &key)?;
            }
            rows::put_membership_version(conn, record.channel_id.as_bytes(), &revision)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_validates_before_mutation_and_legacy_events_advance_revision() {
        let state = ProjectionState::new();
        let record = ChannelMemberRecord {
            channel_id: "group-test".into(),
            user_id: 9,
            joined_at_micros: 10,
            role: 0,
            nick: Some("kept".into()),
        };
        ChannelMembersProjection
            .apply(
                &DurableEvent {
                    commit_seq: 1,
                    stream_id: "channel_members:group-test".into(),
                    event_type: "channel_member_added".into(),
                    payload: encode_record(&record),
                },
                &state,
            )
            .unwrap();
        for (stream, upserts, removals) in [
            ("channel_members:group-test", vec![record.clone()], vec![9]),
            ("channel_members:other", vec![], vec![9]),
            ("channel_members:group-test", vec![], vec![9, 9]),
            ("channel_members:group-test", vec![], vec![9, 0]),
        ] {
            let change = ChannelMembersChanged {
                channel_id: "group-test".into(),
                upserts,
                removals,
            };
            assert!(ChannelMembersProjection
                .apply(
                    &DurableEvent {
                        commit_seq: 2,
                        stream_id: stream.into(),
                        event_type: "channel_members_changed".into(),
                        payload: serde_json::to_vec(&change).unwrap()
                    },
                    &state
                )
                .is_err());
            assert_eq!(
                ChannelMembersProjection::get_member(&state, "group-test", 9).unwrap(),
                Some(record.clone())
            );
            assert_eq!(
                ChannelMembersProjection::revision(&state, "group-test").unwrap(),
                1
            );
        }
        ChannelMembersProjection
            .apply(
                &DurableEvent {
                    commit_seq: 3,
                    stream_id: "channel_members:group-test".into(),
                    event_type: "channel_member_removed".into(),
                    payload: encode_record(&record),
                },
                &state,
            )
            .unwrap();
        assert_eq!(
            ChannelMembersProjection::revision(&state, "group-test").unwrap(),
            3
        );
        assert_eq!(
            ChannelMembersProjection::revision(&state, "legacy-snapshot-group").unwrap(),
            0
        );
    }

    #[test]
    fn corrupt_membership_list_fails_instead_of_choosing_a_different_owner() {
        let state = ProjectionState::new();
        insert_raw_for_tests(&state, &encode_key("group-test", 9), &[255]).unwrap();
        assert!(ChannelMembersProjection::list_members(&state, "group-test").is_err());
        assert!(ChannelMembersProjection::list_members(&state, "other")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn insert_and_lookup() {
        let state = ProjectionState::new();
        let proj = ChannelMembersProjection;

        let r = ChannelMemberRecord {
            channel_id: "ch_01".into(),
            user_id: 42,
            joined_at_micros: 1_000_000,
            role: 2,
            nick: Some("alice".into()),
        };

        let event = DurableEvent {
            commit_seq: 1,
            stream_id: "ch_01".into(),
            event_type: "channel_member_added".into(),
            payload: encode_record(&r),
        };

        proj.apply(&event, &state).unwrap();

        let decoded = ChannelMembersProjection::get_member(&state, "ch_01", 42)
            .unwrap()
            .unwrap();
        assert_eq!(decoded.user_id, 42);
        assert_eq!(decoded.role, 2);
        assert_eq!(decoded.nick, Some("alice".into()));
    }

    #[test]
    fn event_type_returns_correct() {
        let proj = ChannelMembersProjection;
        assert!(proj.event_types().contains(&"channel_member_removed"));
    }

    #[test]
    fn remove_is_scoped_idempotent_and_allows_rejoin() {
        let state = ProjectionState::new();
        let apply = |kind: &str, channel: &str, user_id| {
            ChannelMembersProjection
                .apply(
                    &DurableEvent {
                        commit_seq: 1,
                        stream_id: format!("channel_members:{channel}"),
                        event_type: kind.into(),
                        payload: encode_record(&ChannelMemberRecord {
                            channel_id: channel.into(),
                            user_id,
                            joined_at_micros: 1,
                            role: 0,
                            nick: None,
                        }),
                    },
                    &state,
                )
                .unwrap();
        };
        for (channel, uid) in [("ch_a", 1), ("ch_b", 1), ("ch_a", 2)] {
            apply("channel_member_added", channel, uid);
        }
        for _ in 0..2 {
            apply("channel_member_removed", "ch_a", 1);
        }
        assert!(ChannelMembersProjection::get_member(&state, "ch_a", 1)
            .unwrap()
            .is_none());
        assert!(ChannelMembersProjection::get_member(&state, "ch_b", 1)
            .unwrap()
            .is_some());
        assert!(ChannelMembersProjection::get_member(&state, "ch_a", 2)
            .unwrap()
            .is_some());
        apply("channel_member_added", "ch_a", 1);
        assert!(ChannelMembersProjection::get_member(&state, "ch_a", 1)
            .unwrap()
            .is_some());
        assert!(ChannelMembersProjection
            .apply(
                &DurableEvent {
                    commit_seq: 2,
                    stream_id: "channel_members:ch_a".into(),
                    event_type: "channel_member_removed".into(),
                    payload: vec![0xff],
                },
                &state
            )
            .is_err());
        assert!(ChannelMembersProjection::get_member(&state, "ch_a", 1)
            .unwrap()
            .is_some());
    }

    #[test]
    fn typed_list_members_returns_all() {
        let state = ProjectionState::new();
        let proj = ChannelMembersProjection;
        for user_id in [1u64, 2, 3] {
            let r = ChannelMemberRecord {
                channel_id: "ch_01".into(),
                user_id,
                joined_at_micros: user_id as i64 * 1_000_000,
                role: 0,
                nick: None,
            };
            proj.apply(
                &DurableEvent {
                    commit_seq: user_id,
                    stream_id: "ch_01".into(),
                    event_type: "channel_member_added".into(),
                    payload: encode_record(&r),
                },
                &state,
            )
            .unwrap();
        }
        let members = ChannelMembersProjection::list_members(&state, "ch_01").unwrap();
        assert_eq!(members.len(), 3);
    }
}
