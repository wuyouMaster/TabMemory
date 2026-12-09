use std::{
    fs, io,
    path::{Path, PathBuf},
    process::Command,
};

use super::{replace_if_changed, HOST};

const EXTENSIONS_PAGE: &str = "chrome://extensions/";

#[cfg(target_os = "macos")]
pub fn resources(app: &tauri::App) -> tauri::Result<PathBuf> {
    use tauri::Manager;
    app.path().resource_dir()
}

#[cfg(not(target_os = "macos"))]
pub fn resources(_: &tauri::App) -> io::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    exe.parent()
        .map(Path::to_owned)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "application directory unavailable"))
}

#[cfg(any(target_os = "linux", windows))]
pub use tabmemory_portable::{query, send, support_dir};

#[cfg(target_os = "macos")]
pub fn support_dir() -> io::Result<PathBuf> {
    std::env::home_dir()
        .map(|home| home.join("Library/Application Support/TabMemory"))
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "home directory unavailable"))
}

#[cfg(target_os = "macos")]
pub fn query(support: &Path) -> io::Result<serde_json::Value> {
    send(support, serde_json::json!({"type": "read"}))
}

#[cfg(target_os = "macos")]
pub fn send(support: &Path, request: serde_json::Value) -> io::Result<serde_json::Value> {
    use std::{
        io::{BufRead, BufReader, Read, Write},
        os::unix::net::UnixStream,
        time::Duration,
    };
    let mut stream = UnixStream::connect(support.join("monitor.sock"))?;
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    let mut bytes = serde_json::to_vec(&request)?;
    bytes.push(b'\n');
    stream.write_all(&bytes)?;
    let mut line = String::new();
    BufReader::new(stream)
        .take(8 * 1024 * 1024)
        .read_line(&mut line)?;
    Ok(serde_json::from_str(&line)?)
}

#[cfg(target_os = "macos")]
fn manifest_dir(_: &Path) -> io::Result<PathBuf> {
    std::env::home_dir()
        .map(|home| home.join("Library/Application Support/Google/Chrome/NativeMessagingHosts"))
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "home directory unavailable"))
}

#[cfg(target_os = "linux")]
fn manifest_dir(_: &Path) -> io::Result<PathBuf> {
    fn absolute_env(name: &str) -> Option<PathBuf> {
        std::env::var_os(name)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    }
    let chrome = absolute_env("CHROME_USER_DATA_DIR").or_else(|| {
        absolute_env("CHROME_CONFIG_HOME")
            .or_else(|| absolute_env("XDG_CONFIG_HOME"))
            .or_else(|| std::env::home_dir().map(|home| home.join(".config")))
            .map(|config| config.join("google-chrome"))
    });
    chrome
        .map(|dir| dir.join("NativeMessagingHosts"))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "Chrome configuration directory unavailable",
            )
        })
}

#[cfg(windows)]
fn manifest_dir(support: &Path) -> io::Result<PathBuf> {
    Ok(support.to_owned())
}

pub fn register_host(support: &Path, manifest: &[u8]) -> io::Result<()> {
    let dir = manifest_dir(support)?;
    fs::create_dir_all(&dir)?;
    let file = dir.join(format!("{HOST}.json"));
    replace_if_changed(&file, manifest)?;
    #[cfg(windows)]
    {
        use winreg::{enums::HKEY_CURRENT_USER, RegKey};
        let key = format!(r"Software\Google\Chrome\NativeMessagingHosts\{HOST}");
        let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(key)?;
        key.set_value("", &file.as_os_str())?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn run_open(command: &mut Command) -> io::Result<()> {
    if command.status()?.success() {
        Ok(())
    } else {
        Err(io::Error::other("系统无法打开所选目标"))
    }
}

#[cfg(not(target_os = "macos"))]
fn run_open(command: &mut Command) -> io::Result<()> {
    use std::process::Stdio;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    // A fresh Chrome instance may outlive the command that opened it.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

pub fn open_folder(folder: &Path) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    let open = PathBuf::from("/usr/bin/open");
    #[cfg(target_os = "linux")]
    let open = PathBuf::from("xdg-open");
    #[cfg(windows)]
    let open =
        PathBuf::from(std::env::var_os("SystemRoot").ok_or_else(|| {
            io::Error::new(io::ErrorKind::NotFound, "Windows directory unavailable")
        })?)
        .join("explorer.exe");
    run_open(Command::new(open).arg(folder))
}

#[cfg(target_os = "macos")]
pub fn open_extensions() -> io::Result<()> {
    run_open(Command::new("/usr/bin/open").args(["-b", "com.google.Chrome", EXTENSIONS_PAGE]))
}

#[cfg(target_os = "linux")]
pub fn open_extensions() -> io::Result<()> {
    match run_open(Command::new("google-chrome").arg(EXTENSIONS_PAGE)) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            run_open(Command::new("google-chrome-stable").arg(EXTENSIONS_PAGE))
        }
        result => result,
    }
}

#[cfg(windows)]
pub fn open_extensions() -> io::Result<()> {
    use std::ffi::OsString;
    use winreg::{
        enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
        RegKey,
    };
    let registered = [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE]
        .into_iter()
        .filter_map(|hive| {
            RegKey::predef(hive)
                .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe")
                .ok()?
                .get_value::<OsString, _>("")
                .ok()
                .map(PathBuf::from)
        });
    let defaults = ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(|dir| PathBuf::from(dir).join(r"Google\Chrome\Application\chrome.exe"));
    let chrome = registered
        .chain(defaults)
        .find(|exe| exe.is_file())
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "没有找到 Google Chrome"))?;
    run_open(Command::new(chrome).arg(EXTENSIONS_PAGE))
}
