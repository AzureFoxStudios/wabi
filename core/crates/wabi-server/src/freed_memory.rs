//! What the C library on Linux does with memory the server has freed.
//!
//! Left to itself it gives nearly every thread a heap of its own and seldom
//! hands anything back. After everybody had opened everything once, most of the
//! server's memory was such leftovers.

use std::time::Duration;

/// How often to look whether there is something to hand back.
const EVERY: Duration = Duration::from_secs(30);

/// Growing by less than this is not worth the search for free pages.
const WORTH_IT: u64 = 4 * 1024 * 1024;

/// Two heaps for all threads instead of one for nearly each. To be called
/// before the first thread starts. What whoever runs the server set in
/// `MALLOC_ARENA_MAX` or `GLIBC_TUNABLES` still wins.
pub fn share_heaps() {
    let set = |name: &str| std::env::var(name).unwrap_or_default();
    if set("MALLOC_ARENA_MAX").is_empty() && !set("GLIBC_TUNABLES").contains("glibc.malloc.arena_max") {
        // SAFETY: only changes the allocator's own setting, and no other
        // thread runs yet.
        unsafe { libc::mallopt(libc::M_ARENA_MAX, 2) };
    }
}

/// Within half a minute after a busy moment, give the computer back what is
/// free. A server that has not grown since the last time does nothing.
pub fn spawn_handing_back() {
    tokio::spawn(async {
        let mut interval = tokio::time::interval_at(tokio::time::Instant::now() + EVERY, EVERY);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut after_last = 0;
        loop {
            interval.tick().await;
            let Some(now) = own_memory() else { return };
            after_last = now.min(after_last);
            if now >= after_last + WORTH_IT {
                // It takes milliseconds, so not on a thread that serves people.
                let _ = tokio::task::spawn_blocking(hand_back).await;
                after_last = own_memory().unwrap_or(now);
            }
        }
    });
}

/// Give every free page of every heap back.
fn hand_back() {
    // SAFETY: takes no pointer, and locks each heap while it works on it.
    unsafe { libc::malloc_trim(0) };
}

/// The memory only this process has, in bytes: without the program's own file
/// and others it reads, which the system can drop at any time.
fn own_memory() -> Option<u64> {
    let pages = std::fs::read_to_string("/proc/self/statm").ok()?;
    let mut pages = pages.split(' ').skip(1).map(|number| number.parse::<u64>().ok());
    let (resident, shared) = (pages.next()??, pages.next()??);
    // SAFETY: only asks for a number.
    let page = u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).ok()?;
    Some(resident.saturating_sub(shared) * page)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// It measures what the whole process has, and with `cargo test` all other tests of the library
    /// run in the same one. So it starts this program once more for itself alone.
    #[test]
    fn freed_memory_goes_back_although_something_behind_it_is_in_use() {
        const ALONE: &str = "WABI_TEST_RUNS_ALONE";
        if std::env::var_os(ALONE).is_none() {
            let (_, module) = module_path!().split_once("::").unwrap();
            let test = format!("{module}::freed_memory_goes_back_although_something_behind_it_is_in_use");
            let mut program = std::process::Command::new(std::env::current_exe().unwrap());
            let ran = program.args(["--exact", &test, "--nocapture"]).env(ALONE, "1").output().unwrap();
            let said = String::from_utf8_lossy(&ran.stdout) + String::from_utf8_lossy(&ran.stderr);
            assert!(ran.status.success() && said.contains("1 passed"), "{said}");
            return;
        }

        const MEGABYTE: u64 = 1024 * 1024;
        let mut seen = Vec::new();
        for _ in 0..10 {
            let before = own_memory().unwrap();
            let mut pieces: Vec<Box<[u8; 1000]>> = (0..40_000).map(|_| Box::new([1; 1000])).collect();
            let behind = pieces.pop();
            drop(pieces);
            let freed = own_memory().unwrap();
            hand_back();
            let after = own_memory().unwrap();
            drop(behind);
            if freed > before + 30 * MEGABYTE && after + 25 * MEGABYTE < freed {
                return;
            }
            seen.push([before, freed, after].map(|bytes| bytes / MEGABYTE));
        }
        panic!("MB before, after giving 40 back to the library, and after handing them on: {seen:?}");
    }
}
