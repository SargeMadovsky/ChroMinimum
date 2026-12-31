//! Shared by the Windows launcher and shell. Keep in sync with installer/windows.iss.
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Installation {
    Regular,
    Test,
}

impl Installation {
    pub(crate) fn from_launcher(launcher: &Path) -> Self {
        if launcher
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("chrominimum-installer-test.exe"))
        {
            Self::Test
        } else {
            Self::Regular
        }
    }

    pub(crate) fn product_key(self) -> &'static str {
        match self {
            Self::Regular => "ChroMinimum",
            Self::Test => "ChroMinimumInstallerTest",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installed_data_directory_follows_launcher_filename_only() {
        for (path, expected) in [
            ("chrominimum.exe", "ChroMinimum"),
            ("chrominimum-installer-test.exe/browser.exe", "ChroMinimum"),
            (
                "test/CHROMINIMUM-Installer-Test.EXE",
                "ChroMinimumInstallerTest",
            ),
        ] {
            assert_eq!(
                Installation::from_launcher(Path::new(path)).product_key(),
                expected
            );
        }
    }
}
