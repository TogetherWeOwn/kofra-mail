use serde::Serialize;

/// All routes are under this prefix on the mail app host.
pub const API_PREFIX: &str = "/api/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Method {
    Get,
    Post,
    Put,
    Patch,
    Delete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Idempotency {
    Required,
    #[serde(rename = "none")]
    NotUsed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum IfMatch {
    Required,
    Optional,
    #[serde(rename = "none")]
    NotUsed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    Member,
    Admin,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum BodyKind {
    Json,
    Bytes,
    #[serde(rename = "none")]
    Absent,
}

/// One route. `operation` is the `MailService` method name, the key of the TypeScript `ROUTES`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteSpec {
    pub operation: &'static str,
    pub method: Method,
    /// `{name}` segments are path parameters.
    pub path: &'static str,
    pub success: u16,
    pub idempotency: Idempotency,
    pub if_match: IfMatch,
    pub access: Access,
    pub reauth: bool,
    pub body: BodyKind,
    pub query: &'static [&'static str],
    /// The response body carries the mailbox `state`.
    pub state: bool,
}

const PAGED: &[&str] = &["cursor", "limit"];
const BOUND: &[&str] = &["bound"];

const fn route(
    operation: &'static str,
    method: Method,
    path: &'static str,
    success: u16,
) -> RouteSpec {
    RouteSpec {
        operation,
        method,
        path,
        success,
        idempotency: Idempotency::NotUsed,
        if_match: IfMatch::NotUsed,
        access: Access::Member,
        reauth: false,
        body: if matches!(method, Method::Get | Method::Delete) {
            BodyKind::Absent
        } else {
            BodyKind::Json
        },
        query: &[],
        state: false,
    }
}

impl RouteSpec {
    const fn idempotent(mut self) -> Self {
        self.idempotency = Idempotency::Required;
        self
    }
    const fn if_match(mut self, value: IfMatch) -> Self {
        self.if_match = value;
        self
    }
    const fn admin(mut self) -> Self {
        self.access = Access::Admin;
        self
    }
    const fn reauth(mut self) -> Self {
        self.reauth = true;
        self
    }
    const fn body(mut self, value: BodyKind) -> Self {
        self.body = value;
        self
    }
    const fn query(mut self, value: &'static [&'static str]) -> Self {
        self.query = value;
        self
    }
    const fn state(mut self) -> Self {
        self.state = true;
        self
    }
}

use BodyKind::{Absent, Bytes};
use Method::{Delete, Get, Patch, Post, Put};

pub const ROUTES: &[RouteSpec] = &[
    route("getSession", Get, "/session", 200).state(),
    route("listViews", Get, "/views", 200).query(BOUND).state(),
    route("listThreads", Get, "/threads", 200)
        .query(&["view", "labelId", "q", "tz", "bound", "cursor", "limit"])
        .state(),
    route("getThread", Get, "/threads/{threadId}", 200)
        .query(BOUND)
        .state(),
    route("updateThreads", Post, "/threads/update", 200)
        .query(BOUND)
        .state(),
    route("getBodyUrl", Post, "/messages/{messageId}/body-url", 200).query(BOUND),
    route(
        "getAttachmentUrl",
        Post,
        "/messages/{messageId}/attachments/{part}/url",
        200,
    )
    .body(Absent)
    .query(BOUND),
    route(
        "saveAttachmentToDrive",
        Post,
        "/messages/{messageId}/attachments/{part}/save-to-drive",
        201,
    )
    .idempotent()
    .body(Absent)
    .query(BOUND),
    route("listLabels", Get, "/labels", 200)
        .query(BOUND)
        .state(),
    route("createLabel", Post, "/labels", 201).idempotent(),
    route("renameLabel", Patch, "/labels/{labelId}", 200),
    route("deleteLabel", Delete, "/labels/{labelId}", 204),
    route("listIdentities", Get, "/identities", 200),
    route("getSettings", Get, "/settings", 200),
    route("updateSettings", Patch, "/settings", 200),
    route("listDrafts", Get, "/drafts", 200)
        .query(PAGED)
        .state(),
    route("getDraft", Get, "/drafts/{draftId}", 200),
    route("createDraft", Post, "/drafts", 201).idempotent(),
    route("replaceDraft", Put, "/drafts/{draftId}", 200).if_match(IfMatch::Required),
    route("deleteDraft", Delete, "/drafts/{draftId}", 204).if_match(IfMatch::Optional),
    route("sendDraft", Post, "/drafts/{draftId}/send", 202)
        .idempotent()
        .if_match(IfMatch::Required)
        .body(Absent),
    route("listSends", Get, "/sends", 200)
        .query(&["active", "cursor", "limit"])
        .state(),
    route("getSend", Get, "/sends/{sendId}", 200),
    route("undoSend", Post, "/sends/{sendId}/undo", 200)
        .idempotent()
        .body(Absent),
    route("createUpload", Post, "/uploads", 201)
        .idempotent()
        .body(Bytes)
        .query(&["name"]),
    route("deleteUpload", Delete, "/uploads/{uploadId}", 204),
    route("importFromDrive", Post, "/drive/imports", 201).idempotent(),
    route("createLinkUpload", Post, "/link-uploads", 201).idempotent(),
    route("getLinkUpload", Get, "/link-uploads/{uploadId}", 200),
    route(
        "putLinkPart",
        Put,
        "/link-uploads/{uploadId}/parts/{partNumber}",
        204,
    )
    .body(Bytes),
    route(
        "completeLinkUpload",
        Post,
        "/link-uploads/{uploadId}/complete",
        200,
    )
    .body(Absent),
    route("deleteLinkUpload", Delete, "/link-uploads/{uploadId}", 204),
    route("listLinks", Get, "/links", 200).query(PAGED),
    route("revokeLink", Post, "/links/{linkId}/revoke", 200).body(Absent),
    route("deleteLink", Delete, "/links/{linkId}", 204),
    route("listDomains", Get, "/admin/domains", 200).admin(),
    route("addDomain", Post, "/admin/domains", 201)
        .idempotent()
        .admin()
        .reauth(),
    route("listMailboxes", Get, "/admin/mailboxes", 200)
        .admin()
        .query(PAGED),
    route("createMailbox", Post, "/admin/mailboxes", 201)
        .idempotent()
        .admin()
        .reauth(),
    route("updateMailbox", Patch, "/admin/mailboxes/{mailboxId}", 200)
        .admin()
        .reauth(),
    route("createAlias", Post, "/admin/aliases", 201)
        .idempotent()
        .admin()
        .reauth(),
    route("deleteAlias", Delete, "/admin/aliases/{address}", 204)
        .admin()
        .reauth(),
    route("listMembers", Get, "/admin/members", 200)
        .admin()
        .query(PAGED),
    route("listLinkLocations", Get, "/admin/link-locations", 200).admin(),
    route("createLinkLocation", Post, "/admin/link-locations", 201)
        .idempotent()
        .admin()
        .reauth(),
    route(
        "rotateLinkLocationCredentials",
        Put,
        "/admin/link-locations/{locationId}/credentials",
        200,
    )
    .admin()
    .reauth(),
    route(
        "deleteLinkLocation",
        Delete,
        "/admin/link-locations/{locationId}",
        204,
    )
    .admin()
    .reauth(),
];

pub fn route_of(operation: &str) -> Option<&'static RouteSpec> {
    ROUTES.iter().find(|spec| spec.operation == operation)
}

/// Path parameters of a route path, in order: each `{name}` with a name of one or more ASCII
/// letters, found anywhere in the string like the TypeScript `/\{([A-Za-z]+)\}/g`.
pub fn path_params(path: &str) -> Vec<&str> {
    let bytes = path.as_bytes();
    let mut found = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            let start = i + 1;
            let mut end = start;
            while end < bytes.len() && bytes[end].is_ascii_alphabetic() {
                end += 1;
            }
            if end > start && bytes.get(end) == Some(&b'}') {
                found.push(&path[start..end]);
                i = end + 1;
                continue;
            }
        }
        i += 1;
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn shape(path: &str) -> String {
        let mut out = String::new();
        let mut depth = false;
        for c in path.chars() {
            match c {
                '{' => {
                    depth = true;
                    out.push_str("{}");
                }
                '}' => depth = false,
                _ if depth => {}
                _ => out.push(c),
            }
        }
        out
    }

    #[test]
    fn the_method_and_path_shape_uniquely_identify_a_route() {
        let keys: Vec<String> = ROUTES
            .iter()
            .map(|r| format!("{:?} {}", r.method, shape(r.path)))
            .collect();
        assert_eq!(keys.iter().collect::<HashSet<_>>().len(), keys.len());
        let names: HashSet<_> = ROUTES.iter().map(|r| r.operation).collect();
        assert_eq!(names.len(), ROUTES.len());
    }

    #[test]
    fn get_and_delete_routes_have_no_request_body() {
        for r in ROUTES
            .iter()
            .filter(|r| matches!(r.method, Method::Get | Method::Delete))
        {
            assert_eq!(r.body, BodyKind::Absent, "{}", r.operation);
        }
    }

    #[test]
    fn only_post_routes_require_an_idempotency_key() {
        for r in ROUTES
            .iter()
            .filter(|r| r.idempotency == Idempotency::Required)
        {
            assert_eq!(r.method, Method::Post, "{}", r.operation);
        }
    }

    #[test]
    fn admin_writes_require_re_authentication() {
        for r in ROUTES
            .iter()
            .filter(|r| r.access == Access::Admin && r.method != Method::Get)
        {
            assert!(r.reauth, "{}", r.operation);
        }
    }

    #[test]
    fn only_put_and_post_routes_can_require_if_match() {
        for r in ROUTES.iter().filter(|r| r.if_match == IfMatch::Required) {
            assert!(
                matches!(r.method, Method::Put | Method::Post),
                "{}",
                r.operation
            );
        }
    }

    #[test]
    fn route_parameter_names_start_with_a_lowercase_letter_and_contain_only_letters() {
        for r in ROUTES {
            for segment in r.path.split('/').filter(|s| s.contains(['{', '}'])) {
                let inner = segment
                    .strip_prefix('{')
                    .and_then(|s| s.strip_suffix('}'))
                    .unwrap_or("");
                assert!(
                    inner.starts_with(|c: char| c.is_ascii_lowercase())
                        && inner.chars().all(|c| c.is_ascii_alphabetic()),
                    "{}",
                    r.operation
                );
            }
        }
    }

    #[test]
    fn only_mailbox_reads_and_the_thread_update_carry_the_mailbox_state() {
        let mut stateful: Vec<_> = ROUTES
            .iter()
            .filter(|r| r.state)
            .map(|r| r.operation)
            .collect();
        stateful.sort_unstable();
        assert_eq!(
            stateful,
            [
                "getSession",
                "getThread",
                "listDrafts",
                "listLabels",
                "listSends",
                "listThreads",
                "listViews",
                "updateThreads"
            ]
        );
    }

    #[test]
    fn path_params_come_in_order() {
        assert_eq!(
            path_params("/messages/{messageId}/attachments/{part}/url"),
            ["messageId", "part"]
        );
        assert_eq!(path_params("/session"), Vec::<&str>::new());
        assert_eq!(path_params("{a}{b}{}{1}{c"), ["a", "b"]);
        assert_eq!(path_params("{{a}"), ["a"]);
    }
}
