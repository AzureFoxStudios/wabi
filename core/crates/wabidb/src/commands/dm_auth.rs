use crate::error::{Result, WabiError};
use std::collections::HashSet;

#[derive(Debug, Clone)]
pub struct DmAuth {
    participants: HashSet<u64>,
}

impl DmAuth {
    pub fn new(participants: Vec<u64>) -> Self {
        Self {
            participants: participants.into_iter().collect(),
        }
    }

    pub fn add_participant(&mut self, user_id: u64) {
        self.participants.insert(user_id);
    }

    pub fn remove_participant(&mut self, user_id: u64) -> bool {
        self.participants.remove(&user_id)
    }

    pub fn is_authorized(&self, user_id: u64) -> Result<()> {
        if self.participants.contains(&user_id) {
            Ok(())
        } else {
            Err(WabiError::Forbidden {
                user_id,
                command: "dm_auth".into(),
            })
        }
    }

    pub fn is_participant(&self, user_id: u64) -> bool {
        self.participants.contains(&user_id)
    }

    pub fn participants(&self) -> impl Iterator<Item = &u64> {
        self.participants.iter()
    }
}
