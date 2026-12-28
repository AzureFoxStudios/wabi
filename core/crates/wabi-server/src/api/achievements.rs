//! Steam achievements that somebody puts on their profile page.
//!
//! The list comes from Steam only when its owner opens it, for one game, with the server's key, and is
//! not kept. What they pick goes into their page as words and the name of a picture, so a visitor needs
//! nothing from Steam and learns of no other achievement.
//!
//! Each achievement is sent with a `proof` for that account. The page takes only what has one, or what
//! was on it already, so nobody can put an achievement on their page that they do not have.

use std::{collections::{HashMap, HashSet}, sync::Arc};

use axum::{extract::State, Json};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;

use super::{
    game_art::{icon_name, is_icon, with_input},
    games::{account, bad, text},
    steam,
};
use crate::{auth_extractor::AuthUser, error::{AppError, Result}, state::AppState};

const UNLOCKED: &str = "https://api.steampowered.com/ISteamUserStats/GetPlayerAchievements/v1/";
const ABOUT: &str = "https://api.steampowered.com/IPlayerService/GetGameAchievements/v1/";
/// The rarest of a game. Some games have thousands.
const MAX_LISTED: usize = 200;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Achievement {
    pub app: u32,
    /// Steam's name for it inside the game.
    pub id: String,
    pub game: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub text: String,
    /// The name of its picture; empty when it has none.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub icon: String,
    /// Tenths of a percent of the players who had it when it was picked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rare: Option<u16>,
    /// Only on the way to the page; never stored.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub proof: String,
}

fn line(value: &str, max: usize) -> bool {
    text(value, max, true) && !value.contains(['\n', '\t'])
}

impl Achievement {
    pub(crate) fn is_well_formed(&self) -> bool {
        self.app > 0 && line(&self.id, 128) && line(&self.game, 120) && line(&self.name, 160)
            && (self.text.is_empty() || line(&self.text, 300))
            && (self.icon.is_empty() || is_icon(&self.icon))
            && self.rare.is_none_or(|rare| rare <= 1000)
    }
}

/// Makes and checks the proofs of one account.
pub(crate) struct Prover<'a> {
    pub secret: &'a str,
    pub user_id: i64,
}

impl Prover<'_> {
    fn mac(&self, one: &Achievement) -> Hmac<Sha256> {
        let mut key = Hmac::<Sha256>::new_from_slice(self.secret.as_bytes()).expect("HMAC takes a key of any size");
        key.update(b"wabi achievement key v1");
        let mut mac = Hmac::<Sha256>::new_from_slice(&key.finalize().into_bytes()).expect("HMAC takes a key of any size");
        // JSON keeps the fields apart, whatever is in them.
        mac.update(json!([self.user_id, one.app, one.id, one.game, one.name, one.text, one.icon, one.rare]).to_string().as_bytes());
        mac
    }

    fn sign(&self, one: &mut Achievement) {
        one.proof = hex::encode(self.mac(one).finalize().into_bytes());
    }

    pub(crate) fn proves(&self, one: &Achievement) -> bool {
        hex::decode(&one.proof).is_ok_and(|proof| self.mac(one).verify_slice(&proof).is_ok())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Wanted {
    app_id: u32,
}

enum Unlocked {
    Names(HashSet<String>),
    /// The person hides their game details on Steam.
    Hidden,
    /// The game has no achievements.
    None,
}

fn unlocked(status: u16, body: &[u8]) -> Option<Unlocked> {
    let answer: Value = serde_json::from_slice(body).ok()?;
    let stats = &answer["playerstats"];
    if status == 403 { return Some(Unlocked::Hidden); }
    if stats["success"] != true { return (status == 200 || status == 400).then_some(Unlocked::None); }
    let Some(all) = stats["achievements"].as_array() else { return Some(Unlocked::None) };
    Some(Unlocked::Names(all.iter().filter(|one| one["achieved"] == 1).filter_map(|one| one["apiname"].as_str()).map(str::to_owned).collect()))
}

/// The unlocked ones with their words and pictures, rarest first.
fn listed(app: u32, game: &str, have: &HashSet<String>, about: &Value) -> Vec<Achievement> {
    let all = about["response"]["achievements"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut seen = HashMap::new();
    for one in all {
        let Some(id) = one["internal_name"].as_str().filter(|id| have.contains(*id)) else { continue };
        let words = |key: &str| one[key].as_str().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ");
        let rare = one["player_percent_unlocked"].as_str().and_then(|percent| percent.parse::<f64>().ok())
            .filter(|percent| (0.0..=100.0).contains(percent)).map(|percent| (percent * 10.0).round() as u16);
        let found = Achievement {
            app, id: id.to_owned(), game: game.to_owned(), name: words("localized_name"),
            // Steam keeps the words of a hidden one empty; so do we.
            text: words("localized_desc"),
            icon: one["icon"].as_str().filter(|file| is_icon(file)).unwrap_or("").to_owned(), rare, proof: String::new(),
        };
        if found.is_well_formed() { seen.entry(found.id.clone()).or_insert(found); }
    }
    let mut list: Vec<_> = seen.into_values().collect();
    list.sort_by(|a, b| a.rare.unwrap_or(u16::MAX).cmp(&b.rare.unwrap_or(u16::MAX)).then_with(|| a.id.cmp(&b.id)));
    list.truncate(MAX_LISTED);
    list
}

/// `POST /api/steam/achievements {appId}`: what the caller has unlocked in one game. Only their own.
pub(super) async fn list(auth: AuthUser, State(state): State<Arc<AppState>>, Json(wanted): Json<Wanted>) -> Result<Json<Value>> {
    steam::require_enabled(&state).await?;
    let uid = account(&state, &auth).await?;
    let key = steam::key().ok_or_else(|| bad("This server has no Steam key, so it cannot ask for achievements"))?;
    let steam_id = state.wdb.get_game_profile(uid)?.steam_id.ok_or_else(|| bad("Connect your Steam account first"))?;
    if wanted.app_id == 0 { return Err(bad("There is no such game")); }
    {
        let mut limits = state.steam_cache.lock().await;
        limits.admit(0, "achievements-all", 120)?;
        limits.admit(uid, "achievements", 20)?;
    }
    let nothing = |why: &str| Ok(Json(json!({ "availability": why, "achievements": [] })));
    let Some(game) = state.game_art.games(&[wanted.app_id]).await.pop() else { return nothing("none") };
    let mut url = reqwest::Url::parse(UNLOCKED).expect("constant address");
    url.query_pairs_mut().extend_pairs([("key", key.as_str()), ("steamid", steam_id.as_str()), ("appid", &wanted.app_id.to_string())]);
    let have = match state.game_art.get(url, 2 * 1024 * 1024).await.and_then(|(status, body)| unlocked(status, &body)) {
        Some(Unlocked::Names(have)) if !have.is_empty() => have,
        Some(Unlocked::Names(_)) => return nothing("locked"),
        Some(Unlocked::Hidden) => return nothing("private"),
        Some(Unlocked::None) => return nothing("none"),
        None => return nothing("failed"),
    };
    let about = with_input(ABOUT, &json!({ "appid": wanted.app_id, "language": "english" }));
    let Some(about) = state.game_art.json(about).await else { return nothing("failed") };
    let mut list = listed(wanted.app_id, &game.title, &have, &about);
    // Whoever disconnected meanwhile gets nothing of the old account.
    account(&state, &auth).await?;
    if state.wdb.get_game_profile(uid)?.steam_id.as_deref() != Some(steam_id.as_str()) {
        return Err(AppError::Conflict("The Steam connection changed; open the list again".into()));
    }
    let prover = Prover { secret: &state.config.jwt_secret, user_id: auth.user_id };
    list.iter_mut().for_each(|one| prover.sign(one));
    state.game_art.offer(uid, list.iter().filter(|one| !one.icon.is_empty()).map(|one| icon_name(one.app, &one.icon))).await;
    Ok(Json(json!({ "availability": "available", "achievements": list })))
}

#[cfg(test)]
pub(crate) fn proven(secret: &str, user_id: i64, name: &str) -> Achievement {
    let mut one = Achievement {
        app: 2379780, id: "BAL_01".into(), game: "Balatro".into(), name: name.into(), text: "Reach Ante 4".into(),
        icon: "8cddd631acb7f6438c486c05311743c81bb6c87c.jpg".into(), rare: Some(896), proof: String::new(),
    };
    Prover { secret, user_id }.sign(&mut one);
    one
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_unlocked_ones_are_listed_and_the_rarest_comes_first() {
        let have = unlocked(200, json!({ "playerstats": { "success": true, "achievements": [
            { "apiname": "BAL_01", "achieved": 1, "unlocktime": 1 }, { "apiname": "BAL_02", "achieved": 0 }, { "apiname": "BAL_03", "achieved": 1 }
        ] } }).to_string().as_bytes());
        let Some(Unlocked::Names(have)) = have else { panic!("a list") };
        let one = |id: &str, percent: &str| json!({ "internal_name": id, "localized_name": format!("Name {id}"), "localized_desc": "Do\nit",
            "icon": "8cddd631acb7f6438c486c05311743c81bb6c87c.jpg", "player_percent_unlocked": percent });
        let list = listed(2379780, "Balatro", &have, &json!({ "response": { "achievements": [one("BAL_01", "89.6"), one("BAL_02", "1.0"), one("BAL_03", "4.1")] } }));
        assert_eq!(list.iter().map(|one| (one.id.as_str(), one.rare)).collect::<Vec<_>>(), [("BAL_03", Some(41)), ("BAL_01", Some(896))]);
        assert_eq!(list[0].text, "Do it");
        assert!(!serde_json::to_string(&list).unwrap().contains("unlocktime"), "when it was unlocked is nobody's business");
    }

    #[test]
    fn hidden_game_details_and_a_game_without_achievements_are_not_a_failure() {
        assert!(matches!(unlocked(403, br#"{"playerstats":{"error":"Profile is not public","success":false}}"#), Some(Unlocked::Hidden)));
        assert!(matches!(unlocked(400, br#"{"playerstats":{"error":"Requested app has no stats","success":false}}"#), Some(Unlocked::None)));
        assert!(matches!(unlocked(200, br#"{"playerstats":{"success":true}}"#), Some(Unlocked::None)));
        assert!(unlocked(500, b"<html>").is_none());
        assert!(unlocked(401, b"<html>Unauthorized</html>").is_none(), "a wrong key is the server's problem");
    }

    #[test]
    fn a_proof_is_for_one_account_and_one_achievement() {
        let one = proven("secret", 7, "Ante Up!");
        let proves = |secret: &str, user_id: i64, one: &Achievement| Prover { secret, user_id }.proves(one);
        assert!(proves("secret", 7, &one));
        assert!(!proves("secret", 8, &one), "somebody else's");
        assert!(!proves("other", 7, &one));
        for change in [|one: &mut Achievement| one.name = "Cheated".into(), |one: &mut Achievement| one.app = 570, |one: &mut Achievement| one.rare = Some(1), |one: &mut Achievement| one.proof.clear()] {
            let mut other = one.clone();
            change(&mut other);
            assert!(!proves("secret", 7, &other));
        }
    }
}
