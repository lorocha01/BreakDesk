//! Which site a browser window is showing: only the main address ("youtube.com"), never the page,
//! the search or the text being typed. Private windows give nothing.

/// Fits in the answers of the time of use.
const SITE_MAX: usize = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Browser {
    Chrome,
    Edge,
    Firefox,
}

impl Browser {
    /// `exe`: file name in lower case.
    pub fn of(exe: &str) -> Option<Self> {
        match exe {
            "chrome.exe" => Some(Self::Chrome),
            "msedge.exe" => Some(Self::Edge),
            "firefox.exe" => Some(Self::Firefox),
            _ => None,
        }
    }

    /// How this browser writes, in its own list, "this site and everything inside it".
    pub fn rule_for(self, site: &str) -> String {
        let number = site.parse::<std::net::Ipv4Addr>().is_ok();
        match self {
            Self::Chrome | Self::Edge => site.into(),
            Self::Firefox if number => format!("*://{site}/*"),
            Self::Firefox => format!("*://*.{site}/*"),
        }
    }

    /// Whether the name of the window says that it is an ordinary one. The mark of a private
    /// window is told by its place, because the words change with the language; a name that is not
    /// recognized counts as private.
    pub fn is_ordinary(self, window: &str) -> bool {
        let name = window.to_lowercase().replace('\u{200b}', "");
        let after = |own: &str| name.rfind(own).map(|i| name[i + own.len()..].trim());
        // "Page - Google Chrome (Incognito)"; a profile comes as " - Name".
        let unmarked = |own: &str| {
            after(own).is_some_and(|rest| {
                let channel = ["beta", "dev", "canary"]
                    .iter()
                    .find_map(|c| rest.strip_prefix(c))
                    .unwrap_or(rest);
                !channel.trim_start().starts_with('(')
            })
        };
        match self {
            Self::Chrome => unmarked("google chrome"),
            // "Page - [InPrivate] - Microsoft Edge" too, in every language.
            Self::Edge => unmarked("microsoft edge") && !name.contains("inprivate"),
            // "Page — Mozilla Firefox Private Browsing"
            Self::Firefox => after("mozilla firefox") == Some(""),
        }
    }
}

/// Address to block, with everything inside it. `None` if it is not a site, or if it would take
/// half of the internet with it ("com.br").
pub fn to_block(text: &str) -> Option<String> {
    const SHARED: [&str; 14] = [
        "com", "net", "org", "gov", "edu", "mil", "co", "ac", "or", "ne", "go", "ind", "adv",
        "blog",
    ];
    let site = site_of(text).filter(|s| s.is_ascii())?;
    let shared = match site.split_once('.') {
        Some((first, last)) => last.len() == 2 && SHARED.contains(&first),
        None => true,
    };
    (!shared).then_some(site)
}

/// Main address of what the address bar shows; `None` for the browser's own pages, files and
/// anything that is not a site.
pub fn site_of(address: &str) -> Option<String> {
    let address = address.trim();
    let rest = match address.split_once("://") {
        Some(("http" | "https", rest)) => rest,
        Some((scheme, _))
            if scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-') =>
        {
            return None
        }
        _ => address,
    };
    let host = rest.split(['/', '?', '#', '\\']).next()?;
    let host = match host.split_once(':') {
        Some((h, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => h,
        Some(_) => return None,
        None => host,
    };
    let host = host.trim_end_matches('.').to_lowercase();
    if host.parse::<std::net::Ipv4Addr>().is_ok() {
        return Some(host);
    }
    let labels: Vec<&str> = host.split('.').collect();
    let fine = |l: &&str| {
        !l.is_empty()
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.chars()
                .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
    };
    let last = labels.last()?;
    let real_end = last.starts_with("xn--")
        || (last.chars().count() >= 2 && last.chars().all(char::is_alphabetic));
    if labels.len() < 2 || host.len() > 253 || !labels.iter().all(fine) || !real_end {
        return None;
    }
    let host = match host.strip_prefix("www.") {
        Some(short) if short.contains('.') => short,
        _ => &host,
    };
    // The end is what identifies it.
    let mut from = host.len().saturating_sub(SITE_MAX);
    while !host.is_char_boundary(from) {
        from += 1;
    }
    Some(host[from..].into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_the_main_address() {
        for (shown, site) in [
            ("https://www.youtube.com/watch?v=abc", "youtube.com"),
            ("youtube.com/results?search_query=segredo", "youtube.com"),
            (
                "Docs.Google.com/document/d/1?x=https://b.com",
                "docs.google.com",
            ),
            ("google.com?q=a", "google.com"),
            (
                "sistema.empresa.com.br:8443/login",
                "sistema.empresa.com.br",
            ),
            ("192.168.0.10:8080/erp", "192.168.0.10"),
            ("ação.com.br", "ação.com.br"),
            ("exemplo.xn--p1ai/", "exemplo.xn--p1ai"),
            ("www.com.br", "com.br"),
            ("a.com./x", "a.com"),
        ] {
            assert_eq!(site_of(shown).as_deref(), Some(site), "{shown}");
        }
    }

    #[test]
    fn what_is_not_a_site_gives_nothing() {
        for shown in [
            "",
            "  ",
            "chrome://settings",
            "edge://newtab",
            "about:blank",
            "file:///C:/Users/ana/notas.html",
            "view-source:https://a.com",
            "chrome-extension://abc/x.html",
            r"C:\Users\ana\contrato.pdf",
            "melhor notebook 2026",
            "youtube.com videos",
            "senha123",
            "3.14",
            "ana@empresa.com",
            "https://ana:segredo@empresa.com/",
            "[::1]:80",
            "localhost:3000",
            "a..com",
            "-a.com",
            "data:text/html,oi",
        ] {
            assert_eq!(site_of(shown), None, "{shown}");
        }
    }

    #[test]
    fn blocks_sites_and_never_a_whole_country() {
        for (text, site) in [
            ("https://www.YouTube.com/watch?v=1", Some("youtube.com")),
            ("g1.globo.com", Some("g1.globo.com")),
            ("192.168.0.10", Some("192.168.0.10")),
            ("t.co", Some("t.co")),
            ("com.br", None),
            ("www.gov.br", None),
            ("com", None),
            ("*", None),
            ("ação.com.br", None),
            ("a.com b.com", None),
        ] {
            assert_eq!(to_block(text).as_deref(), site, "{text}");
        }
        assert_eq!(Browser::Edge.rule_for("a.com"), "a.com");
        assert_eq!(Browser::Firefox.rule_for("a.com"), "*://*.a.com/*");
        assert_eq!(Browser::Firefox.rule_for("10.0.0.1"), "*://10.0.0.1/*");
    }

    #[test]
    fn a_very_long_address_keeps_its_end() {
        let site = site_of(&format!(
            "{}.{}.empresa.com.br",
            "é".repeat(30),
            "b".repeat(60)
        ))
        .unwrap();
        assert!(site.len() <= SITE_MAX && site.ends_with("b.empresa.com.br"));
    }

    #[test]
    fn private_windows_are_told_apart_in_any_language() {
        use Browser::*;
        for (b, name, ordinary) in [
            (Chrome, "Vídeos - Google Chrome", true),
            (Chrome, "Vídeos - Google Chrome (Modo anônimo)", false),
            (Edge, "Vídeos - Microsoft Edge", true),
            (Edge, "Vídeos — Microsoft Edge (InPrivate)", false),
            (Edge, "Vídeos - Microsoft Edge (外)", false),
            (Chrome, "Vídeos - Google Chrome - Ana (Trabalho)", true),
            (Chrome, "Vídeos - Google Chrome (Anônima)", false),
            (Chrome, "Videos - Google Chrome Beta (Incognito)", false),
            (
                Chrome,
                "Baixar Google Chrome (grátis) - Google Chrome",
                true,
            ),
            (Chrome, "Vídeos", false),
            (Edge, "Vídeos - Pessoal — Microsoft\u{200b} Edge", true),
            (Edge, "Vídeos - [InPrivate] - Microsoft\u{200b} Edge", false),
            (Firefox, "Vídeos — Mozilla Firefox", true),
            (Firefox, "Mozilla Firefox", true),
            (
                Firefox,
                "Vídeos — Mozilla Firefox Navegação privativa",
                false,
            ),
            (Firefox, "Vídeos", false),
        ] {
            assert_eq!(b.is_ordinary(name), ordinary, "{name}");
        }
    }
}
