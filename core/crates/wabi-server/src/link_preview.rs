//! What other apps show of a link to this server: a name, a line of text and a picture.
//!
//! They read the head of the page, run none of its scripts and want whole addresses (<https://ogp.me>). So the
//! server writes these lines: it knows what the community is called and which address it was asked at. They say
//! nothing that the sign-in page doesn't show to everybody.

use axum::http::HeaderMap;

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

/// The address this server was asked at, as far as the request says. Whether it was https only a proxy in front can
/// tell. One that says for whom it asks but not how (a Wabi Anchor, nginx without the line for it) may have asked at
/// an address inside somebody's home: that stays there, and the link has no picture.
fn asked_at(headers: &HeaderMap) -> Option<String> {
    let given = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    let how = given("x-forwarded-proto").and_then(|said| said.split(',').next()).map(str::trim);
    if how.is_none() && headers.contains_key("x-forwarded-for") {
        return None;
    }
    let scheme = if how.is_some_and(|how| how.eq_ignore_ascii_case("https")) { "https" } else { "http" };
    let address = reqwest::Url::parse(&format!("{scheme}://{}", given("host")?)).ok()?;
    Some(address.origin().ascii_serialization())
}
