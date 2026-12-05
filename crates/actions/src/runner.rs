//! The move to the scheduled runner (docs/plans/slim-down.md, Phase 3): the group's rules,
//! skills and hooks now come from `scripts/agent-sync.sh` in agent-sync-data, run by launchd,
//! a systemd user timer or a Windows scheduled task (all user scope, no admin).
//!
//! The order keeps every member covered and never doubles delivery:
//! 1. install the runner in transition mode (`rules,hooks`, old block kept), this app still delivers;
//! 2. once `applied` shows that stamp, switch this app's group off on this device;
//! 3. re-run the installer without the transition env, so the runner applies everything;
//! 4. done only when `applied` reads `<sha> all`, is fresh, the scheduler entry exists and the
//!    runner's skills marker (`skills-ok`) is there.
//!
//! Off, not left: files, settings and the marketplace stay on disk, personal memory sync and the
//! tray are not touched. A missing tool or sign-in keeps the old delivery; failures retry with
//! backoff (1 h doubling to 24 h). Every slow check runs on a thread, never on the sync path.
use crate::core::Core;
use claude_sync_engine::traits::Store;
use claude_sync_fs::command;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime};

/// The group repo under either of its names (the rename keeps the old one working).
const GROUPS: [&str; 2] = ["mehdimamas/claude-sync-data", "mehdimamas/agent-sync-data"];
const REPO_URL: &str = "https://github.com/MehdiMamas/agent-sync-data";
pub const DONE: &str = "Agent Sync now runs as a small scheduled script. To go back: run the uninstall script, reinstall Agent Sync 2.1.1, turn the group back on.";
const TIMEOUT: Duration = Duration::from_secs(180);
const QUICK: Duration = Duration::from_secs(30);
/// No `applied` stamp this long after an install: say so and install again.
const STALL_SECS: i64 = 6 * 3600;
/// A stamp older than this is not proof (the runner re-applies hourly).
const FRESH: Duration = Duration::from_secs(2 * 3600);
/// The runner's own lock is stale after 30 minutes (agent-sync.sh).
const LOCK_FRESH: Duration = Duration::from_secs(30 * 60);
const K_DONE: &str = "runner/done";
/// "", `t:<epoch>` transition installed, `off` group off and full install pending, `f:<epoch>` full installed.
const K_PHASE: &str = "runner/phase";
const K_BACKOFF: &str = "runner/backoff";
const K_NOTICE: &str = "runner/notice";

/// What `~/.agent-sync/applied` proves right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stamp {
    None,
    /// `<sha> rules,hooks`: the side-by-side apply.
    Transition,
    /// `<sha> all`, with skills installed.
    Full,
}

/// What the move needs from the machine; tests inject their own.
pub trait Runner: Send + Sync {
    /// What this machine lacks, each as words the member can act on.
    fn missing(&self) -> Vec<&'static str>;
    /// Clone agent-sync-data if it is not there, then run `install-agent-sync.sh`: with the
    /// transition env (`rules,hooks`, old block kept) or with none, so the runner applies everything.
    fn install(&self, home: &Path, transition: bool) -> Result<(), String>;
    /// The scheduler entry (LaunchAgent, systemd timer, scheduled task) exists.
    fn scheduled(&self) -> bool;
}

/// Does nothing: a test or dev home never schedules anything.
pub struct NoRunner;

impl Runner for NoRunner {
    fn missing(&self) -> Vec<&'static str> {
        vec![]
    }
    fn install(&self, _: &Path, _: bool) -> Result<(), String> {
        Ok(())
    }
    fn scheduled(&self) -> bool {
        true
    }
}

/// The real thing.
pub struct SystemRunner;

pub fn system() -> std::sync::Arc<dyn Runner> {
    std::sync::Arc::new(SystemRunner)
}

/// Where tools are looked up: the PATH a login shell builds (brew, nvm ...), as the jobs do,
/// since an app started from the Dock has a bare one.
fn tool_path() -> OsString {
    crate::jobs::login_shell_path()
        .or_else(|| std::env::var_os("PATH"))
        .unwrap_or_default()
}

fn find_in(path: &OsString, name: &str) -> Option<PathBuf> {
    std::env::split_paths(path)
        .flat_map(|d| [d.join(name), d.join(format!("{name}.exe"))])
        .find(|p| p.is_file())
}

/// `/usr/bin/git` on a Mac without the Command Line Tools is a shim that opens an install dialog.
fn is_clt_shim(git: &Path, mac: bool, xcode_ok: impl Fn() -> bool) -> bool {
    mac && git == Path::new("/usr/bin/git") && !xcode_ok()
}

/// Git for Windows roots whose `bin\bash.exe` is Git Bash (the one on PATH is often the WSL stub).
fn git_bash_in(roots: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    roots
        .into_iter()
        .map(|r| r.join("bin").join("bash.exe"))
        .find(|p| p.is_file())
}

fn windows_git_roots(git: Option<&Path>, exec_path: Option<PathBuf>) -> Vec<PathBuf> {
    let mut r: Vec<PathBuf> = vec![];
    // <Git>\cmd\git.exe or <Git>\mingw64\bin\git.exe
    if let Some(g) = git {
        r.extend(g.ancestors().skip(1).take(3).map(Path::to_path_buf));
    }
    // <Git>\mingw64\libexec\git-core
    if let Some(e) = exec_path {
        r.extend(e.ancestors().skip(1).take(4).map(Path::to_path_buf));
    }
    let var = |k: &str| std::env::var_os(k).map(PathBuf::from);
    for k in ["ProgramFiles", "ProgramFiles(x86)"] {
        r.extend(var(k).map(|p| p.join("Git")));
    }
    r.extend(var("LOCALAPPDATA").map(|p| p.join("Programs").join("Git")));
    r.extend(var("USERPROFILE").map(|p| p.join("scoop/apps/git/current")));
    r
}

fn bash(path: &OsString) -> Option<PathBuf> {
    if !cfg!(windows) {
        return find_in(path, "bash");
    }
    let git = find_in(path, "git");
    let exec = git.as_ref().and_then(|g| {
        let mut c = command(g);
        c.arg("--exec-path").env("PATH", path);
        out(c).map(PathBuf::from)
    });
    git_bash_in(windows_git_roots(git.as_deref(), exec))
}

/// Every git call the app makes: never a prompt, never a Git Credential Manager window.
fn git(path: &OsString) -> std::process::Command {
    let mut c = command("git");
    c.env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("PATH", path);
    c
}

/// Stop the child and everything it started (the script starts git, npm, launchctl ...).
fn kill_tree(child: &mut std::process::Child) {
    #[cfg(unix)]
    // SAFETY: plain signal to the process group this module created for the child.
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    #[cfg(windows)]
    {
        let _ = command("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn run(c: std::process::Command, timeout: Duration) -> Result<(), String> {
    exec(c, timeout).map(|_| ())
}

/// Stdout of a quick command, trimmed, if it succeeded.
fn out(c: std::process::Command) -> Option<String> {
    exec(c, QUICK).ok().filter(|s| !s.is_empty())
}

/// Runs to the end or the timeout, in its own process group. Ok is stdout; Err the last stderr line.
fn exec(mut c: std::process::Command, timeout: Duration) -> Result<String, String> {
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut c, 0);
    let mut child = c
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let drain = |r: Option<Box<dyn std::io::Read + Send>>| {
        r.map(|mut r| {
            std::thread::spawn(move || {
                let mut s = String::new();
                let _ = r.read_to_string(&mut s);
                s
            })
        })
    };
    let stdout = drain(child.stdout.take().map(|r| Box::new(r) as _));
    let stderr = drain(child.stderr.take().map(|r| Box::new(r) as _));
    let start = Instant::now();
    let ok = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s.success(),
            Ok(None) if start.elapsed() >= timeout => {
                kill_tree(&mut child);
                return Err("timed out".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(e) => return Err(e.to_string()),
        }
    };
    let join = |h: Option<std::thread::JoinHandle<String>>| h.and_then(|h| h.join().ok());
    let (so, err) = (
        join(stdout).unwrap_or_default(),
        join(stderr).unwrap_or_default(),
    );
    if ok {
        Ok(so.trim().to_string())
    } else {
        let last = err.lines().rev().find(|l| !l.trim().is_empty());
        Err(last.unwrap_or("it failed").trim().to_string())
    }
}

impl Runner for SystemRunner {
    fn missing(&self) -> Vec<&'static str> {
        let path = tool_path();
        let mut m = vec![];
        if bash(&path).is_none() {
            m.push(if cfg!(windows) {
                "Git for Windows (git-scm.com)"
            } else {
                "bash"
            });
        }
        match find_in(&path, "git") {
            None if !cfg!(windows) => m.push("git"),
            Some(g)
                if is_clt_shim(&g, cfg!(target_os = "macos"), || {
                    let mut c = command("xcode-select");
                    c.arg("-p");
                    run(c, QUICK).is_ok()
                }) =>
            {
                m.push("the Xcode Command Line Tools (run `xcode-select --install` in Terminal)")
            }
            _ => {}
        }
        if find_in(&path, "node").is_none() {
            m.push("Node.js (nodejs.org)");
        }
        // The repo is private. With gh the runner uses only gh's login; without it, a stored git credential.
        if m.is_empty() && !signed_in(&path) {
            m.push(
                "the GitHub CLI signed in: install it from cli.github.com, then run `gh auth login` in a terminal",
            );
        }
        m
    }

    fn install(&self, home: &Path, transition: bool) -> Result<(), String> {
        let path = tool_path();
        let bash = bash(&path).ok_or("bash not found")?;
        let dir = home.join(".agent-sync").join("agent-sync-data");
        if !dir.join(".git").exists() {
            // the repo is private: the member's gh login, never a prompt (as the runner does)
            let mut c = git(&path);
            if find_in(&path, "gh").is_some() {
                c.args([
                    "-c",
                    "credential.helper=",
                    "-c",
                    "credential.helper=!gh auth git-credential",
                ]);
            }
            c.args(["-c", "core.autocrlf=false", "clone", "-q", REPO_URL])
                .arg(&dir);
            run(c, TIMEOUT).map_err(|e| {
                format!("could not fetch agent-sync-data (is the GitHub CLI signed in?): {e}")
            })?;
        }
        let mut c = command(bash);
        if cfg!(windows) {
            c.arg("--login");
        }
        c.arg(dir.join("scripts").join("install-agent-sync.sh"))
            .env("HOME", home)
            .env("PATH", &path)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .env_remove("AGENT_SYNC_BRANCH");
        if !cfg!(windows) {
            // the installer bakes it into run.sh, so scheduled runs find the tools checked here
            c.env("AGENT_SYNC_PATH", &path);
        }
        if transition {
            c.env("AGENT_SYNC_FEATURES", "rules,hooks")
                .env("AGENT_SYNC_KEEP_OLD", "1");
        } else {
            c.env_remove("AGENT_SYNC_FEATURES")
                .env_remove("AGENT_SYNC_KEEP_OLD");
        }
        run(c, TIMEOUT).map_err(|e| format!("could not schedule the runner: {e}"))
    }

    fn scheduled(&self) -> bool {
        let ok = |c: std::process::Command| run(c, QUICK).is_ok();
        if cfg!(windows) {
            ok({
                let mut c = command("schtasks");
                c.args(["/Query", "/TN", "AgentSync"]);
                c
            })
        } else if cfg!(target_os = "macos") {
            let uid = uid();
            ok({
                let mut c = command("launchctl");
                c.args(["print", &format!("gui/{uid}/dev.agent-sync")]);
                c
            })
        } else {
            ok({
                let mut c = command("systemctl");
                c.args(["--user", "is-enabled", "agent-sync.timer"]);
                c
            })
        }
    }
}

#[cfg(unix)]
fn uid() -> u32 {
    // SAFETY: getuid has no failure mode.
    unsafe { libc::getuid() }
}
#[cfg(not(unix))]
fn uid() -> u32 {
    0
}

fn signed_in(path: &OsString) -> bool {
    if find_in(path, "gh").is_some() {
        let mut c = command("gh");
        c.args(["auth", "status"]).env("PATH", path);
        return run(c, QUICK).is_ok();
    }
    let mut c = git(path);
    c.args(["ls-remote", "--exit-code", REPO_URL, "HEAD"]);
    run(c, QUICK).is_ok()
}

/// What `applied` proves: first two tokens only (`<sha> all`; extra fields are ignored), written
/// within 2 hours, with the scheduler entry present. `all` also needs the skills marker.
pub fn applied(home: &Path, scheduled: bool) -> Stamp {
    let dir = home.join(".agent-sync");
    let f = dir.join("applied");
    let fresh = std::fs::metadata(&f)
        .and_then(|m| m.modified())
        .is_ok_and(|t| SystemTime::now().duration_since(t).is_ok_and(|d| d < FRESH));
    let Ok(text) = std::fs::read_to_string(&f) else {
        return Stamp::None;
    };
    if !fresh || !scheduled {
        return Stamp::None;
    }
    match text.split_whitespace().nth(1) {
        Some("all") if dir.join("skills-ok").is_file() => Stamp::Full,
        Some("rules,hooks") => Stamp::Transition,
        _ => Stamp::None,
    }
}

/// The runner holds its own `sync.lock` dir while it runs; installing now would replace its files.
fn lock_held(home: &Path) -> bool {
    std::fs::metadata(home.join(".agent-sync").join("sync.lock"))
        .and_then(|m| m.modified())
        .is_ok_and(|t| {
            SystemTime::now()
                .duration_since(t)
                .is_ok_and(|d| d < LOCK_FRESH)
        })
}

/// What one background look at the machine found.
pub(crate) enum Step {
    Wait,
    Missing(Vec<&'static str>),
    Failed(String),
    /// The runner is in place but a tool it needs is gone: keep the old way on, retry soon.
    OffBlocked(Vec<&'static str>),
    /// No stamp for 6 hours: say so, install again (phase to go back to).
    Stalled(&'static str),
    Installed {
        transition: bool,
    },
    Saw(Stamp),
}

/// One step of the move from `phase`; runs on a thread (it may start processes and wait).
pub(crate) fn step(r: &dyn Runner, home: &Path, phase: &str, now: i64) -> Step {
    let age = |p: &str| now - p[2..].parse::<i64>().unwrap_or(0);
    let stamp = || applied(home, r.scheduled());
    match phase.get(..2).unwrap_or(phase) {
        "t:" | "f:" => match stamp() {
            s @ (Stamp::Full | Stamp::Transition)
                if phase.starts_with("t:") || s == Stamp::Full =>
            {
                // the old way goes off only if the runner can really deliver right now
                if s == Stamp::Transition {
                    if lock_held(home) {
                        return Step::Wait;
                    }
                    let m = r.missing();
                    if !m.is_empty() {
                        return Step::OffBlocked(m);
                    }
                }
                Step::Saw(s)
            }
            _ if age(phase) > STALL_SECS => {
                Step::Stalled(if phase.starts_with("t:") { "" } else { "off" })
            }
            _ => Step::Wait,
        },
        _ => {
            if phase.is_empty() && stamp() == Stamp::Full {
                return Step::Saw(Stamp::Full);
            }
            if lock_held(home) {
                return Step::Wait;
            }
            let m = r.missing();
            if !m.is_empty() {
                return Step::Missing(m);
            }
            let transition = phase.is_empty();
            match r.install(home, transition) {
                Ok(()) => Step::Installed { transition },
                Err(e) => Step::Failed(e),
            }
        }
    }
}

/// 1h doubling to 24h; `short` (the old way is still on, only the off step waits): 10 min to 2h.
fn backoff_secs(fails: u32, short: bool) -> i64 {
    let n = fails.saturating_sub(1).min(5);
    if short {
        (600i64 << n).min(7200)
    } else {
        (3600i64 << n).min(24 * 3600)
    }
}

impl Core {
    /// Called after every sync. Never waits: it takes what the last background step found, then
    /// starts the next one. See the module text.
    pub(crate) fn migrate_to_runner(&mut self) {
        if let Some(rx) = &self.runner_rx {
            match rx.try_recv() {
                Ok(s) => {
                    self.runner_rx = None;
                    self.runner_apply(s);
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => return,
                Err(_) => {
                    self.runner_died();
                    return;
                }
            }
        }
        self.runner_start();
    }

    /// The step thread died: back off, never spin.
    fn runner_died(&mut self) {
        self.runner_rx = None;
        self.runner_fail(
            "Moving Agent Sync to its new scheduled script stopped unexpectedly. The old way keeps working; it is retried regularly.",
            false,
        );
    }

    fn text(&self, k: &str) -> String {
        match Store::read(&self.db, k) {
            Ok(Some(b)) => String::from_utf8_lossy(&b).into_owned(),
            _ => String::new(),
        }
    }

    fn runner_start(&mut self) {
        if !self.text(K_DONE).is_empty() || self.runner_repos().is_empty() {
            return;
        }
        let next: i64 = self
            .text(K_BACKOFF)
            .split_whitespace()
            .nth(1)
            .and_then(|t| t.parse().ok())
            .unwrap_or(0);
        if self.now() < next {
            return;
        }
        let (r, home, phase, now) = (
            self.env.runner.clone(),
            self.env.home.clone(),
            self.text(K_PHASE),
            self.now(),
        );
        let (tx, rx) = std::sync::mpsc::channel();
        self.runner_rx = Some(rx);
        std::thread::spawn(move || {
            let _ = tx.send(step(r.as_ref(), &home, &phase, now));
        });
    }

    fn runner_repos(&self) -> Vec<String> {
        self.db
            .groups()
            .unwrap_or_default()
            .into_iter()
            .map(|g| g.repo)
            .filter(|r| GROUPS.contains(&r.to_lowercase().as_str()))
            .collect()
    }

    fn runner_off(&self) {
        for r in self.runner_repos() {
            let _ = self.db.set_group_off(&r, true);
        }
    }

    fn runner_ok(&self) {
        let _ = Store::write(&self.db, K_BACKOFF, b"");
    }

    /// A failed attempt: wait longer each time.
    fn runner_fail(&self, notice: &str, short: bool) {
        let fails: u32 = self
            .text(K_BACKOFF)
            .split_whitespace()
            .next()
            .and_then(|t| t.parse().ok())
            .unwrap_or(0)
            + 1;
        let _ = Store::write(
            &self.db,
            K_BACKOFF,
            format!("{fails} {}", self.now() + backoff_secs(fails, short)).as_bytes(),
        );
        self.runner_notice(notice);
    }

    fn runner_apply(&mut self, s: Step) {
        let now = self.now();
        let phase = |c: &Self, p: String| {
            let _ = Store::write(&c.db, K_PHASE, p.as_bytes());
        };
        match s {
            Step::Wait => {}
            Step::Missing(m) => self.runner_fail(&format!(
                "To move Agent Sync to its new scheduled script you need: {}. Until then the old way keeps working, and this is retried regularly.",
                m.join("; ")
            ), false),
            Step::OffBlocked(m) => self.runner_fail(&format!(
                "The new scheduled script is installed, but it cannot deliver yet because it needs: {}. The old way stays on until then, and this is checked again soon.",
                m.join("; ")
            ), true),
            Step::Failed(e) => self.runner_fail(&format!(
                "Moving Agent Sync to its new scheduled script failed ({e}). The old way keeps working; it is retried regularly."
            ), false),
            Step::Stalled(back) => {
                let old_still = back.is_empty();
                phase(self, back.to_string());
                self.runner_fail(&if old_still {
                    "The new scheduled script has not reported in after 6 hours. The old way keeps working; the script is being installed again.".to_string()
                } else {
                    "The new scheduled script has not finished applying your group after 6 hours (see ~/.agent-sync/sync.log). It is being installed again.".to_string()
                }, false);
            }
            Step::Installed { transition } => {
                phase(self, if transition { format!("t:{now}") } else { format!("f:{now}") });
            }
            Step::Saw(Stamp::Transition) => {
                // the runner covers rules and hooks beside this app: now this app stops delivering
                self.runner_off();
                self.runner_ok();
                phase(self, "off".into());
                let _ = self.run_pass();
            }
            Step::Saw(Stamp::Full) => {
                self.runner_off();
                self.runner_ok();
                let _ = Store::write(&self.db, K_DONE, b"1");
                let _ = self.db.add_notification("runner", DONE, None, now);
                // one more pass takes the old CLAUDE.md block and settings out now
                let _ = self.run_pass();
            }
            Step::Saw(Stamp::None) => {}
        }
    }

    /// One notification per distinct text, so a retry does not repeat itself.
    fn runner_notice(&self, text: &str) {
        let same = matches!(Store::read(&self.db, K_NOTICE), Ok(Some(b)) if b == text.as_bytes());
        if !same {
            let _ = Store::write(&self.db, K_NOTICE, text.as_bytes());
            let _ = self.db.add_notification("runner", text, None, self.now());
        }
    }

    /// Wait for the background step and apply it. A one-shot `sync` calls this before it exits,
    /// or the step's result is lost with the process and the move never gets past its first step.
    pub fn runner_settle(&mut self) {
        if let Some(rx) = self.runner_rx.take() {
            // Bounded: the step's own commands time out within ~7 min; this covers a child that
            // outlives them and holds their pipes open.
            match rx.recv_timeout(std::time::Duration::from_secs(10 * 60)) {
                Ok(s) => self.runner_apply(s),
                Err(_) => self.runner_died(),
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn install_runs_the_script_in_the_given_home_without_the_transition_env() {
        let home = tempfile::tempdir().unwrap();
        let d = home.path().join(".agent-sync/agent-sync-data");
        std::fs::create_dir_all(d.join(".git")).unwrap();
        std::fs::create_dir_all(d.join("scripts")).unwrap();
        std::fs::write(
            d.join("scripts/install-agent-sync.sh"),
            "echo \"$HOME|${AGENT_SYNC_FEATURES-unset}|${AGENT_SYNC_KEEP_OLD-unset}\" > \"$HOME/ran\"\necho \"$AGENT_SYNC_PATH\" > \"$HOME/path\"\n",
        )
        .unwrap();
        std::env::set_var("AGENT_SYNC_FEATURES", "rules");
        std::env::set_var("AGENT_SYNC_KEEP_OLD", "1");
        SystemRunner.install(home.path(), false).unwrap();
        let got = std::fs::read_to_string(home.path().join("ran")).unwrap();
        assert_eq!(got.trim(), format!("{}|unset|unset", home.path().display()));
        // the checked PATH is handed to the installer, which bakes it into run.sh
        let p = std::fs::read_to_string(home.path().join("path")).unwrap();
        assert!(!p.trim().is_empty());
    }

    #[test]
    fn a_failing_script_is_an_error_with_its_last_line() {
        let home = tempfile::tempdir().unwrap();
        let d = home.path().join(".agent-sync/agent-sync-data");
        std::fs::create_dir_all(d.join(".git")).unwrap();
        std::fs::create_dir_all(d.join("scripts")).unwrap();
        std::fs::write(
            d.join("scripts/install-agent-sync.sh"),
            "echo boom >&2; exit 3\n",
        )
        .unwrap();
        let e = SystemRunner.install(home.path(), false).unwrap_err();
        assert!(e.contains("boom"), "{e}");
    }

    #[test]
    fn the_transition_install_sets_the_coexistence_env() {
        let home = tempfile::tempdir().unwrap();
        let d = home.path().join(".agent-sync/agent-sync-data");
        std::fs::create_dir_all(d.join(".git")).unwrap();
        std::fs::create_dir_all(d.join("scripts")).unwrap();
        std::fs::write(
            d.join("scripts/install-agent-sync.sh"),
            "echo \"${AGENT_SYNC_FEATURES-unset}|${AGENT_SYNC_KEEP_OLD-unset}\" > \"$HOME/ran\"\n",
        )
        .unwrap();
        SystemRunner.install(home.path(), true).unwrap();
        let got = std::fs::read_to_string(home.path().join("ran")).unwrap();
        assert_eq!(got.trim(), "rules,hooks|1");
    }

    fn shim(dir: &Path, name: &str, exit: i32) -> OsString {
        use std::os::unix::fs::PermissionsExt;
        let f = dir.join(name);
        std::fs::write(&f, format!("#!/bin/sh\nexit {exit}\n")).unwrap();
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
        dir.as_os_str().to_owned()
    }

    #[test]
    fn signed_in_needs_gh_logged_in_when_gh_is_there() {
        let d = tempfile::tempdir().unwrap();
        assert!(
            !signed_in(&shim(d.path(), "gh", 1)),
            "gh present, not logged in"
        );
        assert!(signed_in(&shim(d.path(), "gh", 0)));
    }

    #[test]
    fn without_gh_a_stored_git_credential_is_checked_with_ls_remote_and_never_prompts() {
        let d = tempfile::tempdir().unwrap();
        // the git shim records the env it ran with and fails: no credential
        let f = d.path().join("git");
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(
            &f,
            "#!/bin/sh\necho \"$1 $GIT_TERMINAL_PROMPT $GCM_INTERACTIVE\" > \"$0.ran\"\nexit 2\n",
        )
        .unwrap();
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!signed_in(&d.path().as_os_str().to_owned()));
        let ran = std::fs::read_to_string(d.path().join("git.ran")).unwrap();
        assert_eq!(ran.trim(), "ls-remote 0 never");
    }

    #[test]
    fn a_timeout_kills_the_whole_process_group() {
        let d = tempfile::tempdir().unwrap();
        let mark = d.path().join("late");
        let mut c = command("sh");
        c.arg("-c")
            .arg(format!("(sleep 1; echo x > {}) & wait", mark.display()));
        let t = Instant::now();
        assert_eq!(
            exec(c, Duration::from_millis(200)).unwrap_err(),
            "timed out"
        );
        assert!(t.elapsed() < Duration::from_millis(900));
        std::thread::sleep(Duration::from_millis(1300));
        assert!(!mark.exists(), "the grandchild outlived the timeout");
    }
}

#[cfg(test)]
mod pure {
    use super::*;

    fn stamp_in(text: &str, skills: bool, age_secs: u64, scheduled: bool) -> Stamp {
        let h = tempfile::tempdir().unwrap();
        let d = h.path().join(".agent-sync");
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("applied"), text).unwrap();
        let f = std::fs::File::options()
            .write(true)
            .open(d.join("applied"))
            .unwrap();
        f.set_modified(SystemTime::now() - Duration::from_secs(age_secs))
            .unwrap();
        if skills {
            std::fs::write(d.join("skills-ok"), "").unwrap();
        }
        applied(h.path(), scheduled)
    }

    #[test]
    fn applied_reads_the_first_two_tokens_and_ignores_the_rest() {
        assert_eq!(stamp_in("abc all", true, 0, true), Stamp::Full);
        assert_eq!(stamp_in("abc all 1 extra\n", true, 0, true), Stamp::Full);
        assert_eq!(
            stamp_in("abc rules,hooks 1", false, 0, true),
            Stamp::Transition
        );
        assert_eq!(stamp_in("abc", true, 0, true), Stamp::None);
        assert_eq!(stamp_in("abc other", true, 0, true), Stamp::None);
    }

    #[test]
    fn a_full_stamp_needs_the_skills_marker() {
        assert_eq!(stamp_in("abc all", false, 0, true), Stamp::None);
    }

    #[test]
    fn a_stale_stamp_or_a_missing_scheduler_entry_proves_nothing() {
        assert_eq!(stamp_in("abc all", true, 2 * 3600 + 60, true), Stamp::None);
        assert_eq!(
            stamp_in("abc rules,hooks 1", false, 3 * 3600, true),
            Stamp::None
        );
        assert_eq!(stamp_in("abc all", true, 0, false), Stamp::None);
        assert_eq!(stamp_in("abc all", true, 3600, true), Stamp::Full);
    }

    #[test]
    fn without_the_command_line_tools_usr_bin_git_is_missing() {
        let shim = Path::new("/usr/bin/git");
        assert!(is_clt_shim(shim, true, || false));
        assert!(!is_clt_shim(shim, true, || true));
        assert!(!is_clt_shim(
            Path::new("/opt/homebrew/bin/git"),
            true,
            || false
        ));
        assert!(
            !is_clt_shim(shim, false, || false),
            "only macOS has the shim"
        );
    }

    #[test]
    fn git_bash_is_found_in_the_usual_windows_install_dirs() {
        let d = tempfile::tempdir().unwrap();
        let none = d.path().join("nothing");
        let git = d.path().join("Programs/Git");
        std::fs::create_dir_all(git.join("bin")).unwrap();
        std::fs::write(git.join("bin/bash.exe"), "").unwrap();
        assert_eq!(
            git_bash_in([none.clone(), git.clone()]),
            Some(git.join("bin/bash.exe"))
        );
        assert_eq!(git_bash_in([none]), None);
        // `git --exec-path` of a normal install leads back to the root, four levels up
        let roots = windows_git_roots(None, Some(git.join("mingw64/libexec/git-core")));
        assert!(roots.contains(&git));
        // beside git.exe, three levels up
        let roots = windows_git_roots(Some(&git.join("mingw64/bin/git.exe")), None);
        assert!(roots.contains(&git));
    }

    #[test]
    fn backoff_doubles_from_one_hour_to_a_day() {
        let h: Vec<i64> = (1..=7).map(|n| backoff_secs(n, false) / 3600).collect();
        assert_eq!(h, [1, 2, 4, 8, 16, 24, 24]);
    }

    #[test]
    fn the_short_backoff_goes_from_ten_minutes_to_two_hours() {
        let m: Vec<i64> = (1..=7).map(|n| backoff_secs(n, true) / 60).collect();
        assert_eq!(m, [10, 20, 40, 80, 120, 120, 120]);
    }
}
