//! Port of `contracts/mail-api/src/errors.ts`.

use serde::{Deserialize, Serialize};

use crate::wire::opt;

macro_rules! error_codes {
    ($($variant:ident => $name:literal, $status:literal;)*) => {
        /// Every error code of the catalogue, in the TypeScript declaration order.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
        pub enum MailErrorCode {
            $(#[serde(rename = $name)] $variant,)*
        }

        impl MailErrorCode {
            pub const ALL: &'static [MailErrorCode] = &[$(MailErrorCode::$variant,)*];

            pub const fn as_str(self) -> &'static str {
                match self { $(MailErrorCode::$variant => $name,)* }
            }

            /// The HTTP status fixed for the code.
            pub const fn status(self) -> u16 {
                match self { $(MailErrorCode::$variant => $status,)* }
            }
        }

        /// `ERROR_STATUS`: code and status in catalogue order.
        pub const ERROR_STATUS: &[(MailErrorCode, u16)] = &[$((MailErrorCode::$variant, $status),)*];
    };
}

error_codes! {
    InvalidRequest => "invalid_request", 400;
    UnknownField => "unknown_field", 400;
    InvalidCursor => "invalid_cursor", 400;
    Unauthenticated => "unauthenticated", 401;
    Forbidden => "forbidden", 403;
    CsrfFailed => "csrf_failed", 403;
    ReauthRequired => "reauth_required", 403;
    NotFound => "not_found", 404;
    LabelExists => "label_exists", 409;
    AddressTaken => "address_taken", 409;
    DomainExists => "domain_exists", 409;
    LocationInUse => "location_in_use", 409;
    UploadInUse => "upload_in_use", 409;
    SendNotPending => "send_not_pending", 409;
    IdempotencyInProgress => "idempotency_in_progress", 409;
    RevisionMismatch => "revision_mismatch", 412;
    PayloadTooLarge => "payload_too_large", 413;
    UnsupportedMediaType => "unsupported_media_type", 415;
    IdempotencyKeyReused => "idempotency_key_reused", 422;
    InvalidSender => "invalid_sender", 422;
    InvalidRecipients => "invalid_recipients", 422;
    InvalidHeader => "invalid_header", 422;
    TooManyRecipients => "too_many_recipients", 422;
    TooManyAttachments => "too_many_attachments", 422;
    MessageTooLarge => "message_too_large", 422;
    LimitReached => "limit_reached", 422;
    DomainNotInWorkspace => "domain_not_in_workspace", 422;
    StorageCheckFailed => "storage_check_failed", 422;
    PreconditionRequired => "precondition_required", 428;
    RateLimited => "rate_limited", 429;
    Internal => "internal", 500;
    FeatureUnavailable => "feature_unavailable", 501;
    NotImplemented => "not_implemented", 501;
    MailboxRestoring => "mailbox_restoring", 503;
    Unavailable => "unavailable", 503;
}

/// Why a link storage location failed its save check (`storage_check_failed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageCheckReason {
    Endpoint,
    Redirect,
    PublicBucket,
    ReadKeyWritable,
    Auth,
    Bucket,
    Multipart,
    Network,
}

/// `STORAGE_CHECK_REASONS`, in declaration order.
pub const STORAGE_CHECK_REASONS: [StorageCheckReason; 8] = [
    StorageCheckReason::Endpoint,
    StorageCheckReason::Redirect,
    StorageCheckReason::PublicBucket,
    StorageCheckReason::ReadKeyWritable,
    StorageCheckReason::Auth,
    StorageCheckReason::Bucket,
    StorageCheckReason::Multipart,
    StorageCheckReason::Network,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FieldErrorCode {
    Required,
    Invalid,
    TooLong,
    TooMany,
    NotAllowed,
}

/// A field-level problem; `field` is a JSON Pointer into the request body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FieldError {
    pub field: String,
    pub code: FieldErrorCode,
}

/// The default problem `type` prefix.
pub const PROBLEM_TYPE_PREFIX: &str = "urn:kofra-mail:problem:";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    #[serde(rename = "type")]
    pub type_uri: String,
    pub title: String,
    pub status: u16,
    pub code: MailErrorCode,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub detail: Option<String>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub request_id: Option<String>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub errors: Option<Vec<FieldError>>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub limit: Option<u64>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub retry_after_seconds: Option<u64>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub max_age_seconds: Option<u64>,
    #[serde(
        default,
        deserialize_with = "opt",
        skip_serializing_if = "Option::is_none"
    )]
    pub reason: Option<StorageCheckReason>,
}

/// `Omit<Partial<Problem>, 'code' | 'status' | 'type'>`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProblemExtra {
    #[serde(default, deserialize_with = "opt")]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "opt")]
    pub detail: Option<String>,
    #[serde(default, deserialize_with = "opt")]
    pub request_id: Option<String>,
    #[serde(default, deserialize_with = "opt")]
    pub errors: Option<Vec<FieldError>>,
    #[serde(default, deserialize_with = "opt")]
    pub limit: Option<u64>,
    #[serde(default, deserialize_with = "opt")]
    pub retry_after_seconds: Option<u64>,
    #[serde(default, deserialize_with = "opt")]
    pub max_age_seconds: Option<u64>,
    #[serde(default, deserialize_with = "opt")]
    pub reason: Option<StorageCheckReason>,
}

/// `problem()`. `type_prefix` is `PROBLEM_TYPE_PREFIX` or a documentation base ending in `/`.
pub fn problem(code: MailErrorCode, extra: ProblemExtra, type_prefix: &str) -> Problem {
    Problem {
        type_uri: format!("{type_prefix}{}", code.as_str()),
        title: extra
            .title
            .unwrap_or_else(|| code.as_str().replace('_', " ")),
        status: code.status(),
        code,
        detail: extra.detail,
        request_id: extra.request_id,
        errors: extra.errors,
        limit: extra.limit,
        retry_after_seconds: extra.retry_after_seconds,
        max_age_seconds: extra.max_age_seconds,
        reason: extra.reason,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_catalogue_statuses_are_http_errors() {
        for code in MailErrorCode::ALL {
            assert!((400..600).contains(&code.status()), "{}", code.as_str());
        }
        assert_eq!(ERROR_STATUS.len(), MailErrorCode::ALL.len());
    }

    #[test]
    fn problem_types_are_a_stable_urn_by_default_or_a_configured_documentation_base() {
        let plain = problem(
            MailErrorCode::NotFound,
            ProblemExtra::default(),
            PROBLEM_TYPE_PREFIX,
        );
        assert_eq!(plain.type_uri, format!("{PROBLEM_TYPE_PREFIX}not_found"));
        assert!(PROBLEM_TYPE_PREFIX.starts_with("urn:"));
        let docs = problem(
            MailErrorCode::NotFound,
            ProblemExtra::default(),
            "https://docs.example.com/mail/errors/",
        );
        assert_eq!(
            docs.type_uri,
            "https://docs.example.com/mail/errors/not_found"
        );
        assert_eq!(docs.title, "not found");
        assert_eq!(docs.status, 404);
    }

    #[test]
    fn an_explicit_title_wins() {
        let extra = ProblemExtra {
            title: Some(String::new()),
            ..ProblemExtra::default()
        };
        assert_eq!(
            problem(MailErrorCode::Internal, extra, PROBLEM_TYPE_PREFIX).title,
            ""
        );
    }
}
