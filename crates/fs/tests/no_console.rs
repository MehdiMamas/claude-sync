//! No child process of the Windows app or CLI may open a console window (#178, #247). Every
//! spawn goes through `claude_sync_fs::command`, which sets `CREATE_NO_WINDOW`; clippy's
//! `disallowed-methods` (clippy.toml) refuses `std::process::Command::new`, and this text scan
//! also catches any other `Command::new(` (tokio, an alias) outside the allowed sites.
use std::path::{Path, PathBuf};

/// The only raw spawns: (file, text on the spawn line).
const ALLOWED: [(&str, &str); 2] = [
    // the helper itself
    (
        "crates/fs/src/lib.rs",
        "std::process::Command::new(program)",
    ),
    // The setup chat of `claude-sync packs setup` runs `claude` in the caller's own console
    // (inherited, interactive), so it must not get CREATE_NO_WINDOW.
    (
        "crates/cli/src/run.rs",
        "std::process::Command::new(&claude)",
    ),
];

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if p.is_dir() {
            if name != "target" && name != "tests" && name != "node_modules" {
                rust_files(&p, out);
            }
        } else if name.ends_with(".rs") {
            out.push(p);
        }
    }
}

/// Raw spawns in `text` (the file `rel`): `file:line` each.
fn offenders(rel: &str, text: &str) -> Vec<String> {
    text.lines()
        .enumerate()
        .filter(|(_, l)| {
            (l.contains("Command::new(") || l.contains("clippy::disallowed_methods"))
                && !l.trim_start().starts_with("//")
        })
        // the clippy allow is only for the allowed sites too
        .filter(|(_, l)| {
            !ALLOWED.iter().any(|(f, p)| {
                *f == rel && (l.contains(p) || l.contains("allow(clippy::disallowed_methods)"))
            })
        })
        .map(|(i, _)| format!("{rel}:{}", i + 1))
        .collect()
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap()
}

#[test]
fn every_spawn_hides_its_console_window() {
    let root = repo_root();
    let mut files = Vec::new();
    rust_files(&root.join("crates"), &mut files);
    rust_files(&root.join("app/src-tauri/src"), &mut files);
    assert!(files.len() > 20, "scan found only {} files", files.len());
    let mut bad = Vec::new();
    for f in files {
        let rel = f
            .strip_prefix(&root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        bad.extend(offenders(&rel, &std::fs::read_to_string(&f).unwrap()));
    }
    assert!(
        bad.is_empty(),
        "raw spawns, use claude_sync_fs::command (a console window flashes on Windows): {bad:?}"
    );
}

#[test]
fn command_sets_create_no_window() {
    let text = std::fs::read_to_string(repo_root().join("crates/fs/src/lib.rs")).unwrap();
    let start = text.find("pub fn command(").expect("command");
    assert!(
        text[start..].contains("creation_flags(0x0800_0000)"),
        "command must set CREATE_NO_WINDOW"
    );
}

#[test]
fn the_scan_catches_a_raw_spawn() {
    // #247: a raw spawn next to a hidden one was missed by the old 12-line window.
    let bad = "fn f() {
    let o = std::process::Command::new(\"tailscale\").output();
    let c = claude_sync_fs::command(\"ssh-keygen\");
}
";
    assert_eq!(
        offenders("crates/fs/src/x.rs", bad),
        ["crates/fs/src/x.rs:2"]
    );
    let tokio = "let c = tokio::process::Command::new(\"x\");";
    assert_eq!(
        offenders("crates/fs/src/x.rs", tokio),
        ["crates/fs/src/x.rs:1"]
    );
    let allow = "#[allow(clippy::disallowed_methods)]";
    assert_eq!(
        offenders("crates/fs/src/x.rs", allow),
        ["crates/fs/src/x.rs:1"]
    );
    assert!(offenders("crates/cli/src/run.rs", allow).is_empty());
    let ok = bad.replace("std::process::Command::new", "claude_sync_fs::command");
    assert!(offenders("crates/fs/src/x.rs", &ok).is_empty());
}
