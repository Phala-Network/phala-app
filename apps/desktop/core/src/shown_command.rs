//! The command name that messages tell users to run.

use std::{
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
};

use crate::{
    distribution::{CLI, PHALA_AI},
    updates,
};

/// `phala-ai`, or `private-ai-proxy` where `phala-ai` starts another program.
///
/// Like GitHub CLI's `executable()`, this resolves what the name on `PATH`
/// runs. The service and the desktop app may have a shorter `PATH` than the
/// user's terminal, so without a match there it checks the directory the
/// installer uses by default.
pub fn shown_command() -> &'static str {
    // The shell, or the npm launcher, already ran this process by that name.
    if std::env::args_os().next().as_deref() == Some(OsStr::new(PHALA_AI)) {
        return PHALA_AI;
    }
    let Ok(executable) = std::env::current_exe().and_then(std::fs::canonicalize) else {
        return PHALA_AI;
    };
    let default = if cfg!(unix) {
        crate::paths::home_dir().ok()
    } else {
        None
    };
    let directories: Vec<_> = path_directories(std::env::var_os("PATH"))
        .into_iter()
        .chain(default.map(|home| home.join(".local/bin")))
        .collect();
    name(taken(&directories, &executable))
}

pub fn name(taken: bool) -> &'static str {
    if taken {
        CLI
    } else {
        PHALA_AI
    }
}

/// Whether the first `phala-ai` on `path` is not the one of the installation
/// that holds `executable`.
pub fn taken_on_path(path: Option<&OsStr>, executable: &Path) -> bool {
    taken(&path_directories(path.map(OsStr::to_owned)), executable)
}

fn path_directories(path: Option<OsString>) -> Vec<PathBuf> {
    path.iter().flat_map(std::env::split_paths).collect()
}

fn taken(directories: &[PathBuf], executable: &Path) -> bool {
    updates::tool_on_path(directories, PHALA_AI, cfg!(windows))
        .is_some_and(|found| !runs_installation(&found, executable))
}

fn runs_installation(found: &Path, executable: &Path) -> bool {
    let Ok(target) = found.canonicalize() else {
        return false;
    };
    let cli = executable.with_file_name(format!("{CLI}{}", std::env::consts::EXE_SUFFIX));
    if target == cli {
        return true;
    }
    // The `.cmd` shim beside the Windows executable.
    if cfg!(windows) && target.parent() == cli.parent() {
        return std::fs::read(&target).is_ok_and(|shim| shim == crate::distribution::ALIAS_SHIM);
    }
    updates::node_wrapper(executable).is_some_and(|wrapper| target.starts_with(wrapper))
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::symlink;

    use super::*;

    #[test]
    fn the_first_phala_ai_on_path_decides() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let directory = |name: &str| {
            let directory = root.join(name);
            fs::create_dir_all(&directory).unwrap();
            directory
        };
        let (app, ours, other, empty) = (
            directory("app"),
            directory("ours"),
            directory("other"),
            directory("empty"),
        );
        let cli = app.join(CLI);
        fs::write(&cli, b"cli").unwrap();
        symlink(&cli, ours.join(PHALA_AI)).unwrap();
        fs::write(other.join(PHALA_AI), b"other").unwrap();

        // The service names its sibling CLI.
        for executable in [cli.clone(), app.join("private-ai-proxy-service")] {
            let shown = |directories: &[&PathBuf]| {
                let path = std::env::join_paths(directories).unwrap();
                name(taken_on_path(Some(&path), &executable))
            };
            assert_eq!(shown(&[&empty, &ours, &other]), PHALA_AI);
            assert_eq!(shown(&[&empty, &other, &ours]), CLI);
            assert_eq!(shown(&[&empty]), PHALA_AI);
        }
    }

    #[test]
    fn a_node_launcher_belongs_to_its_package() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let modules = root.join("lib/node_modules");
        let launcher = modules.join("private-ai-proxy/bin/phala-ai.cjs");
        let vendor = modules.join("private-ai-proxy-linux-x64/vendor");
        fs::create_dir_all(launcher.parent().unwrap()).unwrap();
        fs::create_dir_all(&vendor).unwrap();
        fs::write(modules.join("private-ai-proxy/package.json"), "{}").unwrap();
        fs::write(&launcher, "").unwrap();
        let bin = root.join("bin");
        fs::create_dir(&bin).unwrap();
        symlink(&launcher, bin.join(PHALA_AI)).unwrap();
        assert!(!taken(&[bin], &vendor.join("private-ai-proxy-service")));
    }
}
