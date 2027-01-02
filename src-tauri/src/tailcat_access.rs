//! This computer's own choices about private access. They are files of the
//! desktop app, never of a server.
//!
//! - `tailcat_access.json`: whether other programs on this computer may use the
//!   tunnel. Anything but a plain, readable `true` means no.
//! - `tailcat_ports.json`: the port each server's tunnel had last. The address
//!   `http://127.0.0.1:<port>` is what sign-ins and settings are kept under, so
//!   the same server gets the same one again when it is free.
//! - `tailcat_places.json`: the servers this computer reaches over private access
//!   only. The app connects to one of them by itself when it opens with it.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io, io::Write, path::Path};

pub(crate) const ACCESS_FILE: &str = "tailcat_access.json";
pub(crate) const PORTS_FILE: &str = "tailcat_ports.json";
pub(crate) const PLACES_FILE: &str = "tailcat_places.json";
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

pub(crate) fn name_of(address: &str) -> String {
    Sha256::digest(address.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn read_ports(file: &Path) -> Vec<Port> {
    fs::read(file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

/// Which local ports are spoken for.
#[derive(Default)]
pub(crate) struct KnownPorts {
    /// The one this server had last.
    pub last: Option<u16>,
    /// All the others, connected now or not: what the app keeps about a server stands under that address.
    pub taken: std::collections::BTreeSet<u16>,
}

pub(crate) fn known_ports(ports: &Path, places: &Path, address: &str) -> io::Result<KnownPorts> {
    let server = name_of(address);
    let (ports, places) = (read_ports(ports), read_places(places).or_else(|error| {
        // The ports of a damaged list stand in the other file too.
        if error.kind() == io::ErrorKind::InvalidData { Ok(Vec::new()) } else { Err(error) }
    })?);
    let last = places.iter().rev().find(|place| place.address == address).map(|place| place.port)
        .or_else(|| ports.iter().find(|known| known.server == server).map(|known| known.port))
        .filter(|port| !places.iter().any(|place| place.port == *port && place.address != address));
    let taken = places.iter().map(|place| place.port).chain(ports.iter().map(|known| known.port))
        .filter(|port| Some(*port) != last).collect();
    Ok(KnownPorts { last, taken })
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

/// A server that is reached over private access only, filed under its local port.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Place {
    pub port: u16,
    pub address: String,
    pub pipe_port: u16,
    /// The file with this computer's key for it. Without one it is the key for everything else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

/// Without a file there are none. One that cannot be read is not empty: whoever
/// wrote a new one in its place would lose every place in it.
fn read_places(file: &Path) -> io::Result<Vec<Place>> {
    match fs::read(file) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

pub(crate) fn place_at(file: &Path, port: u16) -> io::Result<Option<Place>> {
    Ok(read_places(file)?.into_iter().find(|place| place.port == port))
}

/// No other place makes way for this one. The same server under a second port is
/// a second place: the first keeps what stands under its address.
pub(crate) fn keep_place(file: &Path, place: Place) -> io::Result<()> {
    let mut places = match read_places(file) {
        // Put aside, for somebody who can still read something in it.
        Err(error) if error.kind() == io::ErrorKind::InvalidData => {
            log::warn!("[tailcat] the list of places is damaged and was put aside: {error}");
            fs::rename(file, file.with_extension("damaged.json"))?;
            Vec::new()
        }
        places => places?,
    };
    if places.iter().any(|known| known.port == place.port && known.address != place.address) {
        return Err(io::Error::new(io::ErrorKind::AlreadyExists, "another place has this address"));
    }
    places.retain(|known| known.port != place.port);
    places.push(place);
    write_whole(file, &places)
}

/// The key that came with an invitation, in the form the program reads. The
/// caller deletes the file as soon as the program has read it.
pub(crate) fn write_visit_key(file: &Path, key: &str) -> io::Result<()> {
    write_whole(file, &serde_json::json!({ "Private": format!("privkey:{key}") }))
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
    fn a_place_is_found_under_its_port_and_no_other_takes_it() {
        let folder = Folder::new("places");
        let file = folder.0.join(PLACES_FILE);
        let place = |port, address: &str| Place { port, address: address.into(), pipe_port: 3002, key: None };
        let at = |port| place_at(&file, port).unwrap();
        assert_eq!(at(21000), None);
        keep_place(&file, place(21000, "tcA")).unwrap();
        keep_place(&file, place(21001, "tcB")).unwrap();
        assert_eq!(at(21000), Some(place(21000, "tcA")));
        // A friend's place that is not connected now keeps its address.
        assert!(keep_place(&file, place(21001, "tcA")).is_err());
        assert_eq!(at(21001), Some(place(21001, "tcB")));
        // Its port was busy when somebody joined there once more: both addresses lead there.
        keep_place(&file, place(21002, "tcA")).unwrap();
        assert_eq!((at(21000), at(21002)), (Some(place(21000, "tcA")), Some(place(21002, "tcA"))));
    }

    #[test]
    fn a_place_from_before_has_no_key_of_its_own() {
        let folder = Folder::new("old-place");
        let file = folder.0.join(PLACES_FILE);
        fs::write(&file, r#"[{"port":21000,"address":"tcA","pipePort":3002}]"#).unwrap();
        assert_eq!(place_at(&file, 21000).unwrap().unwrap().key, None);
        keep_place(&file, Place { port: 21000, address: "tcA".into(), pipe_port: 3002, key: Some("k".into()) }).unwrap();
        assert_eq!(place_at(&file, 21000).unwrap().unwrap().key.as_deref(), Some("k"));
    }

    #[test]
    fn a_list_that_cannot_be_read_is_not_an_empty_one() {
        let folder = Folder::new("damaged");
        let file = folder.0.join(PLACES_FILE);
        let place = |port: u16| Place { port, address: format!("tc{port}"), pipe_port: 3002, key: None };
        fs::write(&file, "broken").unwrap();
        assert!(place_at(&file, 21000).is_err());
        keep_place(&file, place(21000)).unwrap();
        assert_eq!(place_at(&file, 21000).unwrap(), Some(place(21000)));
        assert_eq!(fs::read_to_string(folder.0.join("tailcat_places.damaged.json")).unwrap(), "broken");
        // Not damaged, only out of reach: nothing is written over it.
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        assert!(keep_place(&file, place(21001)).is_err());
        assert!(known_ports(&folder.0.join(PORTS_FILE), &file, "tcC").is_err());
        assert!(file.is_dir());
    }

    #[test]
    fn a_place_that_is_not_connected_still_has_its_port() {
        let folder = Folder::new("taken");
        let (ports, places) = (folder.0.join(PORTS_FILE), folder.0.join(PLACES_FILE));
        keep_place(&places, Place { port: 21000, address: "tcA".into(), pipe_port: 3002, key: None }).unwrap();
        keep_port(&ports, "tcB", 21001).unwrap();
        let known = known_ports(&ports, &places, "tcC").unwrap();
        assert_eq!((known.last, known.taken.into_iter().collect::<Vec<_>>()), (None, vec![21000, 21001]));
        let known = known_ports(&ports, &places, "tcA").unwrap();
        assert_eq!((known.last, known.taken.into_iter().collect::<Vec<_>>()), (Some(21000), vec![21001]));
        // What the other file says about a port does not count against a place.
        keep_port(&ports, "tcC", 21000).unwrap();
        assert_eq!(known_ports(&ports, &places, "tcC").unwrap().last, None);
        fs::write(&places, "broken").unwrap();
        assert!(known_ports(&ports, &places, "tcD").unwrap().taken.contains(&21001));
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
        let last_port = |file: &Path, address: &str| known_ports(file, &folder.0.join(PLACES_FILE), address).unwrap().last;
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
