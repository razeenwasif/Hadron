//! Silent Neutrino (`ntr`) & Git bridge for Tachyon's Neutrino corner card.
//!
//! Runs `git` and `ntr` silently in background threads with bounded timeouts so
//! the embedded panel updates live without echoing commands into the terminal.

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;

const RUN_STATES: &[&str] = &[
    "queued",
    "running",
    "waiting",
    "success",
    "failure",
    "cancelled",
    "skipped",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NeutrinoChangedFile {
    pub xy: String,
    pub path: String,
    pub staged: bool,
    pub unstaged: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NeutrinoRepoState {
    pub name: Option<String>,
    pub branch: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub changed: Vec<NeutrinoChangedFile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NeutrinoRun {
    pub repo: Option<String>,
    pub number: u32,
    pub name: String,
    pub state: String,
    pub event: Option<String>,
    pub branch: Option<String>,
    pub sha: Option<String>,
    pub ago: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NeutrinoApproval {
    pub repo: String,
    pub number: u32,
    pub what: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NeutrinoPull {
    pub repo: String,
    pub number: u32,
    pub title: String,
    pub ready: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct NeutrinoInbox {
    pub approvals: Vec<NeutrinoApproval>,
    pub pulls: Vec<NeutrinoPull>,
    pub running: Vec<NeutrinoRun>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NeutrinoMirror {
    pub repo: String,
    pub status: String,
    pub remote_url: String,
    pub web_url: Option<String>,
    pub synced_ago: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NeutrinoCiStatus {
    pub graviton: String,
    pub budget: Option<String>,
    pub in_use: Option<String>,
    pub queued: u32,
    pub nexus_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NeutrinoWorkflow {
    pub file: String,
    pub name: String,
    pub dispatchable: bool,
    pub jobs: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NeutrinoCommit {
    pub sha: String,
    pub subject: String,
    pub ago: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NeutrinoRegisteredRepo {
    pub name: String,
    pub branch: String,
    pub path: String,
    pub exists: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NeutrinoRepoPr {
    pub number: u32,
    pub state: String,
    pub title: String,
    pub source: String,
    pub target: String,
    pub ago: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct NeutrinoSnapshot {
    pub installed: bool,
    pub place: Option<String>,
    pub repo: Option<NeutrinoRepoState>,
    pub recent_runs: Vec<NeutrinoRun>,
    pub inbox: Option<NeutrinoInbox>,
    pub mirror: Option<NeutrinoMirror>,
    pub mirrors: Vec<NeutrinoMirror>,
    pub ci: Option<NeutrinoCiStatus>,
    pub workflows: Vec<NeutrinoWorkflow>,
    pub commits: Vec<NeutrinoCommit>,
    pub branches: Vec<String>,
    pub repos: Vec<NeutrinoRegisteredRepo>,
    pub prs: Vec<NeutrinoRepoPr>,
    pub stash_count: u32,
    pub error: Option<String>,
}

fn enriched_path() -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let cur = std::env::var("PATH").unwrap_or_default();
    format!("{home}/.local/bin:{home}/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:{cur}")
}

pub fn ntr_installed() -> bool {
    let path = enriched_path();
    path.split(':')
        .any(|d| !d.is_empty() && Path::new(d).join("ntr").is_file())
}

pub fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for ch in chars.by_ref() {
                        if ch.is_ascii_alphabetic() {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(ch) = chars.next() {
                        if ch == '\x07' {
                            break;
                        }
                        if ch == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        if c != '\r' {
            out.push(c);
        }
    }
    out
}

fn expand_tilde(raw: &str) -> String {
    if raw == "~" {
        return std::env::var("HOME").unwrap_or_else(|_| "~".to_string());
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Ok(home) = std::env::var("HOME") {
            return format!("{home}/{rest}");
        }
    }
    raw.to_string()
}

fn shorten_home(raw: &str) -> String {
    if let Ok(home) = std::env::var("HOME") {
        if !home.is_empty() {
            if raw == home {
                return "~".to_string();
            }
            if let Some(rest) = raw.strip_prefix(&format!("{home}/")) {
                return format!("~/{rest}");
            }
        }
    }
    raw.to_string()
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

fn valid_ssh_host(host: &str) -> bool {
    !host.is_empty()
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ".-_@:".contains(c))
}

struct CmdOutput {
    ok: bool,
    stdout: String,
    stderr: String,
}

fn run_cmd(
    program: &str,
    args: &[&str],
    cwd: Option<&str>,
    timeout: Duration,
) -> Result<CmdOutput, String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .env("PATH", enriched_path())
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Some(dir) = cwd {
        let expanded = expand_tilde(dir);
        if Path::new(&expanded).is_dir() {
            cmd.current_dir(&expanded);
        }
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to run {program}: {e}"))?;

    let mut out_pipe = child.stdout.take();
    let mut err_pipe = child.stderr.take();
    let deadline = Instant::now() + timeout;

    let (ok, timed_out) = std::thread::scope(|s| {
        let h_out = s.spawn(move || {
            let mut buf = Vec::new();
            if let Some(ref mut p) = out_pipe {
                let _ = p.read_to_end(&mut buf);
            }
            String::from_utf8_lossy(&buf).into_owned()
        });
        let h_err = s.spawn(move || {
            let mut buf = Vec::new();
            if let Some(ref mut p) = err_pipe {
                let _ = p.read_to_end(&mut buf);
            }
            String::from_utf8_lossy(&buf).into_owned()
        });

        let mut exit_ok = false;
        let mut timed_out = false;
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    exit_ok = status.success();
                    break;
                }
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        timed_out = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => break,
            }
        }

        let stdout = h_out.join().unwrap_or_default();
        let stderr = h_err.join().unwrap_or_default();
        ((exit_ok, stdout, stderr), timed_out)
    });

    if timed_out {
        return Err(format!("{program} timed out after {}s", timeout.as_secs()));
    }
    Ok(CmdOutput {
        ok: ok.0,
        stdout: strip_ansi(&ok.1),
        stderr: strip_ansi(&ok.2),
    })
}

pub fn git_ssh_to_https(url: &str) -> Option<String> {
    let trimmed = url.trim().trim_end_matches('/');
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        return Some(trimmed.trim_end_matches(".git").to_string());
    }
    if let Some(rest) = trimmed.strip_prefix("git@") {
        if let Some((host, path)) = rest.split_once(':') {
            let clean = path.trim_start_matches('/').trim_end_matches(".git");
            if !host.is_empty() && !clean.is_empty() {
                return Some(format!("https://{host}/{clean}"));
            }
        }
    }
    if let Some(rest) = trimmed.strip_prefix("ssh://git@") {
        if let Some((host, path)) = rest.split_once('/') {
            let clean = path.trim_end_matches(".git");
            if !host.is_empty() && !clean.is_empty() {
                return Some(format!("https://{host}/{clean}"));
            }
        }
    }
    None
}

pub fn parse_git_status(text: &str, name: Option<String>) -> Option<NeutrinoRepoState> {
    let mut branch = String::new();
    let mut upstream = None;
    let mut ahead = 0u32;
    let mut behind = 0u32;
    let mut changed = Vec::new();
    let mut any = false;

    for line in strip_ansi(text).lines() {
        if let Some(h) = line.strip_prefix("# branch.head ") {
            branch = if h == "(detached)" {
                "detached".to_string()
            } else {
                h.trim().to_string()
            };
            any = true;
        } else if let Some(u) = line.strip_prefix("# branch.upstream ") {
            let u = u.trim();
            if !u.is_empty() {
                upstream = Some(u.to_string());
            }
        } else if let Some(ab) = line.strip_prefix("# branch.ab ") {
            for w in ab.split_whitespace() {
                if let Some(n) = w.strip_prefix('+') {
                    ahead = n.parse().unwrap_or(0);
                } else if let Some(n) = w.strip_prefix('-') {
                    behind = n.parse().unwrap_or(0);
                }
            }
        } else if let Some(p) = line.strip_prefix("? ") {
            changed.push(NeutrinoChangedFile {
                xy: "??".to_string(),
                path: p.to_string(),
                staged: false,
                unstaged: true,
            });
        } else {
            let fields = match line.chars().next() {
                Some('1') => 8,
                Some('2') => 9,
                Some('u') => 10,
                _ => continue,
            };
            let mut parts = line.splitn(fields + 1, ' ');
            let _kind = parts.next();
            let xy = parts.next().unwrap_or("").to_string();
            let Some(path) = parts.nth(fields - 2) else {
                continue;
            };
            let path = path.split('\t').next().unwrap_or(path).to_string();
            let x = xy.chars().next().unwrap_or('.');
            let y = xy.chars().nth(1).unwrap_or('.');
            changed.push(NeutrinoChangedFile {
                xy,
                path,
                staged: x != '.' && x != ' ',
                unstaged: y != '.' && y != ' ',
            });
        }
    }

    if !any {
        return None;
    }

    Some(NeutrinoRepoState {
        name,
        branch,
        upstream,
        ahead,
        behind,
        changed,
    })
}

pub fn parse_runs(text: &str, repo: Option<&str>) -> Vec<NeutrinoRun> {
    strip_ansi(text)
        .lines()
        .filter_map(|raw| {
            let line = raw.trim();
            let (num_s, rest) = line.split_once(char::is_whitespace)?;
            let number: u32 = num_s.parse().ok()?;
            let rest = rest.trim_start();
            let (state, rest) = rest.split_once(char::is_whitespace)?;
            if !RUN_STATES.contains(&state) {
                return None;
            }
            let rest = rest.trim_start();
            // Split remaining tab/multi-space aligned columns (`name   event   branch   sha   ago`).
            let cols: Vec<&str> = rest
                .split("  ")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            let name = cols
                .first()
                .map(|s| (*s).to_string())
                .unwrap_or_else(|| rest.to_string());
            let event = cols.get(1).map(|s| (*s).to_string());
            let branch = cols.get(2).map(|s| (*s).to_string());
            let sha = cols.get(3).map(|s| (*s).to_string());
            let ago = if cols.len() > 4 {
                Some(cols[4..].join(" "))
            } else {
                None
            };
            Some(NeutrinoRun {
                repo: repo.map(str::to_string),
                number,
                name,
                state: state.to_string(),
                event,
                branch,
                sha,
                ago,
            })
        })
        .collect()
}

pub fn parse_inbox(text: &str) -> NeutrinoInbox {
    let mut inbox = NeutrinoInbox::default();
    for raw in strip_ansi(text).lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let mut w = line.split_whitespace();
        let Some(first) = w.next() else {
            continue;
        };
        match first {
            "approve" => {
                let (Some(repo), Some("run"), Some(n)) = (w.next(), w.next(), w.next()) else {
                    continue;
                };
                let Ok(number) = n.trim_end_matches(':').parse::<u32>() else {
                    continue;
                };
                inbox.approvals.push(NeutrinoApproval {
                    repo: repo.to_string(),
                    number,
                    what: w.collect::<Vec<_>>().join(" "),
                });
            }
            "ready" | "open" => {
                let (Some(repo), Some(n)) = (w.next(), w.next()) else {
                    continue;
                };
                let Some(Ok(number)) = n.strip_prefix('#').map(str::parse::<u32>) else {
                    continue;
                };
                inbox.pulls.push(NeutrinoPull {
                    repo: repo.to_string(),
                    number,
                    title: w.collect::<Vec<_>>().join(" "),
                    ready: first == "ready",
                });
            }
            s if RUN_STATES.contains(&s) => {
                let rest: Vec<&str> = w.collect();
                if rest.len() < 2 {
                    continue;
                }
                let Some((num_tok, middle)) = rest.split_last() else {
                    continue;
                };
                let Ok(number) = num_tok.trim_start_matches('#').parse::<u32>() else {
                    continue;
                };
                inbox.running.push(NeutrinoRun {
                    repo: Some(middle[0].to_string()),
                    number,
                    name: middle[1..].join(" "),
                    state: s.to_string(),
                    event: None,
                    branch: None,
                    sha: None,
                    ago: None,
                });
            }
            _ => {}
        }
    }
    inbox
}

pub fn parse_mirror(text: &str) -> Vec<NeutrinoMirror> {
    let mut mirrors: Vec<NeutrinoMirror> = Vec::new();
    for raw in strip_ansi(text).lines() {
        if raw.trim().is_empty() {
            continue;
        }
        if !raw.starts_with(' ') && !raw.starts_with('\t') {
            let tokens: Vec<&str> = raw.split_whitespace().collect();
            if tokens.len() >= 3 && (tokens[0] == "ok" || tokens[0] == "failing") {
                let status = tokens[0].to_string();
                let repo = tokens[1].to_string();
                let remote_url = tokens[2].to_string();
                let web_url = git_ssh_to_https(&remote_url);
                let synced_ago = if tokens.len() > 4 && tokens[3] == "copied" {
                    Some(tokens[4..].join(" "))
                } else {
                    None
                };
                mirrors.push(NeutrinoMirror {
                    repo,
                    status,
                    remote_url,
                    web_url,
                    synced_ago,
                    detail: None,
                });
            }
            continue;
        }
        let detail_line = raw.trim();
        if detail_line == "Done" {
            continue;
        }
        if let Some(last) = mirrors.last_mut() {
            match &mut last.detail {
                Some(d) => {
                    d.push('\n');
                    d.push_str(detail_line);
                }
                None => last.detail = Some(detail_line.to_string()),
            }
        }
    }
    mirrors
}

pub fn parse_ci(text: &str) -> Option<NeutrinoCiStatus> {
    let mut graviton = None;
    let mut budget = None;
    let mut in_use = None;
    let mut queued = 0u32;
    let mut nexus_url = None;

    for raw in strip_ansi(text).lines() {
        let line = raw.trim();
        if let Some(v) = line.strip_prefix("Graviton") {
            graviton = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("Budget") {
            budget = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("In use") {
            in_use = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("Queued") {
            queued = v.trim().parse().unwrap_or(0);
        } else if let Some(v) = line.strip_prefix("Nexus") {
            let url = v.trim();
            if !url.is_empty() {
                nexus_url = Some(url.to_string());
            }
        }
    }

    graviton.map(|g| NeutrinoCiStatus {
        graviton: g,
        budget,
        in_use,
        queued,
        nexus_url,
    })
}

pub fn parse_workflows(text: &str) -> Vec<NeutrinoWorkflow> {
    strip_ansi(text)
        .lines()
        .filter_map(|raw| {
            let line = raw.trim();
            if line.is_empty() {
                return None;
            }
            let cols: Vec<&str> = line
                .split("  ")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            if cols.len() < 2 {
                return None;
            }
            let file = cols[0].to_string();
            let name = cols[1].to_string();
            let dispatchable = line.contains("workflow_dispatch");
            let jobs = line
                .split_once("jobs ")
                .map(|(_, rhs)| rhs.trim().to_string())
                .filter(|s| !s.is_empty());
            Some(NeutrinoWorkflow {
                file,
                name,
                dispatchable,
                jobs,
            })
        })
        .collect()
}

fn parse_commits(raw: &str) -> Vec<NeutrinoCommit> {
    raw.lines()
        .filter_map(|line| {
            let mut parts = line.splitn(3, '\x1f');
            let sha = parts.next()?.trim();
            let subject = parts.next()?.trim();
            let ago = parts.next().unwrap_or("").trim();
            if sha.is_empty() || subject.is_empty() {
                return None;
            }
            Some(NeutrinoCommit {
                sha: sha.to_string(),
                subject: subject.to_string(),
                ago: ago.to_string(),
            })
        })
        .collect()
}

fn parse_branches(raw: &str) -> Vec<String> {
    raw.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .collect()
}

fn parse_registered_repos(raw: &str) -> Vec<NeutrinoRegisteredRepo> {
    raw.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            let (name, rest) = trimmed.split_once(char::is_whitespace)?;
            let name = name.trim();
            let rest = rest.trim_start();
            if name.is_empty() || rest.is_empty() {
                return None;
            }
            if let Some((before, after)) = rest.split_once("no longer exists") {
                let path = after.trim();
                let fallback = before.trim();
                let resolved = if !path.is_empty() { path } else { fallback };
                if resolved.is_empty() {
                    return None;
                }
                return Some(NeutrinoRegisteredRepo {
                    name: name.to_string(),
                    branch: String::new(),
                    path: resolved.to_string(),
                    exists: false,
                });
            }
            let (branch, path) = rest.split_once(char::is_whitespace)?;
            let branch = branch.trim();
            let path = path.trim();
            if branch.is_empty() || path.is_empty() {
                return None;
            }
            Some(NeutrinoRegisteredRepo {
                name: name.to_string(),
                branch: branch.to_string(),
                path: path.to_string(),
                exists: true,
            })
        })
        .collect()
}

fn parse_repo_prs(raw: &str) -> Vec<NeutrinoRepoPr> {
    raw.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            let rest = trimmed.strip_prefix('#')?;
            let (num_s, after_num) = rest.split_once(char::is_whitespace)?;
            let number: u32 = num_s.trim().parse().ok()?;
            let after_num = after_num.trim_start();
            let (state, after_state) = after_num.split_once(char::is_whitespace)?;
            let body = after_state.trim_start();

            let (left, right) = body
                .rfind(" → ")
                .map(|i| (&body[..i], &body[i + " → ".len()..]))
                .or_else(|| {
                    body.rfind(" -> ")
                        .map(|i| (&body[..i], &body[i + " -> ".len()..]))
                })?;
            let left = left.trim_end();
            let (title_part, source) = left.rsplit_once(char::is_whitespace)?;
            let title = title_part.trim();
            let source = source.trim();
            if title.is_empty() || source.is_empty() {
                return None;
            }

            let right = right.trim_start();
            let (target, tail) = match right.split_once(char::is_whitespace) {
                Some((t, rest)) => (t.trim(), rest.trim()),
                None => (right.trim(), ""),
            };
            if target.is_empty() {
                return None;
            }
            let ago_str = tail
                .split("  ")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" · ");
            let ago = if ago_str.is_empty() { None } else { Some(ago_str) };

            Some(NeutrinoRepoPr {
                number,
                state: state.to_string(),
                title: title.to_string(),
                source: source.to_string(),
                target: target.to_string(),
                ago,
            })
        })
        .collect()
}

fn parse_stash_count(raw: &str) -> u32 {
    raw.lines().filter(|l| !l.trim().is_empty()).count() as u32
}

fn match_mirror(
    mirrors: &[NeutrinoMirror],
    remote_urls: &[String],
    folder_name: Option<&str>,
) -> Option<NeutrinoMirror> {
    for url in remote_urls {
        let norm_u = url.trim().trim_end_matches(".git");
        if let Some(m) = mirrors
            .iter()
            .find(|m| m.remote_url.trim().trim_end_matches(".git").eq_ignore_ascii_case(norm_u))
        {
            return Some(m.clone());
        }
    }
    if let Some(fname) = folder_name {
        if let Some(m) = mirrors.iter().find(|m| m.repo.eq_ignore_ascii_case(fname)) {
            return Some(m.clone());
        }
    }
    None
}

fn collect_local_remotes(cwd: &str) -> Vec<String> {
    let Ok(out) = run_cmd("git", &["remote", "-v"], Some(cwd), Duration::from_secs(2)) else {
        return Vec::new();
    };
    if !out.ok {
        return Vec::new();
    }
    let mut urls = Vec::new();
    for line in out.stdout.lines() {
        if let Some(url) = line.split_whitespace().nth(1) {
            if !urls.iter().any(|u| u == url) {
                urls.push(url.to_string());
            }
        }
    }
    urls
}

pub fn snapshot(cwd: Option<&str>, host: Option<&str>) -> NeutrinoSnapshot {
    let installed = ntr_installed();
    let host_alias = host
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local");
    let raw_cwd = cwd.map(str::trim).filter(|s| !s.is_empty());
    let place = raw_cwd.map(|d| {
        if host_alias == "local" {
            shorten_home(d)
        } else {
            format!("{host_alias}:{}", shorten_home(d))
        }
    });
    let folder_name = raw_cwd.and_then(|d| {
        Path::new(d.trim_end_matches('/'))
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
    });

    if !installed && host_alias == "local" {
        let repo = raw_cwd.and_then(|d| {
            let out = run_cmd(
                "git",
                &["status", "--porcelain=v2", "--branch"],
                Some(d),
                Duration::from_secs(3),
            )
            .ok()?;
            if !out.ok {
                return None;
            }
            parse_git_status(&out.stdout, folder_name.clone())
        });
        return NeutrinoSnapshot {
            installed: false,
            place,
            repo,
            error: Some("ntr CLI not found in PATH".to_string()),
            ..Default::default()
        };
    }

    let remote_ssh = (host_alias != "local" && valid_ssh_host(host_alias)).then_some(host_alias);

    let (
        repo_res,
        runs_res,
        inbox_res,
        mirror_res,
        ci_res,
        workflows_res,
        commits_res,
        branches_res,
        repos_res,
        prs_res,
        stash_res,
        remote_urls,
    ) = std::thread::scope(|s| {
            let folder_c = folder_name.clone();
            let h_status = s.spawn(move || {
                let d = raw_cwd?;
                if let Some(ssh) = remote_ssh {
                    let remote_cmd = format!(
                        "cd {} && git status --porcelain=v2 --branch 2>/dev/null",
                        shell_quote(d)
                    );
                    let out = run_cmd(
                        "ssh",
                        &["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", ssh, &remote_cmd],
                        None,
                        Duration::from_secs(6),
                    )
                    .ok()?;
                    if out.ok {
                        parse_git_status(&out.stdout, folder_c)
                    } else {
                        None
                    }
                } else {
                    let out = run_cmd(
                        "git",
                        &["status", "--porcelain=v2", "--branch"],
                        Some(d),
                        Duration::from_secs(3),
                    )
                    .ok()?;
                    if out.ok {
                        parse_git_status(&out.stdout, folder_c)
                    } else {
                        None
                    }
                }
            });

            let h_runs = s.spawn(move || {
                let d = raw_cwd?;
                if let Some(ssh) = remote_ssh {
                    let remote_cmd = format!(
                        "cd {} && PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\" ntr runs 2>/dev/null",
                        shell_quote(d)
                    );
                    run_cmd(
                        "ssh",
                        &["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", ssh, &remote_cmd],
                        None,
                        Duration::from_secs(7),
                    )
                    .ok()
                    .filter(|o| o.ok)
                    .map(|o| parse_runs(&o.stdout, None))
                } else {
                    run_cmd("ntr", &["runs"], Some(d), Duration::from_secs(6))
                        .ok()
                        .filter(|o| o.ok)
                        .map(|o| parse_runs(&o.stdout, None))
                }
            });

            let h_workflows = s.spawn(move || {
                let d = raw_cwd?;
                if let Some(ssh) = remote_ssh {
                    let remote_cmd = format!(
                        "cd {} && PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\" ntr workflows 2>/dev/null",
                        shell_quote(d)
                    );
                    run_cmd(
                        "ssh",
                        &["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", ssh, &remote_cmd],
                        None,
                        Duration::from_secs(6),
                    )
                    .ok()
                    .filter(|o| o.ok)
                    .map(|o| parse_workflows(&o.stdout))
                } else {
                    run_cmd("ntr", &["workflows"], Some(d), Duration::from_secs(6))
                        .ok()
                        .filter(|o| o.ok)
                        .map(|o| parse_workflows(&o.stdout))
                }
            });

            let h_commits = s.spawn(move || {
                let d = raw_cwd?;
                if let Some(ssh) = remote_ssh {
                    let remote_cmd = format!(
                        "cd {} && git log -n 5 --format=%h%x1f%s%x1f%ar 2>/dev/null",
                        shell_quote(d)
                    );
                    run_cmd(
                        "ssh",
                        &["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", ssh, &remote_cmd],
                        None,
                        Duration::from_secs(6),
                    )
                    .ok()
                    .filter(|o| o.ok)
                    .map(|o| parse_commits(&o.stdout))
                } else {
                    run_cmd(
                        "git",
                        &["log", "-n", "5", "--format=%h%x1f%s%x1f%ar"],
                        Some(d),
                        Duration::from_secs(3),
                    )
                    .ok()
                    .filter(|o| o.ok)
                    .map(|o| parse_commits(&o.stdout))
                }
            });

            let h_branches = s.spawn(move || {
                let d = raw_cwd?;
                if let Some(ssh) = remote_ssh {
                    let remote_cmd = format!(
                        "cd {} && git for-each-ref --format=%(refname:short) refs/heads/ 2>/dev/null",
                        shell_quote(d)
                    );
                    run_cmd(
                        "ssh",
                        &["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", ssh, &remote_cmd],
                        None,
                        Duration::from_secs(6),
                    )
                    .ok()
                    .filter(|o| o.ok)
                    .map(|o| parse_branches(&o.stdout))
                } else {
                    run_cmd(
                        "git",
                        &["for-each-ref", "--format=%(refname:short)", "refs/heads/"],
                        Some(d),
                        Duration::from_secs(3),
                    )
                    .ok()
                    .filter(|o| o.ok)
                    .map(|o| parse_branches(&o.stdout))
                }
            });

            let h_repos = s.spawn(|| {
                run_cmd("ntr", &["repos"], None, Duration::from_secs(6))
                    .ok()
                    .filter(|o| o.ok)
                    .map(|o| parse_registered_repos(&o.stdout))
            });

            let h_prs = s.spawn(move || {
                let d = raw_cwd?;
                if let Some(ssh) = remote_ssh {
                    let remote_cmd = format!(
                        "cd {} && PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\" ntr pr list 2>/dev/null",
                        shell_quote(d)
                    );
                    run_cmd(
                        "ssh",
                        &["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", ssh, &remote_cmd],
                        None,
                        Duration::from_secs(6),
                    )
                    .ok()
                    .filter(|o| o.ok)
                    .map(|o| parse_repo_prs(&o.stdout))
                } else {
                    run_cmd("ntr", &["pr", "list"], Some(d), Duration::from_secs(6))
                        .ok()
                        .filter(|o| o.ok)
                        .map(|o| parse_repo_prs(&o.stdout))
                }
            });

            let h_stash = s.spawn(move || {
                let Some(d) = raw_cwd else {
                    return 0;
                };
                let res = if let Some(ssh) = remote_ssh {
                    let remote_cmd = format!(
                        "cd {} && git stash list 2>/dev/null",
                        shell_quote(d)
                    );
                    run_cmd(
                        "ssh",
                        &["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", ssh, &remote_cmd],
                        None,
                        Duration::from_secs(6),
                    )
                } else {
                    run_cmd("git", &["stash", "list"], Some(d), Duration::from_secs(3))
                };
                res.ok()
                    .filter(|o| o.ok)
                    .map(|o| parse_stash_count(&o.stdout))
                    .unwrap_or(0)
            });

            let h_inbox = s.spawn(|| run_cmd("ntr", &["inbox"], None, Duration::from_secs(6)));
            let h_mirror = s.spawn(|| run_cmd("ntr", &["mirror"], None, Duration::from_secs(6)));
            let h_ci = s.spawn(|| run_cmd("ntr", &["ci"], None, Duration::from_secs(6)));
            let h_remotes = s.spawn(move || {
                if remote_ssh.is_none() {
                    raw_cwd.map(collect_local_remotes).unwrap_or_default()
                } else {
                    Vec::new()
                }
            });

            (
                h_status.join().ok().flatten(),
                h_runs.join().ok().flatten().unwrap_or_default(),
                h_inbox.join().ok(),
                h_mirror.join().ok(),
                h_ci.join().ok(),
                h_workflows.join().ok().flatten().unwrap_or_default(),
                h_commits.join().ok().flatten().unwrap_or_default(),
                h_branches.join().ok().flatten().unwrap_or_default(),
                h_repos.join().ok().flatten().unwrap_or_default(),
                h_prs.join().ok().flatten().unwrap_or_default(),
                h_stash.join().unwrap_or(0),
                h_remotes.join().unwrap_or_default(),
            )
        });

    let mut error = None;
    let inbox = match inbox_res {
        Some(Ok(out)) if out.ok => Some(parse_inbox(&out.stdout)),
        Some(Ok(out)) => {
            let msg = out.stderr.trim();
            if !msg.is_empty() {
                error = Some(msg.to_string());
            }
            None
        }
        Some(Err(e)) => {
            error = Some(e);
            None
        }
        None => None,
    };

    let mirrors = match mirror_res {
        Some(Ok(out)) if out.ok => parse_mirror(&out.stdout),
        _ => Vec::new(),
    };
    let mirror = match_mirror(&mirrors, &remote_urls, folder_name.as_deref());
    let ci = match ci_res {
        Some(Ok(out)) if out.ok => parse_ci(&out.stdout),
        _ => None,
    };

    NeutrinoSnapshot {
        installed,
        place,
        repo: repo_res,
        recent_runs: runs_res.into_iter().take(8).collect(),
        inbox,
        mirror,
        mirrors,
        ci,
        workflows: workflows_res,
        commits: commits_res,
        branches: branches_res,
        repos: repos_res,
        prs: prs_res.into_iter().take(8).collect(),
        stash_count: stash_res,
        error,
    }
}

pub fn run_detail(repo: Option<&str>, number: u32, cwd: Option<&str>) -> Result<String, String> {
    let n_str = number.to_string();
    let mut show_args: Vec<&str> = Vec::new();
    let mut logs_args: Vec<&str> = Vec::new();
    if let Some(r) = repo.filter(|s| !s.trim().is_empty()) {
        show_args.extend(["-r", r]);
        logs_args.extend(["-r", r]);
    }
    show_args.extend(["run", "show", &n_str]);
    logs_args.extend(["run", "logs", &n_str]);

    let dir = cwd.map(str::trim).filter(|s| !s.is_empty());
    let (show_res, logs_res) = std::thread::scope(|s| {
        let a = s.spawn(|| run_cmd("ntr", &show_args, dir, Duration::from_secs(7)));
        let b = s.spawn(|| run_cmd("ntr", &logs_args, dir, Duration::from_secs(7)));
        (a.join(), b.join())
    });

    let mut sections = Vec::new();
    if let Ok(Ok(out)) = show_res {
        let txt = out.stdout.trim();
        if !txt.is_empty() {
            sections.push(txt.to_string());
        } else if !out.ok && !out.stderr.trim().is_empty() {
            sections.push(out.stderr.trim().to_string());
        }
    }
    if let Ok(Ok(out)) = logs_res {
        let txt = out.stdout.trim();
        if !txt.is_empty() {
            let lines: Vec<&str> = txt.lines().collect();
            let start = lines.len().saturating_sub(120);
            sections.push(lines[start..].join("\n"));
        }
    }
    if sections.is_empty() {
        return Err(format!("No output returned for run #{number}"));
    }
    Ok(sections.join("\n\n"))
}

pub fn git_diff(cwd: &str, path: Option<&str>) -> Result<String, String> {
    let target = path.map(str::trim).filter(|s| !s.is_empty());
    let mut args = vec!["diff"];
    if let Some(p) = target {
        args.push("--");
        args.push(p);
    }
    let out = run_cmd("git", &args, Some(cwd), Duration::from_secs(5))?;
    if !out.stdout.trim().is_empty() {
        let lines: Vec<&str> = out.stdout.lines().collect();
        let cap = lines.len().min(120);
        return Ok(lines[..cap].join("\n"));
    }
    let mut cached_args = vec!["diff", "--cached"];
    if let Some(p) = target {
        cached_args.push("--");
        cached_args.push(p);
    }
    let cached = run_cmd("git", &cached_args, Some(cwd), Duration::from_secs(5))?;
    if !cached.stdout.trim().is_empty() {
        let lines: Vec<&str> = cached.stdout.lines().collect();
        let cap = lines.len().min(120);
        return Ok(lines[..cap].join("\n"));
    }
    if let Some(p) = target {
        let full = Path::new(&expand_tilde(cwd)).join(p);
        if full.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&full) {
                let lines: Vec<&str> = raw.lines().take(120).collect();
                return Ok(lines.join("\n"));
            }
        }
    }
    Ok("(no diff output)".to_string())
}

pub fn run_action(
    action: &str,
    cwd: Option<&str>,
    repo: Option<&str>,
    number: Option<u32>,
    path: Option<&str>,
    extra: Option<&str>,
) -> Result<String, String> {
    let dir = cwd.map(str::trim).filter(|s| !s.is_empty());
    let r_opt = repo.map(str::trim).filter(|s| !s.is_empty());

    let out = match action {
        "push" => {
            let d = dir.ok_or("Missing working directory for git push")?;
            run_cmd("git", &["push"], Some(d), Duration::from_secs(20))?
        }
        "pull" => {
            let d = dir.ok_or("Missing working directory for git pull")?;
            run_cmd("git", &["pull", "--ff-only"], Some(d), Duration::from_secs(20))?
        }
        "stage" => {
            let d = dir.ok_or("Missing working directory")?;
            let p = path.map(str::trim).filter(|s| !s.is_empty()).ok_or("Missing file path")?;
            run_cmd("git", &["add", "--", p], Some(d), Duration::from_secs(5))?
        }
        "stage_all" => {
            let d = dir.ok_or("Missing working directory")?;
            run_cmd("git", &["add", "-A"], Some(d), Duration::from_secs(5))?
        }
        "commit" => {
            let d = dir.ok_or("Missing working directory")?;
            let msg = extra
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("Commit message cannot be empty")?;
            run_cmd("git", &["commit", "-m", msg], Some(d), Duration::from_secs(10))?
        }
        "unstage" => {
            let d = dir.ok_or("Missing working directory")?;
            let p = path.map(str::trim).filter(|s| !s.is_empty()).ok_or("Missing file path")?;
            run_cmd(
                "git",
                &["reset", "-q", "HEAD", "--", p],
                Some(d),
                Duration::from_secs(5),
            )?
        }
        "discard" => {
            let d = dir.ok_or("Missing working directory")?;
            let p = path.map(str::trim).filter(|s| !s.is_empty()).ok_or("Missing file path")?;
            match run_cmd("ntr", &["discard", "--", p], Some(d), Duration::from_secs(6)) {
                Ok(res) if res.ok => res,
                _ => run_cmd("git", &["checkout", "--", p], Some(d), Duration::from_secs(6))?,
            }
        }
        "checkout" => {
            let d = dir.ok_or("Missing working directory")?;
            let branch = extra
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.starts_with('-'))
                .ok_or("Invalid branch name")?;
            run_cmd("git", &["switch", branch], Some(d), Duration::from_secs(8))?
        }
        "branch_create" => {
            let d = dir.ok_or("Missing working directory")?;
            let branch = extra
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty()
                        && !s.starts_with('-')
                        && !s.contains(char::is_whitespace)
                        && !s.contains("..")
                })
                .ok_or("Invalid branch name")?;
            run_cmd("git", &["switch", "-c", branch], Some(d), Duration::from_secs(8))?
        }
        "stash" => {
            let d = dir.ok_or("Missing working directory")?;
            let msg = extra.map(str::trim).filter(|s| !s.is_empty());
            if let Some(m) = msg {
                run_cmd("git", &["stash", "push", "-u", "-m", m], Some(d), Duration::from_secs(10))?
            } else {
                run_cmd("git", &["stash", "push", "-u"], Some(d), Duration::from_secs(10))?
            }
        }
        "stash_pop" => {
            let d = dir.ok_or("Missing working directory")?;
            run_cmd("git", &["stash", "pop"], Some(d), Duration::from_secs(10))?
        }
        "mirror_now" => {
            let mut args: Vec<&str> = Vec::new();
            if let Some(r) = r_opt {
                args.extend(["-r", r]);
            }
            args.extend(["mirror", "now"]);
            run_cmd("ntr", &args, dir, Duration::from_secs(25))?
        }
        "pr_merge" => {
            let n = number.ok_or("Missing PR number")?.to_string();
            let strategy = extra
                .map(str::trim)
                .filter(|s| matches!(*s, "merge" | "squash" | "rebase" | "ff"))
                .unwrap_or("merge");
            let mut args: Vec<&str> = Vec::new();
            if let Some(r) = r_opt {
                args.extend(["-r", r]);
            }
            args.extend(["pr", "merge", "-s", strategy, &n]);
            run_cmd("ntr", &args, dir, Duration::from_secs(20))?
        }
        "pr_close" => {
            let n = number.ok_or("Missing PR number")?.to_string();
            let mut args: Vec<&str> = Vec::new();
            if let Some(r) = r_opt {
                args.extend(["-r", r]);
            }
            args.extend(["pr", "close", &n]);
            run_cmd("ntr", &args, dir, Duration::from_secs(10))?
        }
        "pr_create" => {
            let d = dir.ok_or("Missing working directory")?;
            let title = extra
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("PR title cannot be empty")?;
            let raw_branches = path.map(str::trim).filter(|s| !s.is_empty()).ok_or("Missing source branch")?;
            let (source, target_opt) = match raw_branches.split_once("->") {
                Some((s, t)) => (s.trim(), Some(t.trim()).filter(|t| !t.is_empty())),
                None => (raw_branches, None),
            };
            let valid_branch = |b: &str| !b.is_empty() && !b.starts_with('-') && !b.contains(char::is_whitespace);
            if !valid_branch(source) || target_opt.is_some_and(|t| !valid_branch(t)) {
                return Err("Invalid source or target branch".to_string());
            }
            let mut args: Vec<&str> = Vec::new();
            if let Some(r) = r_opt {
                args.extend(["-r", r]);
            }
            args.extend(["pr", "create", "--title", title, source]);
            if let Some(t) = target_opt {
                args.push(t);
            }
            run_cmd("ntr", &args, Some(d), Duration::from_secs(15))?
        }
        "start_workflow" => {
            let wf = path.map(str::trim).filter(|s| !s.is_empty()).ok_or("Missing workflow name")?;
            let branch = extra.map(str::trim).filter(|s| !s.is_empty());
            let mut args: Vec<&str> = Vec::new();
            if let Some(r) = r_opt {
                args.extend(["-r", r]);
            }
            args.extend(["run", "start"]);
            if let Some(b) = branch {
                args.extend(["-b", b]);
            }
            args.push(wf);
            run_cmd("ntr", &args, dir, Duration::from_secs(10))?
        }
        "rerun" | "approve" | "reject" | "cancel" | "pr_show" => {
            let n = number.ok_or("Missing run or PR number")?.to_string();
            let mut args: Vec<&str> = Vec::new();
            if let Some(r) = r_opt {
                args.extend(["-r", r]);
            }
            match action {
                "rerun" => args.extend(["run", "rerun", &n]),
                "approve" => args.extend(["run", "approve", &n]),
                "reject" => args.extend(["run", "reject", &n]),
                "cancel" => args.extend(["run", "cancel", &n]),
                "pr_show" => args.extend(["pr", "show", &n]),
                _ => unreachable!(),
            }
            run_cmd("ntr", &args, dir, Duration::from_secs(10))?
        }
        other => return Err(format!("Unsupported Neutrino action: {other}")),
    };

    if !out.ok {
        let msg = if !out.stderr.trim().is_empty() {
            out.stderr.trim()
        } else {
            out.stdout.trim()
        };
        return Err(if msg.is_empty() {
            format!("Action '{action}' failed")
        } else {
            msg.to_string()
        });
    }
    let msg = if !out.stdout.trim().is_empty() {
        out.stdout.trim()
    } else if !out.stderr.trim().is_empty() {
        out.stderr.trim()
    } else {
        "OK"
    };
    Ok(msg.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_git_status_v2_branch_and_files() {
        let raw = "\
# branch.oid 1234567890
# branch.head main
# branch.upstream origin/main
# branch.ab +2 -1
1 M. N... 100644 100644 100644 a b apps/shell/src/App.tsx
1 .M N... 100644 100644 100644 a b README.md
? scratch.txt
";
        let st = parse_git_status(raw, Some("flux".into())).unwrap();
        assert_eq!(st.branch, "main");
        assert_eq!(st.upstream.as_deref(), Some("origin/main"));
        assert_eq!(st.ahead, 2);
        assert_eq!(st.behind, 1);
        assert_eq!(st.changed.len(), 3);
        assert!(st.changed[0].staged && !st.changed[0].unstaged);
        assert!(!st.changed[1].staged && st.changed[1].unstaged);
        assert_eq!(st.changed[2].xy, "??");
    }

    #[test]
    fn parses_ntr_runs_and_inbox() {
        let runs_raw = "\
85    running    perf-budgets         push               main         1a19647  18 min ago
84    success    advisories           push               main         1a19647  18 min ago
";
        let runs = parse_runs(runs_raw, Some("flux"));
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].number, 85);
        assert_eq!(runs[0].state, "running");
        assert_eq!(runs[0].name, "perf-budgets");
        assert_eq!(runs[0].sha.as_deref(), Some("1a19647"));

        let inbox_raw = "\
ready   neutrino-smoke-test #2 Add a CI workflow
approve flux run 90: deploy to prod
running flux perf-budgets 85
";
        let inbox = parse_inbox(inbox_raw);
        assert_eq!(inbox.pulls.len(), 1);
        assert!(inbox.pulls[0].ready);
        assert_eq!(inbox.approvals.len(), 1);
        assert_eq!(inbox.approvals[0].number, 90);
        assert_eq!(inbox.running.len(), 1);
        assert_eq!(inbox.running[0].repo.as_deref(), Some("flux"));
    }

    #[test]
    fn parses_ntr_mirror_and_ci_and_converts_ssh_url() {
        let mirror_raw = "\
failing  flux                     git@github.com:razeenwasif/Hadron.git        copied 1 d ago
         ! refs/heads/main:refs/heads/main [remote rejected] (rule violation)
         Done
ok       neutron                  git@github.com:razeenwasif/Neutron.git       copied 2 d ago
";
        let mirrors = parse_mirror(mirror_raw);
        assert_eq!(mirrors.len(), 2);
        assert_eq!(mirrors[0].status, "failing");
        assert_eq!(
            mirrors[0].web_url.as_deref(),
            Some("https://github.com/razeenwasif/Hadron")
        );
        assert!(mirrors[0].detail.as_deref().unwrap().contains("rule violation"));
        assert_eq!(mirrors[1].status, "ok");

        let ci_raw = "\
Graviton   answers
Budget     4 CPUs, 6144 MiB
In use     4 CPUs, 6144 MiB by 1 job
Queued     2
Nexus      http://127.0.0.1:7420
";
        let ci = parse_ci(ci_raw).unwrap();
        assert_eq!(ci.graviton, "answers");
        assert_eq!(ci.queued, 2);
        assert_eq!(ci.nexus_url.as_deref(), Some("http://127.0.0.1:7420"));
    }

    #[test]
    fn parses_ntr_workflows() {
        let wf_raw = "\
advisories.yml  advisories  on push, pull_request, workflow_dispatch, schedule  jobs advisories
native.yml  native-correctness  on push, workflow_dispatch  jobs macos, windows
deploy.yml  deploy-prod  on push  jobs deploy
";
        let wfs = parse_workflows(wf_raw);
        assert_eq!(wfs.len(), 3);
        assert_eq!(wfs[0].file, "advisories.yml");
        assert_eq!(wfs[0].name, "advisories");
        assert!(wfs[0].dispatchable);
        assert_eq!(wfs[0].jobs.as_deref(), Some("advisories"));
        assert!(!wfs[2].dispatchable);
    }

    #[test]
    fn parses_commits_branches_and_registered_repos() {
        let commits = parse_commits(
            "1a196475\x1fUpgrade Neutrino part 2\x1f2 hours ago\n\
             6446034e\x1fRedesign system monitor\x1f1 day ago\n",
        );
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0].sha, "1a196475");
        assert_eq!(commits[0].subject, "Upgrade Neutrino part 2");
        assert_eq!(commits[0].ago, "2 hours ago");

        let branches = parse_branches("main\nfeat/neutrino\nfix/perf\n\n");
        assert_eq!(branches, vec!["main", "feat/neutrino", "fix/perf"]);

        let repos_raw = "\
duet         main            /Users/example/Github/Applications/Duet
tachyon      /Users/example/Github/TUI-Applications/Tachyon no longer exists /Users/example/Github/TUI-Applications/Tachyon
flux         main            /Users/example/Github/Applications/flux
";
        let repos = parse_registered_repos(repos_raw);
        assert_eq!(repos.len(), 3);
        assert_eq!(repos[0].name, "duet");
        assert_eq!(repos[0].branch, "main");
        assert_eq!(repos[0].path, "/Users/example/Github/Applications/Duet");
        assert!(repos[0].exists);

        assert_eq!(repos[1].name, "tachyon");
        assert!(!repos[1].exists);
        assert_eq!(
            repos[1].path,
            "/Users/example/Github/TUI-Applications/Tachyon"
        );

        assert_eq!(repos[2].name, "flux");
        assert!(repos[2].exists);
    }

    #[test]
    fn parses_repo_prs_and_stash_count() {
        let prs_raw = "\
#2   open Add a CI workflow  add-ci → master  13 d ago
#3   merged Approval check workflow  approval-check → master  7 d ago
#1   merged Add a pull request demo file  pr-demo → master  13 d ago  2 notes
";
        let prs = parse_repo_prs(prs_raw);
        assert_eq!(prs.len(), 3);
        assert_eq!(prs[0].number, 2);
        assert_eq!(prs[0].state, "open");
        assert_eq!(prs[0].title, "Add a CI workflow");
        assert_eq!(prs[0].source, "add-ci");
        assert_eq!(prs[0].target, "master");
        assert_eq!(prs[0].ago.as_deref(), Some("13 d ago"));

        assert_eq!(prs[2].number, 1);
        assert_eq!(prs[2].state, "merged");
        assert_eq!(prs[2].source, "pr-demo");
        assert_eq!(prs[2].target, "master");
        assert_eq!(prs[2].ago.as_deref(), Some("13 d ago · 2 notes"));

        let stash_raw = "stash@{0}: WIP on main: abc\nstash@{1}: On dev: xyz\n\n";
        assert_eq!(parse_stash_count(stash_raw), 2);
        assert_eq!(parse_stash_count(""), 0);
    }
}
