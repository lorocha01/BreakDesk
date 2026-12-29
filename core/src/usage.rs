//! How long this computer is used, and in which programs. Only totals per day: no window titles,
//! keys or images. Sites are a separate choice, off until someone turns it on (see `sites`). The Windows service records it (`service/src/usage.rs`), only while the
//! owner of the computer keeps it on, and it leaves the computer only inside a session opened
//! with the permanent password.

use serde::{Deserialize, Serialize};

/// Days answered at once.
pub const WINDOW: usize = 7;
/// Without touching mouse or keyboard for this long, the time no longer counts as use.
pub const IDLE_AFTER_SECS: u64 = 300;
/// The service marks every minute; a longer silence means the computer was off or asleep.
const GAP_MIN: u16 = 3;
const MAX_APPS: usize = 200;
const MAX_PERIODS: usize = 200;
const APPS_ANSWERED: usize = 30;
const MAX_SITES: usize = 300;
const SITES_ANSWERED: usize = 30;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct AppUsage {
    /// File name of the program; empty for the sum of the smallest ones.
    pub exe: String,
    pub name: String,
    pub secs: u32,
    /// Part of `secs` that is also in `sites` (browsers).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub in_sites: u32,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SiteUsage {
    /// Main address ("youtube.com"); empty for the sum of the smallest ones.
    pub site: String,
    pub secs: u32,
}

/// What to start or stop recording.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Track {
    Usage(bool),
    Sites(bool),
}

/// Local date and time of the computer.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct DayUsage {
    /// `AAAA-MM-DD`
    pub day: String,
    pub active: u32,
    /// On, but nobody using it (or locked).
    pub idle: u32,
    /// Seconds of use in each hour.
    pub hours: [u32; 24],
    pub apps: Vec<AppUsage>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sites: Vec<SiteUsage>,
    /// Periods the computer was on: first and last minute of each, since midnight.
    pub on: Vec<(u16, u16)>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct UsageReport {
    pub tracking: bool,
    /// The sites are being recorded too.
    #[serde(default)]
    pub sites: bool,
    pub today: String,
    /// Oldest first, ending on the day asked. Days with nothing recorded come empty.
    pub days: Vec<DayUsage>,
}

impl DayUsage {
    pub fn new(day: &str) -> Self {
        Self {
            day: day.into(),
            ..Default::default()
        }
    }

    pub fn is_empty(&self) -> bool {
        self.active == 0 && self.idle == 0
    }

    /// `app` (file name, readable name): `None` while nobody is using the computer. `site`: the one
    /// open in it, if it is a browser and the sites are being recorded.
    pub fn add(&mut self, hour: usize, secs: u32, app: Option<(&str, &str)>, site: Option<&str>) {
        let Some((exe, name)) = app else {
            self.idle += secs;
            return;
        };
        self.active += secs;
        if let Some(h) = self.hours.get_mut(hour) {
            *h += secs;
        }
        let in_site = site.is_some_and(|s| self.add_site(s, secs));
        self.add_app(exe, name, secs, if in_site { secs } else { 0 });
    }

    /// `false`: too many already.
    fn add_site(&mut self, site: &str, secs: u32) -> bool {
        if let Some(s) = self.sites.iter_mut().find(|s| s.site == site) {
            s.secs += secs;
        } else if self.sites.len() < MAX_SITES {
            self.sites.push(SiteUsage {
                site: site.into(),
                secs,
            });
        } else {
            return false;
        }
        true
    }

    fn add_app(&mut self, exe: &str, name: &str, secs: u32, in_sites: u32) {
        if let Some(a) = self.apps.iter_mut().find(|a| a.exe == exe) {
            a.secs += secs;
            a.in_sites += in_sites;
        } else if self.apps.len() < MAX_APPS {
            self.apps.push(AppUsage {
                exe: exe.into(),
                name: name.into(),
                secs,
                in_sites,
            });
        }
    }

    pub fn merge(&mut self, other: &DayUsage) {
        self.active += other.active;
        self.idle += other.idle;
        for (a, b) in self.hours.iter_mut().zip(other.hours) {
            *a += b;
        }
        for a in &other.apps {
            self.add_app(&a.exe, &a.name, a.secs, a.in_sites);
        }
        for s in &other.sites {
            self.add_site(&s.site, s.secs);
        }
    }

    /// The most used first; the rest becomes one last item.
    pub fn summarize(&mut self) {
        self.apps.sort_by_key(|a| std::cmp::Reverse(a.secs));
        if self.apps.len() > APPS_ANSWERED {
            let rest = self.apps.split_off(APPS_ANSWERED - 1);
            self.apps.push(AppUsage {
                secs: rest.iter().map(|a| a.secs).sum(),
                in_sites: rest.iter().map(|a| a.in_sites).sum(),
                ..Default::default()
            });
        }
        self.sites.sort_by_key(|s| std::cmp::Reverse(s.secs));
        if self.sites.len() > SITES_ANSWERED {
            let rest = self.sites.split_off(SITES_ANSWERED - 1);
            self.sites.push(SiteUsage {
                secs: rest.iter().map(|s| s.secs).sum(),
                ..Default::default()
            });
        }
    }
}

/// The computer is on at this minute.
pub fn mark_on(periods: &mut Vec<(u16, u16)>, minute: u16) {
    if periods.iter().any(|p| (p.0..=p.1).contains(&minute)) {
        return;
    }
    let full = periods.len() >= MAX_PERIODS;
    match periods.last_mut() {
        Some(p) if minute > p.1 && minute - p.1 <= GAP_MIN => p.1 = minute,
        _ if full => {}
        _ => periods.push((minute, minute)),
    }
}

/// Days since 1970-01-01. `None` unless it is exactly `AAAA-MM-DD` and exists: it names a file.
pub fn day_number(day: &str) -> Option<i64> {
    let b = day.as_bytes();
    let digits = |r: std::ops::Range<usize>| b[r].iter().all(u8::is_ascii_digit);
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    if !(digits(0..4) && digits(5..7) && digits(8..10)) {
        return None;
    }
    let (y, m, d): (i64, i64, i64) = (
        day[..4].parse().ok()?,
        day[5..7].parse().ok()?,
        day[8..].parse().ok()?,
    );
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2.rem_euclid(400);
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let n = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    (day_name(n) == day).then_some(n)
}

pub fn day_name(number: i64) -> String {
    let z = number + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// The days answered when someone asks for the ones ending in `until` (never after `today`).
pub fn window(until: Option<&str>, today: &str) -> Vec<String> {
    let today = day_number(today).unwrap_or(0);
    let last = until.and_then(day_number).unwrap_or(today).min(today);
    (0..WINDOW as i64)
        .rev()
        .map(|back| day_name(last - back))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_active_and_idle_time() {
        let mut d = DayUsage::new("2026-12-29");
        let chrome = Some(("chrome.exe", "Google Chrome"));
        d.add(9, 5, chrome, None);
        d.add(9, 5, chrome, Some("a.com"));
        d.add(10, 5, Some(("excel.exe", "Excel")), None);
        d.add(10, 5, None, None);
        assert_eq!((d.active, d.idle), (15, 5));
        assert_eq!((d.hours[9], d.hours[10]), (10, 5));
        let mut total = d.clone();
        total.merge(&d);
        assert_eq!((total.active, total.idle, total.hours[9]), (30, 10, 20));
        assert_eq!(total.apps.len(), 2);
        assert_eq!((total.apps[0].secs, total.apps[0].in_sites), (20, 10));
        assert_eq!((total.sites.len(), total.sites[0].secs), (1, 10));
    }

    #[test]
    fn summary_keeps_the_total() {
        let mut d = DayUsage::new("2026-12-29");
        for i in 0..80 {
            let exe = format!("p{i}.exe");
            let site = format!("s{}.com", i % 40);
            d.add(8, i + 1, Some((&exe, &exe)), Some(&site));
        }
        d.summarize();
        assert_eq!(d.sites.len(), SITES_ANSWERED);
        assert_eq!(d.sites.last().unwrap().site, "");
        assert_eq!(d.sites.iter().map(|s| s.secs).sum::<u32>(), d.active);
        assert_eq!(d.apps.iter().map(|a| a.in_sites).sum::<u32>(), d.active);
        assert_eq!(d.apps.len(), APPS_ANSWERED);
        assert_eq!(d.apps[0].secs, 80);
        assert_eq!(d.apps.last().unwrap().exe, "");
        assert_eq!(d.apps.iter().map(|a| a.secs).sum::<u32>(), d.active);
    }

    /// Files of before the sites, and computers without them.
    #[test]
    fn days_without_sites_still_open() {
        let old = r#"{"day":"2026-12-29","active":5,"idle":0,"hours":[5,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],"apps":[{"exe":"a.exe","name":"A","secs":5}],"on":[]}"#;
        let d: DayUsage = serde_json::from_str(old).unwrap();
        assert_eq!((d.apps[0].in_sites, d.sites.len()), (0, 0));
        assert_eq!(serde_json::to_string(&d).unwrap(), old);
    }

    #[test]
    fn a_long_silence_is_the_computer_off() {
        let mut p = vec![];
        for m in [480, 481, 482, 485, 720, 721, 721, 483] {
            mark_on(&mut p, m);
        }
        assert_eq!(p, [(480, 485), (720, 721)]);
    }

    #[test]
    fn days_are_real_dates_and_nothing_else() {
        assert_eq!(day_number("1970-01-01"), Some(0));
        assert_eq!(day_name(day_number("2024-02-29").unwrap()), "2024-02-29");
        for bad in [
            "2026-02-29",
            "2026-13-01",
            "2026-1-1",
            "../../a.b",
            "2026-00-10",
            "",
            "+026-01-01",
            "20é6-01-0",
        ] {
            assert_eq!(day_number(bad), None, "{bad}");
        }
        assert_eq!(
            window(Some("2027-01-02"), "2027-01-05").first().unwrap(),
            "2026-12-27"
        );
        // Never the future, and garbage means today.
        for until in [None, Some("2030-01-01"), Some("x")] {
            let w = window(until, "2027-01-05");
            assert_eq!((w.len(), w[6].as_str()), (WINDOW, "2027-01-05"));
        }
    }

    #[test]
    fn a_full_answer_fits_in_one_message() {
        let mut d = DayUsage::new("2026-12-29");
        for i in 0..MAX_APPS {
            let exe = format!("{i:03}{}", "x".repeat(57));
            d.add(8, 80_000, Some((&exe, &exe)), Some(&exe));
        }
        d.summarize();
        let days = vec![d; WINDOW];
        assert!(serde_json::to_vec(&days).unwrap().len() < 60_000);
    }
}
