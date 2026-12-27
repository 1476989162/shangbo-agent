//! 工作区 Git 变更快照与安全回滚（移植自 Electron `src/main/git/diffRollback.ts`）。
//!
//! - `get_workspace_diff`：分支名 + `git status --porcelain=v1 -uall` 解析出的文件变更列表
//!   （状态 / 是否暂存 / 增删行数）+ 截断后的 unified diff（默认 128 KiB）；
//! - `rollback_workspace_files`：严格校验路径边界（拒绝越界与 `.git`）→ `git stash create` 生成无副作用备份 SHA →
//!   `git checkout -- <paths>` 恢复已跟踪文件 → 仅在显式允许时删除明确列出的未跟踪文件（绝不执行 `git clean`）。

use std::path::{Component, Path, PathBuf};
use std::process::Command;

pub const DEFAULT_MAX_PATCH_BYTES: usize = 128 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitFileChange {
    pub path: String,
    /// untracked / added / deleted / renamed / modified
    pub status: String,
    pub staged: bool,
    pub insertions: i64,
    pub deletions: i64,
}

impl GitFileChange {
    /// 状态徽标字符（对齐 Electron `statusBadge`）。
    pub fn badge(&self) -> &'static str {
        match self.status.as_str() {
            "untracked" => "?",
            "added" => "A",
            "deleted" => "D",
            "renamed" => "R",
            _ => "M",
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct WorkspaceDiff {
    pub is_git_repo: bool,
    pub branch: String,
    pub clean: bool,
    pub files: Vec<GitFileChange>,
    pub patch: String,
    pub truncated: bool,
}

#[derive(Clone, Debug, Default)]
pub struct RollbackResult {
    pub ok: bool,
    pub restored_files: Vec<String>,
    pub removed_untracked: Vec<String>,
    pub backup_ref: Option<String>,
    pub error: Option<String>,
}

fn run_git(wd: &str, args: &[&str]) -> (bool, String, String) {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(wd)
        .arg("-c")
        .arg("core.quotePath=false")
        .args(args);
    match crate::proc::run_command(cmd, std::time::Duration::from_secs(30), None, 2 * 1024 * 1024) {
        Ok(o) if o.timed_out => (false, o.stdout, "git 命令执行超时".to_string()),
        Ok(o) => (o.success, o.stdout, o.stderr),
        Err(e) => (false, String::new(), format!("执行 git 失败：{e}")),
    }
}

/// 读取仓库真实本地分支列表（`git branch --format=%(refname:short)`）。
pub fn list_branches(wd: &str) -> Vec<String> {
    if wd.trim().is_empty() {
        return Vec::new();
    }
    let (ok, out, _err) = run_git(wd, &["branch", "--format=%(refname:short)"]);
    if !ok {
        return Vec::new();
    }
    out.lines()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// 切换到指定本地分支（`git switch`；工作区有冲突时 git 自身拒绝并返回错误原文）。
pub fn switch_branch(wd: &str, branch: &str) -> Result<String, String> {
    let (ok, out, err) = run_git(wd, &["switch", branch]);
    if ok {
        Ok(out.trim().to_string())
    } else {
        Err(err.trim().to_string())
    }
}

/// 校验并规范化仓库内相对路径（正斜杠）。拦截空路径、绝对路径、`..` 与 `.git` 目录。
pub fn sanitize_repo_relative_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let normalized = trimmed.replace('\\', "/");
    let path = Path::new(&normalized);
    if path.is_absolute() || normalized.starts_with('/') {
        return None;
    }
    let mut parts: Vec<String> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Normal(part) => {
                let s = part.to_string_lossy().to_string();
                if s.eq_ignore_ascii_case(".git") {
                    return None;
                }
                parts.push(s);
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

fn parse_porcelain_status(xy: &str) -> (&'static str, bool) {
    let mut chars = xy.chars();
    let x = chars.next().unwrap_or(' ');
    let y = chars.next().unwrap_or(' ');
    if x == '?' && y == '?' {
        return ("untracked", false);
    }
    let staged = x != ' ' && x != '?';
    let code = if y != ' ' { y } else { x };
    let status = match code {
        'A' => "added",
        'D' => "deleted",
        'R' => "renamed",
        _ => "modified",
    };
    (status, staged)
}

fn parse_numstat(output: &str) -> std::collections::HashMap<String, (i64, i64)> {
    let mut map = std::collections::HashMap::new();
    for line in output.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.splitn(3, '\t');
        let (Some(ins), Some(del), Some(path)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let ins = if ins.trim() == "-" { 0 } else { ins.trim().parse::<i64>().unwrap_or(0) };
        let del = if del.trim() == "-" { 0 } else { del.trim().parse::<i64>().unwrap_or(0) };
        let path = path.trim().trim_matches('"').replace('\\', "/");
        map.insert(path, (ins, del));
    }
    map
}

fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

/// 读取工作区结构化 Git 变更快照（对齐 Electron `getWorkspaceDiff`）。
pub fn get_workspace_diff(working_dir: &str, max_patch_bytes: usize) -> WorkspaceDiff {
    let wd = working_dir.trim();
    if wd.is_empty() || !Path::new(wd).is_dir() {
        return WorkspaceDiff { clean: true, ..Default::default() };
    }
    let (ok, out, _) = run_git(wd, &["rev-parse", "--is-inside-work-tree"]);
    if !ok || out.trim() != "true" {
        return WorkspaceDiff { clean: true, ..Default::default() };
    }
    let (branch_ok, branch_out, _) = run_git(wd, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let branch = if branch_ok { branch_out.trim().to_string() } else { String::new() };
    let (head_ok, _, _) = run_git(wd, &["rev-parse", "--verify", "HEAD"]);

    let (_, status_out, _) = run_git(wd, &["status", "--porcelain=v1", "-uall"]);
    let mut numstat_args: Vec<&str> = vec!["diff", "--numstat"];
    if head_ok {
        numstat_args.push("HEAD");
    }
    let (_, numstat_out, _) = run_git(wd, &numstat_args);
    let numstats = parse_numstat(&numstat_out);

    let mut files: Vec<GitFileChange> = Vec::new();
    for raw_line in status_out.lines() {
        if raw_line.chars().count() < 4 {
            continue;
        }
        let chars: Vec<char> = raw_line.chars().collect();
        let xy: String = chars[..2].iter().collect();
        let mut file_path: String = chars[3..].iter().collect();
        file_path = file_path.trim().to_string();
        if let Some(idx) = file_path.find(" -> ") {
            file_path = file_path[idx + 4..].trim().to_string();
        }
        if file_path.starts_with('"') && file_path.ends_with('"') && file_path.len() >= 2 {
            file_path = file_path[1..file_path.len() - 1].to_string();
        }
        let normalized = file_path.replace('\\', "/");
        let (status, staged) = parse_porcelain_status(&xy);
        let (insertions, deletions) = numstats.get(&normalized).copied().unwrap_or((0, 0));
        files.push(GitFileChange {
            path: normalized,
            status: status.to_string(),
            staged,
            insertions,
            deletions,
        });
    }

    let mut patch_args: Vec<&str> = vec!["diff", "--unified=3"];
    if head_ok {
        patch_args.push("HEAD");
    }
    let (_, patch_out, _) = run_git(wd, &patch_args);
    let max_bytes = max_patch_bytes.max(1024);
    let (patch, truncated) = truncate_utf8_bytes(&patch_out, max_bytes);

    WorkspaceDiff {
        is_git_repo: true,
        branch,
        clean: files.is_empty(),
        files,
        patch,
        truncated,
    }
}

/// 安全回滚工作区变更（对齐 Electron `rollbackWorkspaceFiles`）：
/// 1. 校验路径边界，拒绝越界路径与 `.git`；
/// 2. 回滚前 `git stash create` 生成无副作用备份 SHA（不污染 stash 列表，可 `git stash apply <sha>` 找回）；
/// 3. 仅恢复已跟踪文件；未跟踪文件只在 `include_untracked == true` 且显式列出时删除。
pub fn rollback_workspace_files(
    working_dir: &str,
    files: &[String],
    include_untracked: bool,
    create_backup: bool,
) -> RollbackResult {
    let wd = working_dir.trim();
    if wd.is_empty() || !Path::new(wd).is_dir() {
        return RollbackResult {
            ok: false,
            error: Some("未绑定工作区目录".into()),
            ..Default::default()
        };
    }
    let (ok, out, _) = run_git(wd, &["rev-parse", "--is-inside-work-tree"]);
    if !ok || out.trim() != "true" {
        return RollbackResult {
            ok: false,
            error: Some("当前目录不是 Git 仓库".into()),
            ..Default::default()
        };
    }

    let mut sanitized: Vec<String> = Vec::new();
    for f in files {
        match sanitize_repo_relative_path(f) {
            Some(clean) => sanitized.push(clean),
            None => {
                return RollbackResult {
                    ok: false,
                    error: Some(format!("拒绝非法或越界路径：{f}")),
                    ..Default::default()
                };
            }
        }
    }

    let snapshot = get_workspace_diff(wd, 1024);
    let untracked: std::collections::HashSet<String> = snapshot
        .files
        .iter()
        .filter(|f| f.status == "untracked")
        .map(|f| f.path.clone())
        .collect();
    let tracked_dirty: Vec<String> = snapshot
        .files
        .iter()
        .filter(|f| f.status != "untracked")
        .map(|f| f.path.clone())
        .collect();

    let mut backup_ref: Option<String> = None;
    if create_backup && !tracked_dirty.is_empty() {
        let (ok, out, _) = run_git(wd, &["stash", "create", "shangbo-rollback-backup"]);
        if ok && !out.trim().is_empty() {
            backup_ref = Some(out.trim().to_string());
        }
    }

    let mut restored: Vec<String> = Vec::new();
    let mut removed: Vec<String> = Vec::new();

    let (head_ok, _, _) = run_git(wd, &["rev-parse", "--verify", "HEAD"]);
    let staged_added: std::collections::HashSet<String> = snapshot
        .files
        .iter()
        .filter(|f| f.staged && f.status == "added")
        .map(|f| f.path.clone())
        .collect();

    if sanitized.is_empty() {
        if !tracked_dirty.is_empty() {
            if head_ok {
                let (ok_reset, _, err_reset) = run_git(wd, &["reset", "-q", "HEAD", "--", "."]);
                if !ok_reset {
                    return RollbackResult {
                        ok: false,
                        backup_ref,
                        error: Some(format!("取消暂存失败：{}", err_reset.trim())),
                        ..Default::default()
                    };
                }
            }
            let (ok, _, err) = run_git(wd, &["checkout", "--", "."]);
            if !ok {
                return RollbackResult {
                    ok: false,
                    backup_ref,
                    error: Some(format!("回滚失败：{}", err.trim())),
                    ..Default::default()
                };
            }
            restored = tracked_dirty;
        }
        return RollbackResult {
            ok: true,
            restored_files: restored,
            removed_untracked: removed,
            backup_ref,
            error: None,
        };
    }

    let tracked_targets: Vec<String> = sanitized
        .iter()
        .filter(|f| !untracked.contains(*f))
        .cloned()
        .collect();
    let mut untracked_targets: Vec<String> = sanitized
        .iter()
        .filter(|f| untracked.contains(*f))
        .cloned()
        .collect();

    if !tracked_targets.is_empty() {
        if head_ok {
            let mut reset_args: Vec<&str> = vec!["reset", "-q", "HEAD", "--"];
            for t in &tracked_targets {
                reset_args.push(t.as_str());
            }
            let (ok_reset, _, err_reset) = run_git(wd, &reset_args);
            if !ok_reset {
                return RollbackResult {
                    ok: false,
                    backup_ref,
                    error: Some(format!("取消暂存失败：{}", err_reset.trim())),
                    ..Default::default()
                };
            }
        }
        let checkout_targets: Vec<String> = tracked_targets
            .iter()
            .filter(|t| !staged_added.contains(*t))
            .cloned()
            .collect();
        let added_targets: Vec<String> = tracked_targets
            .iter()
            .filter(|t| staged_added.contains(*t))
            .cloned()
            .collect();
        if !checkout_targets.is_empty() {
            let mut args: Vec<&str> = vec!["checkout", "--"];
            for t in &checkout_targets {
                args.push(t.as_str());
            }
            let (ok, _, err) = run_git(wd, &args);
            if !ok {
                return RollbackResult {
                    ok: false,
                    backup_ref,
                    error: Some(format!("恢复已跟踪文件失败：{}", err.trim())),
                    ..Default::default()
                };
            }
            restored.extend(checkout_targets);
        }
        if !added_targets.is_empty() {
            restored.extend(added_targets.iter().cloned());
            if include_untracked {
                untracked_targets.extend(added_targets);
            }
        }
    }

    if include_untracked && !untracked_targets.is_empty() {
        let root = PathBuf::from(wd);
        for rel in &untracked_targets {
            let abs = root.join(rel);
            if abs.is_file() {
                if let Err(e) = std::fs::remove_file(&abs) {
                    return RollbackResult {
                        ok: false,
                        restored_files: restored,
                        removed_untracked: removed,
                        backup_ref,
                        error: Some(format!("删除未跟踪文件失败（{rel}）：{e}")),
                    };
                }
                removed.push(rel.clone());
            } else if abs.is_dir() {
                // 未跟踪目录（-uall 下通常不会出现）；保守跳过，避免误删整目录。
                continue;
            }
        }
    }

    RollbackResult {
        ok: true,
        restored_files: restored,
        removed_untracked: removed,
        backup_ref,
        error: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_rejects_traversal_absolute_and_git_dir() {
        assert_eq!(sanitize_repo_relative_path("src/main.rs").as_deref(), Some("src/main.rs"));
        assert_eq!(sanitize_repo_relative_path("./a\\b.txt").as_deref(), Some("a/b.txt"));
        assert!(sanitize_repo_relative_path("../secret").is_none());
        assert!(sanitize_repo_relative_path("C:\\Windows\\win.ini").is_none());
        assert!(sanitize_repo_relative_path("/etc/passwd").is_none());
        assert!(sanitize_repo_relative_path(".git/config").is_none());
        assert!(sanitize_repo_relative_path("sub/.git/HEAD").is_none());
        assert!(sanitize_repo_relative_path("").is_none());
    }

    #[test]
    fn porcelain_status_and_numstat_parse() {
        assert_eq!(parse_porcelain_status("??"), ("untracked", false));
        assert_eq!(parse_porcelain_status(" M"), ("modified", false));
        assert_eq!(parse_porcelain_status("M "), ("modified", true));
        assert_eq!(parse_porcelain_status("A "), ("added", true));
        assert_eq!(parse_porcelain_status(" D"), ("deleted", false));
        assert_eq!(parse_porcelain_status("R "), ("renamed", true));
        let stats = parse_numstat("12\t3\tsrc/main.rs\n-\t-\timage.png\n");
        assert_eq!(stats.get("src/main.rs"), Some(&(12, 3)));
        assert_eq!(stats.get("image.png"), Some(&(0, 0)));
    }

    #[test]
    fn truncate_utf8_respects_char_boundaries() {
        let (out, cut) = truncate_utf8_bytes("尚搏Agent", 4);
        assert!(cut);
        assert_eq!(out, "尚");
        let (out, cut) = truncate_utf8_bytes("abc", 10);
        assert!(!cut);
        assert_eq!(out, "abc");
    }

    #[test]
    fn diff_and_rollback_on_temp_repo() {
        let dir = std::env::temp_dir().join(format!("shangbo-git-diff-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let wd = dir.to_string_lossy().to_string();
        let git = |args: &[&str]| {
            let mut c = Command::new("git");
            c.arg("-C").arg(&wd).args(args);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                c.creation_flags(0x0800_0000);
            }
            c.output().unwrap()
        };
        if git(&["init"]).status.code() != Some(0) {
            return; // 环境没有 git 时跳过
        }
        git(&["config", "user.email", "test@example.com"]);
        git(&["config", "user.name", "Test"]);
        std::fs::write(dir.join("tracked.txt"), "hello\n").unwrap();
        git(&["add", "tracked.txt"]);
        git(&["commit", "-m", "init"]);
        std::fs::write(dir.join("tracked.txt"), "changed\n").unwrap();
        std::fs::write(dir.join("untracked.txt"), "new\n").unwrap();

        let diff = get_workspace_diff(&wd, DEFAULT_MAX_PATCH_BYTES);
        assert!(diff.is_git_repo);
        assert!(!diff.clean);
        assert!(diff.files.iter().any(|f| f.path == "tracked.txt" && f.status == "modified"));
        assert!(diff.files.iter().any(|f| f.path == "untracked.txt" && f.status == "untracked"));
        assert!(diff.patch.contains("+changed"));

        // 非法路径整体拒绝
        let bad = rollback_workspace_files(&wd, &["../evil".into()], true, true);
        assert!(!bad.ok);

        // 回滚已跟踪 + 显式删除未跟踪
        let res = rollback_workspace_files(
            &wd,
            &["tracked.txt".into(), "untracked.txt".into()],
            true,
            true,
        );
        assert!(res.ok, "{:?}", res.error);
        assert_eq!(res.restored_files, vec!["tracked.txt".to_string()]);
        assert_eq!(res.removed_untracked, vec!["untracked.txt".to_string()]);
        assert!(res.backup_ref.is_some());
        let restored = std::fs::read_to_string(dir.join("tracked.txt")).unwrap().replace("\r\n", "\n");
        assert_eq!(restored, "hello\n");
        assert!(!dir.join("untracked.txt").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}