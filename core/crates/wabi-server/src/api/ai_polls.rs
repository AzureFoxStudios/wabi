//! Votes on a poll, for an AI that reads a chat. A poll is a message with a
//! `poll` block; a vote is a keycap reaction. Nothing new is stored.

use crate::state::AppState;
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};
use wabidb::engine::wabi_store::WabiStore;

const VOTE_IDS: [&str; 10] = [
    "0031-FE0F-20E3", "0032-FE0F-20E3", "0033-FE0F-20E3", "0034-FE0F-20E3", "0035-FE0F-20E3",
    "0036-FE0F-20E3", "0037-FE0F-20E3", "0038-FE0F-20E3", "0039-FE0F-20E3", "1F51F",
];

struct Poll {
    question: String,
    answers: Vec<String>,
    one: bool,
    ends: Option<String>,
}

fn utf16(text: &str) -> usize {
    text.encode_utf16().count()
}

fn vote_index(id: &str) -> Option<usize> {
    let id = id.trim().to_ascii_uppercase();
    if let Some(at) = VOTE_IDS.iter().position(|known| *known == id) {
        return Some(at);
    }
    for n in 1..=9 {
        if id == format!("003{n}-20E3") {
            return Some(n - 1);
        }
    }
    None
}

fn read_source(source: &str) -> Option<Poll> {
    let mut question = String::new();
    let mut answers = Vec::new();
    let mut one: Option<bool> = None;
    let mut ends = None;
    for line in source.lines().map(str::trim).filter(|line| !line.is_empty()) {
        if let Some(answer) = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")) {
            let answer = answer.trim();
            if answer.is_empty() || utf16(answer) > 80 {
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
        if let Some(when) = lower.strip_prefix("ends:") {
            let when = when.trim();
            if when.is_empty() {
                return None;
            }
            ends = Some(when.to_string());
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

fn fence_body(text: &str) -> Option<&str> {
    let start = text.find("```poll").or_else(|| text.find("~~~poll"))?;
    // A quoted poll is not a poll to vote in.
    let line_start = text[..start].rfind('\n').map(|at| at + 1).unwrap_or(0);
    if text[line_start..start].contains('>') {
        return None;
    }
    let after = &text[start..];
    let body = after.split_once('\n')?.1;
    let end = body.find("\n```").or_else(|| body.find("\n~~~"))?;
    Some(&body[..end])
}

fn read_poll(text: &str) -> Option<Poll> {
    read_source(fence_body(text)?)
}

/// Adds `poll` to each readable poll in a `read_chat` answer.
pub(super) async fn attach(state: &Arc<AppState>, out: &mut Value) {
    let Some(items) = out.get_mut("items").and_then(Value::as_array_mut) else { return };
    for row in items {
        let Some(text) = row.get("text").and_then(Value::as_str) else { continue };
        let Some(poll) = read_poll(text) else { continue };
        let Some(id) = row.get("messageId").and_then(Value::as_str).map(str::to_owned) else { continue };
        let Ok(reactions) = state.wdb.list_reactions(&id).await else { continue };
        let mut votes: Vec<BTreeMap<u64, i64>> = poll.answers.iter().map(|_| BTreeMap::new()).collect();
        for reaction in reactions {
            let Some(answer) = vote_index(&reaction.emote) else { continue };
            if answer >= votes.len() {
                continue;
            }
            if state.wdb.get_user(reaction.user_id).await.ok().flatten().is_none() {
                continue;
            }
            votes[answer].entry(reaction.user_id).or_insert(reaction.created_at_micros);
        }
        if poll.one {
            let mut first: BTreeMap<u64, (usize, i64)> = BTreeMap::new();
            for (answer, people) in votes.iter().enumerate() {
                for (&user, &at) in people {
                    match first.get(&user) {
                        Some((_, had)) if *had <= at => {}
                        _ => {
                            first.insert(user, (answer, at));
                        }
                    }
                }
            }
            for people in &mut votes {
                people.clear();
            }
            for (user, (answer, at)) in first {
                votes[answer].insert(user, at);
            }
        }
        let answers: Vec<Value> = poll.answers.iter().enumerate().map(|(i, answer)| {
            json!({ "answer": answer, "votes": votes[i].len() })
        }).collect();
        row["poll"] = json!({ "question": poll.question, "answers": answers });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shared_examples_read_the_same_as_the_page() {
        let raw = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../frontend/src/lib/polls/read-examples.json"));
        let examples: Vec<Value> = serde_json::from_str(raw).expect("examples");
        for example in examples {
            let text = example["text"].as_str().unwrap();
            let got = read_poll(text);
            if example["poll"].is_null() {
                assert!(got.is_none(), "{}", example["name"]);
                continue;
            }
            let poll = got.unwrap_or_else(|| panic!("{}", example["name"]));
            assert_eq!(poll.question, example["poll"]["question"].as_str().unwrap(), "{}", example["name"]);
            let answers: Vec<_> = example["poll"]["answers"].as_array().unwrap().iter().map(|one| one.as_str().unwrap()).collect();
            assert_eq!(poll.answers, answers, "{}", example["name"]);
            assert_eq!(poll.one, example["poll"]["one"].as_bool().unwrap(), "{}", example["name"]);
        }
        assert_eq!(vote_index("0031-FE0F-20E3"), Some(0));
        assert_eq!(vote_index("1F51F"), Some(9));
        assert!(utf16("ไปกิน") < "ไปกิน".len());
    }
}
