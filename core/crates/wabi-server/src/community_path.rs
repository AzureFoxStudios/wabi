//! The address of the community's page: `/`, or one of its own such as `/test`.
//!
//! With `WABI_COMMUNITY_PATH=test` the community opens at `/test`, and `/` shows a page that belongs to
//! no server in particular (`frontend/src/routes/(app)/opening`). Only the page moves. The API, the live
//! connection, uploads, invitations and copied links stay where they are, so apps, connected AIs and
//! sign-ins go on working.

/// Pages of the app and doors of the server. A community there would hide them, or be hidden.
const TAKEN: &[&str] = &[
    "api", "business", "c", "channels", "computer", "connect-ai", "detached", "health", "healthz", "host", "join",
    "licenses", "livez", "mcp", "metrics", "opening", "openmoji", "personal", "privacy", "profile-art", "readyz",
    "showcase", "sounds", "stickers", "terms", "uploads", "ws",
];

/// The address the operator chose, as `/test`. None: the community is at `/`.
pub fn from_env() -> Option<String> {
    let given = std::env::var("WABI_COMMUNITY_PATH").ok().filter(|given| !given.trim().is_empty())?;
    parse(&given)
        .map_err(|why| tracing::warn!("WABI_COMMUNITY_PATH={given:?} is not used, the community stays at /: {why}"))
        .ok()
}

pub fn parse(given: &str) -> Result<String, &'static str> {
    let word = given.trim().trim_matches('/').to_ascii_lowercase();
    if word.is_empty() || word.len() > 32 || !word.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-') {
        return Err("it takes letters, digits and hyphens, 32 at most");
    }
    if TAKEN.contains(&word.as_str()) {
        return Err("Wabi uses this address itself");
    }
    Ok(format!("/{word}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_one_plain_word() {
        for given in ["test", "/test", "/Test/", " test "] {
            assert_eq!(parse(given).as_deref(), Ok("/test"), "{given:?}");
        }
        for given in ["", "/", "a/b", "te st", "té", "a\"b", "<b>", "sw.js", "..", &"a".repeat(33)] {
            assert!(parse(given).is_err(), "{given:?}");
        }
    }

    #[test]
    fn leaves_the_addresses_of_wabi_alone() {
        // A folder in brackets only groups pages and is no part of their address.
        let mut folders = vec![std::path::PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../frontend/src/routes"))];
        let mut pages = Vec::new();
        while let Some(folder) = folders.pop() {
            for page in std::fs::read_dir(folder).unwrap().map(|page| page.unwrap()).filter(|page| page.path().is_dir()) {
                let name = page.file_name().into_string().unwrap();
                if name.starts_with('(') { folders.push(page.path()) } else { pages.push(name) }
            }
        }
        assert!(pages.iter().any(|name| name == "host") && pages.iter().any(|name| name == "join"), "{pages:?}");
        for name in pages {
            assert!(parse(&name).is_err(), "the page /{name} is missing in TAKEN");
        }
        for door in ["api", "uploads", "ws", "mcp", "livez", "readyz", "health", "c"] {
            assert!(parse(door).is_err(), "{door}");
        }
    }
}
