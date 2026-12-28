use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Role {
    Member = 0,
    Moderator = 1,
    Admin = 2,
}

#[derive(Debug, Clone)]
pub struct ChannelMemberChecker {
    members: HashMap<(u64, u64), Role>,
}

impl ChannelMemberChecker {
    pub fn new() -> Self {
        Self {
            members: HashMap::new(),
        }
    }

    pub fn add_member(&mut self, channel_id: u64, user_id: u64, role: Role) {
        self.members.insert((channel_id, user_id), role);
    }

    pub fn remove_member(&mut self, channel_id: u64, user_id: u64) -> bool {
        self.members.remove(&(channel_id, user_id)).is_some()
    }

    pub fn can_send(&self, channel_id: u64, user_id: u64) -> bool {
        self.members.contains_key(&(channel_id, user_id))
    }

    pub fn can_admin(&self, channel_id: u64, user_id: u64) -> bool {
        self.members
            .get(&(channel_id, user_id))
            .is_some_and(|role| *role >= Role::Admin)
    }

    pub fn get_role(&self, channel_id: u64, user_id: u64) -> Option<Role> {
        self.members.get(&(channel_id, user_id)).copied()
    }

    pub fn channel_members(&self, channel_id: u64) -> Vec<u64> {
        self.members
            .iter()
            .filter(|((cid, _), _)| *cid == channel_id)
            .map(|((_, uid), _)| *uid)
            .collect()
    }
}

impl Default for ChannelMemberChecker {
    fn default() -> Self {
        Self::new()
    }
}
