//! Bounded wiki reads for the built-in MCP connection, the external Project
//! connectors and the Project worker. Every caller already holds room admission.
use crate::{
    error::{AppError, Result},
    state::AppState,
};
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use wabidb::{domain::WikiPage, engine::wabi_store::WabiStore};

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Lookup {
    query: Option<String>,
    page_id: Option<String>,
    revision_id: Option<String>,
    view: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
}

fn invalid() -> AppError {
    AppError::BadRequest(
        "Use a wiki query, or a page ID with sources, history or a revision ID.".into(),
    )
}

pub(super) fn arguments(args: &Value) -> Result<Lookup> {
    serde_json::from_value(args.clone()).map_err(|_| invalid())
}

fn info(page: &WikiPage) -> Value {
    json!({
        "pageId": page.page_id, "title": page.title, "parentPageId": page.parent_page_id,
        "authorUserId": page.author_user_id, "createdAtMicros": page.created_at_micros,
        "updatedAtMicros": page.updated_at_micros,
        "pagePath": format!("/?wabiNav=wiki_page&channelId={}&pageId={}",
            urlencoding::encode(&page.channel_id), urlencoding::encode(&page.page_id))
    })
}

fn window(rows: Vec<Value>, offset: usize, limit: usize) -> Value {
    let end = offset.saturating_add(limit);
    let total = rows.len();
    json!({"items": rows.into_iter().skip(offset).take(limit).collect::<Vec<_>>(),
           "total": total, "nextOffset": (end < total).then_some(end)})
}

fn search(pages: Vec<WikiPage>, query: &str, offset: usize, limit: usize) -> Result<Value> {
    if query.trim().is_empty() || query.encode_utf16().count() > 200 {
        return Err(invalid());
    }
    let phrase = query
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    let terms: Vec<_> = phrase.split_whitespace().collect();
    let mut hits = Vec::new();
    for page in pages {
        let title = page.title.to_lowercase();
        let body = page.body.to_lowercase();
        if !terms
            .iter()
            .all(|term| title.contains(term) || body.contains(term))
        {
            continue;
        }
        let rank = if title == phrase {
            0
        } else if title.starts_with(&phrase) {
            1
        } else if title.contains(&phrase) {
            2
        } else if terms.iter().all(|t| title.contains(t)) {
            3
        } else if body.contains(&phrase) {
            4
        } else {
            5
        };
        let pos = body
            .find(&phrase)
            .or_else(|| {
                terms
                    .iter()
                    .find(|t| !title.contains(**t))
                    .and_then(|t| body.find(t))
            })
            .unwrap_or(0);
        // Count characters before slicing the original, since casing can change byte lengths.
        let start = body[..pos].chars().count().saturating_sub(56);
        hits.push((rank, page, start));
    }
    hits.sort_by(|(a, x, _), (b, y, _)| {
        a.cmp(b)
            .then(y.updated_at_micros.cmp(&x.updated_at_micros))
            .then(x.page_id.cmp(&y.page_id))
    });
    let total = hits.len();
    let items = hits
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|(_, page, start)| {
            let mut item = info(&page);
            // Covered before it is cut, or half a mark would show the rest.
            item["excerpt"] = json!(super::project_news::cover_spoilers(&page.body)
                .chars()
                .skip(start)
                .take(260)
                .collect::<String>());
            item["offset"] = json!(page
                .body
                .chars()
                .take(start)
                .map(char::len_utf16)
                .sum::<usize>());
            item
        })
        .collect::<Vec<_>>();
    let end = offset.saturating_add(limit);
    Ok(json!({"items":items, "total":total, "nextOffset": (end < total).then_some(end)}))
}

fn sources(body: &str) -> Vec<Value> {
    // Markdown link events include reference definitions and angle autolinks,
    // never code examples or image destinations. Never dereference a URL.
    let mut output = Vec::new();
    let mut seen = HashSet::new();
    let mut heading = String::new();
    let mut in_heading = false;
    let mut code = false;
    let mut image = false;
    let mut link = None;
    let mut label = String::new();
    let mut line = 1;
    let mut previous = 0;
    let mut add = |raw: &str, label: &str, line: usize, section: &str| {
        if raw.len() > 4096
            || raw.contains('\\')
            || raw.contains(char::is_whitespace)
            || !(raw
                .get(..7)
                .is_some_and(|s| s.eq_ignore_ascii_case("http://"))
                || raw
                    .get(..8)
                    .is_some_and(|s| s.eq_ignore_ascii_case("https://")))
        {
            return;
        }
        let Ok(url) = reqwest::Url::parse(raw) else {
            return;
        };
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || !url.has_host()
            || !seen.insert(url.clone())
        {
            return;
        }
        output.push(json!({"url":url.as_str(), "host":url.host_str(), "line":line,
            "label":label.chars().take(200).collect::<String>(), "section":section.chars().take(200).collect::<String>()}));
    };
    for (event, range) in
        Parser::new_ext(body, Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH)
            .into_offset_iter()
    {
        if range.start > previous {
            line += body.as_bytes()[previous..range.start]
                .iter()
                .filter(|&&b| b == b'\n')
                .count();
            previous = range.start;
        }
        match event {
            Event::Start(Tag::CodeBlock(_)) => code = true,
            Event::End(TagEnd::CodeBlock) => code = false,
            Event::Start(Tag::Image { .. }) => image = true,
            Event::End(TagEnd::Image) => image = false,
            _ if image || code => (),
            Event::Start(Tag::Heading { .. }) => {
                in_heading = true;
                heading.clear();
            }
            Event::End(TagEnd::Heading(_)) => in_heading = false,
            Event::Start(Tag::Link { dest_url, .. }) => {
                link = Some((dest_url, line));
                label.clear();
            }
            Event::End(TagEnd::Link) => {
                if let Some((url, start)) = link.take() {
                    add(&url, &label, start, &heading);
                }
            }
            Event::Text(text) => {
                if in_heading {
                    heading.push_str(&text);
                }
                if link.is_some() {
                    label.push_str(&text);
                } else {
                    for word in text.split_whitespace() {
                        let raw = word
                            .trim_start_matches(['(', '"', '\''])
                            .trim_end_matches(['.', ',', '!', '?', '"', '\'', ';', ':']);
                        let raw = if raw.ends_with(')') && !raw.contains('(') {
                            raw.trim_end_matches(')')
                        } else {
                            raw
                        };
                        if raw.get(..4).is_some_and(|s| s.eq_ignore_ascii_case("http")) {
                            add(raw, raw, line, &heading);
                        }
                    }
                }
            }
            _ => (),
        }
    }
    output
}

/// A stored revision holds the text from BEFORE the named editor's change.
pub(super) async fn lookup(
    state: &AppState,
    user_id: i64,
    channel: &str,
    args: Lookup,
) -> Result<Value> {
    let offset = args.offset.unwrap_or(0);
    let limit = args.limit.unwrap_or(25);
    if !(1..=50).contains(&limit) {
        return Err(invalid());
    }
    let cutoff = crate::channel_access::dm_cutoff_of(state, user_id, channel).await?;
    let visible = |page: &WikiPage| {
        !page.is_deleted && !crate::ai_spaces::is_hidden(cutoff, page.created_at_micros)
    };
    if let Some(query) = args.query {
        if args.page_id.is_some() || args.view.is_some() || args.revision_id.is_some() {
            return Err(invalid());
        }
        let mut pages = state.wdb.list_wiki_pages(channel).await?;
        pages.retain(visible);
        return search(pages, &query, offset, limit);
    }
    let id = args.page_id.ok_or_else(invalid)?;
    let page = state
        .wdb
        .get_wiki_page(channel, &id)
        .await?
        .filter(visible)
        .ok_or_else(|| AppError::NotFound("Wiki page not found".into()))?;
    let mut out = info(&page);
    let view = args.view.as_deref();
    if view == Some("history") {
        if args.revision_id.is_some() {
            return Err(invalid());
        }
        let revisions = state.wdb.list_wiki_revisions(channel, &id).await?;
        let total = revisions.len();
        let entries: Vec<_> = revisions.into_iter().rev().skip(offset).take(limit).map(|r| json!({
            "revisionId": r.revision_id, "titleBefore": r.title, "replacedByUserId": r.editor_user_id,
            "replacedAtMicros": r.created_at_micros, "summary": r.summary
        })).collect();
        let end = offset.saturating_add(limit);
        let mut history =
            json!({"items": entries, "total": total, "nextOffset": (end < total).then_some(end)});
        let mut ids = HashSet::from([page.author_user_id]);
        for entry in history["items"].as_array().into_iter().flatten() {
            if let Some(id) = entry["replacedByUserId"].as_u64() {
                ids.insert(id);
            }
        }
        let mut people = json!({});
        for user_id in ids {
            if let Some(user) = state.wdb.get_user(user_id).await? {
                people[user_id.to_string()] = json!({"name":user.username, "isBot":user.is_bot});
            }
        }
        history["contributors"] = people;
        out.as_object_mut()
            .unwrap()
            .append(history.as_object_mut().unwrap());
        return Ok(out);
    }
    let text = if let Some(rev) = args.revision_id {
        let old = state
            .wdb
            .get_wiki_revision(channel, &id, &rev)
            .await?
            .ok_or_else(|| AppError::NotFound("Wiki revision not found".into()))?;
        // A historical read must never supply an edit token for the live page.
        out = json!({"pageId":id, "revisionId":rev, "title":old.title,
            "replacedByUserId":old.editor_user_id, "replacedAtMicros":old.created_at_micros});
        old.body
    } else {
        page.body
    };
    if view == Some("sources") {
        let mut links = window(sources(&text), offset, limit.min(12));
        out.as_object_mut()
            .unwrap()
            .append(links.as_object_mut().unwrap());
    } else if view.is_none() && args.limit.is_none() {
        let total = text.encode_utf16().count();
        let part: Vec<_> = text.encode_utf16().skip(offset).take(24_000).collect();
        if part.first().is_some_and(|u| (0xdc00..=0xdfff).contains(u)) {
            return Err(AppError::BadRequest(
                "Offset splits a character. Use nextOffset.".into(),
            ));
        }
        let mut end = offset.saturating_add(part.len());
        if part.last().is_some_and(|u| (0xd800..=0xdbff).contains(u)) {
            end -= 1;
        }
        out["body"] = json!(String::from_utf16_lossy(&part[..end - offset]));
        out["offset"] = json!(offset);
        out["totalCharacters"] = json!(total);
        out["nextOffset"] = json!((end < total).then_some(end));
    } else {
        return Err(invalid());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_passage_never_shows_what_a_spoiler_hides() {
        let page = WikiPage {
            page_id: "p".into(), channel_id: "c".into(), title: "Ending".into(), body: "é ||the butler|| did it.".into(), author_user_id: 1,
            created_at_micros: 0, updated_at_micros: 0, is_deleted: false, parent_page_id: String::new(), slug: String::new(), order_index: 0,
        };
        for query in ["did it", "butler"] {
            let found = search(vec![page.clone()], query, 0, 5).unwrap();
            assert_eq!(found["items"][0]["excerpt"], "é •••••••••••••• did it.");
        }
    }
}
