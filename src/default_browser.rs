//! Non-intrusive Windows default-browser status check and Default Apps opener (D061).
//!
//! Never writes `UserChoice`, never prompts or nags at startup, and reads HKCU
//! lazily only when the settings page requests shell state or the user clicks
//! the button to open Windows Default Apps.

#[cfg(any(windows, test))]
use crate::installation::Installation;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Default,
    Partial,
    NotDefault,
    NotRegistered,
    #[cfg_attr(target_os = "windows", allow(dead_code))]
    Unsupported,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ViewState {
    pub status: &'static str,
    pub label: &'static str,
    pub hint: &'static str,
    pub can_open_settings: bool,
}

#[cfg(windows)]
fn current_installation() -> Installation {
    crate::core_updates::launcher().map_or(Installation::Regular, Installation::from_launcher)
}

#[cfg(any(windows, test))]
fn classify(
    installation: Installation,
    registered_http: Option<&str>,
    registered_https: Option<&str>,
    http_choice: Option<&str>,
    https_choice: Option<&str>,
) -> Status {
    let is_our_prog_id = |value: &str| {
        value.trim().rsplit_once('.').is_some_and(|(name, kind)| {
            name.eq_ignore_ascii_case(installation.product_key())
                && (kind.eq_ignore_ascii_case("URL") || kind.eq_ignore_ascii_case("HTML"))
        })
    };
    let registered =
        registered_http.is_some_and(is_our_prog_id) && registered_https.is_some_and(is_our_prog_id);
    let http_ok = http_choice.is_some_and(is_our_prog_id);
    let https_ok = https_choice.is_some_and(is_our_prog_id);
    if http_ok && https_ok {
        Status::Default
    } else if !registered {
        Status::NotRegistered
    } else if http_ok || https_ok {
        Status::Partial
    } else {
        Status::NotDefault
    }
}

pub fn view_state(status: Status) -> ViewState {
    match status {
        Status::Default => ViewState {
            status: "default",
            label: crate::i18n::t(
                "ChroMinimum выбран браузером по умолчанию",
                "ChroMinimum is your default browser",
            ),
            hint: crate::i18n::t(
                "Протоколы http и https в Windows закреплены за ChroMinimum.",
                "Windows http and https links are associated with ChroMinimum.",
            ),
            can_open_settings: true,
        },
        Status::Partial => ViewState {
            status: "partial",
            label: crate::i18n::t(
                "ChroMinimum выбран по умолчанию частично",
                "ChroMinimum is partially set as default",
            ),
            hint: crate::i18n::t(
                "За ChroMinimum закреплён только один из протоколов (http или https). Изменить выбор можно в «Приложениях по умолчанию» Windows.",
                "Only one of http or https is associated with ChroMinimum. You can change this in Windows Default Apps.",
            ),
            can_open_settings: true,
        },
        Status::NotDefault => ViewState {
            status: "not_default",
            label: crate::i18n::t(
                "ChroMinimum не выбран браузером по умолчанию",
                "ChroMinimum is not the default browser",
            ),
            hint: crate::i18n::t(
                "При желании вы можете выбрать ChroMinimum для http и https в «Приложениях по умолчанию» Windows.",
                "If you like, you can choose ChroMinimum for http and https in Windows Default Apps.",
            ),
            can_open_settings: true,
        },
        Status::NotRegistered => ViewState {
            status: "not_registered",
            label: crate::i18n::t(
                "ChroMinimum не зарегистрирован для http и https",
                "ChroMinimum is not registered for http and https",
            ),
            hint: crate::i18n::t(
                "Портативная копия не меняет реестр. Чтобы выбирать ChroMinimum в Windows, установите его через установщик.",
                "Portable builds do not modify the registry. To choose ChroMinimum in Windows, install it with the installer.",
            ),
            can_open_settings: true,
        },
        Status::Unsupported => ViewState {
            status: "unsupported",
            label: crate::i18n::t(
                "Настройка браузера по умолчанию доступна в Windows",
                "Default browser settings are available on Windows",
            ),
            hint: "",
            can_open_settings: false,
        },
    }
}

#[cfg(any(windows, test))]
fn settings_uri(installation: Installation, status: Status) -> &'static str {
    match (installation, status) {
        (_, Status::NotRegistered) => "ms-settings:defaultapps",
        (Installation::Regular, _) => "ms-settings:defaultapps?registeredAppUser=ChroMinimum",
        (Installation::Test, _) => {
            "ms-settings:defaultapps?registeredAppUser=ChroMinimumInstallerTest"
        }
    }
}

#[cfg(target_os = "windows")]
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

#[cfg(target_os = "windows")]
fn read_hkcu_string(subkey: &str, value_name: &str) -> Option<String> {
    use windows_sys::Win32::{
        Foundation::ERROR_SUCCESS,
        System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_SZ, RegGetValueW},
    };
    let subkey_w = wide(subkey);
    let value_w = wide(value_name);
    let mut buffer = [0u16; 512];
    let mut size = size_of_val(&buffer) as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey_w.as_ptr(),
            value_w.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut size,
        )
    };
    (status == ERROR_SUCCESS).then(|| {
        let len = (size as usize / 2).saturating_sub(1);
        String::from_utf16_lossy(&buffer[..len])
    })
}

pub fn current_status() -> Status {
    #[cfg(target_os = "windows")]
    {
        let installation = current_installation();
        let key = installation.product_key();
        let capabilities = format!(r"Software\{key}\Capabilities");
        let registered = read_hkcu_string(r"Software\RegisteredApplications", key)
            .is_some_and(|v| v.eq_ignore_ascii_case(&capabilities));
        let (reg_http, reg_https) = if registered {
            let associations = format!(r"{capabilities}\URLAssociations");
            (
                read_hkcu_string(&associations, "http"),
                read_hkcu_string(&associations, "https"),
            )
        } else {
            (None, None)
        };
        let http_choice = read_hkcu_string(
            r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice",
            "ProgId",
        );
        let https_choice = read_hkcu_string(
            r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice",
            "ProgId",
        );
        classify(
            installation,
            reg_http.as_deref(),
            reg_https.as_deref(),
            http_choice.as_deref(),
            https_choice.as_deref(),
        )
    }
    #[cfg(not(target_os = "windows"))]
    {
        Status::Unsupported
    }
}

pub fn current_view() -> ViewState {
    view_state(current_status())
}

pub fn open_system_settings(smoke: bool) -> (bool, &'static str) {
    #[cfg(target_os = "windows")]
    {
        let uri = settings_uri(current_installation(), current_status());
        if smoke {
            return (true, uri);
        }
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
        let op = wide("open");
        let target = wide(uri);
        let rc = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        (rc as isize > 32, uri)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = smoke;
        (false, "")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_covers_default_partial_not_default_and_unregistered() {
        assert_eq!(
            classify(
                Installation::Regular,
                Some("ChroMinimum.URL"),
                Some("ChroMinimum.URL"),
                Some("chrominimum.url"),
                Some("ChroMinimum.URL"),
            ),
            Status::Default
        );
        assert_eq!(
            classify(
                Installation::Regular,
                None,
                None,
                Some("ChroMinimum.URL"),
                Some("ChroMinimum.URL"),
            ),
            Status::Default
        );
        assert_eq!(
            classify(
                Installation::Regular,
                Some("ChroMinimum.URL"),
                Some("ChroMinimum.URL"),
                Some("ChroMinimum.URL"),
                Some("MSEdgeHTM"),
            ),
            Status::Partial
        );
        assert_eq!(
            classify(
                Installation::Regular,
                Some("ChroMinimum.URL"),
                Some("ChroMinimum.URL"),
                Some("MSEdgeHTM"),
                Some("ChromeHTML"),
            ),
            Status::NotDefault
        );
        assert_eq!(
            classify(
                Installation::Regular,
                Some("ChroMinimum.URL"),
                None,
                Some("MSEdgeHTM"),
                Some("ChromeHTML"),
            ),
            Status::NotRegistered
        );
        assert_eq!(
            classify(Installation::Regular, None, None, None, None),
            Status::NotRegistered
        );
    }

    #[test]
    fn test_install_uses_its_own_registration_and_default_apps_page() {
        let test = Some("ChroMinimumInstallerTest.URL");
        let regular = Some("ChroMinimum.URL");
        for (installation, own, other) in [
            (Installation::Test, test, regular),
            (Installation::Regular, regular, test),
        ] {
            assert_eq!(classify(installation, own, own, own, own), Status::Default);
            assert_eq!(
                classify(installation, own, own, own, other),
                Status::Partial
            );
            assert_eq!(
                classify(installation, own, own, other, other),
                Status::NotDefault
            );
            assert_eq!(
                classify(installation, other, other, other, other),
                Status::NotRegistered
            );
        }
        assert_eq!(
            settings_uri(Installation::Test, Status::NotDefault),
            "ms-settings:defaultapps?registeredAppUser=ChroMinimumInstallerTest"
        );
        assert_eq!(
            settings_uri(Installation::Test, Status::NotRegistered),
            "ms-settings:defaultapps"
        );
    }

    #[test]
    fn settings_uri_targets_app_page_when_registered() {
        assert_eq!(
            settings_uri(Installation::Regular, Status::NotRegistered),
            "ms-settings:defaultapps"
        );
        assert_eq!(
            settings_uri(Installation::Regular, Status::NotDefault),
            "ms-settings:defaultapps?registeredAppUser=ChroMinimum"
        );
        assert_eq!(
            settings_uri(Installation::Regular, Status::Default),
            "ms-settings:defaultapps?registeredAppUser=ChroMinimum"
        );
    }
}
