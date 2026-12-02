mod model;
mod process;
mod service;

pub use service::{run_bridge, run_collector, self_test};

use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use std::{
    env, fs,
    io::{self, BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::{Path, PathBuf},
    time::Duration,
};

const REQUEST_LIMIT: usize = 4 * 1024 * 1024 + 4096;
const RESPONSE_LIMIT: usize = 32 * 1024 * 1024;
const ENDPOINT: &str = "monitor-endpoint.json";

#[derive(Serialize, Deserialize)]
struct Endpoint {
    port: u16,
    token: String,
}

pub fn support_dir() -> io::Result<PathBuf> {
    if let Some(path) = env::var_os("TABMEMORY_SUPPORT_DIR") {
        let path = PathBuf::from(path);
        if path.is_absolute() {
            return Ok(path);
        }
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "TABMEMORY_SUPPORT_DIR must be absolute",
        ));
    }
    #[cfg(windows)]
    let base = env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(not(windows))]
    let base = env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/share")));
    base.map(|p| p.join("TabMemory"))
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "User data directory unavailable"))
}

fn read_json(reader: impl Read, limit: usize) -> io::Result<Value> {
    let mut bytes = Vec::new();
    BufReader::new(reader)
        .take(limit as u64 + 1)
        .read_until(b'\n', &mut bytes)?;
    if bytes.last() != Some(&b'\n') || bytes.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid message length",
        ));
    }
    Ok(serde_json::from_slice(&bytes)?)
}

fn random_token() -> io::Result<String> {
    let mut secret = [0; 32];
    getrandom::fill(&mut secret).map_err(|e| io::Error::other(e.to_string()))?;
    Ok(secret.iter().map(|b| format!("{b:02x}")).collect())
}

fn proof(token: &str, challenge: &str) -> String {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(token.as_bytes()).expect("HMAC accepts any key size");
    mac.update(challenge.as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn write_json(stream: &mut TcpStream, message: &Value) -> io::Result<()> {
    let mut bytes = serde_json::to_vec(message)?;
    bytes.push(b'\n');
    stream.write_all(&bytes)
}

fn send(support: &Path, mut message: Value) -> io::Result<Value> {
    let endpoint: Endpoint = serde_json::from_slice(&fs::read(support.join(ENDPOINT))?)?;
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, endpoint.port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(1))?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    // A killed collector can leave its port number on disk. Verify its identity
    // on this very connection before transmitting any tab title or credential.
    let challenge = random_token()?;
    write_json(&mut stream, &json!({"challenge":challenge}))?;
    if read_json(&stream, 256)
        .ok()
        .and_then(|v| v["proof"].as_str().map(str::to_owned))
        != Some(proof(&endpoint.token, &challenge))
    {
        return Err(io::Error::new(
            io::ErrorKind::ConnectionRefused,
            "Collector identity changed",
        ));
    }
    message["token"] = Value::String(endpoint.token);
    write_json(&mut stream, &message)?;
    let answer = read_json(stream, RESPONSE_LIMIT)?;
    if answer.get("ok") == Some(&Value::Bool(false)) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Collector rejected request",
        ));
    }
    Ok(answer)
}

pub fn query(support: &Path) -> io::Result<Value> {
    send(support, json!({"type":"read"}))
}
