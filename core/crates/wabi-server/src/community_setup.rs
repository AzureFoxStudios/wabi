//! Community blueprints: a written plan of folders, rooms, roles and who may
//! open what. A form, a file or an AI writes it; Wabi checks it, shows it and
//! builds it (`api::community_setup`). Whoever wrote it gets no power by it.
//!
//! This part only reads and checks. It changes nothing and asks no store.
//!
//! While a set-up runs, each new room carries a marker in place of its
//! description, from its first stored event on. A room with a marker is closed
//! to everybody (`channel_access`), also after a crash, until its gate is saved
//! and its real description is written. The marker also names the room's place
//! in the blueprint, so a set-up that goes on finds what it made already.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use wabidb::domain::{Channel, ChannelKind};

use crate::sidecar_store::{SidecarError, SidecarStore};

pub const FILE: &str = "community_setup.json";
pub const VERSION: u32 = 1;
pub const MAX_ROOMS: usize = 500;
/// Folders inside folders: a school year, a class, a subject group.
pub const MAX_DEPTH: usize = 4;
const MAX_PROBLEMS: usize = 50;
const MARKER: &str = "wabi-setup:v1:";

pub fn marker(run: &str, key: &str) -> String {
    format!("{MARKER}{run}:{key}")
}

/// Whether a set-up made this room and did not open it yet.
pub fn is_unfinished(channel: &Channel) -> bool {
    channel.description.as_deref().is_some_and(is_marker)
}

/// Only a set-up writes descriptions that begin like this.
pub fn is_marker(description: &str) -> bool {
    description.trim_start().starts_with(MARKER)
}

// ─── The blueprint ─────────────────────────────────────────────────────────

/// Unknown fields are refused everywhere: a misspelt `access` must not turn
/// into a room that is open.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Blueprint {
    pub version: u32,
    /// Names the plan. The server keeps its own name.
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// New members are told that staff still give them a role, and admins see who has none.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub new_members_wait: bool,
    #[serde(default)]
    pub roles: Vec<BlueprintRole>,
    pub rooms: Vec<BlueprintRoom>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlueprintRole {
    /// How the rooms of this blueprint refer to the role.
    pub key: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// Members may give themselves the role in Welcome. Off unless it is asked for.
    #[serde(default)]
    pub self_assignable: bool,
    /// Its name and its holders are shown only to its holders and to staff.
    #[serde(default)]
    pub hidden: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlueprintRoom {
    pub key: String,
    pub kind: RoomKind,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// The key of the folder it stands in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    /// Left out inside a folder: the same as the folder. It has to be there at the top.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<Access>,
}

/// The kinds a room list shows. Lore starts programs and repositories, and
/// Welcome is one of a kind, so both stay with their own screens.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RoomKind { Folder, Text, Voice, Announcement, Forum, Wiki, Gallery, Planning }

impl RoomKind {
    pub fn channel_kind(self) -> ChannelKind {
        match self {
            Self::Folder => ChannelKind::Category,
            Self::Text => ChannelKind::Text,
            Self::Voice => ChannelKind::Voice,
            Self::Announcement => ChannelKind::Announcement,
            Self::Forum => ChannelKind::Forum,
            Self::Wiki => ChannelKind::Wiki,
            Self::Gallery => ChannelKind::Gallery,
            Self::Planning => ChannelKind::Planning,
        }
    }
}

/// Who may open a room. One answer for each room, as the server keeps it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "WrittenAccess", into = "WrittenAccess")]
pub enum Access {
    /// Guests too, where guests are let in.
    Everyone,
    /// Everybody with an account.
    Members,
    /// Whoever holds one of these listed roles, and moderators, admins and the owner.
    Role { roles: Vec<String> },
    /// Moderators, admins and the owner.
    Moderators,
    /// Admins and the owner.
    Admins,
}

/// `Access` as it is written. Read in two steps, so that a `role` beside another
/// answer than "role" is a mistake that is named, and not an open room.
/// Plans from before name one role as `"role": "kitchen"`; several are `"roles": ["crew", "captain"]`.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct WrittenAccess {
    who: Who,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    roles: Option<Vec<String>>,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Who { Everyone, Members, Role, Moderators, Admins }

impl TryFrom<WrittenAccess> for Access {
    type Error = &'static str;
    fn try_from(written: WrittenAccess) -> Result<Self, Self::Error> {
        match (written.who, written.role, written.roles) {
            (Who::Role, Some(role), None) => Ok(Self::Role { roles: vec![role] }),
            (Who::Role, None, Some(roles)) if !roles.is_empty() => Ok(Self::Role { roles }),
            (Who::Role, None, Some(_)) => Err("access for a role has to name the role"),
            (Who::Role, None, None) => Err("access for a role has to name the role"),
            (Who::Role, Some(_), Some(_)) => Err("access names a role once, as \"role\" or as \"roles\""),
            (_, Some(_), _) | (_, _, Some(_)) => Err("access names a role, so \"who\" has to be \"role\""),
            (Who::Everyone, None, None) => Ok(Self::Everyone),
            (Who::Members, None, None) => Ok(Self::Members),
            (Who::Moderators, None, None) => Ok(Self::Moderators),
            (Who::Admins, None, None) => Ok(Self::Admins),
        }
    }
}

impl From<Access> for WrittenAccess {
    fn from(access: Access) -> Self {
        match access {
            Access::Everyone => Self { who: Who::Everyone, role: None, roles: None },
            Access::Members => Self { who: Who::Members, role: None, roles: None },
            Access::Role { roles } if roles.len() == 1 => Self { who: Who::Role, role: roles.into_iter().next(), roles: None },
            Access::Role { roles } => Self { who: Who::Role, role: None, roles: Some(roles) },
            Access::Moderators => Self { who: Who::Moderators, role: None, roles: None },
            Access::Admins => Self { who: Who::Admins, role: None, roles: None },
        }
    }
}

impl Access {
    /// The staff minimum the server saves for it.
    pub fn min_role(&self) -> Option<&'static str> {
        match self {
            Self::Everyone | Self::Role { .. } => None,
            Self::Members => Some("member"),
            Self::Moderators => Some("moderator"),
            Self::Admins => Some("admin"),
        }
    }

    pub fn role_keys(&self) -> &[String] {
        match self { Self::Role { roles } => roles, _ => &[] }
    }

    pub fn role_key(&self) -> Option<&str> {
        self.role_keys().first().map(String::as_str)
    }

    /// Whether everybody who gets past `other` gets past this one too.
    fn lets_in_all_of(&self, other: &Self) -> bool {
        use Access::*;
        match (self, other) {
            (Everyone, _) | (_, Admins) => true,
            (Members, other) => *other != Everyone,
            (Role { .. }, Moderators) | (Moderators, Moderators) => true,
            (Role { roles: mine }, Role { roles: theirs }) => theirs.iter().all(|role| mine.contains(role)),
            _ => false,
        }
    }

    fn is_open(&self) -> bool { matches!(self, Self::Everyone | Self::Members) }
}

// ─── Checking ──────────────────────────────────────────────────────────────

/// Something to know about a blueprint. `path` says where, as in `rooms[3].access`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Remark {
    pub code: &'static str,
    pub path: String,
    pub message: String,
    /// The rooms or roles a warning is about, for an app that says it in its own words.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub names: Vec<String>,
}

fn remark(code: &'static str, path: impl Into<String>, message: impl Into<String>) -> Remark {
    Remark { code, path: path.into(), message: message.into(), names: Vec::new() }
}

/// What the server has already, as far as a blueprint can clash with it.
#[derive(Clone, Debug, Default)]
pub struct Existing {
    pub channels: Vec<Channel>,
    /// Id and name.
    pub roles: Vec<(String, String)>,
    pub max_roles: usize,
    pub gated_rooms: usize,
    pub max_gated_rooms: usize,
}

/// A checked blueprint. Folders come before what is in them, and every room has
/// an answer of its own to who may open it.
#[derive(Clone, Debug)]
pub struct Plan {
    pub roles: Vec<BlueprintRole>,
    pub rooms: Vec<PlannedRoom>,
    pub warnings: Vec<Remark>,
}

#[derive(Clone, Debug)]
pub struct PlannedRoom {
    pub key: String,
    pub kind: RoomKind,
    pub name: String,
    pub description: String,
    pub parent: Option<String>,
    pub depth: usize,
    pub position: i32,
    pub access: Access,
    /// It took the answer of its folder.
    pub inherited: bool,
}

/// Read a blueprint that came from anywhere: a form, a file, an AI.
pub fn read(value: &Value) -> Result<Blueprint, Vec<Remark>> {
    // Asked first, so that a later version is named instead of its new fields.
    match value.get("version").and_then(Value::as_u64) {
        Some(version) if version == u64::from(VERSION) => {}
        Some(version) => return Err(vec![remark("version", "version", format!("This server reads version {VERSION} of a blueprint, not {version}"))]),
        None => return Err(vec![remark("version", "version", format!("A blueprint begins with \"version\": {VERSION}"))]),
    }
    Blueprint::deserialize(value).map_err(|error| vec![remark("shape", "", format!("This is not a blueprint: {error}"))])
}

fn is_key(key: &str) -> bool {
    (1..=40).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A name or description as it will be stored, or why it cannot be.
fn words(raw: &str, most: usize, needed: bool) -> Result<String, String> {
    let text = raw.trim();
    if needed && text.is_empty() { return Err("is empty".into()); }
    if text.chars().count() > most { return Err(format!("is longer than {most} characters")); }
    // Marks that turn the direction of a line could make one name look like another.
    if text.chars().any(|c| c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')) {
        return Err("has a character that cannot be shown".into());
    }
    Ok(text.to_owned())
}

/// All problems at once, or the plan. Nothing is changed either way.
pub fn check(blueprint: &Blueprint, existing: &Existing) -> Result<Plan, Vec<Remark>> {
    let mut problems = Vec::new();
    let mut warnings = Vec::new();
    let text = |problems: &mut Vec<Remark>, path: String, raw: &str, most: usize, needed: bool| match words(raw, most, needed) {
        Ok(text) => text,
        Err(why) => { problems.push(remark("text", path.clone(), format!("{path} {why}"))); String::new() }
    };
    text(&mut problems, "name".into(), &blueprint.name, 80, true);
    text(&mut problems, "description".into(), &blueprint.description, 500, false);
    if blueprint.rooms.is_empty() { problems.push(remark("no_rooms", "rooms", "The blueprint has no rooms")); }
    if blueprint.rooms.len() > MAX_ROOMS {
        // Not looked at one by one.
        return Err(vec![remark("too_many_rooms", "rooms", format!("At most {MAX_ROOMS} rooms and folders in one blueprint; this one has {}", blueprint.rooms.len()))]);
    }
    if existing.roles.len() + blueprint.roles.len() > existing.max_roles {
        return Err(vec![remark("too_many_roles", "roles", format!("At most {} roles on a server; there are {} and the blueprint adds {}",
            existing.max_roles, existing.roles.len(), blueprint.roles.len()))]);
    }

    // Roles.
    let taken: HashSet<String> = existing.roles.iter().map(|(_, name)| same(name)).collect();
    let (mut role_keys, mut role_names) = (HashSet::new(), HashSet::new());
    let mut roles = Vec::with_capacity(blueprint.roles.len());
    for (at, role) in blueprint.roles.iter().enumerate() {
        let path = format!("roles[{at}]");
        if !is_key(&role.key) { problems.push(bad_key(&path, &role.key)); }
        else if !role_keys.insert(role.key.as_str()) { problems.push(remark("same_key", format!("{path}.key"), format!("Two roles have the key \"{}\"", role.key))); }
        let name = text(&mut problems, format!("{path}.name"), &role.name, 40, true);
        let description = text(&mut problems, format!("{path}.description"), &role.description, 240, false);
        if !name.is_empty() {
            // Rooms would silently open to whoever holds the old one.
            if taken.contains(&same(&name)) {
                problems.push(remark("role_exists", format!("{path}.name"), format!("This server already has a role called \"{name}\". Give this one another name")));
            }
            if !role_names.insert(same(&name)) { problems.push(remark("same_name", format!("{path}.name"), format!("Two roles are called \"{name}\""))); }
        }
        if role.hidden && role.self_assignable {
            problems.push(remark("hidden_choice", format!("{path}.hidden"), format!("\"{name}\" cannot be hidden and also be there for members to choose")));
        }
        roles.push(BlueprintRole { key: role.key.clone(), name, description, self_assignable: role.self_assignable, hidden: role.hidden });
    }

    // Rooms, one by one.
    let mut at_key: HashMap<&str, usize> = HashMap::new();
    let mut clean: Vec<(String, String)> = Vec::with_capacity(blueprint.rooms.len());
    for (at, room) in blueprint.rooms.iter().enumerate() {
        let path = format!("rooms[{at}]");
        if !is_key(&room.key) { problems.push(bad_key(&path, &room.key)); }
        else if at_key.insert(&room.key, at).is_some() { problems.push(remark("same_key", format!("{path}.key"), format!("Two rooms have the key \"{}\"", room.key))); }
        let name = text(&mut problems, format!("{path}.name"), &room.name, 80, true);
        let description = text(&mut problems, format!("{path}.description"), &room.description, 500, false);
        if is_marker(&description) { problems.push(remark("text", format!("{path}.description"), "This description is kept for set-ups that are not finished")); }
        if let Some(Access::Role { roles: asked }) = room.access.as_ref() {
            if asked.len() > crate::api::server_center::MAX_ROLES_HELD {
                problems.push(remark("too_many_room_roles", format!("{path}.access"), format!("\"{name}\" asks for {} roles; a room can ask for at most {}", asked.len(), crate::api::server_center::MAX_ROLES_HELD)));
            }
            let mut seen = HashSet::new();
            for role in asked {
                if !seen.insert(role.as_str()) {
                    problems.push(remark("same_role", format!("{path}.access"), format!("\"{name}\" names the role \"{role}\" twice")));
                } else if !role_keys.contains(role.as_str()) {
                    problems.push(remark("no_such_role", format!("{path}.access.role"), format!("\"{name}\" needs the role \"{role}\", which is not in this blueprint")));
                }
            }
        }
        clean.push((name, description));
    }

    // Where they stand.
    let parents: Vec<Option<usize>> = blueprint.rooms.iter().enumerate().map(|(at, room)| {
        let parent = room.parent.as_deref()?;
        let path = format!("rooms[{at}].parent");
        match at_key.get(parent) {
            None => { problems.push(remark("no_such_folder", path, format!("\"{}\" stands in \"{parent}\", which is not in this blueprint", clean[at].0))); None }
            Some(&folder) if blueprint.rooms[folder].kind != RoomKind::Folder => {
                problems.push(remark("not_a_folder", path, format!("\"{}\" stands in \"{}\", which is not a folder", clean[at].0, clean[folder].0))); None
            }
            Some(&folder) => Some(folder),
        }
    }).collect();
    let mut answers: Vec<Option<(Access, bool)>> = vec![None; blueprint.rooms.len()];
    let mut depths = vec![0usize; blueprint.rooms.len()];
    for (at, room) in blueprint.rooms.iter().enumerate() {
        let (mut depth, mut up) = (0, parents[at]);
        let mut access = room.access.clone().map(|access| (access, false));
        while let Some(folder) = up {
            depth += 1;
            if depth > blueprint.rooms.len() { break; }
            if access.is_none() { access = blueprint.rooms[folder].access.clone().map(|access| (access, true)); }
            up = parents[folder];
        }
        if depth > blueprint.rooms.len() {
            problems.push(remark("loop", format!("rooms[{at}].parent"), format!("\"{}\" stands inside itself", clean[at].0)));
        } else if depth > MAX_DEPTH {
            problems.push(remark("too_deep", format!("rooms[{at}].parent"), format!("\"{}\" is {depth} folders deep; {MAX_DEPTH} is the most", clean[at].0)));
        } else if access.is_none() && (room.parent.is_none() || parents[at].is_some()) {
            problems.push(remark("no_access", format!("rooms[{at}].access"), format!("Say who may open \"{}\"", clean[at].0)));
        }
        (answers[at], depths[at]) = (access, depth);
    }
    let mut names = HashSet::new();
    for (at, room) in blueprint.rooms.iter().enumerate() {
        if !clean[at].0.is_empty() && !names.insert((parents[at], room.kind as u8, same(&clean[at].0))) {
            problems.push(remark("same_name", format!("rooms[{at}].name"), format!("Two rooms of the same kind in the same place are called \"{}\"", clean[at].0)));
        }
    }
    if !problems.is_empty() { problems.truncate(MAX_PROBLEMS); return Err(problems); }

    // From here on it can be built: folders first, each followed by what is in it.
    let mut inside: BTreeMap<Option<usize>, Vec<usize>> = BTreeMap::new();
    for (at, parent) in parents.iter().enumerate() { inside.entry(*parent).or_default().push(at); }
    let mut order = Vec::with_capacity(blueprint.rooms.len());
    let mut next: Vec<usize> = inside.get(&None).into_iter().flatten().rev().copied().collect();
    while let Some(at) = next.pop() {
        order.push(at);
        next.extend(inside.get(&Some(at)).into_iter().flatten().rev());
    }
    // Apps draw every folder in one list with the rooms that stand in none, by
    // position, so those are counted together and after what is there already.
    let mut at_top = existing.channels.iter()
        .filter(|channel| channel.parent_id.is_none() || channel.channel_kind == ChannelKind::Category)
        .map(|channel| channel.position).max().map_or(0, |last| last.saturating_add(1));
    let mut in_folder: HashMap<usize, i32> = HashMap::new();
    let rooms: Vec<PlannedRoom> = order.into_iter().map(|at| {
        let room = &blueprint.rooms[at];
        let place = match parents[at] {
            Some(folder) if room.kind != RoomKind::Folder => in_folder.entry(folder).or_insert(0),
            _ => &mut at_top,
        };
        let position = *place;
        *place = place.saturating_add(1);
        let (access, inherited) = answers[at].clone().expect("checked above");
        PlannedRoom { key: room.key.clone(), kind: room.kind, name: clean[at].0.clone(), description: clean[at].1.clone(),
            parent: room.parent.clone(), depth: depths[at], position, access, inherited }
    }).collect();
    let gated = rooms.iter().filter(|room| room.access != Access::Everyone).count();
    if existing.gated_rooms + gated > existing.max_gated_rooms {
        return Err(vec![remark("too_many_gated", "rooms", format!("At most {} rooms on a server can be closed to some people; there are {} and the blueprint adds {gated}",
            existing.max_gated_rooms, existing.gated_rooms))]);
    }
    warn(&roles, &rooms, existing, &mut warnings);
    Ok(Plan { roles, rooms, warnings })
}

fn bad_key(path: &str, key: &str) -> Remark {
    remark("key", format!("{path}.key"), format!("\"{}\" is not a key: use 1 to 40 of a-z, 0-9 and -", key.chars().take(60).collect::<String>()))
}

/// Two names people would take for one.
fn same(name: &str) -> String {
    name.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

fn list(names: &[&str]) -> String {
    let shown = names.iter().take(5).map(|name| format!("\"{name}\"")).collect::<Vec<_>>().join(", ");
    if names.len() > 5 { format!("{shown} and {} more", names.len() - 5) } else { shown }
}

/// What the owner may not expect. None of it stops the set-up.
fn warn(roles: &[BlueprintRole], rooms: &[PlannedRoom], existing: &Existing, warnings: &mut Vec<Remark>) {
    let by_key: HashMap<&str, &PlannedRoom> = rooms.iter().map(|room| (room.key.as_str(), room)).collect();
    let stands_in = |room: &PlannedRoom| room.parent.as_deref().and_then(|key| by_key.get(key).copied());
    let mut say = |code, path: &str, names: Vec<&str>, message: &dyn Fn(&str) -> String| {
        if names.is_empty() { return; }
        warnings.push(Remark { names: names.iter().map(|name| name.to_string()).collect(), ..remark(code, path, message(&list(&names))) });
    };
    let folder_shows = rooms.iter().filter(|folder| folder.kind == RoomKind::Folder).filter(|folder| {
        let mut within = rooms.iter().filter(|room| room.kind != RoomKind::Folder && {
            let mut up = stands_in(room);
            while up.is_some_and(|parent| parent.key != folder.key) { up = up.and_then(stands_in); }
            up.is_some()
        }).peekable();
        within.peek().is_some() && within.all(|room| folder.access.lets_in_all_of(&room.access) && !room.access.lets_in_all_of(&folder.access))
    }).map(|folder| folder.name.as_str()).collect();
    say("folder_name_shown", "rooms", folder_shows, &|names| format!("More people see the name of these folders than can open any room in them: {names}"));
    let outside = rooms.iter().filter(|room| stands_in(room).is_some_and(|folder| !folder.access.lets_in_all_of(&room.access)))
        .map(|room| room.name.as_str()).collect();
    say("wider_than_folder", "rooms", outside, &|names| format!("Some people can open these but do not see the folder they stand in, so they see them at the top of the list: {names}"));
    let announcements = rooms.iter().filter(|room| room.kind == RoomKind::Announcement).map(|room| room.name.as_str()).collect();
    say("staff_post_only", "rooms", announcements, &|names| format!("Only moderators, admins and the owner can post in announcement rooms: {names}. Holding a listed role is not enough"));
    let used: HashSet<&str> = rooms.iter().flat_map(|room| room.access.role_keys().iter().map(String::as_str)).collect();
    let picked = roles.iter().filter(|role| role.self_assignable && used.contains(role.key.as_str())).map(|role| role.name.as_str()).collect();
    say("anyone_can_take", "roles", picked, &|names| format!("Every member can give themselves these roles and open their rooms: {names}"));
    let seen = roles.iter().filter(|role| !role.hidden && !role.self_assignable && used.contains(role.key.as_str())).map(|role| role.name.as_str()).collect();
    say("holders_shown", "roles", seen, &|names| format!("Every member can see who holds these roles, and guests see their names: {names}. Hide a role to keep it between its holders and staff"));
    let unused = roles.iter().filter(|role| !used.contains(role.key.as_str())).map(|role| role.name.as_str()).collect();
    say("role_opens_nothing", "roles", unused, &|names| format!("No room asks for these roles: {names}"));
    let top: HashSet<String> = existing.channels.iter().filter(|channel| channel.parent_id.is_none() && !crate::channel_access::is_conversation(channel.channel_kind))
        .map(|channel| same(&channel.name)).collect();
    let again = rooms.iter().filter(|room| room.parent.is_none() && top.contains(&same(&room.name))).map(|room| room.name.as_str()).collect();
    say("name_exists", "rooms", again, &|names| format!("The server already has rooms with these names. They stay as they are, and new ones are made beside them: {names}"));
}

impl Plan {
    pub fn as_json(&self) -> Value {
        let names: HashMap<&str, &str> = self.roles.iter().map(|role| (role.key.as_str(), role.name.as_str())).collect();
        let folders = self.rooms.iter().filter(|room| room.kind == RoomKind::Folder).count();
        json!({
            "counts": { "folders": folders, "rooms": self.rooms.len() - folders, "roles": self.roles.len() },
            "roles": self.roles.iter().map(|role| json!({
                "key": role.key, "name": role.name, "description": role.description,
                "selfAssignable": role.self_assignable, "hidden": role.hidden,
                "opens": self.rooms.iter().filter(|room| room.kind != RoomKind::Folder && room.access.role_keys().iter().any(|key| key == &role.key)).count(),
            })).collect::<Vec<_>>(),
            "rooms": self.rooms.iter().map(|room| {
                let role_names: Vec<&str> = room.access.role_keys().iter().filter_map(|key| names.get(key.as_str()).copied()).collect();
                json!({
                    "key": room.key, "kind": room.kind, "name": room.name, "description": room.description,
                    "parent": room.parent, "depth": room.depth, "access": room.access,
                    "roleName": if role_names.is_empty() { None } else { Some(role_names.join(" or ")) }, "inherited": room.inherited,
                    "openToAll": room.access.is_open(),
                })
            }).collect::<Vec<_>>(),
            "warnings": self.warnings,
        })
    }
}

// ─── What was begun ────────────────────────────────────────────────────────

/// How far a set-up got. Each step can be done again without harm.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Step { Roles, Rooms, Gates, Opening }

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    /// The preview the owner agreed to.
    pub digest: String,
    pub started_by: i64,
    pub started_at: String,
    pub blueprint: Blueprint,
    /// Role key to role id, settled before anything is made.
    pub role_ids: BTreeMap<String, String>,
    /// Room key to position, as the owner was shown it.
    pub positions: BTreeMap<String, i32>,
    /// Room key to room id, complete from `Gates` on.
    #[serde(default)]
    pub room_ids: BTreeMap<String, String>,
    /// This set-up is what turns on that new members wait for a role.
    #[serde(default)]
    pub turns_waiting_on: bool,
    pub step: Step,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Finished {
    pub id: String,
    pub name: String,
    pub digest: String,
    pub started_by: i64,
    pub finished_at: String,
    pub rooms: usize,
    pub roles: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Journal {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub running: Option<Run>,
    /// The newest last.
    #[serde(default)]
    pub finished: Vec<Finished>,
}
const MAX_FINISHED: usize = 20;

pub struct CommunitySetups {
    store: SidecarStore<Journal>,
    /// One set-up at a time.
    pub(crate) working: std::sync::Arc<tokio::sync::Mutex<()>>,
}

impl CommunitySetups {
    pub fn open(data_dir: &str) -> Self {
        Self { store: SidecarStore::open(data_dir, FILE), working: Default::default() }
    }

    /// For Admin › Rules overview.
    pub fn file_is_damaged(&self) -> bool { self.store.is_damaged() }

    pub fn journal(&self) -> Result<std::sync::Arc<Journal>, SidecarError> { self.store.get() }

    pub(crate) fn save_run(&self, run: Option<&Run>) -> Result<(), SidecarError> {
        self.store.update(|journal| journal.running = run.cloned())
    }

    pub(crate) fn finish(&self, done: Finished) -> Result<(), SidecarError> {
        self.store.update(|journal| {
            journal.running = None;
            journal.finished.push(done);
            let extra = journal.finished.len().saturating_sub(MAX_FINISHED);
            journal.finished.drain(..extra);
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn existing() -> Existing {
        Existing { max_roles: 256, max_gated_rooms: 2048, ..Default::default() }
    }
    fn plan(value: Value) -> Result<Plan, Vec<Remark>> { check(&read(&value)?, &existing()) }
    fn codes(result: Result<Plan, Vec<Remark>>) -> Vec<&'static str> {
        result.expect_err("refused").into_iter().map(|problem| problem.code).collect()
    }
    fn shop() -> Value {
        json!({ "version": 1, "name": "Corner shop",
            "roles": [{ "key": "kitchen", "name": "Kitchen", "hidden": true }],
            "rooms": [
                { "key": "news", "kind": "announcement", "name": "News", "access": { "who": "everyone" } },
                { "key": "back", "kind": "folder", "name": "Back of house", "access": { "who": "role", "role": "kitchen" } },
                { "key": "orders", "kind": "text", "name": "Orders", "parent": "back" },
                { "key": "pay", "kind": "text", "name": "Pay", "parent": "back", "access": { "who": "admins" } }
            ] })
    }

    #[test]
    fn a_room_without_an_answer_takes_the_one_of_its_folder() {
        let plan = plan(shop()).unwrap();
        let orders = plan.rooms.iter().find(|room| room.key == "orders").unwrap();
        assert_eq!((orders.access.role_keys(), orders.inherited, orders.depth), (&["kitchen".to_string()][..], true, 1));
        let pay = plan.rooms.iter().find(|room| room.key == "pay").unwrap();
        assert_eq!((pay.access.min_role(), pay.inherited), (Some("admin"), false));
        assert_eq!(plan.warnings.iter().map(|w| w.code).collect::<Vec<_>>(), ["staff_post_only"]);
    }

    #[test]
    fn folders_come_before_what_is_in_them_whatever_the_order_was() {
        let mut value = shop();
        value["rooms"].as_array_mut().unwrap().reverse();
        let plan = plan(value).unwrap();
        let place = |key: &str| plan.rooms.iter().position(|room| room.key == key).unwrap();
        assert!(place("back") < place("orders") && place("back") < place("pay"));
    }

    #[test]
    fn a_misspelt_field_is_refused_and_never_an_open_room() {
        for (at, field) in [("/rooms/3", "acess"), ("/roles/0", "selfAssignible"), ("", "room")] {
            let mut value = shop();
            value.pointer_mut(at).unwrap()[field] = json!({ "who": "everyone" });
            assert_eq!(codes(plan(value)), ["shape"], "{field}");
        }
        let mut value = shop();
        value["rooms"][1]["access"] = json!({ "who": "role", "roles": ["kitchen"] });
        assert!(plan(value).is_ok(), "several roles, of which one is enough");
        let mut value = shop();
        value["rooms"][1]["access"] = json!({ "who": "role", "role": "kitchen", "roles": ["kitchen"] });
        assert_eq!(codes(plan(value)), ["shape"]);
        // Two answers at once: not the open one.
        let mut value = shop();
        value["rooms"][1]["access"] = json!({ "who": "everyone", "role": "kitchen" });
        assert_eq!(codes(plan(value)), ["shape"]);
        let mut value = shop();
        value["rooms"][0].as_object_mut().unwrap().remove("access");
        assert_eq!(codes(plan(value)), ["no_access"]);
    }

    #[test]
    fn what_cannot_be_built_is_named() {
        let change = |pointer: &str, to: Value| { let mut value = shop(); *value.pointer_mut(pointer).unwrap() = to; codes(plan(value)) };
        assert_eq!(change("/version", json!(2)), ["version"]);
        assert_eq!(change("/rooms", json!([])), ["no_rooms"]);
        assert_eq!(change("/rooms/2/parent", json!("cellar")), ["no_such_folder"]);
        assert_eq!(change("/rooms/2/parent", json!("news")), ["not_a_folder"]);
        assert_eq!(change("/rooms/1/access/role", json!("bar")), ["no_such_role"]);
        let mut value = shop();
        value["roles"].as_array_mut().unwrap().push(json!({ "key": "bar", "name": "Bar", "hidden": true }));
        value["rooms"][1]["access"] = json!({ "who": "role", "roles": ["kitchen", "bar"] });
        assert!(plan(value.clone()).is_ok());
        value["rooms"][1]["access"] = json!({ "who": "role", "roles": ["kitchen", "kitchen"] });
        assert_eq!(codes(plan(value.clone())), ["same_role"]);
        value["rooms"][1]["access"] = json!({ "who": "role", "roles": ["kitchen", "nobody"] });
        assert_eq!(codes(plan(value.clone())), ["no_such_role"]);
        value["rooms"][1]["access"] = json!({ "who": "role", "roles": (0..65).map(|n| format!("r{n}")).collect::<Vec<_>>() });
        assert!(codes(plan(value)).contains(&"too_many_room_roles"));
        assert_eq!(change("/rooms/2/key", json!("pay")), ["same_key"]);
        assert_eq!(change("/rooms/2/key", json!("Orders!")), ["key"]);
        assert_eq!(change("/rooms/2/name", json!(" PAY ")), ["same_name"]);
        assert_eq!(change("/rooms/2/name", json!("a\u{202e}b")), ["text"]);
        assert_eq!(change("/rooms/2/name", json!("x".repeat(81))), ["text"]);
        assert_eq!(change("/rooms/2/kind", json!("lore")), ["shape"]);
        assert_eq!(change("/roles/0/name", json!("")), ["text"]);
        let mut value = shop();
        value["rooms"][1]["parent"] = json!("back");
        assert!(codes(plan(value)).contains(&"loop"));
        let mut value = shop();
        value["roles"][0]["selfAssignable"] = json!(true);
        assert_eq!(codes(plan(value)), ["hidden_choice"]);
        let mut value = shop();
        value["rooms"][2]["description"] = json!(marker("x", "y"));
        assert_eq!(codes(plan(value)), ["text"]);
    }

    #[test]
    fn a_role_the_server_has_is_never_taken_over() {
        let mut there = existing();
        there.roles = vec![("community-1".into(), " KITCHEN ".into())];
        let blueprint = read(&shop()).unwrap();
        assert_eq!(codes(check(&blueprint, &there)), ["role_exists"]);
        there.roles = (0..256).map(|n| (format!("community-{n}"), format!("Role {n}"))).collect();
        assert_eq!(codes(check(&blueprint, &there)), ["too_many_roles"]);
    }

    #[test]
    fn a_plan_from_before_still_names_one_role() {
        let plan = plan(shop()).unwrap();
        let back = plan.rooms.iter().find(|room| room.key == "back").unwrap();
        assert_eq!(back.access.role_keys(), ["kitchen"]);
        let written = serde_json::to_value(&back.access).unwrap();
        assert_eq!(written, json!({ "who": "role", "role": "kitchen" }));
        let several: Access = serde_json::from_value(json!({ "who": "role", "roles": ["kitchen", "bar"] })).unwrap();
        assert_eq!(several.role_keys(), ["kitchen", "bar"]);
        assert_eq!(serde_json::to_value(&several).unwrap(), json!({ "who": "role", "roles": ["kitchen", "bar"] }));
    }

    #[test]
    fn the_owner_is_told_what_others_will_see() {
        let mut value = shop();
        value["roles"][0]["hidden"] = json!(false);
        value["rooms"][1]["access"] = json!({ "who": "everyone" });
        value["rooms"][2]["access"] = json!({ "who": "role", "role": "kitchen" });
        let warned = |value: Value| plan(value).unwrap().warnings.into_iter().map(|w| w.code).collect::<Vec<_>>();
        assert_eq!(warned(value.clone()), ["folder_name_shown", "staff_post_only", "holders_shown"]);
        value["rooms"][1]["access"] = json!({ "who": "admins" });
        value["roles"][0]["selfAssignable"] = json!(true);
        assert_eq!(warned(value), ["wider_than_folder", "staff_post_only", "anyone_can_take"]);
    }
}
