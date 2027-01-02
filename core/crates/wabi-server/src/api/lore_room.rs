//! Room on the disk for what goes into a Lore project. Files of projects leave the same reserve free
//! as every other file (`upload_limits`), in the folder for temporary files and in Lore's own.
use std::{io, path::PathBuf, sync::atomic::{AtomicU64, Ordering}};

use wabi_lore::COPIES;

use crate::upload_limits::require_room;

/// How much arrives between two looks at the free room.
const BETWEEN_LOOKS: u64 = 8 * 1024 * 1024;
/// So much of an archive is read without asking. A change that only takes files away is that small,
/// and it has to go in on a full disk too.
const SMALL_ARCHIVE: u64 = 1024 * 1024;

/// What all uploads together will still take in Lore's folder. Each alone could fit, and all of them not.
static COMING: AtomicU64 = AtomicU64::new(0);

/// One upload. What it will take counts until this is dropped, so keep it until the file is in the project.
pub(super) struct LoreRoom {
    lore: PathBuf,
    counted: u64,
    until_next_look: u64,
}

impl LoreRoom {
    pub fn new(lore: &wabi_lore::LoreService) -> Self {
        Self { lore: lore.data_dir().to_path_buf(), counted: 0, until_next_look: 0 }
    }

    /// For a file that goes into the project as it is. `said`: how many bytes are announced, 0 when
    /// nobody said. They count when they arrive: whoever only announces a large file takes no room
    /// from others.
    pub async fn for_file(lore: &wabi_lore::LoreService, said: u64) -> io::Result<Self> {
        let room = Self::new(lore);
        require_room(&std::env::temp_dir(), said).await?;
        require_room(&room.lore, COMING.load(Ordering::Acquire).saturating_add(said.saturating_mul(COPIES))).await?;
        Ok(room)
    }

    /// For an archive, which stays in the folder for temporary files. What is in it is counted when
    /// it is unpacked.
    pub async fn for_archive(lore: &wabi_lore::LoreService, said: u64) -> io::Result<Self> {
        if said > SMALL_ARCHIVE { require_room(&std::env::temp_dir(), said).await?; }
        let mut room = Self::new(lore);
        room.until_next_look = SMALL_ARCHIVE;
        Ok(room)
    }

    /// The archive is here, and now its files come: look before the first of them.
    pub fn look_afresh(&mut self) { self.until_next_look = 0; }

    /// Before these bytes are written into the folder for temporary files.
    pub async fn arrives(&mut self, bytes: u64) -> io::Result<()> {
        if bytes > self.until_next_look {
            require_room(&std::env::temp_dir(), bytes).await?;
            self.still_fits().await?;
            self.until_next_look = BETWEEN_LOOKS.max(bytes);
        }
        self.until_next_look -= bytes;
        Ok(())
    }

    /// So many bytes more will go from there into the project.
    pub fn count(&mut self, bytes: u64) { self.add(bytes.saturating_mul(COPIES)); }

    /// So many bytes lie in the project's folder already and will become a version.
    pub fn count_staged(&mut self, bytes: u64) { self.add(bytes.saturating_mul(COPIES - 1)); }

    fn add(&mut self, bytes: u64) {
        self.counted += bytes;
        COMING.fetch_add(bytes, Ordering::AcqRel);
    }

    /// Before Lore writes: whether everything that is on its way fits into its folder. What brings
    /// no bytes of its own always does.
    pub async fn still_fits(&self) -> io::Result<()> {
        if self.counted == 0 { return Ok(()); }
        require_room(&self.lore, COMING.load(Ordering::Acquire)).await
    }
}

impl Drop for LoreRoom {
    fn drop(&mut self) {
        COMING.fetch_sub(self.counted, Ordering::AcqRel);
    }
}
