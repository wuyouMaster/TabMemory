use super::{
    detail::{DetailQueue, Owner},
    model::{attribute, Settings, Snapshot, Trends},
    process, query, read_json, send, support_dir, Endpoint, ENDPOINT, REQUEST_LIMIT,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    io::{self, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

fn millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn frame(input: &mut impl Read) -> io::Result<Option<Vec<u8>>> {
    let mut hdr = [0u8; 4];
    if input.read(&mut hdr[..1])? == 0 {
        return Ok(None);
    }
    input.read_exact(&mut hdr[1..])?;
    let len = u32::from_ne_bytes(hdr) as usize;
    if !(1..=4 * 1024 * 1024).contains(&len) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid Chrome message length",
        ));
    }
    let mut body = vec![0u8; len];
    input.read_exact(&mut body)?;
    Ok(Some(body))
}

pub fn run_bridge() -> io::Result<()> {
    let (browser, start) = process::chrome_ancestor()?;
    let support = support_dir()?;
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    while let Some(body) = frame(&mut input)? {
        let reply = serde_json::from_slice::<Value>(&body)
            .ok()
            .filter(|message| {
                matches!(message["type"].as_str(), Some("snapshot" | "detail_result"))
            })
            .and_then(|mut message| {
                message["browserPID"] = browser.into();
                message["browserStart"] = start.into();
                send(&support, message).ok()
            });
        let delivered = reply.as_ref().is_some_and(|r| r["ok"] == true);
        let commands = reply
            .and_then(|mut r| r["commands"].take().as_array().cloned())
            .unwrap_or_default();
        let status = serde_json::to_vec(
            &json!({"type":"status","delivered":delivered,"commands":commands}),
        )?;
        output.write_all(&(status.len() as u32).to_ne_bytes())?;
        output.write_all(&status)?;
        output.flush()?;
    }
    Ok(())
}

pub(crate) const CLIENT_TTL: Duration = Duration::from_secs(35);

pub(crate) struct Client {
    pub snapshot: Snapshot,
    pub start: u64,
    pub received: Instant,
}

struct Monitor {
    clients: BTreeMap<(u32, String), Client>,
    trends: Trends,
    details: DetailQueue,
    cached: Arc<Vec<u8>>,
    support: PathBuf,
}

impl Monitor {
    fn new(support: &Path) -> Self {
        Self {
            clients: BTreeMap::new(),
            trends: Trends::default(),
            details: DetailQueue::default(),
            support: support.into(),
            cached: Arc::new(
                b"{\"updatedAt\":0,\"connected\":false,\"tabCount\":0,\"rows\":[]}\n".to_vec(),
            ),
        }
    }

    fn snapshot(&mut self, request: Value, now: Instant) -> Value {
        let expected = request["browserStart"].as_u64();
        let Ok(snapshot) = serde_json::from_value::<Snapshot>(request) else {
            return json!({"ok":false});
        };
        if !snapshot.valid() {
            return json!({"ok":false});
        }
        let Some(start) = process::live_browser_start(snapshot.browser) else {
            return json!({"ok":false});
        };
        if expected.is_some_and(|old| old != start) {
            return json!({"ok":false});
        }
        let key = (snapshot.browser, snapshot.profile_id.clone());
        if !self.clients.contains_key(&key) && self.clients.len() >= 128 {
            return json!({"ok":false});
        }
        self.clients.insert(
            key.clone(),
            Client {
                snapshot,
                start,
                received: now,
            },
        );
        self.details.refresh(&self.clients, now);
        json!({"ok":true,"commands":self.details.commands(&key, start)})
    }

    fn handle(&mut self, request: Value, now: Instant) -> Value {
        self.details.refresh(&self.clients, now);
        match request["type"].as_str() {
            Some("snapshot") => self.snapshot(request, now),
            Some("detail_request") => {
                let Some(owner) = request["rowId"].as_str().and_then(Owner::parse) else {
                    return json!({"ok":false,"error":"tab_unavailable"});
                };
                if process::live_browser_start(owner.browser) != Some(owner.start) {
                    return json!({"ok":false,"error":"tab_unavailable"});
                }
                self.details
                    .request(owner, request["documentId"].as_str(), &self.clients, now)
            }
            Some("detail_read" | "detail_result") => {
                let id = request["requestId"].as_str().unwrap_or_default();
                if let Some((pid, start)) = self.details.browser_for(id) {
                    if process::start_time(pid) != Some(start) {
                        self.details.disconnect(id, now);
                    }
                }
                if request["type"] == "detail_read" {
                    self.details.read(id)
                } else {
                    self.details.result(&request, now)
                }
            }
            _ => json!({"ok":false,"error":"unsupported"}),
        }
    }

    fn tick(&mut self) {
        let instant = Instant::now();
        self.clients
            .retain(|_, c| instant.duration_since(c.received) < CLIENT_TTL);
        self.details.refresh(&self.clients, instant);
        let roots: BTreeSet<_> = self
            .clients
            .values()
            .map(|c| (c.snapshot.browser, c.start))
            .collect();
        let samples = process::scan(&roots);
        let mut drafts = Vec::new();
        for (root, procs) in &samples {
            let profiles: Vec<_> = self
                .clients
                .values()
                .filter(|c| (c.snapshot.browser, c.start) == *root)
                .map(|c| &c.snapshot)
                .collect();
            drafts.extend(attribute(*root, &profiles, procs));
        }
        let settings = fs::read(self.support.join("alert-settings.json"))
            .ok()
            .and_then(|d| serde_json::from_slice::<Settings>(&d).ok())
            .filter(Settings::valid)
            .unwrap_or_default();
        let now = millis();
        let rows = self.trends.update(drafts, now, &settings);
        let count = rows
            .iter()
            .filter(|r| matches!(r.kind, "page" | "discarded" | "unknown"))
            .count();
        let mut data = serde_json::to_vec(
            &json!({"updatedAt":now,"connected":!samples.is_empty(),"rows":rows,"tabCount":count}),
        )
        .expect("serializable rows");
        data.push(b'\n');
        self.cached = Arc::new(data);
    }
}

fn respond(mut stream: TcpStream, token: &str, monitor: &Mutex<Monitor>) -> io::Result<()> {
    // Winsock can inherit nonblocking mode from the polling listener. Each
    // connection runs on its own worker and waits for both handshake messages.
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    let hello = read_json(&stream, 256)?;
    let Some(challenge) = hello["challenge"]
        .as_str()
        .filter(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
    else {
        return Ok(());
    };
    super::write_json(
        &mut stream,
        &json!({"proof":super::proof(token, challenge)}),
    )?;
    let request = read_json(&stream, REQUEST_LIMIT)?;
    if request["token"].as_str() != Some(token) {
        return Ok(());
    }
    if request["type"] == "read" {
        let response = monitor.lock().unwrap().cached.clone();
        return stream.write_all(&response);
    }
    let response = monitor.lock().unwrap().handle(request, Instant::now());
    super::write_json(&mut stream, &response)
}

struct Listener {
    tcp: TcpListener,
    token: Arc<String>,
    path: PathBuf,
    _lock: fs::File,
}

impl Listener {
    fn bind(support: &Path) -> io::Result<Self> {
        fs::create_dir_all(support)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(support, fs::Permissions::from_mode(0o700))?;
        }
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(support.join("monitor-endpoint.lock"))?;
        lock.try_lock().map_err(io::Error::from)?;
        let tcp = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        tcp.set_nonblocking(true)?;
        let token = super::random_token()?;
        let endpoint = Endpoint {
            port: tcp.local_addr()?.port(),
            token: token.clone(),
        };
        // NamedTempFile creates a 0600 file on Unix; Windows inherits the
        // current user's LocalAppData ACL. Never put titles or samples on disk.
        let mut tmp = tempfile::NamedTempFile::new_in(support)?;
        serde_json::to_writer(&mut tmp, &endpoint)?;
        tmp.flush()?;
        let path = support.join(ENDPOINT);
        tmp.persist(&path)?;
        Ok(Self {
            tcp,
            token: Arc::new(token),
            path,
            _lock: lock,
        })
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub fn run_collector(support: &Path) -> io::Result<()> {
    let owner = env::var("TABMEMORY_PARENT_PID")
        .ok()
        .map(|s| {
            let pid = s
                .parse::<u32>()
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
            let start = process::start_time(pid).ok_or_else(|| {
                io::Error::new(io::ErrorKind::NotFound, "Parent process unavailable")
            })?;
            Ok::<_, io::Error>((pid, start))
        })
        .transpose()?;
    let listener = Listener::bind(support)?;
    let monitor = Arc::new(Mutex::new(Monitor::new(support)));
    let active = Arc::new(AtomicUsize::new(0));
    let mut next_sample = Instant::now();
    loop {
        if Instant::now() >= next_sample {
            if owner.is_some_and(|(pid, start)| process::start_time(pid) != Some(start)) {
                return Ok(());
            }
            monitor.lock().unwrap().tick();
            next_sample = Instant::now() + Duration::from_secs(5);
        }
        match listener.tcp.accept() {
            Ok((stream, _)) if active.load(Ordering::Relaxed) < 8 => {
                let (active, token, monitor) = (
                    Arc::clone(&active),
                    Arc::clone(&listener.token),
                    Arc::clone(&monitor),
                );
                active.fetch_add(1, Ordering::Relaxed);
                thread::spawn(move || {
                    let _ = respond(stream, &token, &monitor);
                    active.fetch_sub(1, Ordering::Relaxed);
                });
            }
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(50))
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
}

pub fn self_test() -> io::Result<()> {
    #[cfg(any(windows, target_os = "linux"))]
    process::verify_local_measurement()?;
    let temp = tempfile::tempdir()?;
    let listener = Listener::bind(temp.path())?;
    listener.tcp.set_nonblocking(false)?;
    let monitor = Mutex::new(Monitor::new(temp.path()));
    let path = temp.path().to_owned();
    let client = thread::spawn(move || query(&path));
    let (stream, _) = listener.tcp.accept()?;
    // Exercise the socket mode seen on Windows, including on Unix test hosts.
    stream.set_nonblocking(true)?;
    respond(stream, &listener.token, &monitor)?;
    let result = client
        .join()
        .map_err(|_| io::Error::other("Self-test client failed"))??;
    if result["connected"] != false || result["tabCount"] != 0 {
        return Err(io::Error::other("Invalid initial collector state"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chrome_frame_rejects_oversize_and_truncation() {
        assert!(frame(&mut (5 * 1024 * 1024u32).to_ne_bytes().as_slice()).is_err());
        assert!(frame(&mut 40u32.to_ne_bytes().as_slice()).is_err());
        let mut data = 2u32.to_ne_bytes().to_vec();
        data.extend(b"{}");
        assert_eq!(frame(&mut data.as_slice()).unwrap().unwrap(), b"{}");
    }
    #[test]
    fn stale_endpoint_cannot_receive_the_token_or_titles() {
        let temp = tempfile::tempdir().unwrap();
        let fake = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let ep = Endpoint {
            port: fake.local_addr().unwrap().port(),
            token: super::super::random_token().unwrap(),
        };
        fs::write(temp.path().join(ENDPOINT), serde_json::to_vec(&ep).unwrap()).unwrap();
        let path = temp.path().to_owned();
        let client = thread::spawn(move || {
            send(
                &path,
                json!({"type":"snapshot","tabs":[{"title":"private title"}]}),
            )
        });
        let (mut stream, _) = fake.accept().unwrap();
        let hello = read_json(&stream, 256).unwrap();
        assert_eq!(hello.as_object().unwrap().len(), 1);
        assert!(hello["challenge"].is_string());
        super::super::write_json(&mut stream, &json!({"proof":"wrong"})).unwrap();
        assert_eq!(
            client.join().unwrap().unwrap_err().kind(),
            io::ErrorKind::ConnectionRefused
        );
        let mut pending = Vec::new();
        stream.read_to_end(&mut pending).unwrap();
        assert!(pending.is_empty());
    }

    #[test]
    fn authenticated_loopback_roundtrip() {
        self_test().unwrap();
    }
}
