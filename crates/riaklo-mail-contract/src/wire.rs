//! Port of `contracts/mail-api/src/wire.ts`.
//!
//! Request types refuse unknown fields; response types ignore them.

use std::fmt;

use serde::de::{self, Deserializer, Visitor};
use serde::{Deserialize, Serialize, Serializer};

use crate::limits::Limits;

pub type Id = String;
/// RFC 3339 UTC timestamp with a `Z` suffix.
pub type UTCDate = String;
/// Opaque change marker for the whole mailbox.
pub type State = String;

/// Reads an optional field: absent is `None`, but an explicit `null` is an error.
pub(crate) fn opt<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

/// Reads a `T | null` field: it must be present, and may be `null`.
pub(crate) fn nullable<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer)
}

/// A JSON number that is a whole number. JavaScript parses `5.0` as `5`, so this does too.
fn whole(value: f64) -> Option<u64> {
    (value.fract() == 0.0 && (0.0..9_007_199_254_740_992.0).contains(&value))
        .then_some(value as u64)
}

macro_rules! string_enum {
    ($(#[$meta:meta])* $name:ident { $($variant:ident => $literal:literal),* $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
        pub enum $name { $(#[serde(rename = $literal)] $variant,)* }
    };
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Address {
    pub name: String,
    pub email: String,
}

/// In requests the display name is optional.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AddressInput {
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub name: Option<String>,
    pub email: String,
}

/// `AddressInput` as a response carries it (inside a `Draft`): unknown fields are ignored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftRecipient {
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub name: Option<String>,
    pub email: String,
}

// ---------------------------------------------------------------- session

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionUser {
    pub id: Id,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMailbox {
    pub id: Id,
    pub primary_address: String,
}

string_enum!(WorkspaceRole { Member => "member", Admin => "admin" });

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionWorkspace {
    pub id: Id,
    pub role: WorkspaceRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub user: SessionUser,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub mailbox: Option<SessionMailbox>,
    pub workspace: SessionWorkspace,
    pub csrf_token: String,
    pub auth_time: UTCDate,
    pub limits: Limits,
    pub features: Features,
    pub state: State,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Features {
    pub drive: bool,
    pub html_content: bool,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub m3: Option<bool>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub draft_uploads: Option<bool>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub file_links: Option<bool>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub staff_inbox: Option<bool>,
}

// ---------------------------------------------------------------- views, threads, messages

string_enum!(
    /// Where a message lives, in the declaration order of the TypeScript union.
    Folder { Inbox => "inbox", Archive => "archive", Spam => "spam", Trash => "trash" }
);

string_enum!(
    View {
        Inbox => "inbox",
        Starred => "starred",
        Sent => "sent",
        Archive => "archive",
        Spam => "spam",
        Trash => "trash",
        All => "all",
    }
);

/// `VIEWS`.
pub const VIEWS: [View; 7] = [
    View::Inbox,
    View::Starred,
    View::Sent,
    View::Archive,
    View::Spam,
    View::Trash,
    View::All,
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewCount {
    pub view: View,
    pub unread_threads: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewList {
    pub items: Vec<ViewCount>,
    pub drafts: u64,
    pub state: State,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadQuery {
    pub view: View,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub label_id: Option<Id>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub q: Option<String>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub tz: Option<String>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub cursor: Option<String>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub limit: Option<u64>,
}

/// `{ cursor?, limit? }`, the query of the paged listings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageQuery {
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub cursor: Option<String>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub limit: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Page<T> {
    pub items: Vec<T>,
    /// `null` on the last page.
    #[serde(deserialize_with = "nullable")]
    pub next_cursor: Option<String>,
}

/// A page of mailbox data, with the mailbox state it was read at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxPage<T> {
    pub items: Vec<T>,
    #[serde(deserialize_with = "nullable")]
    pub next_cursor: Option<String>,
    pub state: State,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummary {
    pub id: Id,
    pub subject: String,
    pub snippet: String,
    pub last_date: UTCDate,
    pub from: Address,
    pub count: u64,
    pub unread: bool,
    pub starred: bool,
    pub folders: Vec<Folder>,
    pub label_ids: Vec<Id>,
    pub has_attachments: bool,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub expires_at: Option<UTCDate>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub case_closed_at: Option<UTCDate>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub case_delete_at: Option<UTCDate>,
}

string_enum!(VerdictLevel { None => "none", Spam => "spam", Suspicious => "suspicious", Phishing => "phishing" });

string_enum!(VerdictReason {
    OwnDomainWithoutDmarcPass => "own_domain_without_dmarc_pass",
    LookalikeDomain => "lookalike_domain",
    LinkTextMismatch => "link_text_mismatch",
    DangerousAttachment => "dangerous_attachment",
    SpamScore => "spam_score",
    UserReported => "user_reported",
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Verdict {
    pub level: VerdictLevel,
    pub reasons: Vec<VerdictReason>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageAttachment {
    pub part: u64,
    pub name: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub size: u64,
    pub inline: bool,
}

string_enum!(SendSummaryState {
    Sending => "sending",
    Sent => "sent",
    Partial => "partial",
    Failed => "failed",
    Delayed => "delayed",
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageSend {
    pub id: Id,
    pub state: SendSummaryState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: Id,
    pub thread_id: Id,
    pub folder: Folder,
    pub unread: bool,
    pub starred: bool,
    pub label_ids: Vec<Id>,
    pub sent: bool,
    pub from: Address,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub reply_to: Option<Vec<Address>>,
    pub to: Vec<Address>,
    pub cc: Vec<Address>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub bcc: Option<Vec<Address>>,
    pub date: UTCDate,
    pub received_at: UTCDate,
    pub subject: String,
    pub text: String,
    pub text_truncated: bool,
    pub has_html: bool,
    pub remote_images: bool,
    pub size: u64,
    pub attachments: Vec<MessageAttachment>,
    pub verdict: Verdict,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub send: Option<MessageSend>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Conversation {
    pub thread: ThreadSummary,
    pub messages: Vec<Message>,
    pub state: State,
}

/// Set semantics, never toggles.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadChange {
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub case_closed: Option<bool>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub folder: Option<Folder>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub unread: Option<bool>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub starred: Option<bool>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub add_label_ids: Option<Vec<Id>>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub remove_label_ids: Option<Vec<Id>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThreadUpdate {
    pub ids: Vec<Id>,
    pub set: ThreadChange,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentUrl {
    pub url: String,
    pub expires_at: UTCDate,
}

/// `{ remoteImages }`, the body of `getBodyUrl`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BodyUrlInput {
    pub remote_images: bool,
}

/// `{ state }`, the result of `updateThreads`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StateResponse {
    pub state: State,
}

// ---------------------------------------------------------------- labels, identities, settings

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Label {
    pub id: Id,
    pub name: String,
}

/// `{ items: Label[]; state }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LabelList {
    pub items: Vec<Label>,
    pub state: State,
}

/// `{ name }`, the body of `createLabel` and `renameLabel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LabelInput {
    pub name: String,
}

string_enum!(IdentityKind {
    Primary => "primary",
    Alias => "alias",
    AliasDomain => "alias_domain",
    Group => "group",
});

string_enum!(IdentitySendAs { Active => "active", Pending => "pending" });

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub email: String,
    pub name: String,
    pub kind: IdentityKind,
    pub primary: bool,
    pub send_as: IdentitySendAs,
}

/// `{ items: Identity[] }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IdentityList {
    pub items: Vec<Identity>,
}

/// `Settings.undoSeconds`: 5, 10, 20 or 30, as a JSON number.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UndoSeconds {
    S5,
    S10,
    S20,
    S30,
}

impl UndoSeconds {
    pub const fn seconds(self) -> u8 {
        match self {
            UndoSeconds::S5 => 5,
            UndoSeconds::S10 => 10,
            UndoSeconds::S20 => 20,
            UndoSeconds::S30 => 30,
        }
    }
}

impl Serialize for UndoSeconds {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u8(self.seconds())
    }
}

impl<'de> Deserialize<'de> for UndoSeconds {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl V {
            fn pick<E: de::Error>(value: Option<u64>) -> Result<UndoSeconds, E> {
                match value {
                    Some(5) => Ok(UndoSeconds::S5),
                    Some(10) => Ok(UndoSeconds::S10),
                    Some(20) => Ok(UndoSeconds::S20),
                    Some(30) => Ok(UndoSeconds::S30),
                    _ => Err(E::custom("undoSeconds must be 5, 10, 20 or 30")),
                }
            }
        }
        impl Visitor<'_> for V {
            type Value = UndoSeconds;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("5, 10, 20 or 30")
            }
            fn visit_u64<E: de::Error>(self, value: u64) -> Result<UndoSeconds, E> {
                V::pick(Some(value))
            }
            fn visit_i64<E: de::Error>(self, value: i64) -> Result<UndoSeconds, E> {
                V::pick(u64::try_from(value).ok())
            }
            fn visit_f64<E: de::Error>(self, value: f64) -> Result<UndoSeconds, E> {
                V::pick(whole(value))
            }
        }
        deserializer.deserialize_any(V)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub signature: String,
    pub undo_seconds: UndoSeconds,
    pub default_from: String,
    pub reply_from_received_address: bool,
}

/// `Partial<Settings>`, the body of `updateSettings`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsPatch {
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub signature: Option<String>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub undo_seconds: Option<UndoSeconds>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub default_from: Option<String>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub reply_from_received_address: Option<bool>,
}

// ---------------------------------------------------------------- drafts, uploads, sends

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Upload {
    pub id: Id,
    pub name: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub size: u64,
    pub sha256: String,
    pub expires_at: UTCDate,
}

/// A whole number of days, or `"never"`.
///
/// The TypeScript type is `number | 'never'`. On read this is stricter, matching what the server
/// accepts through `isLinkExpiry`: a JSON number must be a whole number from 1 to `u32::MAX`
/// (a fraction, a negative number or zero is refused). The upper bound `linkExpiryMaxDays` is a
/// served limit, so `is_link_expiry` checks it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkExpiry {
    Days(u32),
    Never,
}

impl Serialize for LinkExpiry {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            LinkExpiry::Days(days) => serializer.serialize_u32(*days),
            LinkExpiry::Never => serializer.serialize_str("never"),
        }
    }
}

impl<'de> Deserialize<'de> for LinkExpiry {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl V {
            fn days<E: de::Error>(value: Option<u64>) -> Result<LinkExpiry, E> {
                match value.and_then(|days| u32::try_from(days).ok()) {
                    Some(days) if days >= 1 => Ok(LinkExpiry::Days(days)),
                    _ => Err(E::custom(
                        "a link expiry is a whole number of days from 1, or \"never\"",
                    )),
                }
            }
        }
        impl Visitor<'_> for V {
            type Value = LinkExpiry;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a whole number of days or \"never\"")
            }
            fn visit_u64<E: de::Error>(self, value: u64) -> Result<LinkExpiry, E> {
                V::days(Some(value))
            }
            fn visit_i64<E: de::Error>(self, value: i64) -> Result<LinkExpiry, E> {
                V::days(u64::try_from(value).ok())
            }
            fn visit_f64<E: de::Error>(self, value: f64) -> Result<LinkExpiry, E> {
                V::days(whole(value))
            }
            fn visit_str<E: de::Error>(self, value: &str) -> Result<LinkExpiry, E> {
                if value == "never" {
                    Ok(LinkExpiry::Never)
                } else {
                    Err(E::custom("a link expiry string must be \"never\""))
                }
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// An attachment in a draft request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum DraftAttachmentRef {
    Upload {
        upload_id: Id,
    },
    Message {
        message_id: Id,
        part: u64,
    },
    Link {
        url: String,
        name: String,
    },
    FileLink {
        link_upload_id: Id,
        #[serde(
            default,
            deserialize_with = "opt",
            skip_serializing_if = "Option::is_none"
        )]
        expiry: Option<LinkExpiry>,
    },
}

/// An attachment in a draft response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum DraftAttachment {
    Upload {
        upload_id: Id,
        name: String,
        #[serde(rename = "type")]
        media_type: String,
        size: u64,
    },
    Message {
        message_id: Id,
        part: u64,
        name: String,
        #[serde(rename = "type")]
        media_type: String,
        size: u64,
    },
    Link {
        url: String,
        name: String,
    },
    FileLink {
        link_upload_id: Id,
        name: String,
        size: u64,
        expiry: LinkExpiry,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftInput {
    pub from: String,
    pub to: Vec<AddressInput>,
    pub cc: Vec<AddressInput>,
    pub bcc: Vec<AddressInput>,
    pub subject: String,
    pub body: String,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub in_reply_to: Option<Id>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub forward_of: Option<Id>,
    pub attachments: Vec<DraftAttachmentRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub from: String,
    pub to: Vec<DraftRecipient>,
    pub cc: Vec<DraftRecipient>,
    pub bcc: Vec<DraftRecipient>,
    pub subject: String,
    pub body: String,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub in_reply_to: Option<Id>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub forward_of: Option<Id>,
    pub id: Id,
    pub revision: String,
    pub updated_at: UTCDate,
    pub attachments: Vec<DraftAttachment>,
}

string_enum!(SendState {
    Pending => "pending",
    Sending => "sending",
    Sent => "sent",
    Partial => "partial",
    Failed => "failed",
    Delayed => "delayed",
    Cancelled => "cancelled",
});

string_enum!(RecipientState {
    Pending => "pending",
    Sent => "sent",
    Failed => "failed",
    Suppressed => "suppressed",
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipientStatus {
    pub email: String,
    pub state: RecipientState,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub reason: Option<String>,
}

/// The TypeScript `Send`; renamed so it does not shadow the `Send` marker trait.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailSend {
    pub id: Id,
    pub draft_id: Id,
    pub state: SendState,
    pub created_at: UTCDate,
    pub undo_until: UTCDate,
    pub undo_remaining_ms: u64,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub message_id: Option<Id>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub delayed_until: Option<UTCDate>,
    pub recipients: Vec<RecipientStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SendQuery {
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub active: Option<bool>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub cursor: Option<String>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub limit: Option<u64>,
}

string_enum!(FileLinkState {
    Pending => "pending",
    Live => "live",
    Expired => "expired",
    Revoked => "revoked",
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileLink {
    pub id: Id,
    pub send_id: Id,
    pub name: String,
    pub size: u64,
    pub url: String,
    pub created_at: UTCDate,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub expires_at: Option<UTCDate>,
    pub state: FileLinkState,
}

string_enum!(LinkUploadState { Uploading => "uploading", Complete => "complete", Abandoned => "abandoned" });

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkUpload {
    pub id: Id,
    pub name: String,
    pub size: u64,
    pub part_size: u64,
    pub parts: u64,
    pub state: LinkUploadState,
    pub expires_at: UTCDate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LinkUploadInput {
    pub name: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DriveImport {
    pub attachments: Vec<DraftAttachment>,
}

string_enum!(DriveImportMode { Copy => "copy", Link => "link" });

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DriveImportInput {
    pub pick_id: String,
    pub mode: DriveImportMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveSave {
    pub drive_file_id: Id,
    pub name: String,
}

// ---------------------------------------------------------------- admin

string_enum!(ServiceState { Off => "off", Pending => "pending", Active => "active" });

string_enum!(DomainKind { Primary => "primary", Secondary => "secondary", Alias => "alias" });

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Domain {
    pub name: String,
    pub kind: DomainKind,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub alias_of: Option<String>,
    pub routing: ServiceState,
    pub sending: ServiceState,
}

/// `{ items: Domain[] }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DomainList {
    pub items: Vec<Domain>,
}

string_enum!(DomainInputKind { Secondary => "secondary", Alias => "alias" });

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainInput {
    pub name: String,
    pub kind: DomainInputKind,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub alias_of: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Alias {
    pub address: String,
    pub mailbox_id: Id,
    pub send_as: ServiceState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminMailbox {
    pub id: Id,
    pub primary_address: String,
    pub display_name: String,
    pub owner_user_id: Id,
    pub aliases: Vec<Alias>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailboxInput {
    pub primary_address: String,
    pub display_name: String,
    pub owner_user_id: Id,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailboxPatch {
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub display_name: Option<String>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub owner_user_id: Option<Id>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AliasInput {
    pub mailbox_id: Id,
    pub address: String,
    pub send_as: bool,
}

string_enum!(MemberStatus { Active => "active", Invited => "invited" });

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub id: Id,
    pub name: String,
    pub email: String,
    pub status: MemberStatus,
    pub has_mailbox: bool,
}

string_enum!(LinkLocationState { Active => "active", Deleting => "deleting" });

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkLocation {
    pub id: Id,
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub prefix: String,
    pub path_style: bool,
    pub current: bool,
    pub state: LinkLocationState,
    #[serde(rename = "readKeyIdLast4")]
    pub read_key_id_last4: String,
    #[serde(rename = "writeKeyIdLast4")]
    pub write_key_id_last4: String,
    pub created_at: UTCDate,
    #[serde(deserialize_with = "nullable")]
    pub rotated_at: Option<UTCDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkCredentialsInput {
    pub access_key_id: String,
    pub secret_access_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LinkLocationCredentials {
    pub read: LinkCredentialsInput,
    pub write: LinkCredentialsInput,
}

/// `LinkLocationCredentials` plus the location fields. The credential fields are written out
/// instead of flattened, because `deny_unknown_fields` does not work with `flatten`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkLocationInput {
    pub read: LinkCredentialsInput,
    pub write: LinkCredentialsInput,
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub prefix: Option<String>,
    pub path_style: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkLocationList {
    pub deployment: bool,
    pub items: Vec<LinkLocation>,
}
