//! Explicit shell file target. Never interpret a filename as browser switches.
use crate::Result;
use std::path::Path;

pub fn file_url(path: &Path) -> Result<String> {
    if !path.is_file()
        || !path.extension().and_then(|s| s.to_str()).is_some_and(|s| {
            ["html", "htm", "pdf"]
                .iter()
                .any(|allowed| s.eq_ignore_ascii_case(allowed))
        })
    {
        return Err("Select an existing HTML or PDF file".into());
    }
    let full = path.canonicalize()?;
    let text = full.to_str().ok_or("File path is not Unicode")?;
    #[cfg(windows)]
    let text = text
        .strip_prefix(r"\\?\UNC\")
        .map(|s| format!(r"\\{s}"))
        .unwrap_or_else(|| text.strip_prefix(r"\\?\").unwrap_or(text).to_owned());
    #[cfg(not(windows))]
    let text = text.to_owned();
    let text = text.replace('\\', "/");
    let prefix = if text.starts_with("//") {
        "file:"
    } else if text.starts_with('/') {
        "file://"
    } else {
        "file:///"
    };
    let mut url = prefix.to_owned();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"/-._~:".contains(&byte) {
            url.push(byte as char);
        } else {
            use std::fmt::Write;
            write!(url, "%{byte:02X}")?;
        }
    }
    Ok(url)
}

pub fn web_url(raw: &str) -> Result<String> {
    if raw.chars().any(|c| c.is_ascii_control()) {
        return Err("Invalid URL".into());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.chars().any(char::is_whitespace) {
        return Err("Invalid URL".into());
    }
    let after_scheme = if trimmed
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
    {
        &trimmed[8..]
    } else if trimmed
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
    {
        &trimmed[7..]
    } else {
        return Err("Only http:// and https:// URLs are allowed".into());
    };
    let host = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    if host.is_empty() {
        return Err("URL host is missing".into());
    }
    Ok(trimmed.to_owned())
}

pub fn browser_args(args: &[String]) -> Result<Vec<String>> {
    let open_count = args.iter().filter(|arg| arg.as_str() == "--open").count();
    let open_url_count = args
        .iter()
        .filter(|arg| arg.as_str() == "--open-url")
        .count();
    if open_count + open_url_count == 0 {
        return Ok(args.to_vec());
    }
    if open_count + open_url_count != 1
        || args
            .iter()
            .any(|arg| arg == "--url" || arg.starts_with("--url="))
    {
        return Err("Pass one target without --url".into());
    }
    if let Some(index) = args.iter().position(|arg| arg == "--open") {
        let path = args.get(index + 1).ok_or("File target missing")?;
        let url = file_url(Path::new(path))?;
        let mut result = args[..index].to_vec();
        result.push(format!("--url={url}"));
        result.extend_from_slice(&args[index + 2..]);
        return Ok(result);
    }
    let index = args
        .iter()
        .position(|arg| arg == "--open-url")
        .expect("checked count");
    let raw_url = args.get(index + 1).ok_or("URL target missing")?;
    let url = web_url(raw_url)?;
    let mut result = args[..index].to_vec();
    result.push(format!("--url={url}"));
    result.extend_from_slice(&args[index + 2..]);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shell_file_is_encoded_and_never_becomes_switches() {
        let dir = std::env::temp_dir().join(format!("cm-open-file-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("Файл #100% --test.HTML");
        std::fs::write(&file, b"test").unwrap();
        let args = browser_args(&[
            "--smoke-test".into(),
            "--open".into(),
            file.to_str().unwrap().into(),
        ])
        .unwrap();
        assert_eq!(args.len(), 2);
        assert!(args[1].starts_with("--url=file:///"));
        assert!(args[1].ends_with("%D0%A4%D0%B0%D0%B9%D0%BB%20%23100%25%20--test.HTML"));
        assert!(browser_args(&["--open".into()]).is_err());
        assert!(
            browser_args(&[
                "--open".into(),
                file.to_str().unwrap().into(),
                "--url=about:blank".into()
            ])
            .is_err()
        );
        let bad = dir.join("bad.exe");
        std::fs::write(&bad, b"test").unwrap();
        assert!(file_url(&bad).is_err());
        std::fs::remove_file(file).unwrap();
        std::fs::remove_file(bad).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn open_url_allows_only_http_and_https_targets() {
        let args = browser_args(&[
            "--smoke-test".into(),
            "--open-url".into(),
            "https://example.com/path?a=1#frag".into(),
        ])
        .unwrap();
        assert_eq!(
            args,
            vec!["--smoke-test", "--url=https://example.com/path?a=1#frag"]
        );
        assert_eq!(
            web_url("HTTP://localhost:8080/ok").unwrap(),
            "HTTP://localhost:8080/ok"
        );
        for bad in [
            "",
            "file:///C:/x.html",
            "javascript:alert(1)",
            "chrome://settings",
            "--smoke-test",
            "https:///missing-host",
            "https://example.com/a b",
            "https://example.com/\n",
        ] {
            assert!(web_url(bad).is_err(), "{bad}");
        }
        assert!(browser_args(&["--open-url".into()]).is_err());
        assert!(
            browser_args(&[
                "--open".into(),
                "a.html".into(),
                "--open-url".into(),
                "https://example.com".into()
            ])
            .is_err()
        );
        assert!(
            browser_args(&[
                "--open-url".into(),
                "https://example.com".into(),
                "--url=about:blank".into()
            ])
            .is_err()
        );
    }
}
