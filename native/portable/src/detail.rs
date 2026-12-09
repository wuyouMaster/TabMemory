// Requests live only in this collector process. A result belongs to an exact
// browser lifetime, Chrome profile, tab and top-level document.
use crate::{
    model::Tab,
    service::{Client, CLIENT_TTL},
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

const CAPACITY: usize = 64;
const REQUEST_TTL: Duration = Duration::from_secs(45);
const RESULT_TTL: Duration = Duration::from_secs(120);
type Clients = BTreeMap<(u32, String), Client>;

#[derive(PartialEq, Eq)]
pub(crate) struct Owner {
    pub browser: u32,
    pub start: u64,
    profile: String,
    tab: i32,
}

impl Owner {
    pub fn parse(row: &str) -> Option<Self> {
        if row.len() > 200 {
            return None;
        }
        let mut parts = row.split('/');
        let browser = parts.next()?.parse().ok()?;
        let start = parts.next()?.parse().ok()?;
        let profile = parts.next()?;
        let tab = parts.next()?.parse().ok()?;
        if parts.next().is_some()
            || browser <= 1
            || tab < 0
            || profile.is_empty()
            || profile.len() > 128
        {
            return None;
        }
        Some(Self {
            browser,
            start,
            profile: profile.into(),
            tab,
        })
    }

    fn tab<'a>(&self, clients: &'a Clients, now: Instant) -> Result<&'a Tab, &'static str> {
        let client = clients
            .get(&(self.browser, self.profile.clone()))
            .ok_or("disconnected")?;
        if client.start != self.start || now.duration_since(client.received) >= CLIENT_TTL {
            return Err("disconnected");
        }
        let tab = client
            .snapshot
            .tabs
            .iter()
            .find(|tab| tab.id == self.tab)
            .ok_or("tab_unavailable")?;
        if tab.discarded {
            return Err("tab_unavailable");
        }
        if client.snapshot.detail_version.unwrap_or(0) < 1 {
            return Err("extension_outdated");
        }
        Ok(tab)
    }
}

enum Outcome {
    Queued,
    Sent,
    Complete(Value),
    Error(&'static str),
}

impl Outcome {
    fn pending(&self) -> bool {
        matches!(self, Self::Queued | Self::Sent)
    }
}

fn request_id() -> Option<String> {
    let mut b = [0; 16];
    getrandom::fill(&mut b).ok()?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|v| format!("{v:02x}")).collect();
    Some(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

struct Job {
    owner: Owner,
    document: String,
    state: Outcome,
    changed: Instant,
}

impl Job {
    fn fail(&mut self, error: &'static str, now: Instant) {
        self.state = Outcome::Error(error);
        self.changed = now;
    }
}

#[derive(Default)]
pub(crate) struct DetailQueue(BTreeMap<String, Job>);

impl DetailQueue {
    pub fn refresh(&mut self, clients: &Clients, now: Instant) {
        self.0.retain(|_, job| {
            if !job.state.pending() && now.duration_since(job.changed) >= RESULT_TTL {
                return false;
            }
            if !matches!(job.state, Outcome::Error(_)) {
                let current = job.owner.tab(clients, now).and_then(|tab| {
                    if tab.document_id.as_deref() == Some(&job.document) {
                        Ok(())
                    } else {
                        Err("document_changed")
                    }
                });
                if let Err(code) = current {
                    job.fail(code, now);
                } else if job.state.pending() && now.duration_since(job.changed) >= REQUEST_TTL {
                    job.fail("timeout", now);
                }
            }
            true
        });
    }

    pub fn request(
        &mut self,
        owner: Owner,
        expected: Option<&str>,
        clients: &Clients,
        now: Instant,
    ) -> Value {
        let tab = match owner.tab(clients, now) {
            Ok(tab) => tab,
            Err("disconnected") => return json!({"ok":false,"error":"tab_unavailable"}),
            Err(error) => return json!({"ok":false,"error":error}),
        };
        let Some(doc) = tab.document_id.as_deref().filter(|d| !d.is_empty()) else {
            return json!({"ok":false,"error":"tab_unavailable"});
        };
        if expected.is_some_and(|d| d != doc) {
            return json!({"ok":false,"error":"document_changed"});
        }
        if let Some((id, _)) = self
            .0
            .iter()
            .find(|(_, job)| job.owner == owner && job.document == doc && job.state.pending())
        {
            return json!({"ok":true,"requestId":id,"documentId":doc});
        }
        if self.0.len() >= CAPACITY {
            let oldest = self
                .0
                .iter()
                .filter(|(_, v)| !v.state.pending())
                .min_by_key(|(_, v)| v.changed)
                .map(|(k, _)| k.clone());
            if let Some(id) = oldest {
                self.0.remove(&id);
            } else {
                return json!({"ok":false,"error":"busy"});
            }
        }
        let Some(id) = request_id() else {
            return json!({"ok":false,"error":"analysis_failed"});
        };
        self.0.insert(
            id.clone(),
            Job {
                owner,
                document: doc.into(),
                state: Outcome::Queued,
                changed: now,
            },
        );
        json!({"ok":true,"requestId":id,"documentId":doc})
    }

    pub fn commands(&mut self, client: &(u32, String), start: u64) -> Vec<Value> {
        let next = self
            .0
            .iter_mut()
            .filter(|(_, job)| {
                job.owner.browser == client.0
                    && job.owner.profile == client.1
                    && job.owner.start == start
                    && matches!(job.state, Outcome::Queued)
            })
            .min_by_key(|(_, job)| job.changed);
        let Some((id, job)) = next else { return vec![] };
        job.state = Outcome::Sent;
        vec![
            json!({"type":"analyze","requestId":id,"tabId":job.owner.tab,"documentId":job.document}),
        ]
    }

    pub fn browser_for(&self, id: &str) -> Option<(u32, u64)> {
        self.0
            .get(id)
            .map(|job| (job.owner.browser, job.owner.start))
    }

    pub fn disconnect(&mut self, id: &str, now: Instant) {
        if let Some(job) = self.0.get_mut(id) {
            if !matches!(job.state, Outcome::Error(_)) {
                job.fail("disconnected", now);
            }
        }
    }

    pub fn result(&mut self, message: &Value, now: Instant) -> Value {
        let Some(job) = message["requestId"]
            .as_str()
            .and_then(|id| self.0.get_mut(id))
        else {
            return json!({"ok":false,"error":"expired"});
        };
        if message["browserPID"].as_u64() != Some(job.owner.browser.into())
            || message["browserStart"].as_u64() != Some(job.owner.start)
            || message["profileId"].as_str() != Some(&job.owner.profile)
            || message["tabId"].as_i64() != Some(job.owner.tab.into())
            || message["documentId"].as_str() != Some(&job.document)
        {
            return json!({"ok":false,"error":"analysis_failed"});
        }
        if !matches!(job.state, Outcome::Sent) {
            return json!({"ok":false,"error":"expired"});
        }
        job.state = match message["status"].as_str() {
            Some("complete") => match clean_data(&message["data"]) {
                Some(data) => Outcome::Complete(data),
                None => return json!({"ok":false,"error":"analysis_failed"}),
            },
            Some("error") => match error_code(message["error"].as_str()) {
                Some(code) => Outcome::Error(code),
                None => return json!({"ok":false,"error":"analysis_failed"}),
            },
            _ => return json!({"ok":false,"error":"analysis_failed"}),
        };
        job.changed = now;
        json!({"ok":true})
    }

    pub fn read(&self, id: &str) -> Value {
        let Some(job) = self.0.get(id) else {
            return json!({"ok":true,"status":"error","error":"expired"});
        };
        match &job.state {
            Outcome::Queued | Outcome::Sent => {
                json!({"ok":true,"status":"pending","documentId":job.document})
            }
            Outcome::Complete(data) => {
                json!({"ok":true,"status":"complete","documentId":job.document,"data":data})
            }
            Outcome::Error(code) => {
                json!({"ok":true,"status":"error","documentId":job.document,"error":code})
            }
        }
    }
}

// Only keep the numeric counters requested by the desktop UI. Additional CDP
// fields (including text returned by a debugger) never enter result storage.
const MAX_SAFE: u64 = 9_007_199_254_740_991;

fn clean_resources(value: &Value) -> Option<Value> {
    let rows = value.as_array()?;
    if rows.len() > 7 {
        return None;
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut groups = Vec::with_capacity(rows.len());
    for row in rows {
        let kind = row["type"].as_str()?;
        if !matches!(
            kind,
            "Image" | "Script" | "Stylesheet" | "Font" | "Media" | "Document" | "Other"
        ) || !seen.insert(kind)
        {
            return None;
        }
        let count = row["count"].as_u64()?;
        let measured = row["measuredCount"].as_u64()?;
        let bytes = row["bytes"].as_u64()?;
        let largest = row["largestBytes"].as_u64()?;
        if count > MAX_SAFE || measured > count || bytes > MAX_SAFE || largest > bytes {
            return None;
        }
        groups.push(json!({"type":kind,"count":count,"measuredCount":measured,"bytes":bytes,"largestBytes":largest}));
    }
    Some(Value::Array(groups))
}

fn clean_data(value: &Value) -> Option<Value> {
    let mut counters = serde_json::Map::new();
    for (key, v) in value.as_object()? {
        if v.is_null() {
            continue;
        }
        let value = match key.as_str() {
            "sampledAt"
            | "jsHeapUsedBytes"
            | "jsHeapTotalBytes"
            | "embedderHeapUsedBytes"
            | "backingStorageBytes"
            | "documents"
            | "nodes"
            | "jsEventListeners" => {
                if !(0.0..=MAX_SAFE as f64).contains(&v.as_f64()?) {
                    return None;
                }
                v.clone()
            }
            "frameCount" | "resourceCount" if v.as_u64()? <= MAX_SAFE => v.clone(),
            "resourcesTruncated" => Value::Bool(v.as_bool()?),
            "resources" => clean_resources(v)?,
            _ => return None,
        };
        counters.insert(key.clone(), value);
    }
    Some(Value::Object(counters))
}

fn error_code(code: Option<&str>) -> Option<&'static str> {
    const CODES: &[&str] = &[
        "permission_required",
        "extension_outdated",
        "tab_unavailable",
        "document_changed",
        "debugger_busy",
        "restricted_page",
        "timeout",
        "unsupported",
        "analysis_failed",
        "disconnected",
        "busy",
        "expired",
    ];
    CODES.iter().copied().find(|&known| Some(known) == code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Snapshot;

    fn snapshot(doc: Option<&str>, version: u32) -> Snapshot {
        serde_json::from_value(json!({
            "browserPID":42, "profileId":"profile", "detailVersion":version, "tabs":
            doc.map(|doc| vec![json!({"id":8,"title":"Example","discarded":false,"documentId":doc,
                "rendererIds":[9],"complete":true})]).unwrap_or_default()
        }))
        .unwrap()
    }

    fn clients(now: Instant) -> Clients {
        BTreeMap::from([(
            (42, "profile".into()),
            Client {
                snapshot: snapshot(Some("doc"), 1),
                start: 99,
                received: now,
            },
        )])
    }

    fn owner() -> Owner {
        Owner::parse("42/99/profile/8").unwrap()
    }

    fn result(id: &Value) -> Value {
        json!({"type":"detail_result","requestId":id,"browserPID":42,"browserStart":99,"profileId":"profile","tabId":8,
            "documentId":"doc","status":"complete","data":{"jsHeapUsedBytes":42,"nodes":null}})
    }

    #[test]
    fn detail_routing_deduplicates_pending_and_rejects_wrong_lifetime_or_profile() {
        let now = Instant::now();
        let clients = clients(now);
        let mut q = DetailQueue::default();
        let a = q.request(owner(), Some("doc"), &clients, now);
        assert_eq!(a, q.request(owner(), None, &clients, now));
        let id = &a["requestId"];
        assert!(id.is_string());
        assert_eq!(
            q.commands(&(42, "profile".into()), 99)[0],
            json!({"type":"analyze","requestId":id,"tabId":8,"documentId":"doc"})
        );
        assert!(q.commands(&(42, "otherProfile".into()), 99).is_empty());
        assert!(q.commands(&(42, "profile".into()), 100).is_empty());
        let good = result(id);
        for (k, v) in [
            ("browserPID", json!(123)),
            ("browserStart", json!(98)),
            ("profileId", json!("x")),
            ("tabId", json!(1)),
            ("documentId", json!("next")),
        ] {
            let mut bad = good.clone();
            bad[k] = v;
            assert_eq!(q.result(&bad, now)["ok"], false);
        }
        assert_eq!(q.read(id.as_str().unwrap())["status"], "pending");
        assert_eq!(q.result(&good, now)["ok"], true);
        assert!(q.commands(&(42, "profile".into()), 99).is_empty());
        let stored = q.read(id.as_str().unwrap());
        assert_eq!(stored["data"], json!({"jsHeapUsedBytes":42}));
        assert_ne!(id, &q.request(owner(), None, &clients, now)["requestId"]);
    }

    #[test]
    fn navigation_and_disconnect_invalidate_even_completed_results() {
        let now = Instant::now();
        let mut clients = clients(now);
        let mut q = DetailQueue::default();
        let started = q.request(owner(), None, &clients, now);
        let id = started["requestId"].as_str().unwrap();
        q.commands(&(42, "profile".into()), 99);
        q.result(&result(&json!(id)), now);
        clients.values_mut().next().unwrap().snapshot = snapshot(Some("different"), 1);
        q.refresh(&clients, now);
        assert_eq!(q.read(id)["error"], "document_changed");
        assert!(q.read(id).get("data").is_none());
        assert_eq!(
            q.request(owner(), Some("doc"), &clients, now)["error"],
            "document_changed"
        );
        let second = q.request(owner(), None, &clients, now);
        let id = second["requestId"].as_str().unwrap();
        clients.values_mut().next().unwrap().snapshot = snapshot(None, 1);
        q.refresh(&clients, now);
        assert_eq!(q.read(id)["error"], "tab_unavailable");
        clients.values_mut().next().unwrap().snapshot = snapshot(Some("fresh"), 0);
        assert_eq!(
            q.request(owner(), None, &clients, now)["error"],
            "extension_outdated"
        );
    }

    #[test]
    fn stale_snapshots_timeouts_and_expiry() {
        let now = Instant::now();
        let mut clients = clients(now);
        let mut q = DetailQueue::default();
        let started = q.request(owner(), None, &clients, now);
        let id = started["requestId"].as_str().unwrap();
        let timeout = now + REQUEST_TTL;
        clients.values_mut().next().unwrap().received = timeout;
        q.refresh(&clients, timeout);
        assert_eq!(q.read(id)["error"], "timeout");
        q.result(&result(&json!(id)), timeout);
        assert_eq!(q.read(id)["error"], "timeout");
        q.refresh(&clients, timeout + RESULT_TTL);
        assert_eq!(q.read(id)["error"], "expired");
        assert_eq!(
            q.request(owner(), None, &clients, timeout + CLIENT_TTL)["error"],
            "tab_unavailable"
        );
    }

    #[test]
    fn queue_is_bounded_and_dispatches_each_request_once() {
        let now = Instant::now();
        let mut clients = clients(now);
        let client = clients.values_mut().next().unwrap();
        let tabs: Vec<_> = (0..=CAPACITY as i32)
            .map(|id| {
                json!({"id":id,"title":"","discarded":false,
            "documentId":format!("doc-{id}"),"rendererIds":[1],"complete":true})
            })
            .collect();
        client.snapshot = serde_json::from_value(
            json!({"browserPID":42,"profileId":"profile","detailVersion":1,"tabs":tabs}),
        )
        .unwrap();
        let mut q = DetailQueue::default();
        let enqueue =
            |q: &mut DetailQueue, tab| q.request(Owner { tab, ..owner() }, None, &clients, now);
        for tab in 0..CAPACITY as i32 {
            assert_eq!(enqueue(&mut q, tab)["ok"], true);
        }
        assert_eq!(enqueue(&mut q, CAPACITY as i32)["error"], "busy");
        let mut ids = std::collections::BTreeSet::new();
        let client = (42, "profile".into());
        for _ in 0..CAPACITY {
            let commands = q.commands(&client, 99);
            assert_eq!(commands.len(), 1);
            assert!(ids.insert(commands[0]["requestId"].as_str().unwrap().to_owned()));
        }
        assert!(q.commands(&client, 99).is_empty());
        let (_, job) = q.0.iter_mut().next().unwrap();
        job.fail("analysis_failed", now);
        assert_eq!(enqueue(&mut q, CAPACITY as i32)["ok"], true);
        assert_eq!(q.0.len(), CAPACITY);
    }

    #[test]
    fn rejects_invalid_counters_and_never_keeps_browser_diagnostics() {
        for bad in [
            json!(-1),
            json!(9_007_199_254_740_992_u64),
            json!(true),
            json!("36"),
            json!({"secret":"value"}),
        ] {
            assert!(clean_data(&json!({"nodes":bad})).is_none());
        }
        assert_eq!(
            clean_data(&json!({"nodes":0,"documents":null})).unwrap(),
            json!({"nodes":0})
        );
        assert!(clean_data(&json!({"nodes":0,"url":"secret"})).is_none());
        let group = json!({"type":"Font","count":3,"measuredCount":2,"bytes":10,"largestBytes":9});
        assert!(clean_data(&json!({"resources":[group,group]})).is_none());
        assert!(
            clean_data(&json!({"resources":[group],"frameCount":3,"resourcesTruncated":true}))
                .is_some()
        );
        assert!(error_code(Some("a URL or title")).is_none());
    }
}
