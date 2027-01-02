//! Commands previously registered only by the desktop binary entrypoint.
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};

#[tauri::command]
pub fn greet(name: &str) -> String {
    format!("Hello, {}! Welcome to Wabi!", name)
}

#[tauri::command]
pub fn get_platform() -> String {
    std::env::consts::OS.to_string()
}

/// The address to hand over, written the way a browser writes it: no raw quote
/// or space from the page reaches another program's command line.
fn allowed_external_url(url: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("invalid URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        "mailto" => mail_link(&parsed),
        "tel" => phone_link(&parsed),
        _ => Err(format!("scheme '{}' not allowed", parsed.scheme())),
    }
}

/// Longer than any mail link a person writes, shorter than what a program's
/// command line takes everywhere.
const MAX_MAIL_LINK: usize = 2000;

/// A mail link put together anew from who it is for, the subject and the text.
/// Anything else is left out: some mail programs attach a file of this computer
/// when a link says `attach=`.
fn mail_link(link: &url::Url) -> Result<url::Url, String> {
    let decode = |part: &str| percent_decode_str(part).decode_utf8().map(|text| text.into_owned());
    let encode = |text: &str| utf8_percent_encode(text, MAIL_TEXT).to_string();
    let unreadable = |_| "unreadable mail link".to_string();
    // An encoded comma belongs to one address; a written one stands between two.
    let people = link.path().split(',').map(decode).collect::<Result<Vec<_>, _>>().map_err(unreadable)?;
    let to = people.iter().map(|one| utf8_percent_encode(one, MAIL_ADDRESS).to_string()).collect::<Vec<_>>().join(",");
    let mut fields = Vec::new();
    for pair in link.query().unwrap_or_default().split('&') {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        let name = name.to_ascii_lowercase();
        // `+` stays a plus here: a mail link is not a form.
        let value = decode(value).map_err(unreadable)?;
        match name.as_str() {
            "body" => {}
            // A line break in one of these would start a mail header of its own.
            "to" | "cc" | "bcc" | "subject" if !value.contains(char::is_control) => {}
            _ => continue,
        }
        fields.push(format!("{name}={}", encode(&value)));
    }
    if people.iter().any(|one| one.contains(char::is_control)) || (to.is_empty() && fields.is_empty()) {
        return Err("a mail link needs somebody to write to".into());
    }
    let query = if fields.is_empty() { String::new() } else { format!("?{}", fields.join("&")) };
    let link = format!("mailto:{to}{query}");
    if link.len() > MAX_MAIL_LINK {
        return Err("the mail link is too long".into());
    }
    url::Url::parse(&link).map_err(|e| format!("invalid URL: {e}"))
}

/// Everything but letters, digits and what an address is made of.
const MAIL_TEXT: &AsciiSet = &NON_ALPHANUMERIC.remove(b'@').remove(b'.').remove(b',').remove(b'-').remove(b'_').remove(b'+');

const MAIL_ADDRESS: &AsciiSet = &MAIL_TEXT.add(b',');

/// A phone number: digits and the marks people write between them, nothing a
/// program could read as something else.
fn phone_link(link: &url::Url) -> Result<url::Url, String> {
    let written = percent_decode_str(link.path()).decode_utf8().map_err(|_| "not a phone number")?;
    // People write spaces between the digits; an extension may follow.
    let written: String = written.chars().filter(|c| *c != ' ').collect();
    let (number, extension) = written.split_once(";ext=").map_or((written.as_str(), None), |(number, extension)| (number, Some(extension)));
    let extension_known = extension.is_none_or(|digits| (1..=10).contains(&digits.len()) && digits.chars().all(|c| c.is_ascii_digit()));
    let known = number.chars().all(|c| c.is_ascii_digit() || "+-.()*".contains(c));
    let digits = number.chars().filter(char::is_ascii_digit).count();
    if !known || !extension_known || !(1..=20).contains(&digits) || number.len() > 40 || link.query().is_some() || link.fragment().is_some() {
        return Err("not a phone number".into());
    }
    url::Url::parse(&format!("tel:{written}")).map_err(|e| format!("invalid URL: {e}"))
}

#[cfg(not(mobile))]
#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let url = allowed_external_url(&url)?;
    // Detached: when no browser runs yet the opener can become the browser
    // itself, and waiting for it would freeze Wabi until it is closed.
    #[cfg(target_os = "linux")]
    {
        crate::linux_window::open_outside(url.as_str())
    }
    #[cfg(not(target_os = "linux"))]
    {
        open::that_detached(url.as_str()).map_err(|e| e.to_string())
    }
}

/// On Android the phone picks the app: its browser, mail program or dialler.
#[cfg(mobile)]
#[tauri::command]
pub async fn open_external_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let url = allowed_external_url(&url)?;
    crate::phone_share::visit(&app, url.as_str()).await
}

#[cfg(test)]
mod tests {
    use super::allowed_external_url;

    #[test]
    fn only_web_mail_and_phone_links_are_opened() {
        assert!(allowed_external_url("https://example.com/path").is_ok());
        assert!(allowed_external_url("http://localhost:3000").is_ok());
        for url in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hello",
            "smb://host.invalid/share",
            "steam://run/1",
            "ms-settings:privacy",
            "not a url",
        ] {
            assert!(
                allowed_external_url(url).is_err(),
                "unexpected allowed URL: {url}"
            );
        }
    }

    fn opened(url: &str) -> Option<String> {
        allowed_external_url(url).ok().map(|url| url.to_string())
    }

    #[test]
    fn a_mail_link_keeps_who_what_and_nothing_else() {
        for (given, wanted) in [
            ("mailto:a@example.com", "mailto:a@example.com"),
            ("MAILTO:a@example.com,b@example.com", "mailto:a@example.com,b@example.com"),
            ("mailto:a+tag@example.com?subject=Hi%20there&body=one%0D%0Atwo", "mailto:a+tag@example.com?subject=Hi%20there&body=one%0D%0Atwo"),
            ("mailto:?to=a@example.com&cc=b@example.com", "mailto:?to=a@example.com&cc=b@example.com"),
            // Mail programs have attached files of the computer for these.
            ("mailto:a@example.com?attach=/etc/passwd&subject=x", "mailto:a@example.com?subject=x"),
            ("mailto:a@example.com?Attachment=/etc/passwd&%61ttach=/etc/passwd", "mailto:a@example.com"),
            ("mailto:a%2Cb@example.com,c@example.com", "mailto:a%2Cb@example.com,c@example.com"),
            // A second header behind a line break.
            ("mailto:a@example.com?subject=x%0Abcc:c@example.com", "mailto:a@example.com"),
            // What looks like another field or an option stays text.
            ("mailto:a@example.com?subject=x%26attach%3D/etc/passwd", "mailto:a@example.com?subject=x%26attach%3D%2Fetc%2Fpasswd"),
            ("mailto:a\" --attach b@example.com", "mailto:a%22%20--attach%20b@example.com"),
            ("mailto:$(id)`id`;'%25USERNAME%25@example.com", "mailto:%24%28id%29%60id%60%3B%27%25USERNAME%25@example.com"),
        ] {
            assert_eq!(opened(given).as_deref(), Some(wanted), "{given}");
        }
        for given in ["mailto:", "mailto:?attach=/etc/passwd", "mailto:a%0Ab@example.com", "mailto:%ff@example.com"] {
            assert_eq!(opened(given), None, "{given}");
        }
        assert_eq!(opened(&format!("mailto:a@example.com?body={}", "x".repeat(3000))), None);
    }

    #[test]
    fn a_phone_link_is_a_number() {
        for number in ["tel:+15550100", "tel:555-0100", "tel:(555)0100", "tel:*100"] {
            assert_eq!(opened(number).as_deref(), Some(number));
        }
        for (given, wanted) in [("tel:+1 555 0100", "tel:+15550100"), ("tel:+1%20555%200100", "tel:+15550100"), ("tel:555;ext=1", "tel:555;ext=1"), ("tel:%35", "tel:5")] {
            assert_eq!(opened(given).as_deref(), Some(wanted));
        }
        for other in ["tel:", "tel:+", "tel:../../x", "tel:555 --x", "tel:555?x=1", "tel:555#1", "tel:calc.exe", "tel://555", "tel:555;ext=x", "tel:555;ext=1;x=2", "tel:555%0A1", "tel:555;x"] {
            assert_eq!(opened(other), None, "{other}");
        }
    }

    #[test]
    fn an_external_url_carries_no_raw_quote_or_space() {
        let url = allowed_external_url("https://example.com/a\" b?q=\" &c#\" d").unwrap();
        assert!(!url.as_str().contains(['"', ' ']), "{url}");
    }
}

/// Only the trusted local main webview may invoke application menu actions.
#[tauri::command]
pub fn desktop_action(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    action: String,
) -> Result<f64, String> {
    let url = window.url().map_err(|e| e.to_string())?;
    if !crate::hosting::local_main_origin(window.label(), &url, cfg!(debug_assertions)) {
        return Err("Desktop actions require Wabi's local main window".into());
    }
    #[cfg(not(mobile))]
    {
        crate::desktop::perform_action(&app, &action)
    }
    #[cfg(mobile)]
    {
        let _ = (app, action);
        Err("Desktop actions are not available on mobile".into())
    }
}

/// Read, and optionally change, whether closing the main window quits Wabi.
#[tauri::command]
pub fn desktop_close_behavior(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    quit_on_close: Option<bool>,
) -> Result<bool, String> {
    let url = window.url().map_err(|e| e.to_string())?;
    if !crate::hosting::local_main_origin(window.label(), &url, cfg!(debug_assertions)) {
        return Err("Desktop actions require Wabi's local main window".into());
    }
    #[cfg(not(mobile))]
    {
        if let Some(quit) = quit_on_close {
            crate::desktop::set_quit_on_close(&app, quit)?;
        }
        Ok(crate::desktop::quit_on_close(&app))
    }
    #[cfg(mobile)]
    {
        let _ = (app, quit_on_close);
        Err("Desktop actions are not available on mobile".into())
    }
}

/// Self-update actions for the local main window: `check`, `install`, and
/// reading or setting the development channel (`channel`, `channel-dev`,
/// `channel-stable`). The webview gets no direct updater permission.
#[tauri::command]
pub async fn desktop_update(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    action: String,
) -> Result<serde_json::Value, String> {
    let url = window.url().map_err(|e| e.to_string())?;
    if !crate::hosting::local_main_origin(window.label(), &url, cfg!(debug_assertions)) {
        return Err("Desktop actions require Wabi's local main window".into());
    }
    #[cfg(not(mobile))]
    {
        use crate::updater;
        let value = match action.as_str() {
            "check" => serde_json::to_value(updater::check(&app).await?),
            "install" => serde_json::to_value(updater::install(&app).await?),
            "channel" => serde_json::to_value(updater::dev_channel(&app)),
            "channel-dev" | "channel-stable" => {
                updater::set_dev_channel(&app, action == "channel-dev")?;
                serde_json::to_value(updater::dev_channel(&app))
            }
            _ => return Err("Unknown update action".into()),
        };
        value.map_err(|e| e.to_string())
    }
    #[cfg(mobile)]
    {
        let _ = (app, action);
        Err("Desktop actions are not available on mobile".into())
    }
}
