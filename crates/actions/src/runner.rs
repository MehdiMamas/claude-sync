//! The move to the scheduled runner (docs/plans/slim-down.md, Phase 3): the group's rules,
//! skills and hooks now come from `scripts/agent-sync.sh` in agent-sync-data, run by launchd,
//! a systemd user timer or a Windows scheduled task (all user scope, no admin). This release
//! installs it once per machine and, after the runner's first full apply, switches this app's
//! own delivery for that group off. Off, not left: files, settings and the marketplace stay on
//! disk, and personal memory sync and the tray are not touched. A missing tool keeps the old
//! delivery and is retried on every later sync.
use crate::core::Core;
use claude_sync_engine::traits::Store;
use claude_sync_fs::command;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

/// The group repo under either of its names (the rename keeps the old one working).
const GROUPS: [&str; 2] = ["mehdimamas/claude-sync-data", "mehdimamas/agent-sync-data"];
const REPO_URL: &str = "https://github.com/MehdiMamas/agent-sync-data";
pub const DONE: &str =
    "Agent Sync now runs as a small scheduled script; the way back is tag v2-final.";
const TIMEOUT: Duration = Duration::from_secs(180);
const K_DONE: &str = "runner/done";
const K_INSTALLED: &str = "runner/installed";
const K_NOTICE: &str = "runner/notice";

/// What the move needs from the machine; tests inject their own.
pub trait Runner: Send + Sync {
    /// The tools (`bash`, `git`, `node`) this machine lacks.
    fn missing(&self) -> Vec<&'static str>;
    /// Clone agent-sync-data if it is not there, then run `install-agent-sync.sh` with no
    /// transition env, so the runner applies everything.
    fn install(&self, home: &Path) -> Result<(), String>;
}

/// Does nothing: a test or dev home never schedules anything.
pub struct NoRunner;

impl Runner for NoRunner {
    fn missing(&self) -> Vec<&'static str> {
        vec![]
    }
    fn install(&self, _: &Path) -> Result<(), String> {
        Ok(())
    }
}

/// The real thing.
pub struct SystemRunner;

pub fn system() -> std::sync::Arc<dyn Runner> {
    std::sync::Arc::new(SystemRunner)
}

fn find(name: &str) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    std::env::split_paths(&paths)
        .flat_map(|d| [d.join(name), d.join(format!("{name}.exe"))])
        .find(|p| p.is_file())
}

/// Windows: `bash` on the PATH is often the WSL stub, so Git Bash is the one beside `git`
/// (`<Git>\cmd\git.exe` or `<Git>\mingw64\bin\git.exe` to `<Git>\bin\bash.exe`).
fn bash() -> Option<PathBuf> {
    if !cfg!(windows) {
        return find("bash");
    }
    find("git")?
        .ancestors()
        .skip(1)
        .take(3)
        .map(|a| a.join("bin").join("bash.exe"))
        .find(|p| p.is_file())
}

fn run(mut c: std::process::Command) -> Result<(), String> {
    let mut child = c
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let err = child.stderr.take().map(|mut r| {
        std::thread::spawn(move || {
            let mut s = String::new();
            let _ = std::io::Read::read_to_string(&mut r, &mut s);
            s
        })
    });
    let start = Instant::now();
    let ok = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s.success(),
            Ok(None) if start.elapsed() >= TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("timed out".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(e) => return Err(e.to_string()),
        }
    };
    let err = err.and_then(|h| h.join().ok()).unwrap_or_default();
    let last = err.lines().rev().find(|l| !l.trim().is_empty());
    if ok {
        Ok(())
    } else {
        Err(last.unwrap_or("it failed").trim().to_string())
    }
}

impl Runner for SystemRunner {
    fn missing(&self) -> Vec<&'static str> {
        let mut m = vec![];
        // Windows: Git for Windows brings both git and the Git Bash the runner needs
        if cfg!(windows) {
            if bash().is_none() {
                m.push("Git for Windows");
            }
        } else {
            for t in ["bash", "git"] {
                if find(t).is_none() {
                    m.push(t);
                }
            }
        }
        if find("node").is_none() {
            m.push("Node.js");
        }
        m
    }

    fn install(&self, home: &Path) -> Result<(), String> {
        let bash = bash().ok_or("bash not found")?;
        let dir = home.join(".agent-sync").join("agent-sync-data");
        if !dir.join(".git").exists() {
            // the repo is private: the member's gh login, never a prompt (as the runner does)
            let mut c = command("git");
            if find("gh").is_some() {
                c.args([
                    "-c",
                    "credential.helper=",
                    "-c",
                    "credential.helper=!gh auth git-credential",
                ]);
            }
            c.args(["-c", "core.autocrlf=false", "clone", "-q", REPO_URL])
                .arg(&dir)
                .env("GIT_TERMINAL_PROMPT", "0");
            run(c).map_err(|e| {
                format!("could not fetch agent-sync-data (is the GitHub CLI signed in?): {e}")
            })?;
        }
        let mut c = command(bash);
        if cfg!(windows) {
            c.arg("--login");
        }
        c.arg(dir.join("scripts").join("install-agent-sync.sh"))
            .env("HOME", home)
            .env_remove("AGENT_SYNC_FEATURES")
            .env_remove("AGENT_SYNC_KEEP_OLD")
            .env_remove("AGENT_SYNC_BRANCH");
        run(c).map_err(|e| format!("could not schedule the runner: {e}"))
    }
}

/// The runner's first full apply happened: `applied` reads `<sha> all`. One written while the
/// transition env was set (`<sha> rules,hooks 1`) is not enough, skills still come from here.
pub fn applied(home: &Path) -> bool {
    std::fs::read_to_string(home.join(".agent-sync").join("applied")).is_ok_and(|s| {
        s.split_whitespace().nth(1) == Some("all") && s.split_whitespace().count() == 2
    })
}

impl Core {
    /// Once per machine; called after every sync. See the module text.
    pub(crate) fn migrate_to_runner(&mut self) {
        let has = |k: &str| matches!(Store::read(&self.db, k), Ok(Some(b)) if !b.is_empty());
        if has(K_DONE) {
            return;
        }
        let repos: Vec<String> = self
            .db
            .groups()
            .unwrap_or_default()
            .into_iter()
            .map(|g| g.repo)
            .filter(|r| GROUPS.contains(&r.to_lowercase().as_str()))
            .collect();
        if repos.is_empty() {
            return;
        }
        let home = self.env.home.clone();
        if applied(&home) {
            for r in &repos {
                let _ = self.db.set_group_off(r, true);
            }
            let _ = Store::write(&self.db, K_DONE, b"1");
            let _ = self.db.add_notification("runner", DONE, None, self.now());
            // one more pass takes the old CLAUDE.md block and settings out now
            let _ = self.run_pass();
            return;
        }
        let missing = self.env.runner.missing();
        if !missing.is_empty() {
            let t = format!(
                "To move Agent Sync to its new scheduled script, install {}. Until then the old way keeps working, and this is retried at every sync.",
                missing.join(", ")
            );
            return self.runner_notice(&t);
        }
        if !has(K_INSTALLED) {
            match self.env.runner.install(&home) {
                Ok(()) => {
                    let _ = Store::write(&self.db, K_INSTALLED, b"1");
                }
                Err(e) => self.runner_notice(&format!(
                    "Moving Agent Sync to its new scheduled script failed ({e}). The old way keeps working; it is retried at every sync."
                )),
            }
        }
    }

    /// One notification per distinct text, so a retry every minute does not repeat itself.
    fn runner_notice(&self, text: &str) {
        let same = matches!(Store::read(&self.db, K_NOTICE), Ok(Some(b)) if b == text.as_bytes());
        if !same {
            let _ = Store::write(&self.db, K_NOTICE, text.as_bytes());
            let _ = self.db.add_notification("runner", text, None, self.now());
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
            "echo \"$HOME|${AGENT_SYNC_FEATURES-unset}|${AGENT_SYNC_KEEP_OLD-unset}\" > \"$HOME/ran\"\n",
        )
        .unwrap();
        std::env::set_var("AGENT_SYNC_FEATURES", "rules");
        std::env::set_var("AGENT_SYNC_KEEP_OLD", "1");
        SystemRunner.install(home.path()).unwrap();
        let got = std::fs::read_to_string(home.path().join("ran")).unwrap();
        assert_eq!(got.trim(), format!("{}|unset|unset", home.path().display()));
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
        let e = SystemRunner.install(home.path()).unwrap_err();
        assert!(e.contains("boom"), "{e}");
    }
}
