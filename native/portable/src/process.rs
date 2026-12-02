// Renderer IDs are scoped to a particular browser process and its lifetime.
use std::{
    collections::{BTreeMap, BTreeSet},
    io,
};

#[cfg(windows)]
#[path = "windows.rs"]
mod os;
#[cfg(not(windows))]
#[path = "procfs.rs"]
mod os;

pub(crate) use os::start_time;

#[derive(Debug)]
pub(crate) struct Entry {
    pub pid: u32,
    pub parent: u32,
    pub name: String,
}

#[derive(Clone, Debug)]
pub(crate) struct Sample {
    pub pid: u32,
    pub start: u64,
    pub bytes: i64,
    pub renderer: Option<i32>,
    pub role: &'static str,
}

impl Sample {
    pub fn identity(&self) -> (u32, u64) {
        (self.pid, self.start)
    }
}

fn is_chrome(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "chrome"
            | "chrome.exe"
            | "chromium"
            | "chromium-browser"
            | "google-chrome"
            | "google-chrome-stable"
            | "chrome for testing"
    )
}

#[cfg(windows)]
fn chrome_entry(entry: &Entry) -> bool {
    is_chrome(&entry.name)
}

#[cfg(not(windows))]
fn chrome_entry(entry: &Entry) -> bool {
    is_chrome(&entry.name) || os::browser_executable(entry.pid).is_some_and(|name| is_chrome(&name))
}

fn role(args: &[String]) -> (&'static str, Option<i32>) {
    let option = |name: &str| args.iter().find_map(|arg| arg.strip_prefix(name));
    match option("--type=") {
        Some("renderer") => (
            "未归属渲染进程",
            option("--renderer-client-id=")
                .and_then(|s| s.parse::<i32>().ok())
                .filter(|&n| n > 0),
        ),
        Some("gpu-process") => ("GPU 进程", None),
        Some("utility") => ("浏览器服务", None),
        _ => ("其他辅助进程", None),
    }
}

fn browser_start(entry: &Entry) -> Option<u64> {
    if !chrome_entry(entry) {
        return None;
    }
    live_browser_start(entry.pid)
}

pub(crate) fn live_browser_start(pid: u32) -> Option<u64> {
    let (image, start, args) = os::browser_identity(pid)?;
    if !is_chrome(&image) || args.is_empty() || args.iter().any(|arg| arg.starts_with("--type=")) {
        return None;
    }
    Some(start)
}

pub(crate) fn chrome_ancestor() -> io::Result<(u32, u64)> {
    let entries = os::entries()?;
    let mut current = std::process::id();
    let mut visited = BTreeSet::new();
    while let Some(entry) = entries.get(&current) {
        if !visited.insert(current) {
            break;
        }
        if let Some(start) = browser_start(entry) {
            return Ok((current, start));
        }
        current = entry.parent;
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "Chrome browser ancestor not found",
    ))
}

pub(crate) fn scan(roots: &BTreeSet<(u32, u64)>) -> BTreeMap<(u32, u64), Vec<Sample>> {
    let mut result = BTreeMap::new();
    if roots.is_empty() {
        return result;
    }
    let Ok(entries) = os::entries() else {
        return result;
    };
    let mut children = BTreeMap::<u32, Vec<&Entry>>::new();
    for entry in entries.values() {
        children.entry(entry.parent).or_default().push(entry);
    }
    for &(browser, expected) in roots {
        let Some(root) = entries.get(&browser) else {
            continue;
        };
        if browser_start(root) != Some(expected) {
            continue;
        }
        let mut samples = Vec::new();
        let mut stack = vec![root];
        let mut seen = BTreeSet::new();
        while let Some(entry) = stack.pop() {
            if !seen.insert(entry.pid) {
                continue;
            }
            // Never inspect external programs launched from a tab or native hosts.
            // Linux zygotes have the browser executable and are traversed too.
            if !chrome_entry(entry) {
                continue;
            }
            if let Some(next) = children.get(&entry.pid) {
                stack.extend(next);
            }
            if let Some((start, bytes, args)) = os::sample(entry.pid) {
                let (role, renderer) = if entry.pid == browser {
                    if start != expected {
                        break;
                    }
                    ("浏览器主进程", None)
                } else {
                    role(&args)
                };
                samples.push(Sample {
                    pid: entry.pid,
                    start,
                    bytes,
                    renderer,
                    role,
                });
            }
        }
        if samples
            .iter()
            .any(|s| s.pid == browser && s.start == expected)
        {
            result.insert((browser, expected), samples);
        }
    }
    result
}

#[cfg(any(windows, target_os = "linux"))]
pub(crate) fn verify_local_measurement() -> io::Result<()> {
    let pid = std::process::id();
    let sample =
        os::sample(pid).ok_or_else(|| io::Error::other("Cannot measure collector process"))?;
    if sample.1 <= 0
        || sample.2.is_empty()
        || Some(sample.0) != start_time(pid)
        || !os::entries()?.contains_key(&pid)
    {
        return Err(io::Error::other("Invalid OS process measurement"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn renderer_ids_belong_only_to_renderer_processes() {
        let args = ["--renderer-client-id=44", "--type=renderer"].map(str::to_string);
        assert_eq!(role(&args).1, Some(44));
        assert_eq!(role(&["--renderer-client-id=44".into()]).1, None);
    }
}
