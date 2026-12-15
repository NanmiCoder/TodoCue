//! Which data directory this launch runs on.

use crate::*;

pub(crate) fn explicit_home() -> Option<PathBuf> {
    #[cfg(not(windows))]
    {
        let args: Vec<_> = std::env::args().collect();
        if let Some(pair) = args.windows(2).find(|pair| pair[0] == "--home") {
            return Some(PathBuf::from(&pair[1]));
        }
    }
    std::env::var_os("TODOCUE_HOME").map(PathBuf::from)
}

pub(crate) fn home() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        let profile = bundled_macos_runtime()
            .then(macos_home::profile_path)
            .flatten();
        macos_home::resolve_launch_home(
            explicit_home(),
            profile.as_deref(),
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .expect("User home directory")
                .join(".todocue"),
            std::env::temp_dir().join("todocue-desktop-development"),
            bundled_macos_runtime(),
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(value) = explicit_home() {
            return value;
        }
        #[cfg(windows)]
        if !cfg!(debug_assertions) {
            if let Some(profile) = std::env::var_os("USERPROFILE") {
                return PathBuf::from(profile).join(".todocue");
            }
        }
        // Preview builds never attach to or create the user's production task database.
        std::env::temp_dir().join("todocue-desktop-development")
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn bundled_macos_runtime() -> bool {
    !cfg!(debug_assertions)
        && std::env::current_exe()
            .ok()
            .and_then(|exe| {
                exe.parent()?
                    .parent()
                    .map(|contents| contents.join("Resources/runtime/bin/node"))
            })
            .is_some_and(|node| node.is_file())
}
