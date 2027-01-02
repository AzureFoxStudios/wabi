//! Chromium for Discord's page on Linux, where the system's own web engine is
//! slow with it and has no voice. It is Electron as its makers publish it,
//! fetched once when somebody first presses Discord, so nobody else carries
//! 120 MB. The checksum is written down here: nothing else ever runs.
use sha2::{Digest, Sha256};
use std::{
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::io::AsyncWriteExt;

const VERSION: &str = "45.8.3";
#[cfg(target_arch = "x86_64")]
const PACKAGE: Option<(&str, &str)> = Some(("x64", "274b637d90afc70e027efac2423161769b4ccc953c3af248d0287af6e6fe5d4c"));
#[cfg(target_arch = "aarch64")]
const PACKAGE: Option<(&str, &str)> = Some(("arm64", "25f49e194042f771abd72b5524ed4750112d4da7101a3ee35f788c8ddbe1f447"));
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
const PACKAGE: Option<(&str, &str)> = None;

/// Chromium locks every page in with a room of its own (a user namespace). Some
/// systems forbid that to programs they don't know. It never runs without.
pub fn possible() -> bool {
    PACKAGE.is_some() && !locked_out()
}

/// There would be one for this computer, but the system doesn't let it lock its pages in.
pub fn forbidden() -> bool {
    PACKAGE.is_some() && locked_out()
}

fn locked_out() -> bool {
    let says = |path: &str, value: &str| std::fs::read_to_string(path).is_ok_and(|text| text.trim() == value);
    says("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "1")
        || says("/proc/sys/kernel/unprivileged_userns_clone", "0")
        || says("/proc/sys/user/max_user_namespaces", "0")
}

/// The program, once all of it is there.
pub fn ready(home: &Path) -> Option<PathBuf> {
    let program = home.join(VERSION).join("electron");
    program.is_file().then_some(program)
}

/// Goes on where it stopped, also after Wabi was closed. `told` hears how much
/// of it is there, in percent.
pub async fn fetch(home: &Path, told: impl Fn(u8)) -> Result<(), String> {
    // One at a time: closed and pressed again, the one before may still be unpacking.
    static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let alone = ONE.lock().await;
    if ready(home).is_some() {
        return Ok(());
    }
    let (machine, wanted) = PACKAGE.ok_or("There is no Chromium for this kind of computer")?;
    let name = format!("electron-v{VERSION}-linux-{machine}.zip");
    let address = format!("https://github.com/electron/electron/releases/download/v{VERSION}/{name}");
    let part = home.join(format!("{name}.part"));
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|error| error.to_string())?;
    let mut failed = 0;
    loop {
        let before = length(&part);
        match receive(&client, &address, &part, &told).await {
            Ok(()) => break,
            Err(error) => {
                // A thin line drops often. As long as something arrives it goes on.
                failed = if length(&part) > before { 1 } else { failed + 1 };
                if failed > 5 {
                    return Err(error);
                }
                log::info!("Chromium for Discord: once more after \"{error}\"");
                tokio::time::sleep(Duration::from_secs(1 << failed)).await;
            }
        }
    }
    let home = home.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let _alone = alone;
        unpack(&home, &part, wanted)
    }).await.map_err(|error| error.to_string())?
}

fn length(path: &Path) -> u64 {
    path.metadata().map_or(0, |about| about.len())
}

async fn receive(client: &reqwest::Client, address: &str, part: &Path, told: &impl Fn(u8)) -> Result<(), String> {
    let words = |error: reqwest::Error| error.to_string();
    let have = length(part);
    let mut answer = client.get(address).header("Range", format!("bytes={have}-")).send().await.map_err(words)?;
    // All of it was there already, or more than there is: then from the start.
    if answer.status() == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && have > 0 {
        let whole = answer.headers().get("Content-Range").and_then(|range| range.to_str().ok()?.rsplit('/').next()?.parse::<u64>().ok());
        if whole.is_none_or(|whole| whole == have) {
            return Ok(());
        }
        std::fs::remove_file(part).map_err(|error| error.to_string())?;
        return Err("more was here than was published".into());
    }
    answer = answer.error_for_status().map_err(words)?;
    let goes_on = answer.status() == reqwest::StatusCode::PARTIAL_CONTENT;
    let mut there = if goes_on { have } else { 0 };
    let whole = there + answer.content_length().unwrap_or(0);
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(goes_on)
        .truncate(!goes_on)
        .open(part)
        .await
        .map_err(|error| error.to_string())?;
    let dropped = loop {
        match answer.chunk().await {
            Ok(Some(piece)) => {
                file.write_all(&piece).await.map_err(|error| error.to_string())?;
                there += piece.len() as u64;
                if whole > there {
                    told((there * 100 / whole) as u8);
                }
            }
            Ok(None) => break None,
            Err(error) => break Some(words(error)),
        }
    };
    // Also when the line dropped: the next try goes on from what is on the disk, and the last piece may still be on its way.
    file.flush().await.map_err(|error| error.to_string())?;
    if let Some(error) = dropped {
        return Err(error);
    }
    if there < whole { Err("the line dropped".into()) } else { Ok(()) }
}

fn checksum(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut sum = Sha256::new();
    let mut piece = vec![0; 1 << 20];
    loop {
        match file.read(&mut piece)? {
            0 => return Ok(format!("{:x}", sum.finalize())),
            read => sum.update(&piece[..read]),
        }
    }
}

fn unpack(home: &Path, part: &Path, wanted: &str) -> Result<(), String> {
    let words = |error: std::io::Error| error.to_string();
    let found = checksum(part).map_err(words)?;
    if found != wanted {
        let _ = std::fs::remove_file(part);
        return Err(format!("what arrived is not what was published ({found})"));
    }
    let beside = home.join(format!("{VERSION}.new"));
    let _ = std::fs::remove_dir_all(&beside);
    zip::ZipArchive::new(std::fs::File::open(part).map_err(words)?)
        .and_then(|mut archive| archive.extract(&beside))
        .map_err(|error| error.to_string())?;
    let place = home.join(VERSION);
    let _ = std::fs::remove_dir_all(&place);
    std::fs::rename(&beside, &place).map_err(words)?;
    // What an older version left behind, and the package itself.
    for entry in std::fs::read_dir(home).map_err(words)?.flatten() {
        if entry.file_name() == VERSION {
            continue;
        }
        let path = entry.path();
        let _ = if path.is_dir() { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) };
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn home(name: &str) -> PathBuf {
        let home = std::env::temp_dir().join(format!("wabi-engine-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        home
    }

    fn package(path: &Path) -> String {
        let mut archive = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        let plain = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        archive.start_file("electron", plain.unix_permissions(0o755)).unwrap();
        archive.write_all(b"a program").unwrap();
        archive.finish().unwrap();
        checksum(path).unwrap()
    }

    #[test]
    fn only_the_published_package_is_unpacked() {
        use std::os::unix::fs::PermissionsExt;
        let home = home("checksum");
        let part = home.join("package.part");
        let sum = package(&part);
        assert!(unpack(&home, &part, &"0".repeat(64)).is_err());
        assert!(!part.exists(), "what is wrong is not kept to try again with");
        assert!(ready(&home).is_none());

        package(&part);
        std::fs::create_dir_all(home.join("44.0.0")).unwrap();
        unpack(&home, &part, &sum).unwrap();
        let program = ready(&home).unwrap();
        assert_eq!(program.metadata().unwrap().permissions().mode() & 0o100, 0o100, "it can be started");
        assert!(!part.exists() && !home.join("44.0.0").exists(), "nothing old stays");
        std::fs::remove_dir_all(home).unwrap();
    }

    /// Serves `body`, and drops the line in the middle of the first answer.
    fn thin_line(body: &'static [u8]) -> String {
        let door = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", door.local_addr().unwrap());
        std::thread::spawn(move || {
            for (turn, caller) in door.incoming().enumerate() {
                let mut caller = caller.unwrap();
                let mut asked = vec![0; 4096];
                let read = caller.read(&mut asked).unwrap();
                let asked = String::from_utf8_lossy(&asked[..read]).to_lowercase();
                let from: usize = asked.split("bytes=").nth(1).and_then(|rest| rest.split('-').next()).and_then(|from| from.parse().ok()).unwrap_or(0);
                if from >= body.len() {
                    let _ = caller.write_all(format!("HTTP/1.1 416 No\r\nContent-Range: bytes */{}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", body.len()).as_bytes());
                    continue;
                }
                let rest = &body[from..];
                let _ = caller.write_all(format!("HTTP/1.1 206 Part\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", rest.len()).as_bytes());
                let _ = caller.write_all(if turn == 0 { &rest[..rest.len() / 2] } else { rest });
            }
        });
        address
    }

    #[tokio::test]
    async fn a_dropped_line_goes_on_where_it_stopped() {
        let home = home("line");
        let part = home.join("package.part");
        let address = thin_line(b"ten letters and some more");
        let client = reqwest::Client::new();
        assert!(receive(&client, &address, &part, &|_| {}).await.is_err());
        let half = length(&part);
        assert_eq!(half, 12, "what arrived is on the disk");
        receive(&client, &address, &part, &|_| {}).await.unwrap();
        assert_eq!(std::fs::read(&part).unwrap(), b"ten letters and some more");
        receive(&client, &address, &part, &|_| {}).await.unwrap();
        assert_eq!(length(&part), 25, "asked again, it is all there");
        std::fs::write(&part, b"something else, and longer than what there is").unwrap();
        assert!(receive(&client, &address, &part, &|_| {}).await.is_err());
        receive(&client, &address, &part, &|_| {}).await.unwrap();
        assert_eq!(std::fs::read(&part).unwrap(), b"ten letters and some more", "too much begins from the start");
        std::fs::remove_dir_all(home).unwrap();
    }
}
