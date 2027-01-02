//! Votes on a poll, for an AI or a bot that reads a chat, and what nobody may do to a poll
//! any more (socketio/poll_rules.rs). A poll is a message with a `poll` block; a
//! vote is a keycap reaction. Nothing new is stored.
//!
//! What counts as a poll is read as the page reads it (frontend/src/lib/polls/block.ts).
//! `read-examples.json`, `count-examples.json` and `rule-examples.json` beside it hold
//! both to the same answers.

use crate::state::AppState;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};
use wabidb::engine::wabi_store::WabiStore;

const VOTE_IDS: [&str; 10] = [
    "0031-FE0F-20E3", "0032-FE0F-20E3", "0033-FE0F-20E3", "0034-FE0F-20E3", "0035-FE0F-20E3",
    "0036-FE0F-20E3", "0037-FE0F-20E3", "0038-FE0F-20E3", "0039-FE0F-20E3", "1F51F",
];
const BLANKS: [char; 2] = [' ', '\t'];

#[derive(Debug, PartialEq)]
struct Poll {
    question: String,
    answers: Vec<String>,
    one: bool,
    ends: Option<String>,
}

impl Poll {
    fn ended(&self, now: chrono::DateTime<chrono::Utc>) -> bool {
        self.ends.as_deref().and_then(|ends| chrono::DateTime::parse_from_rfc3339(ends).ok()).is_some_and(|ends| ends <= now)
    }
}

fn utf16(text: &str) -> usize {
    text.encode_utf16().count()
}

/// A blank as `trim` and `\s` of the page see it.
fn blank(sign: char) -> bool {
    sign == '\u{feff}' || (sign.is_whitespace() && sign != '\u{85}')
}

fn trim(text: &str) -> &str {
    text.trim_matches(blank)
}

fn vote_index(id: &str) -> Option<usize> {
    // An older app may have sent the sign itself. Of the others the server takes only the numbers.
    if trim(id) == "🔟" {
        return Some(9);
    }
    let id = trim(id).to_ascii_uppercase();
    if let Some(at) = VOTE_IDS.iter().position(|known| *known == id) {
        return Some(at);
    }
    (1..=9).find(|n| id == format!("003{n}-20E3")).map(|n| n - 1)
}

/// The blanks a line begins with, up to column `most`: how many signs, and how
/// many columns. A tab goes to the next fourth one.
fn indent(line: &str, most: usize) -> (usize, usize) {
    let (mut signs, mut columns) = (0, 0);
    for sign in line.bytes() {
        let next = match sign {
            b' ' => columns + 1,
            b'\t' => columns + 4 - columns % 4,
            _ => break,
        };
        if next > most {
            break;
        }
        signs += 1;
        columns = next;
    }
    (signs, columns)
}

/// How long the mark of a list is that `text` begins with: `-`, `*`, `+`, `1.` or `1)`.
fn list_mark(text: &str) -> Option<usize> {
    let signs = text.as_bytes();
    let digits = signs.iter().take_while(|sign| sign.is_ascii_digit()).count();
    let length = match (digits, signs.get(digits)) {
        (0, Some(b'-' | b'*' | b'+')) => 1,
        (1..=9, Some(b'.' | b')')) => digits + 1,
        _ => return None,
    };
    matches!(signs.get(length), None | Some(b' ' | b'\t')).then_some(length)
}

/// Where a line can begin something: behind the marks of its list, no more than
/// three blanks in. `None` for one that only goes on, and for code.
fn beginning(line: &str, lists: &mut Vec<usize>) -> Option<usize> {
    let (mut signs, mut columns) = indent(line, usize::MAX);
    while lists.last().is_some_and(|list| columns < *list) {
        lists.pop();
    }
    if columns - lists.last().copied().unwrap_or(0) > 3 {
        return None;
    }
    while let Some(mark) = list_mark(&line[signs..]) {
        let (gap, blanks) = indent(&line[signs + mark..], usize::MAX);
        let few = (1..5).contains(&blanks);
        // More than four blanks behind the mark: code begins there.
        lists.push(columns + mark + if few { blanks } else { 1 });
        if !few {
            return None;
        }
        signs += mark + gap;
        columns += mark + blanks;
    }
    Some(signs)
}

fn is_quoted(line: &str) -> bool {
    let mut rest = line.trim_start_matches(BLANKS);
    while let Some(mark) = list_mark(rest) {
        let next = rest[mark..].trim_start_matches(BLANKS);
        if next.is_empty() {
            return false;
        }
        rest = next;
    }
    rest.starts_with('>')
}

/// How far the marks go that a quoted line begins with.
fn quote_lead(line: &str) -> usize {
    let mut at = 0;
    loop {
        let rest = &line[at..];
        match (rest.bytes().next(), list_mark(rest)) {
            (Some(b' ' | b'\t' | b'>'), _) => at += 1,
            (_, Some(mark)) if rest.len() > mark => at += mark,
            _ => return at,
        }
    }
}

/// A line without the marks of the quote it stands in. `None` when it stands outside.
fn within<'a>(line: &'a str, lead: &str) -> Option<&'a str> {
    let signs = line.as_bytes();
    let blank_at = |at: usize| matches!(signs.get(at), Some(b' ' | b'\t'));
    let mut at = 0;
    for mark in lead.bytes() {
        if mark == b'>' {
            while blank_at(at) {
                at += 1;
            }
            if signs.get(at) != Some(&b'>') {
                return None;
            }
            at += 1;
        } else if blank_at(at) {
            at += 1;
        } else if mark != b' ' && mark != b'\t' && !trim(line).is_empty() {
            return None;
        }
    }
    Some(&line[at..])
}

/// The ``` or ~~~ that `text` begins with.
fn fence_mark(text: &str) -> Option<&str> {
    let sign = *text.as_bytes().first()?;
    let length = text.bytes().take_while(|one| *one == sign).count();
    (matches!(sign, b'`' | b'~') && length >= 3).then(|| &text[..length])
}

fn closes(line: &str, mark: &str) -> bool {
    let inner = line.trim_start_matches(' ');
    line.len() - inner.len() <= 3
        && fence_mark(inner).is_some_and(|run| run.starts_with(mark) && inner[run.len()..].trim_start_matches(BLANKS).is_empty())
}

fn says_poll(says: &str) -> bool {
    let says = says.trim_start_matches(BLANKS);
    says.get(..4).is_some_and(|word| word.eq_ignore_ascii_case("poll") && says[4..].chars().next().map_or(true, blank))
}

struct Fence<'a> {
    lead: &'a str,
    quoted: bool,
    mark: &'a str,
    poll: bool,
    lines: Vec<&'a str>,
    /// The column its list begins at, and how far in the fence itself stands.
    list: usize,
    own: usize,
}

impl<'a> Fence<'a> {
    fn opened(line: &'a str, lists: &mut Vec<usize>) -> Option<Self> {
        let quoted = is_quoted(line);
        let at = if quoted {
            quote_lead(line)
        } else if trim(line).is_empty() {
            return None;
        } else {
            beginning(line, lists)?
        };
        let mark = fence_mark(&line[at..])?;
        let says = &line[at + mark.len()..];
        if mark.starts_with('`') && says.contains('`') {
            return None;
        }
        let list = if quoted { 0 } else { lists.last().copied().unwrap_or(0) };
        let own = indent(line, usize::MAX).1.saturating_sub(list);
        Some(Self { lead: &line[..at], quoted, mark, poll: says_poll(says), lines: Vec::new(), list, own })
    }

    /// What a line says inside this fence. `None` when it stands outside of it.
    fn inside(&self, line: &'a str) -> Option<&'a str> {
        if self.quoted {
            return within(line, self.lead);
        }
        if trim(line).is_empty() {
            return Some("");
        }
        if indent(line, usize::MAX).1 < self.list {
            return None;
        }
        Some(&line[indent(line, self.list + self.own).0..])
    }

    /// A quoted poll is not a poll to vote in.
    fn read(&self) -> Option<Poll> {
        if self.poll && !self.quoted {
            read_source(&self.lines.join("\n"))
        } else {
            None
        }
    }
}

/// The poll of a message, the one people vote in: the first proper one that is not inside a quote.
fn read_poll(text: &str) -> Option<Poll> {
    let mut lists = Vec::new();
    let mut open: Option<Fence> = None;
    for whole in text.split('\n') {
        let line = whole.strip_suffix('\r').unwrap_or(whole);
        if let Some(mut fence) = open.take() {
            let said = fence.inside(line);
            if let Some(said) = said.filter(|said| !closes(said, fence.mark)) {
                fence.lines.push(said);
                open = Some(fence);
                continue;
            }
            if let Some(poll) = fence.read() {
                return Some(poll);
            }
            if said.is_some() {
                continue;
            }
            // This line stands outside of the fence, so it is looked at like any other.
        }
        open = Fence::opened(line, &mut lists);
    }
    open.and_then(|fence| fence.read())
}

/// The two digits that `text` begins with.
fn two(text: &str) -> Option<u32> {
    text.get(..2).filter(|part| part.bytes().all(|sign| sign.is_ascii_digit()))?.parse().ok()
}

/// A full time with its zone, such as `2027-01-04T20:00Z` or `2027-01-05T03:00:00+07:00`.
/// Without a zone it would be another moment for everybody.
fn moment(text: &str) -> Option<String> {
    let signs = text.as_bytes();
    if [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':')].iter().any(|(at, sign)| signs.get(*at) != Some(sign)) {
        return None;
    }
    let part = |at: usize| text.get(at..).and_then(two);
    let year = part(0)? * 100 + part(2)?;
    let (month, day, hour, minute) = (part(5)?, part(8)?, part(11)?, part(14)?);
    let (mut second, mut millis) = (0, 0);
    let mut rest = text.get(16..)?;
    if let Some(after) = rest.strip_prefix(':') {
        second = two(after)?;
        rest = &after[2..];
        if let Some(after) = rest.strip_prefix('.') {
            let digits = after.bytes().take_while(|sign| sign.is_ascii_digit()).count();
            if !(1..=9).contains(&digits) {
                return None;
            }
            millis = format!("{:0<3}", &after[..digits.min(3)]).parse().ok()?;
            rest = &after[digits..];
        }
    }
    let zone = if rest == "Z" {
        0
    } else {
        let east = match rest.as_bytes().first()? {
            b'+' => 1,
            b'-' => -1,
            _ => return None,
        };
        let (hours, minutes) = (rest.get(1..).and_then(two)?, rest.get(4..).and_then(two)?);
        if rest.len() != 6 || rest.as_bytes()[3] != b':' || hours > 23 || minutes > 59 {
            return None;
        }
        east * i64::from(hours * 60 + minutes)
    };
    if year < 1000 || second > 59 {
        return None;
    }
    let there = chrono::NaiveDate::from_ymd_opt(i32::try_from(year).ok()?, month, day)?.and_hms_milli_opt(hour, minute, second, millis)?;
    Some((there - chrono::Duration::minutes(zone)).and_utc().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

/// What stands behind `- ` or `* `.
fn answer_in(line: &str) -> Option<&str> {
    let rest = line.strip_prefix('-').or_else(|| line.strip_prefix('*'))?;
    (rest.starts_with(blank) && !trim(rest).is_empty()).then(|| trim(rest))
}

fn read_source(source: &str) -> Option<Poll> {
    let source = source.replace('\r', "");
    let mut question = String::new();
    let mut answers = Vec::new();
    let mut one: Option<bool> = None;
    let mut ends = None;
    for line in source.split('\n').map(trim).filter(|line| !line.is_empty()) {
        if let Some(answer) = answer_in(line) {
            if utf16(answer) > 80 {
                return None;
            }
            answers.push(answer.to_string());
            continue;
        }
        let lower = line.to_ascii_lowercase();
        if lower == "one answer" || lower == "one" {
            if one == Some(false) {
                return None;
            }
            one = Some(true);
            continue;
        }
        if lower == "several answers" || lower == "several" || lower == "many" {
            if one == Some(true) {
                return None;
            }
            one = Some(false);
            continue;
        }
        if lower.starts_with("ends:") {
            ends = Some(moment(trim(&line[5..]))?);
            continue;
        }
        if question.is_empty() && answers.is_empty() {
            if utf16(line) > 200 {
                return None;
            }
            question = line.to_string();
            continue;
        }
        return None;
    }
    if question.is_empty() || answers.len() < 2 || answers.len() > 10 {
        return None;
    }
    Some(Poll { question, answers, one: one.unwrap_or(true), ends })
}

/// The poll in the whole text of a message, as an AI is told of it. `add_votes` does the votes.
pub(super) fn told(text: &str, now: chrono::DateTime<chrono::Utc>) -> Option<Value> {
    let poll = read_poll(text)?;
    let ended = poll.ended(now);
    let answers: Vec<Value> = poll.answers.iter().map(|answer| json!({ "answer": answer })).collect();
    Some(json!({ "question": poll.question, "answers": answers, "severalAnswers": !poll.one, "ends": poll.ends, "ended": ended }))
}

/// Whether this reaction is one of the ten signs that can be a vote.
pub(crate) fn is_vote(emoji_id: &str) -> bool {
    vote_index(emoji_id).is_some()
}

pub(crate) fn is_poll(text: &str) -> bool {
    read_poll(text).is_some()
}

/// Whether this sign votes in a poll that has ended. One past the last answer is a reaction like any other.
pub(crate) fn votes_too_late(text: &str, emoji_id: &str, now: chrono::DateTime<chrono::Utc>) -> bool {
    vote_index(emoji_id).is_some_and(|answer| read_poll(text).is_some_and(|poll| answer < poll.answers.len() && poll.ended(now)))
}

/// Why new words cannot take the place of a message with a vote sign under it, as
/// `editBreaksPoll` of the page names it. A vote is only a number, so it would count
/// for whatever stands at that number now.
pub(crate) fn edit_breaks_votes(before: &str, next: &str) -> Option<&'static str> {
    match (read_poll(before), read_poll(next)) {
        (None, None) => None,
        (None, Some(_)) => Some("votes_there"),
        (Some(before), Some(next)) if before.one == next.one && before.answers == next.answers => None,
        (Some(_), _) => Some("locked"),
    }
}

/// The votes for each answer, from who voted for which. In a poll with one answer
/// somebody with two votes counts for the lower one, as on the page.
fn count(one: bool, answers: usize, votes: &[(u64, usize)]) -> Vec<usize> {
    let mut picked: BTreeMap<u64, BTreeSet<usize>> = BTreeMap::new();
    for &(user, answer) in votes.iter().filter(|(_, answer)| *answer < answers) {
        picked.entry(user).or_default().insert(answer);
    }
    let mut counts = vec![0; answers];
    for picks in picked.values() {
        for &answer in picks.iter().take(if one { 1 } else { answers }) {
            counts[answer] += 1;
        }
    }
    counts
}

/// Adds the votes to each poll in a `read_chat` answer.
pub(super) async fn attach(state: &Arc<AppState>, out: &mut Value) {
    let Some(items) = out.get_mut("items").and_then(Value::as_array_mut) else { return };
    for row in items.iter_mut().filter(|row| row["poll"].is_object()) {
        let Some(id) = row["messageId"].as_str().map(str::to_owned) else { continue };
        add_votes(state, &id, &mut row["poll"]).await;
    }
}

/// The poll in a message with its votes, for a bot with a key. Else it would have to know which
/// number sign of the reactions is which answer, and which of somebody's two votes counts.
pub(crate) async fn with_votes(state: &AppState, message_id: &str, text: &str) -> Option<Value> {
    let mut poll = told(text, chrono::Utc::now())?;
    add_votes(state, message_id, &mut poll).await;
    Some(poll)
}

/// Deleted people do not count. Where the votes cannot be read there are none beside the answers.
async fn add_votes(state: &AppState, message_id: &str, poll: &mut Value) {
    let Ok(reactions) = state.wdb.list_reactions(message_id).await else { return };
    let mut votes = Vec::new();
    for reaction in reactions {
        let Some(answer) = vote_index(&reaction.emote) else { continue };
        if state.wdb.get_user(reaction.user_id).await.ok().flatten().is_some() {
            votes.push((reaction.user_id, answer));
        }
    }
    let one = poll["severalAnswers"] != true;
    let Some(answers) = poll["answers"].as_array_mut() else { return };
    let counts = count(one, answers.len(), &votes);
    for (answer, votes) in answers.iter_mut().zip(counts) {
        answer["votes"] = json!(votes);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const READ: &str = include_str!("../../../../../frontend/src/lib/polls/read-examples.json");
    const COUNT: &str = include_str!("../../../../../frontend/src/lib/polls/count-examples.json");
    const RULES: &str = include_str!("../../../../../frontend/src/lib/polls/rule-examples.json");

    fn examples(raw: &str) -> Vec<Value> {
        serde_json::from_str(raw).expect("examples")
    }

    #[test]
    fn the_shared_examples_read_the_same_as_the_page() {
        for example in examples(READ) {
            let got = read_poll(example["text"].as_str().unwrap()).map_or(Value::Null, |poll| {
                json!({ "question": poll.question, "answers": poll.answers, "one": poll.one, "ends": poll.ends })
            });
            assert_eq!(got, example["poll"], "{}", example["name"]);
        }
    }

    #[test]
    fn the_shared_examples_count_the_same_as_the_page() {
        for example in examples(COUNT) {
            let votes: Vec<(u64, usize)> = serde_json::from_value(example["votes"].clone()).unwrap();
            let counts = count(example["one"] == true, example["answers"].as_u64().unwrap() as usize, &votes);
            assert_eq!(json!(counts), example["counts"], "{}", example["name"]);
        }
    }

    #[test]
    fn the_shared_examples_hold_the_server_to_the_rules_of_the_page() {
        let rules: Value = serde_json::from_str(RULES).unwrap();
        let signs = |list: &Value| list.as_array().unwrap().iter().any(|id| is_vote(id.as_str().unwrap()));
        for example in rules["edits"].as_array().unwrap() {
            let breaks = edit_breaks_votes(example["before"].as_str().unwrap(), example["next"].as_str().unwrap());
            assert_eq!(json!(breaks.filter(|_| signs(&example["reactions"]))), example["breaks"], "{}", example["name"]);
        }
        for example in rules["votes"].as_array().unwrap() {
            let now = chrono::DateTime::parse_from_rfc3339(example["now"].as_str().unwrap()).unwrap().to_utc();
            let late = votes_too_late(example["text"].as_str().unwrap(), example["sign"].as_str().unwrap(), now);
            assert_eq!(json!(late), example["late"], "{}", example["name"]);
        }
    }

    #[test]
    fn an_ai_is_told_whether_a_poll_has_ended_and_takes_several_answers() {
        let text = "Vote!\n```poll\nWhat do we eat?\n- Soup\n- Bread\nseveral answers\nends: 2027-01-04T20:00Z\n```";
        let at = |time: &str| told(text, chrono::DateTime::parse_from_rfc3339(time).unwrap().to_utc()).unwrap();
        let before = at("2027-01-04T19:59:59Z");
        assert_eq!(before, json!({
            "question": "What do we eat?", "answers": [{ "answer": "Soup" }, { "answer": "Bread" }],
            "severalAnswers": true, "ends": "2027-01-04T20:00:00.000Z", "ended": false,
        }));
        assert_eq!(at("2027-01-04T20:00:00Z")["ended"], true);
        assert_eq!(told("no poll here", chrono::Utc::now()), None);
    }

    #[test]
    fn a_vote_is_one_of_ten_signs() {
        assert_eq!(vote_index("0031-FE0F-20E3"), Some(0));
        assert_eq!(vote_index("0039-20e3"), Some(8));
        assert_eq!(vote_index("1F51F"), Some(9));
        assert_eq!(vote_index("🔟"), Some(9));
        assert_eq!(vote_index("1F44D"), None);
    }
}
