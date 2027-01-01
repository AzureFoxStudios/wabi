//! What other apps show of a link to this server: a name, a line of text and a picture.
//!
//! They read the head of the page, run none of its scripts and want whole addresses (<https://ogp.me>). So the
//! server writes these lines: it knows what the community is called and which address it was asked at. They say
//! nothing that the sign-in page doesn't show to everybody.

use axum::http::{header, HeaderMap};

/// Where `frontend/src/app.html` has room for them.
const PLACE: &str = "<!-- wabi-link-preview -->";

/// What a link leads to.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum LeadsTo {
    /// `/` where the community has an address of its own. That page names no community.
    Opening,
    /// An invitation. Its secret stands behind the `#` and never gets here.
    Invitation,
    Community,
}

/// Writes the lines into `page`. `community` is the name it has given itself.
pub(crate) fn write_into(page: &str, leads_to: LeadsTo, community: Option<&str>, headers: &HeaderMap) -> String {
    let (title, text) = match (leads_to, community) {
        (LeadsTo::Opening, _) => (
            "Wabi: your group, under its own roof".to_owned(),
            "A free chat app with calls, boards and galleries. It lives on a computer one of you runs, with no company in between.",
        ),
        (LeadsTo::Invitation, name) => (
            name.map_or_else(|| "You're invited".to_owned(), |name| format!("You're invited to {name}")),
            "Pick a name and a password, and you're in. No email, no phone number.",
        ),
        (LeadsTo::Community, name) => (name.unwrap_or("Wabi").to_owned(), "Chat, calls, boards and galleries, on our own server."),
    };
    let mut lines = vec![
        ("og:type", "website".to_owned()),
        ("og:title", title),
        ("og:description", text.to_owned()),
    ];
    if leads_to != LeadsTo::Opening && community.is_some() {
        lines.push(("og:site_name", "Wabi".to_owned()));
    }
    if let Some(origin) = asked_at(headers) {
        lines.extend([
            ("og:image", format!("{origin}/link-preview.jpg")),
            ("og:image:width", "1200".to_owned()),
            ("og:image:height", "630".to_owned()),
            ("og:image:alt", "A hill at night. Every house on it has its lights on.".to_owned()),
            ("twitter:card", "summary_large_image".to_owned()),
        ]);
    }
    let lines: Vec<String> = lines
        .iter()
        .map(|(what, says)| {
            let kind = if what.starts_with("twitter:") { "name" } else { "property" };
            format!("<meta {kind}=\"{what}\" content=\"{}\" />", crate::app_router::html_escape(says))
        })
        .collect();
    page.replacen(PLACE, &lines.join("\n\t\t"), 1)
}

/// The address this server was asked at, as far as the request says. Whether it was https only a proxy in front
/// can tell. Nothing but the letters of an address goes on into the page.
fn asked_at(headers: &HeaderMap) -> Option<String> {
    let given = |name| headers.get(name).and_then(|value| value.to_str().ok());
    let host = given(header::HOST).filter(|host| {
        !host.is_empty() && host.len() <= 255 && host.bytes().all(|letter| letter.is_ascii_alphanumeric() || b".-:[]".contains(&letter))
    })?;
    let https = headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .is_some_and(|first| first.trim().eq_ignore_ascii_case("https"));
    Some(format!("{}://{host}", if https { "https" } else { "http" }))
}
