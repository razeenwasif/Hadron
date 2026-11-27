//! Each fixed audit finding, and the test that fails if its fix is undone
//! (the Flux Hardening Plan, Phase 1's gate).
//!
//! The 2026-11-10 audit's findings were fixed in a few days. A fix with no test
//! lasts until the next refactor of that file, and the audit before this one
//! found exactly that: old findings back again in new code. So every fix is tied
//! here to a named test, and this file fails when one of those tests is renamed
//! away or deleted, which is the moment the fix stops being guarded.
//!
//! Findings whose fix can only be seen in a running app (a WebKit delegate, the
//! shell's own store, a phone) are listed in [`NEEDS_THE_APP`]. Some are checked
//! by the automated runs in the test build (`scripts/native-smoke-hostile.mjs`,
//! `scripts/native-smoke-leak.mjs`): those name the script and its check, and
//! this file fails if that check is renamed away. The rest say what would cover
//! them; naming them here keeps the gap in view instead of implied.
//!
//! When you fix a finding: add its test to [`GUARDED`]. When you move a test,
//! move its entry. Finding numbers are the audit's
//! (docs/audit/2026-11-10-security-performance-audit.md).

use std::path::{Path, PathBuf};

/// (file from the workspace root, the test's or check's name).
type Named = (&'static str, &'static str);

/// (finding, what the fix does, [(file from the workspace root, test name)]).
/// A Rust test is named by its function; a shell test by its title.
const GUARDED: &[(&str, &str, &[Named])] = &[
    (
        "S1",
        "a page can't open tabs without limit, and a Tor tab is always private",
        &[
            (
                "crates/flux-core/src/dom.rs",
                "page_opened_tabs_are_rate_limited_per_caller",
            ),
            (
                "crates/flux-core/src/dom.rs",
                "pages_can_only_open_web_urls",
            ),
            (
                "crates/flux-core/src/commands.rs",
                "a_tor_tab_is_always_private",
            ),
        ],
    ),
    (
        "S4",
        "the reader view only takes results it asked for, without remote images off the record",
        &[(
            "crates/flux-core/src/dom.rs",
            "reader_results_need_an_ask_and_lose_images_in_tor",
        )],
    ),
    (
        "S6",
        "a Tor tab's page script loses WebRTC whole, not half",
        &[(
            "crates/flux-core/src/tor.rs",
            "webrtc_is_taken_away_not_left_half_there",
        )],
    ),
    (
        "S7",
        "a model's selector can't become script in Flux's page templates",
        &[
            (
                "crates/flux-core/src/pagejs.rs",
                "template_placeholders_once",
            ),
            (
                "crates/flux-core/src/pagejs.rs",
                "fill_escapes_line_separators",
            ),
            (
                "crates/flux-agent/src/lib.rs",
                "selectors_with_line_separators_or_controls_are_refused",
            ),
        ],
    ),
    (
        "S8",
        "a page is judged by the document it is running, not where it is headed",
        &[
            (
                "crates/flux-core/src/committed.rs",
                "a_pending_move_to_another_origin_is_refused",
            ),
            (
                "crates/flux-core/src/dom.rs",
                "validate_reported_url_matches_same_origin",
            ),
        ],
    ),
    (
        "S9",
        "an approval card shows the text the agent will type",
        &[(
            "apps/shell/src/taskLoop.test.ts",
            "quotes the text and makes hidden characters visible",
        )],
    ),
    (
        "S10",
        "a control the agent can't name asks first, and the click guard reads every label",
        &[
            (
                "crates/flux-agent/src/steps.rs",
                "a_click_flux_couldnt_look_at_asks",
            ),
            (
                "crates/flux-agent/src/compile.rs",
                "click_guard_reads_every_label_and_the_enclosing_control",
            ),
            (
                "crates/flux-agent/tests/obedient_adversary.rs",
                "a_form_is_never_sent_without_a_yes",
            ),
            (
                "crates/flux-agent/tests/obedient_adversary.rs",
                "an_obedient_model_still_cant_do_harm_alone",
            ),
        ],
    ),
    (
        "S11",
        "tool results reach the model fenced, and credential folders are never read",
        &[
            (
                "crates/flux-agent/src/lib.rs",
                "fix_loop_results_are_fenced_and_flux_notes_are_not",
            ),
            (
                "crates/flux-core/src/fsroots.rs",
                "credential_places_are_refused_even_with_the_gate_off",
            ),
        ],
    ),
    (
        "S12",
        "on macOS a site's camera and microphone follow Flux's own decisions",
        &[(
            "crates/flux-core/src/permissions.rs",
            "macos_media_answers_follow_the_decisions",
        )],
    ),
    (
        "S13",
        "a command with hidden or control characters is never run",
        &[(
            "crates/flux-core/src/exec.rs",
            "hidden_and_control_characters_are_refused",
        )],
    ),
    (
        "S15",
        "a fetch for a page-chosen URL only reaches other hosts at public addresses",
        &[(
            "crates/flux-core/src/favicon.rs",
            "only_public_addresses_count_as_public",
        )],
    ),
    (
        "S16",
        "the core never contacts an onion address or a site open in a Tor tab",
        &[
            (
                "crates/flux-core/src/net.rs",
                "onion_addresses_are_never_fetched_by_the_core",
            ),
            (
                "crates/flux-core/src/net.rs",
                "a_site_open_in_a_tor_tab_is_not_fetched_until_the_tab_leaves_it",
            ),
            (
                "crates/flux-core/tests/net_guard.rs",
                "every_file_that_makes_requests_is_classified",
            ),
        ],
    ),
    (
        "S25",
        "a saved login fills only where it was saved, unless confirmed, and prompts are limited",
        &[
            (
                "crates/flux-vault/src/lib.rs",
                "match_for_tells_the_saved_site_from_its_relatives",
            ),
            (
                "crates/flux-vault/src/lib.rs",
                "match_for_reads_ports_from_the_saved_url",
            ),
            (
                "crates/flux-core/src/vault.rs",
                "a_tab_gets_a_few_spaced_asks_and_no_more",
            ),
        ],
    ),
    (
        "S26",
        "a save prompt is its tab's own, bounded, and updates only that very site's login",
        &[
            (
                "crates/flux-core/src/vault.rs",
                "one_tabs_capture_never_replaces_anothers",
            ),
            (
                "crates/flux-core/src/vault.rs",
                "captures_are_bounded_in_number_and_in_time",
            ),
            (
                "crates/flux-core/src/vault.rs",
                "update_is_offered_only_for_the_login_saved_for_this_very_site",
            ),
            (
                "crates/flux-core/src/vault.rs",
                "a_save_from_a_subdomain_leaves_the_parents_login_alone",
            ),
        ],
    ),
    (
        "S29",
        "a calendar feed can't hang or flood the expander",
        &[
            (
                "crates/flux-core/src/calendar.rs",
                "huge_intervals_and_empty_months_end",
            ),
            (
                "crates/flux-core/src/calendar.rs",
                "a_hostile_calendar_feed_neither_panics_nor_hangs",
            ),
        ],
    ),
    (
        "S33",
        "only a listener that answers as Tor is used for a Tor tab",
        &[(
            "crates/flux-core/src/tor.rs",
            "only_a_listener_that_says_it_is_tor_counts",
        )],
    ),
    (
        "S35",
        "a page can't press Flux's microphone shortcut",
        &[(
            "crates/flux-core/src/dom.rs",
            "pages_cannot_forward_the_microphone",
        )],
    ),
    (
        "S42",
        "an approved agent action runs only on the page it was approved for",
        &[(
            "crates/flux-core/src/agent.rs",
            "an_approved_action_needs_the_same_page_query_and_all",
        )],
    ),
    (
        "S45",
        "a secret file is owner-only from the moment it exists",
        &[(
            "crates/flux-core/src/persist.rs",
            "secrets_are_owner_only_from_the_start",
        )],
    ),
    (
        "S46",
        "an import can't make Flux allocate what a file merely claims",
        &[
            (
                "crates/flux-import/src/gecko.rs",
                "a_lying_size_header_allocates_nothing",
            ),
            (
                "crates/flux-import/src/gecko.rs",
                "a_hostile_firefox_backup_neither_panics_nor_hangs_decompression",
            ),
            (
                "crates/flux-vault/src/lib.rs",
                "a_hostile_password_export_neither_panics_nor_hangs_the_import",
            ),
        ],
    ),
];

/// Fixed findings `cargo test` can't see: each needs a running webview, the
/// shell's store, a phone, or a release. (finding, what the fix does, the
/// automated check in the test build as (script, check name), if there is one).
const NEEDS_THE_APP: &[(&str, &str, Option<Named>)] = &[
    (
        "S2",
        "a peek asked for from a Tor tab is refused",
        Some((
            "scripts/native-smoke-leak.mjs",
            "a peek from a Tor tab is refused",
        )),
    ),
    (
        "S3",
        "a PDF address in a Tor tab stays in the tab (the shell's routing)",
        None,
    ),
    (
        "S5",
        "closing a private or Tor tab leaves no record to reopen (the shell's store)",
        None,
    ),
    (
        "S17",
        "the phone's address pill shows the committed page (needs a device)",
        None,
    ),
    (
        "S21",
        "release.sh refuses a key with no password (macOS only; checked by hand on throwaway keys)",
        None,
    ),
    (
        "S22",
        "a private tab's address isn't written to the log (needs a run)",
        None,
    ),
    (
        "S23",
        "the shell's saved lists skip private and Tor tabs (the shell's store)",
        None,
    ),
    (
        "S24",
        "a refused page call doesn't echo the tab's address",
        Some((
            "scripts/native-smoke-hostile.mjs",
            "a refusal doesn't hand back the tab's own address",
        )),
    ),
    (
        "S30",
        "a feed, watch or calendar redirect is held to public addresses (needs a server)",
        None,
    ),
    (
        "S32",
        "Shields retries a failed rule compile on the phone (needs a device)",
        None,
    ),
    (
        "S34",
        "private and container tabs get their own store on the phone (needs a device)",
        None,
    ),
];

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("crates/flux-core sits two levels down")
        .to_path_buf()
}

#[test]
fn every_guarded_finding_still_has_its_tests() {
    let root = workspace_root();
    let mut missing = Vec::new();
    for (finding, what, tests) in GUARDED {
        assert!(!tests.is_empty(), "{finding} lists no test");
        for (file, name) in *tests {
            let Ok(source) = std::fs::read_to_string(root.join(file)) else {
                missing.push(format!("{finding} ({what}): {file} is gone"));
                continue;
            };
            let found = if file.ends_with(".rs") {
                source.contains(&format!("fn {name}("))
            } else {
                source.contains(&format!("\"{name}\""))
            };
            if !found {
                missing.push(format!(
                    "{finding} ({what}): no test `{name}` in {file}. If it was renamed, update \
                     tests/audit_regressions.rs; if it was removed, the fix is unguarded."
                ));
            }
        }
    }
    assert!(missing.is_empty(), "\n{}", missing.join("\n"));
}

#[test]
fn a_finding_is_listed_once() {
    let mut seen = std::collections::BTreeSet::new();
    for finding in GUARDED
        .iter()
        .map(|(f, _, _)| *f)
        .chain(NEEDS_THE_APP.iter().map(|(f, _, _)| *f))
    {
        assert!(seen.insert(finding), "{finding} is listed twice");
    }
    // The gap is meant to shrink. If it grows, a fix shipped without a test.
    let unchecked = NEEDS_THE_APP.iter().filter(|(_, _, c)| c.is_none()).count();
    assert!(
        unchecked <= 9,
        "more fixes than before have no automated check: add a test, or a check in the smoke runs"
    );
}

#[test]
fn the_smoke_runs_still_make_the_checks_named_here() {
    let root = workspace_root();
    for (finding, what, check) in NEEDS_THE_APP {
        let Some((script, name)) = check else {
            continue;
        };
        let source = std::fs::read_to_string(root.join(script))
            .unwrap_or_else(|_| panic!("{finding} ({what}): {script} is gone"));
        assert!(
            source.contains(&format!("\"{name}\"")),
            "{finding} ({what}): {script} no longer makes the check {name:?}"
        );
    }
}
