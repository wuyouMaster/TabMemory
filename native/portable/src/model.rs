use crate::process::Sample;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    #[serde(rename = "browserPID")]
    pub browser: u32,
    pub profile_id: String,
    pub detail_version: Option<u32>,
    pub tabs: Vec<Tab>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Tab {
    pub id: i32,
    title: String,
    pub discarded: bool,
    pub document_id: Option<String>,
    renderer_ids: BTreeSet<i32>,
    complete: bool,
}

impl Snapshot {
    pub fn valid(&self) -> bool {
        self.browser > 1
            && (1..=128).contains(&self.profile_id.len())
            && self
                .profile_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
            && self.tabs.len() <= 4096
            && self
                .tabs
                .iter()
                .map(|t| t.id)
                .collect::<BTreeSet<_>>()
                .len()
                == self.tabs.len()
            && self.tabs.iter().all(|t| {
                t.id >= 0
                    && t.title.len() <= 8192
                    && t.document_id.as_deref().unwrap_or_default().len() <= 256
                    && t.renderer_ids.len() <= 4096
                    && t.renderer_ids.iter().all(|&n| n > 0)
            })
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Row {
    id: String,
    title: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    document_id: Option<String>,
    bytes: Option<i64>,
    delta: Option<i64>,
    observed_seconds: Option<u64>,
    history: Vec<i64>,
    alert: bool,
    members: Vec<String>,
}

pub(crate) struct Draft {
    row: Row,
    signature: String,
    can_alert: bool,
}

fn identities(samples: &[&Sample]) -> Vec<(u32, u64)> {
    let mut ids: Vec<_> = samples.iter().map(|s| s.identity()).collect();
    ids.sort_unstable();
    ids
}

fn bytes(samples: &[&Sample]) -> i64 {
    samples.iter().map(|s| s.bytes).sum()
}

pub(crate) fn attribute(
    browser: (u32, u64),
    profiles: &[&Snapshot],
    samples: &[Sample],
) -> Vec<Draft> {
    let mut tabs = BTreeMap::new();
    let mut owners = BTreeMap::<i32, BTreeSet<String>>::new();
    let mut renderers = BTreeMap::<i32, Vec<&Sample>>::new();
    for s in samples {
        if let Some(id) = s.renderer {
            renderers.entry(id).or_default().push(s);
        }
    }
    for snapshot in profiles {
        for tab in &snapshot.tabs {
            let key = format!(
                "{}/{}/{}/{}",
                browser.0, browser.1, snapshot.profile_id, tab.id
            );
            if !tab.discarded {
                for id in &tab.renderer_ids {
                    owners.entry(*id).or_default().insert(key.clone());
                }
            }
            tabs.insert(key, tab);
        }
    }
    let measured: BTreeSet<_> = tabs
        .iter()
        .filter(|(_, t)| {
            !t.discarded
                && t.complete
                && t.document_id.is_some()
                && !t.renderer_ids.is_empty()
                && t.renderer_ids
                    .iter()
                    .all(|id| renderers.get(id).is_some_and(|v| v.len() == 1))
        })
        .map(|(k, _)| k.clone())
        .collect();

    let mut exclusive = BTreeMap::<String, Vec<&Sample>>::new();
    let mut shared = BTreeMap::<Vec<String>, Vec<&Sample>>::new();
    let mut other = BTreeMap::<&str, Vec<&Sample>>::new();
    for s in samples {
        let group = s
            .renderer
            .filter(|id| renderers[id].len() == 1)
            .and_then(|id| owners.get(&id));
        if let Some(group) = group {
            if group.len() > 1 {
                shared
                    .entry(group.iter().cloned().collect())
                    .or_default()
                    .push(s);
            } else if let Some(id) = group.first().filter(|id| measured.contains(*id)) {
                exclusive.entry(id.clone()).or_default().push(s);
            } else {
                other.entry("归属不完整的渲染进程").or_default().push(s);
            }
        } else {
            other.entry(s.role).or_default().push(s);
        }
    }

    let mut drafts = Vec::new();
    let mut neighbors = BTreeMap::<&str, BTreeSet<&String>>::new();
    for (group, processes) in &shared {
        for id in group {
            let preview = neighbors.entry(id).or_default();
            for member in group.iter().take(5).filter(|other| *other != id) {
                if preview.len() >= 4 {
                    break;
                }
                preview.insert(member);
            }
        }
        let members = group.iter().map(|id| tabs[id].title.clone()).collect();
        let docs: Vec<_> = group.iter().map(|id| &tabs[id].document_id).collect();
        drafts.push(Draft {
            row: Row {
                id: format!("shared:{}", group.join(",")),
                title: format!("{} 个标签共享", group.len()),
                kind: "shared",
                bytes: Some(bytes(processes)),
                members,
                ..Row::default()
            },
            signature: format!("{docs:?}/{:?}", identities(processes)),
            can_alert: group.iter().all(|id| measured.contains(id)),
        });
    }
    for (key, t) in &tabs {
        let kind = if t.discarded {
            "discarded"
        } else if measured.contains(key) {
            "page"
        } else {
            "unknown"
        };
        let single = exclusive.get(key).map(Vec::as_slice).unwrap_or_default();
        let related: Vec<_> = t
            .renderer_ids
            .iter()
            .flat_map(|r| renderers.get(r).into_iter().flatten().copied())
            .collect();
        let mut members: Vec<_> = neighbors
            .get(key.as_str())
            .into_iter()
            .flatten()
            .take(3)
            .map(|id| tabs[*id].title.clone())
            .collect();
        if neighbors.get(key.as_str()).is_some_and(|v| v.len() > 3) {
            members.push("…".to_owned());
        }
        drafts.push(Draft {
            row: Row {
                id: key.clone(),
                title: t.title.clone(),
                document_id: t.document_id.clone(),
                kind,
                bytes: (!single.is_empty()).then(|| bytes(single)),
                members,
                ..Row::default()
            },
            signature: format!(
                "{:?}/{:?}/{:?}",
                t.document_id,
                identities(&related),
                identities(single)
            ),
            can_alert: kind == "page",
        });
    }
    for (role, processes) in other {
        drafts.push(Draft {
            row: Row {
                id: format!("other:{}:{}:{role}", browser.0, browser.1),
                title: role.to_owned(),
                kind: "other",
                bytes: Some(bytes(&processes)),
                ..Row::default()
            },
            signature: format!("{:?}", identities(&processes)),
            can_alert: false,
        });
    }
    drafts
}

#[derive(Deserialize)]
pub(crate) struct Settings {
    #[serde(rename = "growthMB")]
    pub mb: u32,
    #[serde(rename = "growthPercent")]
    pub percent: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            mb: 100,
            percent: 20,
        }
    }
}

impl Settings {
    pub fn valid(&self) -> bool {
        (1..=10_000).contains(&self.mb) && (1..=1000).contains(&self.percent)
    }
}

#[derive(Default)]
pub(crate) struct Trends(BTreeMap<String, Series>);

struct Series {
    signature: String,
    began: u64,
    // (Unix milliseconds, bytes). Bounded to just over 15 minutes.
    points: VecDeque<(u64, i64)>,
}

impl Trends {
    pub fn update(&mut self, drafts: Vec<Draft>, now: u64, settings: &Settings) -> Vec<Row> {
        let mut next = BTreeMap::new();
        let mut rows = Vec::new();
        for draft in drafts {
            let mut row = draft.row;
            if let Some(bytes) = row.bytes {
                let mut series = self
                    .0
                    .remove(&row.id)
                    .filter(|s| {
                        s.signature == draft.signature
                            && s.points
                                .back()
                                .is_some_and(|&(t, _)| now > t && now - t <= 12_000)
                    })
                    .unwrap_or_else(|| Series {
                        signature: draft.signature,
                        began: now,
                        points: VecDeque::new(),
                    });
                while series
                    .points
                    .front()
                    .is_some_and(|&(t, _)| now.saturating_sub(t) > 910_000)
                {
                    series.points.pop_front();
                }
                series.points.push_back((now, bytes));
                row.observed_seconds = Some((now - series.began) / 1000);
                let len = series.points.len();
                let step = (len - 1).div_ceil(60).max(1);
                row.history = series
                    .points
                    .iter()
                    .take(len - 1)
                    .step_by(step)
                    .map(|p| p.1)
                    .collect();
                row.history.push(bytes);
                if let Some((_, baseline)) = series
                    .points
                    .iter()
                    .find(|&&(t, _)| (895_000..=905_000).contains(&(now - t)))
                {
                    row.delta = Some(bytes - baseline);
                    row.alert = draft.can_alert && growing(&series.points, now, settings);
                }
                next.insert(row.id.clone(), series);
            }
            rows.push(row);
        }
        self.0 = next;
        rows.sort_by(|a, b| a.id.cmp(&b.id));
        rows
    }
}

fn growing(points: &VecDeque<(u64, i64)>, now: u64, settings: &Settings) -> bool {
    let mut lows = [0; 3];
    for (slot, low) in lows.iter_mut().enumerate() {
        let end = now.saturating_sub((2 - slot as u64) * 300_000);
        let mut values: Vec<_> = points
            .iter()
            .filter(|&&(t, _)| t <= end && end - t < 300_000)
            .map(|p| p.1)
            .collect();
        if values.len() < 48 {
            return false;
        }
        let index = values.len() / 5;
        *low = *values.select_nth_unstable(index).1;
    }
    let increase = lows[2] - lows[0];
    lows[0] < lows[1]
        && lows[1] < lows[2]
        && increase >= i64::from(settings.mb) * 1_000_000
        && i128::from(increase) * 100 >= i128::from(lows[0].max(1)) * i128::from(settings.percent)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn snapshot(profile: &str, tab: i32, ids: &[i32], complete: bool) -> Snapshot {
        serde_json::from_value(json!({"browserPID":9,"profileId":profile,"tabs":[{
            "id":tab,"title":profile,"discarded":false,"documentId":"doc","complete":complete,"rendererIds":ids
        }]})).unwrap()
    }
    fn sample(pid: u32, renderer: i32, bytes: i64) -> Sample {
        Sample {
            pid,
            start: 10,
            role: "未归属渲染进程",
            renderer: Some(renderer),
            bytes,
        }
    }
    #[test]
    fn shared_process_counted_once_even_when_profile_tab_ids_overlap() {
        let a = snapshot("a", 1, &[1, 8], true);
        let b = snapshot("b", 1, &[8], true);
        let rows = attribute((9, 10), &[&a, &b], &[sample(10, 1, 40), sample(11, 8, 80)]);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows.iter().filter_map(|d| d.row.bytes).sum::<i64>(), 120);
        let group = &rows.iter().find(|d| d.row.kind == "shared").unwrap();
        assert!(group.can_alert);
        assert_eq!(group.row.members, ["a", "b"]);
        assert_eq!(
            rows.iter().find(|d| d.row.title == "b").unwrap().row.bytes,
            None
        );
    }
    #[test]
    fn incomplete_or_ambiguous_mappings_keep_readings_unknown() {
        let page = snapshot("x", 1, &[7], false);
        let rows = attribute((9, 10), &[&page], &[sample(10, 7, 40)]);
        assert!(rows
            .iter()
            .any(|d| d.row.kind == "unknown" && d.row.bytes.is_none()));
        assert!(rows
            .iter()
            .any(|d| d.row.kind == "other" && d.row.bytes == Some(40)));
        let page = snapshot("x", 1, &[7], true);
        let rows = attribute((9, 10), &[&page], &[sample(10, 7, 40), sample(11, 7, 70)]);
        assert!(rows
            .iter()
            .any(|d| d.row.kind == "unknown" && d.row.bytes.is_none()));
        assert!(rows
            .iter()
            .any(|d| d.row.kind == "other" && d.row.bytes == Some(110)));
    }
    fn trend_draft(generation: &str, bytes: i64) -> Draft {
        Draft {
            row: Row {
                id: "page".into(),
                kind: "page",
                bytes: Some(bytes),
                ..Row::default()
            },
            signature: generation.into(),
            can_alert: true,
        }
    }
    #[test]
    fn sustained_growth_requires_full_windows_and_resets_after_navigation_and_gaps() {
        let mut t = Trends::default();
        let mut row = Row::default();
        for step in 0..=180 {
            let bytes = 100_000_000 + (step as i64 * 1_000_000);
            row = t
                .update(
                    vec![trend_draft("first", bytes)],
                    1_000_000 + step * 5_000,
                    &Settings::default(),
                )
                .pop()
                .unwrap();
            if step < 179 {
                assert!(row.delta.is_none() && !row.alert);
            }
        }
        assert!(row.alert && row.history.len() <= 61);
        assert_eq!(row.delta, Some(180_000_000));
        let changed = t
            .update(
                vec![trend_draft("second", 600_000_000)],
                1_905_000,
                &Settings::default(),
            )
            .pop()
            .unwrap();
        assert_eq!(
            (changed.delta, changed.observed_seconds, changed.alert),
            (None, Some(0), false)
        );
        let stale = t
            .update(
                vec![trend_draft("second", 100_000_000)],
                1_920_000,
                &Settings::default(),
            )
            .pop()
            .unwrap();
        assert_eq!((stale.delta, stale.observed_seconds), (None, Some(0)));
    }
}
