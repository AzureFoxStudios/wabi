//! This computer's own choices about private access. They are files of the
//! desktop app, never of a server.
//!
//! - `tailcat_access.json`: whether other programs on this computer may use the
//!   tunnel. Anything but a plain, readable `true` means no.
//! - `tailcat_ports.json`: the port each server's tunnel had last. The address
//!   `http://127.0.0.1:<port>` is what sign-ins and settings are kept under, so
//!   the same server gets the same one again when it is free.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io, io::Write, path::Path};

pub(crate) const ACCESS_FILE: &str = "tailcat_access.json";
pub(crate) const PORTS_FILE: &str = "tailcat_ports.json";
const MAX_PORTS: usize = 32;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Access {
    open_to_local_programs: bool,
}

/// Whether other programs may use the tunnel. Missing, unreadable or damaged: no.
pub(crate) fn read_open(file: &Path) -> bool {
    fs::read(file)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Access>(&bytes).ok())
        .is_some_and(|access| access.open_to_local_programs)
}

/// Keep the choice. To close, a file that cannot be written may still be
/// deleted: without one the door is closed.
pub(crate) fn save_open(file: &Path, open: bool) -> io::Result<()> {
    let saved = write_whole(file, &Access { open_to_local_programs: open });
    if saved.is_err() && !open {
        return match fs::remove_file(file) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        };
    }
    saved
}

#[derive(Serialize, Deserialize, Clone)]
struct Port {
    /// SHA-256 of the server's Tailcat address: the address itself is private.
    server: String,
    port: u16,
}

fn name_of(address: &str) -> String {
    Sha256::digest(address.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn read_ports(file: &Path) -> Vec<Port> {
    fs::read(file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

pub(crate) fn last_port(file: &Path, address: &str) -> Option<u16> {
    let server = name_of(address);
    read_ports(file).into_iter().find(|known| known.server == server).map(|known| known.port)
}

/// The port now belongs to this server alone.
pub(crate) fn keep_port(file: &Path, address: &str, port: u16) -> io::Result<()> {
    let server = name_of(address);
    let mut ports = read_ports(file);
    ports.retain(|known| known.server != server && known.port != port);
    ports.push(Port { server, port });
    let extra = ports.len().saturating_sub(MAX_PORTS);
    write_whole(file, &ports[extra..])
}

/// Written beside the file and moved into place, so it is never half there.
fn write_whole<T: Serialize + ?Sized>(file: &Path, value: &T) -> io::Result<()> {
    let folder = file.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(folder)?;
    let mut random = [0; 8];
    getrandom::fill(&mut random).map_err(io::Error::other)?;
    let beside = file.with_extension(format!("{:016x}.tmp", u64::from_ne_bytes(random)));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let write = || {
        let mut out = options.open(&beside)?;
        out.write_all(&serde_json::to_vec(value)?)?;
        out.sync_all()?;
        drop(out);
        fs::rename(&beside, file)
    };
    write().inspect_err(|_| {
        let _ = fs::remove_file(&beside);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Folder(PathBuf);
    impl Folder {
        fn new(name: &str) -> Self {
            let folder = std::env::temp_dir().join(format!("wabi-tailcat-access-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&folder);
            fs::create_dir_all(&folder).unwrap();
            Self(folder)
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn only_a_plain_true_opens_the_door() {
        let folder = Folder::new("read");
        let file = folder.0.join(ACCESS_FILE);
        assert!(!read_open(&file), "missing");
        for damaged in [
            "", "{", "{}", "true", "null", "[]", r#"{"openToLocalPrograms":"yes"}"#, r#"{"openToLocalPrograms":"true"}"#,
            r#"{"openToLocalPrograms":1}"#, r#"{"openToLocalPrograms":null}"#, r#"{"openToLocalPrograms":false}"#,
            r#"{"openToLocalPrograms":true"#, r#"{"openToLocalPrograms":true}}"#, r#"{"OpenToLocalPrograms":true}"#,
            r#"{"openToLocalPrograms":true,"openToLocalPrograms":false}"#,
        ] {
            fs::write(&file, damaged).unwrap();
            assert!(!read_open(&file), "{damaged}");
        }
        fs::write(&file, r#"{"openToLocalPrograms":true}"#).unwrap();
        assert!(read_open(&file));
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        assert!(!read_open(&file), "unreadable");
    }

    #[test]
    fn the_choice_is_kept_and_a_failed_save_says_so() {
        let folder = Folder::new("save");
        let file = folder.0.join("new folder").join(ACCESS_FILE);
        save_open(&file, true).unwrap();
        assert!(read_open(&file));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        }
        save_open(&file, false).unwrap();
        assert!(!read_open(&file));
        assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 1, "nothing half written stays");
        // A folder in its place cannot be replaced or deleted as a file.
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        assert!(save_open(&file, true).is_err());
        assert!(save_open(&file, false).is_err());
        assert!(!read_open(&file));
        assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn a_server_gets_its_port_back_and_no_other_server_does() {
        let folder = Folder::new("ports");
        let file = folder.0.join(PORTS_FILE);
        assert_eq!(last_port(&file, "tcA"), None);
        keep_port(&file, "tcA", 41000).unwrap();
        keep_port(&file, "tcB", 41001).unwrap();
        assert_eq!((last_port(&file, "tcA"), last_port(&file, "tcB")), (Some(41000), Some(41001)));
        keep_port(&file, "tcC", 41000).unwrap();
        assert_eq!((last_port(&file, "tcA"), last_port(&file, "tcC")), (None, Some(41000)));
        assert!(!fs::read_to_string(&file).unwrap().contains("tcC"), "the address is not written down");
        for port in 1..100 {
            keep_port(&file, &format!("tc{port}"), port).unwrap();
        }
        assert_eq!(read_ports(&file).len(), MAX_PORTS);
        fs::write(&file, "{").unwrap();
        assert_eq!(last_port(&file, "tcB"), None);
        keep_port(&file, "tcB", 41002).unwrap();
        assert_eq!(last_port(&file, "tcB"), Some(41002));
    }
}
