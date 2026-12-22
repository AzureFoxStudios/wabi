//! A signed note that says "this device has signed in to this account
//! before". It opens nothing: `login_guard` uses it to count the device on its
//! own, so strangers behind the same address cannot use up its tries. See
//! `docs/plans/2026-12-22-password-guessing.md`, section 4.

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

pub const DEVICE_PROOF_HEADER: &str = "x-wabi-device-proof";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceProof {
    pub user_id: i64,
    /// The sign-in it was made for; refreshes keep it.
    pub sign_in: String,
    pub issued_at: i64,
}

fn mac(secret: &str, body: &str) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC takes any key size");
    // A session token is signed with the same key; the NUL keeps this text
    // from ever being one.
    mac.update(b"wabi-device-proof\0");
    mac.update(body.as_bytes());
    mac
}

pub fn mint(secret: &str, user_id: i64, sign_in: &str, issued_at: i64) -> String {
    let body = format!("1.{user_id}.{sign_in}.{issued_at}");
    let tag = hex::encode(mac(secret, &body).finalize().into_bytes());
    format!("{body}.{tag}")
}

/// The account and sign-in a session token of ours names. Only the signature
/// is checked: this decides whose share a request uses, never what it may do.
fn claims(secret: &str, access_token: &str) -> Option<crate::auth_extractor::JwtClaims> {
    let mut validation = jsonwebtoken::Validation::default();
    validation.validate_exp = false;
    let key = jsonwebtoken::DecodingKey::from_secret(secret.as_bytes());
    jsonwebtoken::decode(access_token, &key, &validation).ok().map(|data| data.claims)
}

pub(crate) fn session_of(secret: &str, headers: &axum::http::HeaderMap) -> Option<(String, String)> {
    let bearer = headers.get(axum::http::header::AUTHORIZATION)?.to_str().ok()?;
    let claims = claims(secret, bearer.strip_prefix("Bearer ")?)?;
    let sign_in = crate::state::RevocationStore::sign_in_of(&claims.jti)?.to_owned();
    Some((claims.sub, sign_in))
}

/// The proof for the session an access token of ours belongs to. Guests and
/// tokens without a sign-in id get none.
pub fn for_session(secret: &str, access_token: &str) -> Option<String> {
    let claims = claims(secret, access_token)?;
    let sign_in = crate::state::RevocationStore::sign_in_of(&claims.jti)?;
    (!claims.is_guest).then(|| mint(secret, claims.sub.parse().unwrap_or(0), sign_in, claims.iat))
}

/// How many proofs one request may carry: a browser can hold several accounts.
const MAX_PROOFS: usize = 5;

/// The proofs in the headers that this server signed.
pub fn read(secret: &str, headers: &axum::http::HeaderMap) -> Vec<DeviceProof> {
    let value = headers.get(DEVICE_PROOF_HEADER).and_then(|value| value.to_str().ok());
    value
        .unwrap_or_default()
        .split(',')
        .take(MAX_PROOFS)
        .filter_map(|proof| read_one(secret, proof.trim()))
        .collect()
}

fn read_one(secret: &str, value: &str) -> Option<DeviceProof> {
    if value.len() > 256 {
        return None;
    }
    let (body, tag) = value.rsplit_once('.')?;
    mac(secret, body).verify_slice(&hex::decode(tag).ok()?).ok()?;
    let mut parts = body.split('.');
    let (version, user_id, sign_in, issued_at) =
        (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    (version == "1").then_some(DeviceProof {
        user_id: user_id.parse().ok()?,
        sign_in: sign_in.to_owned(),
        issued_at: issued_at.parse().ok()?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(value: &str) -> axum::http::HeaderMap {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(DEVICE_PROOF_HEADER, value.parse().unwrap());
        headers
    }

    #[test]
    fn only_an_unchanged_proof_from_this_server_is_read() {
        let proof = mint("key", 7, "ab-12", 1000);
        assert_eq!(
            read("key", &headers(&proof)),
            [DeviceProof { user_id: 7, sign_in: "ab-12".into(), issued_at: 1000 }]
        );
        assert!(read("other", &headers(&proof)).is_empty());
        assert!(read("key", &headers(&proof.replace("1.7.", "1.8."))).is_empty());
        assert!(read("key", &headers("1.7.ab-12.1000.")).is_empty());
        assert!(read("key", &headers("")).is_empty());
        let two = format!("{}, {proof}", mint("key", 8, "cd", 1));
        assert_eq!(read("key", &headers(&two)).len(), 2);
    }
}
