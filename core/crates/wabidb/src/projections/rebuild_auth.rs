use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
pub struct ChannelMemberData {
    pub channel_id: u64,
    pub user_id: u64,
    pub role: u8,
}

#[derive(Debug, Clone, Default)]
pub struct AuthSnapshot {
    pub channels: HashMap<u64, HashSet<u64>>,
}

impl AuthSnapshot {
    pub fn new() -> Self {
        Self {
            channels: HashMap::new(),
        }
    }

    pub fn member_count(&self, channel_id: u64) -> usize {
        self.channels.get(&channel_id).map_or(0, |s| s.len())
    }

    pub fn is_member(&self, channel_id: u64, user_id: u64) -> bool {
        self.channels
            .get(&channel_id)
            .is_some_and(|members| members.contains(&user_id))
    }
}

pub fn rebuild_authorization(
    projection_state: &[ChannelMemberData],
    _target_commit_seq: u64,
) -> AuthSnapshot {
    let mut snapshot = AuthSnapshot::new();
    for member in projection_state {
        snapshot
            .channels
            .entry(member.channel_id)
            .or_default()
            .insert(member.user_id);
    }
    snapshot
}
