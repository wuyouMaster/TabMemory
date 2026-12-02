// /proc/<pid>/stat includes the resident set in native pages (field 24).
use super::Entry;
use std::{collections::BTreeMap, fs, io, path::Path};

struct Stat {
    entry: Entry,
    start: u64,
    pages: i64,
}

fn parse_stat(pid: u32, text: &str) -> Option<Stat> {
    // comm can itself contain whitespace and ')' characters.
    let (prefix, fields) = text.rsplit_once(") ")?;
    let (_, name) = prefix.split_once('(')?;
    let mut fields = fields.split_ascii_whitespace();
    let parent = fields.nth(1)?.parse().ok()?;
    let start = fields.nth(17)?.parse().ok()?;
    let pages = fields.nth(1)?.parse().ok()?;
    Some(Stat {
        entry: Entry {
            pid,
            name: name.to_owned(),
            parent,
        },
        start,
        pages,
    })
}

fn stat(pid: u32) -> Option<Stat> {
    parse_stat(pid, &fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
}

pub(super) fn entries() -> io::Result<BTreeMap<u32, Entry>> {
    let mut result = BTreeMap::new();
    for dir in fs::read_dir("/proc")?.flatten() {
        let Some(pid) = dir.file_name().to_str().and_then(|s| s.parse().ok()) else {
            continue;
        };
        if let Some(stat) = stat(pid) {
            result.insert(pid, stat.entry);
        }
    }
    Ok(result)
}

pub(crate) fn start_time(pid: u32) -> Option<u64> {
    Some(stat(pid)?.start)
}

pub(super) fn arguments(pid: u32) -> Option<Vec<String>> {
    let bytes = fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let mut args = Vec::new();
    for part in bytes.split(|b| *b == 0).filter(|v| !v.is_empty()) {
        let arg = String::from_utf8_lossy(part);
        // Chromium's Linux zygote rewrites the process title after fork. Some
        // builds expose the entire rewritten command line as one argv entry.
        if args.is_empty() && arg.contains(" --type=") {
            args.extend(arg.split_ascii_whitespace().map(str::to_string));
        } else {
            args.push(arg.into_owned());
        }
    }
    Some(args)
}

pub(super) fn sample(pid: u32) -> Option<(u64, i64, Vec<String>)> {
    let before = stat(pid)?;
    let args = arguments(pid).unwrap_or_default();
    let after = stat(pid)?;
    if before.start != after.start || after.pages < 0 {
        return None;
    }
    let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if page_size <= 0 {
        return None;
    }
    Some((
        after.start,
        after.pages.checked_mul(page_size as i64)?,
        args,
    ))
}

pub(super) fn browser_identity(pid: u32) -> Option<(String, u64, Vec<String>)> {
    let start = start_time(pid)?;
    let args = arguments(pid)?;
    // Browser roots are outside Chromium's sandbox. Prefer the kernel image
    // path; argv[0] covers /proc mounts that restrict executable symlinks.
    let image = fs::read_link(format!("/proc/{pid}/exe"))
        .ok()
        .and_then(|path| {
            path.file_name()?
                .to_str()
                .map(|s| s.trim_end_matches(" (deleted)").to_owned())
        })
        .or_else(|| {
            Path::new(args.first()?)
                .file_name()?
                .to_str()
                .map(str::to_owned)
        })?;
    (start_time(pid)? == start).then_some((image, start, args))
}

// Chromium on Linux sometimes changes the task name (comm) after forking,
// e.g. to "Renderer". Recover the actual executable name without requiring
// access to /proc/<pid>/exe for sandboxed renderers.
pub(super) fn browser_executable(pid: u32) -> Option<String> {
    let args = arguments(pid)?;
    Path::new(args.first()?)
        .file_name()?
        .to_str()
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_stat_fields_after_parenthesized_name() {
        let fields = (4..=24)
            .map(|n| n.to_string())
            .collect::<Vec<_>>()
            .join(" ");
        let s = parse_stat(9, &format!("9 (chrome ) helper) S {fields}")).unwrap();
        assert_eq!(
            (s.entry.name.as_str(), s.entry.parent, s.start, s.pages),
            ("chrome ) helper", 4, 22, 24)
        );
    }
}
