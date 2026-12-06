//! Port of `contracts/mail-api/src/limits.ts`.
//!
//! The arithmetic of `attachment_budget` is done on `f64` in the same order as the JavaScript, so
//! results are identical even where an intermediate value exceeds 2^53.

use serde::{Deserialize, Serialize};

use crate::wire::LinkExpiry;

pub const KIB: u64 = 1024;
pub const MIB: u64 = 1024 * KIB;
pub const GIB: u64 = 1024 * MIB;

/// Limits every implementation enforces and reports in `Session.limits`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub inbound_message_bytes: u64,
    pub outbound_message_bytes: u64,
    pub recipients_per_message: u64,
    pub attachments_per_message: u64,
    pub upload_bytes: u64,
    pub header_value_bytes: u64,
    pub subject_bytes: u64,
    pub body_bytes: u64,
    pub signature_bytes: u64,
    pub display_name_bytes: u64,
    pub address_bytes: u64,
    pub link_url_bytes: u64,
    pub link_name_bytes: u64,
    pub label_name_chars: u64,
    pub labels_per_message: u64,
    pub labels_per_mailbox: u64,
    pub aliases_per_mailbox: u64,
    pub thread_messages: u64,
    pub page_size_default: u64,
    pub page_size_max: u64,
    pub batch_threads: u64,
    pub query_bytes: u64,
    pub search_body_bytes: u64,
    pub message_text_bytes: u64,
    pub idempotency_key_chars: u64,
    pub idempotency_retention_seconds: u64,
    pub upload_retention_seconds: u64,
    pub content_url_seconds: u64,
    pub remote_image_bytes: u64,
    pub remote_image_redirects: u64,
    pub spam_trash_retention_days: u64,
    pub undo_seconds_options: Vec<u32>,
    pub file_links_per_message: u64,
    pub link_expiry_day_options: Vec<u32>,
    pub link_expiry_default_days: u64,
    pub link_expiry_max_days: u64,
    pub link_file_bytes: u64,
    pub link_part_bytes: u64,
}

/// `LIMITS.linkExpiryMaxDays`.
pub const LINK_EXPIRY_MAX_DAYS: u64 = 3650;
/// `LIMITS.outboundMessageBytes`.
pub const OUTBOUND_MESSAGE_BYTES: u64 = 5 * MIB;

/// `LIMITS`: the contract values.
pub fn limits() -> Limits {
    Limits {
        inbound_message_bytes: 25 * MIB,
        outbound_message_bytes: OUTBOUND_MESSAGE_BYTES,
        recipients_per_message: 50,
        attachments_per_message: 32,
        upload_bytes: 25 * MIB,
        header_value_bytes: 2048,
        subject_bytes: 998,
        body_bytes: MIB,
        signature_bytes: 10 * KIB,
        display_name_bytes: 256,
        address_bytes: 254,
        link_url_bytes: 2048,
        link_name_bytes: 255,
        label_name_chars: 72,
        labels_per_message: 64,
        labels_per_mailbox: 1000,
        aliases_per_mailbox: 30,
        thread_messages: 100,
        page_size_default: 50,
        page_size_max: 100,
        batch_threads: 100,
        query_bytes: 512,
        search_body_bytes: 64 * KIB,
        message_text_bytes: 64 * KIB,
        idempotency_key_chars: 64,
        idempotency_retention_seconds: 24 * 60 * 60,
        upload_retention_seconds: 24 * 60 * 60,
        content_url_seconds: 300,
        remote_image_bytes: 5 * MIB,
        remote_image_redirects: 3,
        spam_trash_retention_days: 30,
        undo_seconds_options: vec![5, 10, 20, 30],
        file_links_per_message: 32,
        link_expiry_day_options: vec![7, 30, 90],
        link_expiry_default_days: 30,
        link_expiry_max_days: LINK_EXPIRY_MAX_DAYS,
        link_file_bytes: 2 * GIB,
        link_part_bytes: 16 * MIB,
    }
}

/// True for a valid `file_link` expiry: `Never`, or a whole number of days from 1 to `max_days`
/// (`limits.linkExpiryMaxDays`).
pub fn is_link_expiry(expiry: &LinkExpiry, max_days: u64) -> bool {
    match expiry {
        LinkExpiry::Never => true,
        LinkExpiry::Days(days) => *days >= 1 && u64::from(*days) <= max_days,
    }
}

/// RFC 2045 text line endings: CRLF, lone CR and lone LF all become CRLF.
pub fn canonical_mail_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push_str("\r\n");
            }
            '\n' => out.push_str("\r\n"),
            other => out.push(other),
        }
    }
    out
}

/// The text escaped as HTML, every line break a `<br>`.
pub fn mail_text_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push_str("<br>");
            }
            '\n' => out.push_str("<br>"),
            other => out.push(other),
        }
    }
    out
}

/// The body argument of `attachment_budget`: the text, or its already canonical UTF-8 byte count.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BodyInput<'a> {
    Text(&'a str),
    Bytes(u64),
}

/// A conservative estimate of the raw attachment bytes that fit in one outbound message; see the
/// TypeScript `attachmentBudget`. `outbound_message_bytes` is `limits.outboundMessageBytes`.
pub fn attachment_budget(outbound_message_bytes: u64, body: BodyInput<'_>, file_links: u32) -> u64 {
    let canonical = match body {
        BodyInput::Text(text) => Some(canonical_mail_text(text)),
        BodyInput::Bytes(_) => None,
    };
    let mut body_bytes = match (&canonical, body) {
        (Some(text), _) => text.len() as f64,
        (None, BodyInput::Bytes(bytes)) => bytes as f64,
        (None, BodyInput::Text(_)) => unreachable!("text bodies are canonicalised above"),
    };
    if file_links > 0 {
        let html_bytes = match &canonical {
            Some(text) => mail_text_html(text).len() as f64,
            None => body_bytes * 6.0,
        };
        body_bytes += html_bytes + 256.0 + f64::from(file_links) * 3.0 * KIB as f64;
    }
    let encoded = |raw: f64| (raw * 4.0 * 78.0 / (3.0 * 76.0)).ceil();
    let room = outbound_message_bytes as f64 - encoded(body_bytes) - (16 * KIB) as f64;
    let budget = (room * 3.0 * 76.0 / (4.0 * 78.0)).floor();
    budget.max(0.0) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contract_values() {
        let l = limits();
        assert_eq!(l.outbound_message_bytes, 5_242_880);
        assert_eq!(l.link_file_bytes, 2_147_483_648);
        assert_eq!(l.idempotency_retention_seconds, 86_400);
        assert_eq!(l.undo_seconds_options, [5, 10, 20, 30]);
    }

    #[test]
    fn link_expiry_is_never_or_a_whole_number_of_days_in_range() {
        assert!(is_link_expiry(&LinkExpiry::Never, LINK_EXPIRY_MAX_DAYS));
        assert!(is_link_expiry(&LinkExpiry::Days(1), LINK_EXPIRY_MAX_DAYS));
        assert!(is_link_expiry(
            &LinkExpiry::Days(3650),
            LINK_EXPIRY_MAX_DAYS
        ));
        assert!(!is_link_expiry(
            &LinkExpiry::Days(3651),
            LINK_EXPIRY_MAX_DAYS
        ));
        assert!(!is_link_expiry(&LinkExpiry::Days(0), LINK_EXPIRY_MAX_DAYS));
        assert!(is_link_expiry(&LinkExpiry::Days(5), 5));
    }

    #[test]
    fn line_endings_are_canonical() {
        assert_eq!(
            canonical_mail_text("a\r\nb\rc\nd\r\r\n\n"),
            "a\r\nb\r\nc\r\nd\r\n\r\n\r\n"
        );
        assert_eq!(
            mail_text_html("a<&>\"\r\nb\rc\n"),
            "a&lt;&amp;&gt;&quot;<br>b<br>c<br>"
        );
    }

    #[test]
    fn budget_shrinks_with_the_body_and_never_goes_negative() {
        let empty = attachment_budget(OUTBOUND_MESSAGE_BYTES, BodyInput::Text(""), 0);
        let with_body = attachment_budget(
            OUTBOUND_MESSAGE_BYTES,
            BodyInput::Text(&"x".repeat(100_000)),
            0,
        );
        assert!(empty > with_body);
        assert_eq!(attachment_budget(1000, BodyInput::Bytes(0), 0), 0);
        let linked = attachment_budget(OUTBOUND_MESSAGE_BYTES, BodyInput::Text("hello"), 3);
        assert!(linked < attachment_budget(OUTBOUND_MESSAGE_BYTES, BodyInput::Text("hello"), 0));
    }
}
