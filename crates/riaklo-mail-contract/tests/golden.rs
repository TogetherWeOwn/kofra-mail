//! Replays the golden files `contracts/mail-api/src/rust-fixtures.test.ts` writes from the
//! TypeScript contract. Run with `--nocapture` to see the case counts.

use std::collections::BTreeSet;

use riaklo_mail_contract::*;
use serde_json::Value;

const WIRE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../contracts/mail-api/fixtures/wire.json"
));
const VECTORS: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../contracts/mail-api/fixtures/vectors.json"
));

fn wire() -> Value {
    serde_json::from_str(WIRE).expect("wire.json is JSON")
}

fn vectors() -> Value {
    serde_json::from_str(VECTORS).expect("vectors.json is JSON")
}

macro_rules! wire_types {
    ($($name:literal => $ty:ty),* $(,)?) => {
        /// The TypeScript type name of every fixture, and the Rust type that reads it.
        const TYPE_NAMES: &[&str] = &[$($name),*];

        fn round_trip(type_name: &str, doc: &Value) -> Result<Value, String> {
            match type_name {
                $($name => {
                    let value: $ty = serde_json::from_value(doc.clone()).map_err(|e| e.to_string())?;
                    serde_json::to_value(&value).map_err(|e| e.to_string())
                })*
                other => panic!("no Rust type for the fixture type {other}"),
            }
        }
    };
}

wire_types! {
    "Address" => Address,
    "AddressInput" => AddressInput,
    "AdminMailbox" => AdminMailbox,
    "Alias" => Alias,
    "AliasInput" => AliasInput,
    "BodyUrlInput" => BodyUrlInput,
    "ContentUrl" => ContentUrl,
    "Conversation" => Conversation,
    "Domain" => Domain,
    "DomainInput" => DomainInput,
    "DomainList" => DomainList,
    "Draft" => Draft,
    "DraftAttachment" => DraftAttachment,
    "DraftAttachmentRef" => DraftAttachmentRef,
    "DraftInput" => DraftInput,
    "DriveImport" => DriveImport,
    "DriveImportInput" => DriveImportInput,
    "DriveSave" => DriveSave,
    "Features" => Features,
    "FieldError" => FieldError,
    "FileLink" => FileLink,
    "Identity" => Identity,
    "IdentityList" => IdentityList,
    "Label" => Label,
    "LabelInput" => LabelInput,
    "LabelList" => LabelList,
    "Limits" => Limits,
    "LinkCredentialsInput" => LinkCredentialsInput,
    "LinkLocation" => LinkLocation,
    "LinkLocationCredentials" => LinkLocationCredentials,
    "LinkLocationInput" => LinkLocationInput,
    "LinkLocationList" => LinkLocationList,
    "LinkUpload" => LinkUpload,
    "LinkUploadInput" => LinkUploadInput,
    "MailboxInput" => MailboxInput,
    "MailboxPage<Draft>" => MailboxPage<Draft>,
    "MailboxPage<Send>" => MailboxPage<MailSend>,
    "MailboxPage<ThreadSummary>" => MailboxPage<ThreadSummary>,
    "MailboxPatch" => MailboxPatch,
    "Member" => Member,
    "Message" => Message,
    "MessageAttachment" => MessageAttachment,
    "Page<AdminMailbox>" => Page<AdminMailbox>,
    "Page<FileLink>" => Page<FileLink>,
    "Page<Member>" => Page<Member>,
    "PageQuery" => PageQuery,
    "Problem" => Problem,
    "Send" => MailSend,
    "SendQuery" => SendQuery,
    "Session" => Session,
    "Settings" => Settings,
    "SettingsPatch" => SettingsPatch,
    "StateResponse" => StateResponse,
    "ThreadChange" => ThreadChange,
    "ThreadQuery" => ThreadQuery,
    "ThreadSummary" => ThreadSummary,
    "ThreadUpdate" => ThreadUpdate,
    "Upload" => Upload,
    "Verdict" => Verdict,
    "ViewCount" => ViewCount,
    "ViewList" => ViewList,
}

fn type_of(name: &str) -> &str {
    name.split('.').next().expect("a fixture name has a type")
}

#[test]
fn every_wire_fixture_round_trips_unchanged() {
    let wire = wire();
    let valid = wire["valid"].as_object().expect("valid is an object");
    for (name, doc) in valid {
        let back =
            round_trip(type_of(name), doc).unwrap_or_else(|e| panic!("{name} does not parse: {e}"));
        assert_eq!(&back, doc, "{name} changed in a round trip");
    }
    println!("golden: {} wire documents round-tripped", valid.len());
}

#[test]
fn the_fixtures_and_the_rust_types_name_the_same_types() {
    let wire = wire();
    let fixture_types: BTreeSet<&str> = wire["valid"]
        .as_object()
        .unwrap()
        .keys()
        .map(|k| type_of(k))
        .collect();
    let rust_types: BTreeSet<&str> = TYPE_NAMES.iter().copied().collect();
    assert_eq!(fixture_types, rust_types);
    for name in wire["rejected"].as_object().unwrap().keys() {
        assert!(
            rust_types.contains(type_of(name)),
            "{name} names an unknown type"
        );
    }
}

#[test]
fn every_rejected_document_fails_to_parse() {
    let wire = wire();
    let rejected = wire["rejected"].as_object().expect("rejected is an object");
    for (name, doc) in rejected {
        if let Ok(back) = round_trip(type_of(name), doc) {
            panic!("{name} was accepted as {back}");
        }
    }
    println!("golden: {} rejected documents refused", rejected.len());
}

/// Request types refuse an unknown field anywhere in the document; response types ignore it.
const REQUEST_TYPES: &[&str] = &[
    "AddressInput",
    "AliasInput",
    "BodyUrlInput",
    "DomainInput",
    "DraftAttachmentRef",
    "DraftInput",
    "DriveImportInput",
    "LabelInput",
    "LinkCredentialsInput",
    "LinkLocationCredentials",
    "LinkLocationInput",
    "LinkUploadInput",
    "MailboxInput",
    "MailboxPatch",
    "PageQuery",
    "SendQuery",
    "SettingsPatch",
    "ThreadChange",
    "ThreadQuery",
    "ThreadUpdate",
];

fn object_pointers(value: &Value, at: &str, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            out.push(at.to_owned());
            for (key, item) in map {
                object_pointers(
                    item,
                    &format!("{at}/{}", key.replace('~', "~0").replace('/', "~1")),
                    out,
                );
            }
        }
        Value::Array(items) => items
            .iter()
            .enumerate()
            .for_each(|(i, item)| object_pointers(item, &format!("{at}/{i}"), out)),
        _ => {}
    }
}

#[test]
fn unknown_fields_are_refused_in_requests_and_ignored_in_responses() {
    let wire = wire();
    let mut cases = 0;
    for (name, doc) in wire["valid"].as_object().unwrap() {
        let request = REQUEST_TYPES.contains(&type_of(name));
        let mut pointers = Vec::new();
        object_pointers(doc, "", &mut pointers);
        for pointer in pointers {
            let mut changed = doc.clone();
            let target = if pointer.is_empty() {
                Some(&mut changed)
            } else {
                changed.pointer_mut(&pointer)
            };
            target
                .unwrap()
                .as_object_mut()
                .unwrap()
                .insert("futureField".to_owned(), Value::from(1));
            let result = round_trip(type_of(name), &changed);
            if request {
                assert!(
                    result.is_err(),
                    "{name} at {pointer:?} accepted an unknown request field"
                );
            } else {
                assert_eq!(
                    result.as_ref(),
                    Ok(doc),
                    "{name} at {pointer:?} did not ignore an unknown response field"
                );
            }
            cases += 1;
        }
    }
    println!("golden: {cases} unknown-field cases");
}

#[test]
fn the_contract_constants_equal_the_typescript() {
    let wire = wire();
    let contract = &wire["contract"];
    assert_eq!(serde_json::to_value(limits()).unwrap(), contract["limits"]);
    let from_golden: Limits = serde_json::from_value(contract["limits"].clone()).unwrap();
    assert_eq!(from_golden, limits());

    let routes = contract["routes"].as_array().unwrap();
    assert_eq!(routes.len(), ROUTES.len());
    for (spec, golden) in ROUTES.iter().zip(routes) {
        assert_eq!(
            &serde_json::to_value(spec).unwrap(),
            golden,
            "{}",
            spec.operation
        );
    }

    let codes: Vec<&str> = contract["errorCodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c.as_str().unwrap())
        .collect();
    let ours: Vec<&str> = MailErrorCode::ALL.iter().map(|c| c.as_str()).collect();
    assert_eq!(ours, codes);
    let statuses = contract["errorStatus"].as_object().unwrap();
    assert_eq!(statuses.len(), ERROR_STATUS.len());
    for (code, status) in ERROR_STATUS {
        assert_eq!(statuses[code.as_str()], *status, "{}", code.as_str());
        assert_eq!(serde_json::to_value(code).unwrap(), code.as_str());
        assert_eq!(code.status(), *status);
    }

    let reasons: Vec<Value> = STORAGE_CHECK_REASONS
        .iter()
        .map(|r| serde_json::to_value(r).unwrap())
        .collect();
    assert_eq!(Value::Array(reasons), contract["storageCheckReasons"]);
    let views: Vec<Value> = VIEWS
        .iter()
        .map(|v| serde_json::to_value(v).unwrap())
        .collect();
    assert_eq!(Value::Array(views), contract["views"]);
    assert_eq!(contract["apiPrefix"], API_PREFIX);
    assert_eq!(contract["problemTypePrefix"], PROBLEM_TYPE_PREFIX);
    assert_eq!(contract["messageIdMax"], MESSAGE_ID_MAX);
    assert_eq!(contract["referencesRecent"], REFERENCES_RECENT);
    println!(
        "golden: {} routes, {} error codes, {} limits compared",
        ROUTES.len(),
        codes.len(),
        contract["limits"].as_object().unwrap().len()
    );
}

#[test]
fn link_expiry_reads_whole_days_or_never() {
    let read = |json: &str| serde_json::from_str::<LinkExpiry>(json);
    assert_eq!(read("7").unwrap(), LinkExpiry::Days(7));
    assert_eq!(read("7.0").unwrap(), LinkExpiry::Days(7));
    assert_eq!(read("\"never\"").unwrap(), LinkExpiry::Never);
    for bad in [
        "0",
        "-1",
        "1.5",
        "\"forever\"",
        "null",
        "true",
        "[]",
        "4294967296",
        "1e21",
    ] {
        assert!(read(bad).is_err(), "{bad}");
    }
    assert_eq!(serde_json::to_string(&LinkExpiry::Days(30)).unwrap(), "30");
    assert_eq!(
        serde_json::to_string(&LinkExpiry::Never).unwrap(),
        "\"never\""
    );
}

fn as_str(value: &Value) -> &str {
    value.as_str().expect("a string")
}

fn strings(value: &Value) -> Vec<&str> {
    value
        .as_array()
        .expect("an array")
        .iter()
        .map(as_str)
        .collect()
}

fn cases<'a>(vectors: &'a Value, name: &str) -> &'a Vec<Value> {
    vectors[name]
        .as_array()
        .unwrap_or_else(|| panic!("no vectors for {name}"))
}

#[test]
fn every_function_vector_gives_the_same_result() {
    let vectors = vectors();
    let mut total = 0;
    let mut run = |name: &str, check: &dyn Fn(&Value) -> Value| {
        let list = cases(&vectors, name);
        for case in list {
            let got = check(&case["in"]);
            assert_eq!(got, case["out"], "{name}({})", case["in"]);
        }
        println!("golden: {name}: {} vectors", list.len());
        total += list.len();
    };

    run("hasHeaderControl", &|i| {
        Value::Bool(has_header_control(as_str(i)))
    });
    run("isSafeMessageId", &|i| {
        Value::Bool(is_safe_message_id(as_str(i)))
    });
    run("indexedAttachmentName", &|i| {
        Value::String(indexed_attachment_name(as_str(i)))
    });
    run("attachmentDisposition", &|i| {
        Value::String(attachment_disposition(as_str(i)))
    });
    run("canonicalMailText", &|i| {
        Value::String(canonical_mail_text(as_str(i)))
    });
    run("mailTextHtml", &|i| {
        Value::String(mail_text_html(as_str(i)))
    });
    run("threadingHeaders", &|i| {
        let ids = strings(&i["ids"]);
        serde_json::to_value(threading_headers(
            &ids,
            i["headerValueBytes"].as_u64().unwrap(),
        ))
        .unwrap()
    });
    run("isLinkExpiry", &|i| {
        let max = i["maxDays"].as_u64().unwrap();
        // A value that is not a link expiry at all (a string, null, a fraction) is not valid either.
        Value::Bool(
            serde_json::from_value::<LinkExpiry>(i["value"].clone())
                .map(|e| is_link_expiry(&e, max))
                .unwrap_or(false),
        )
    });
    run("attachmentBudget", &|i| {
        let body = match &i["body"] {
            Value::String(text) => BodyInput::Text(text),
            number => BodyInput::Bytes(number.as_u64().expect("a byte count")),
        };
        let got = attachment_budget(
            i["outboundMessageBytes"].as_u64().unwrap(),
            body,
            i["fileLinks"].as_u64().unwrap() as u32,
        );
        Value::from(got)
    });
    run("problem", &|i| {
        let code: MailErrorCode = serde_json::from_value(i["code"].clone()).unwrap();
        let extra: ProblemExtra = serde_json::from_value(i["extra"].clone()).unwrap();
        serde_json::to_value(problem(code, extra, as_str(&i["prefix"]))).unwrap()
    });
    run("pathParams", &|i| Value::from(path_params(as_str(i))));

    println!("golden: {total} function vectors replayed");
}

fn ranges_of(test: impl Fn(char) -> bool) -> Vec<(u32, u32)> {
    let mut found: Vec<(u32, u32)> = Vec::new();
    for c in (0..=char::MAX as u32).filter_map(char::from_u32) {
        if !test(c) {
            continue;
        }
        let cp = c as u32;
        match found.last_mut() {
            Some(last) if last.1 + 1 == cp => last.1 = cp,
            _ => found.push((cp, cp)),
        }
    }
    found
}

fn golden_ranges(value: &Value) -> Vec<(u32, u32)> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|r| (r[0].as_u64().unwrap() as u32, r[1].as_u64().unwrap() as u32))
        .collect()
}

#[test]
fn the_character_sets_match_the_javascript_regexes_over_every_code_point() {
    let vectors = vectors();
    let sets = &vectors["charsets"];
    assert_eq!(
        ranges_of(is_removed_from_attachment_name),
        golden_ranges(&sets["removedFromAttachmentName"])
    );
    assert_eq!(
        ranges_of(|c| has_header_control(&c.to_string())),
        golden_ranges(&sets["headerControl"])
    );
    assert_eq!(
        ranges_of(|c| is_safe_message_id(&format!("<{c}>"))),
        golden_ranges(&sets["safeMessageIdBodyChar"])
    );
}

#[test]
fn the_trimming_is_linear_in_the_name_length() {
    // The TypeScript test builds this case with 1 << 20 characters; its input is not stored.
    let started = std::time::Instant::now();
    assert_eq!(indexed_attachment_name(&"x".repeat(1 << 20)).len(), 255);
    assert!(started.elapsed().as_millis() < 1000);
}
