#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod platform;

use std::{
    fs, io,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalRect, PhysicalSize, State,
    WebviewWindow, WindowEvent,
};

const HOST: &str = "local.tabmemory.monitor";
const EXTENSION_ID: &str = "ehjpjmfjjeoecmchjbaejilbngiefcif";

const ORB_SIZE: LogicalSize<f64> = LogicalSize::new(160.0, 192.0);
const PANEL_MIN: LogicalSize<f64> = LogicalSize::new(320.0, 245.0);

struct PanelLayout {
    compact: bool,
    expanded: LogicalSize<f64>,
    // Distance from the expanded panel's bottom-right to the orb's bottom-right.
    // Nonzero when an orb near the left or top edge couldn't expand fully in that direction.
    orb_inset: LogicalSize<f64>,
}

struct Monitor {
    support: PathBuf,
    resources: PathBuf,
    stopping: AtomicBool,
    child: Mutex<Option<Child>>,
    layout: Mutex<PanelLayout>,
    settings_write: Mutex<()>,
    latest: Mutex<Result<serde_json::Value, String>>,
}

fn replace_if_changed(path: &Path, content: &[u8]) -> io::Result<()> {
    if fs::read(path).ok().as_deref() == Some(content) {
        return Ok(());
    }
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&temporary, content)?;
    fs::rename(temporary, path)
}

impl Monitor {
    fn prepare(&self) -> io::Result<()> {
        fs::create_dir_all(&self.support)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.support, fs::Permissions::from_mode(0o700))?;
        }
        let folder = self.support.join("extension");
        fs::create_dir_all(&folder)?;
        for entry in fs::read_dir(self.resources.join("extension"))? {
            let entry = entry?;
            if entry.file_type()?.is_file() {
                replace_if_changed(&folder.join(entry.file_name()), &fs::read(entry.path())?)?;
            }
        }
        let manifest = serde_json::json!({
            "name": HOST,
            "description": "TabMemory local Chrome bridge",
            "path": self.helper("tabmemory-bridge"),
            "type": "stdio",
            "allowed_origins": [format!("chrome-extension://{EXTENSION_ID}/")],
        });
        platform::register_host(&self.support, &serde_json::to_vec_pretty(&manifest)?)
    }

    fn helper(&self, name: &str) -> PathBuf {
        self.resources
            .join("bin")
            .join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
    }

    fn start_collector(&self) -> io::Result<()> {
        let mut child = self.child.lock().unwrap();
        if self.stopping.load(Ordering::Acquire) {
            return Ok(());
        }
        if let Some(process) = child.as_mut() {
            if process.try_wait()?.is_none() {
                return Ok(());
            }
        }
        let mut command = Command::new(self.helper("tabmemory-collector"));
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        *child = Some(
            command
                .arg("--serve")
                .env("TABMEMORY_PARENT_PID", std::process::id().to_string())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .spawn()?,
        );
        Ok(())
    }

    fn stop(&self) {
        self.stopping.store(true, Ordering::Release);
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn disconnected() -> serde_json::Value {
    serde_json::json!({"connected": false, "tabCount": 0, "updatedAt": 0, "rows": []})
}

// Keep tray alerts working while the webview is hidden.
fn watch_collector(app: AppHandle) {
    std::thread::spawn(move || {
        let monitor = app.state::<Monitor>();
        let mut last_alerts = Vec::<String>::new();
        while !monitor.stopping.load(Ordering::Acquire) {
            let result = match platform::query(&monitor.support) {
                Ok(value) => Ok(value),
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                    ) =>
                {
                    monitor
                        .start_collector()
                        .map(|()| disconnected())
                        .map_err(|e| e.to_string())
                }
                Err(e) => Err(format!("无法读取本机内存采样：{e}")),
            };
            let mut alerts: Vec<String> = Vec::new();
            if let Some(rows) = result.as_ref().ok().and_then(|v| v["rows"].as_array()) {
                for row in rows.iter().filter(|r| r["alert"] == true) {
                    if let Some(title) = row["title"].as_str() {
                        alerts.push(title.to_owned());
                    }
                }
            }
            if alerts != last_alerts {
                if let Some(tray) = app.tray_by_id("memory") {
                    if alerts.is_empty() {
                        let _ = tray.set_title(None::<&str>);
                        let _ = tray.set_tooltip(Some("TabMemory · 标签页内存"));
                    } else {
                        let _ = tray.set_title(Some(format!("↑{}", alerts.len())));
                        let _ = tray.set_tooltip(Some(format!("内存持续增长 · {}", alerts[0])));
                    }
                }
                last_alerts = alerts;
            }
            *monitor.latest.lock().unwrap() = result;
            std::thread::sleep(Duration::from_secs(2));
        }
    });
}

#[tauri::command]
fn read_snapshot(monitor: State<'_, Monitor>) -> Result<serde_json::Value, String> {
    monitor.latest.lock().unwrap().clone()
}

async fn detail_exchange(
    support: PathBuf,
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || platform::send(&support, request))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("无法联系本机采集器：{e}"))
}

#[tauri::command]
async fn request_tab_detail(
    row_id: String,
    document_id: Option<String>,
    monitor: State<'_, Monitor>,
) -> Result<serde_json::Value, String> {
    if row_id.is_empty() || row_id.len() > 512 {
        return Err("无效的标签页标识".into());
    }
    if document_id.as_ref().is_some_and(|id| id.len() > 256) {
        return Err("无效的页面文档标识".into());
    }
    detail_exchange(
        monitor.support.clone(),
        serde_json::json!({"type":"detail_request", "rowId":row_id, "documentId":document_id}),
    )
    .await
}

#[tauri::command]
async fn read_tab_detail(
    request_id: String,
    monitor: State<'_, Monitor>,
) -> Result<serde_json::Value, String> {
    if request_id.is_empty() || request_id.len() > 128 {
        return Err("无效的分析标识".into());
    }
    detail_exchange(
        monitor.support.clone(),
        serde_json::json!({"type":"detail_read", "requestId":request_id}),
    )
    .await
}

#[derive(serde::Serialize, serde::Deserialize)]
struct AlertSettings {
    #[serde(rename = "growthMB")]
    growth_mb: u32,
    #[serde(rename = "growthPercent")]
    growth_percent: u32,
}

impl AlertSettings {
    fn valid(&self) -> bool {
        (1..=10_000).contains(&self.growth_mb) && (1..=1_000).contains(&self.growth_percent)
    }
}

#[tauri::command]
fn get_alert_settings(monitor: State<'_, Monitor>) -> Result<AlertSettings, String> {
    let data = match fs::read(monitor.support.join("alert-settings.json")) {
        Ok(data) => data,
        Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(e.to_string()),
    };
    Ok(serde_json::from_slice::<AlertSettings>(&data)
        .ok()
        .filter(|v| v.valid())
        .unwrap_or(AlertSettings {
            growth_mb: 100,
            growth_percent: 20,
        }))
}

#[tauri::command]
fn set_alert_settings(
    monitor: State<'_, Monitor>,
    settings: AlertSettings,
) -> Result<AlertSettings, String> {
    if !settings.valid() {
        return Err("增长量应为 1–10000 MB，增长率应为 1–1000% 的整数。".into());
    }
    let data = serde_json::to_vec(&settings).map_err(|e| e.to_string())?;
    let _guard = monitor.settings_write.lock().unwrap();
    replace_if_changed(&monitor.support.join("alert-settings.json"), &data)
        .map_err(|e| e.to_string())?;
    Ok(settings)
}

fn resize_panel(
    window: &WebviewWindow,
    compact: bool,
    size: LogicalSize<f64>,
    panel_min: LogicalSize<f64>,
) -> tauri::Result<()> {
    window.set_resizable(true)?;
    window.set_max_size(None::<LogicalSize<f64>>)?;
    window.set_min_size(Some(if compact { ORB_SIZE } else { panel_min }))?;
    window.set_size(size)?;
    if compact {
        window.set_max_size(Some(ORB_SIZE))?;
        // GTK gives non-resizable WebKit windows a 200 px natural size.
        // Equal bounds preserve the compact canvas, including room for bubbles.
        #[cfg(not(target_os = "linux"))]
        window.set_resizable(false)?;
    }
    Ok(())
}

fn expanded_bounds(
    work: &PhysicalRect<i32, u32>,
    scale: f64,
) -> (LogicalSize<f64>, LogicalSize<f64>) {
    let available = work.size.to_logical::<f64>(scale);
    let minimum = LogicalSize::new(
        PANEL_MIN.width.min(available.width),
        PANEL_MIN.height.min(available.height),
    );
    (minimum, available)
}

fn clamp_to_work_area(
    origin: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    work: &PhysicalRect<i32, u32>,
) -> PhysicalPosition<i32> {
    let last_x = work
        .position
        .x
        .saturating_add_unsigned(work.size.width.saturating_sub(size.width));
    let last_y = work
        .position
        .y
        .saturating_add_unsigned(work.size.height.saturating_sub(size.height));
    PhysicalPosition::new(
        origin.x.clamp(work.position.x, last_x),
        origin.y.clamp(work.position.y, last_y),
    )
}

fn initial_orb_position(work: &PhysicalRect<i32, u32>, scale: f64) -> PhysicalPosition<i32> {
    // GTK can report a 0×0 outer size before the window is first shown.
    let orb = ORB_SIZE.to_physical::<u32>(scale);
    let inset = LogicalSize::new(112.0, 120.0).to_physical::<u32>(scale);
    PhysicalPosition::new(
        work.position.x.saturating_add_unsigned(
            work.size
                .width
                .saturating_sub(orb.width)
                .saturating_sub(inset.width),
        ),
        work.position.y.saturating_add_unsigned(
            work.size
                .height
                .saturating_sub(orb.height)
                .saturating_sub(inset.height),
        ),
    )
}

fn position_after_resize(
    origin: PhysicalPosition<i32>,
    before: PhysicalSize<u32>,
    after: PhysicalSize<u32>,
    inset: PhysicalSize<u32>,
    work: Option<&PhysicalRect<i32, u32>>,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let axis = |pos: i32, from: u32, to: u32, inset: u32| {
        let offset = inset.min(from.saturating_sub(to));
        (i64::from(pos) + i64::from(from) - i64::from(to) - i64::from(offset))
            .clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32
    };
    let ideal = PhysicalPosition::new(
        axis(origin.x, before.width, after.width, inset.width),
        axis(origin.y, before.height, after.height, inset.height),
    );
    let actual = work.map_or(ideal, |work| clamp_to_work_area(ideal, after, work));
    let inset = PhysicalSize::new(
        actual.x.saturating_sub(ideal.x).max(0) as u32,
        actual.y.saturating_sub(ideal.y).max(0) as u32,
    );
    (actual, inset)
}

#[tauri::command]
fn set_compact(
    window: WebviewWindow,
    monitor: State<'_, Monitor>,
    compact: bool,
) -> Result<(), String> {
    let mut layout = monitor.layout.lock().unwrap();
    if layout.compact == compact {
        return Ok(());
    }

    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let before = window.inner_size().map_err(|e| e.to_string())?;
    let old_size = before.to_logical::<f64>(scale);
    let origin = window.outer_position().ok();
    let display = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let work = display
        .as_ref()
        .map(|d| d.work_area())
        .filter(|w| w.size.width > 0 && w.size.height > 0);
    let mut size = if compact { ORB_SIZE } else { layout.expanded };
    let mut panel_min = PANEL_MIN;
    if let Some(work) = work {
        let (minimum, available) = expanded_bounds(work, scale);
        panel_min = minimum;
        if !compact {
            size.width = size.width.clamp(minimum.width, available.width);
            size.height = size.height.clamp(minimum.height, available.height);
        }
    }

    if let Err(err) = resize_panel(&window, compact, size, panel_min) {
        let _ = resize_panel(&window, layout.compact, old_size, panel_min);
        if let Some(origin) = origin {
            let _ = window.set_position(origin);
        }
        return Err(err.to_string());
    }
    if compact {
        layout.expanded = LogicalSize::new(
            old_size.width.max(PANEL_MIN.width),
            old_size.height.max(PANEL_MIN.height),
        );
    }
    layout.compact = compact;

    let inset = layout.orb_inset.to_physical(scale);
    layout.orb_inset = LogicalSize::new(0.0, 0.0);
    if let Some(origin) = origin {
        let (position, correction) =
            position_after_resize(origin, before, size.to_physical(scale), inset, work);
        // Wayland compositors may manage window placement themselves.
        if window.set_position(position).is_ok() && !compact {
            layout.orb_inset = correction.to_logical(scale);
        }
    }
    Ok(())
}

#[tauri::command]
fn drag_panel(window: WebviewWindow, x: Option<f64>, y: Option<f64>) -> tauri::Result<()> {
    // AppKit may have already released the mouse event by the time the webview invokes us.
    #[cfg(target_os = "macos")]
    if let (Some(x), Some(y)) = (x, y) {
        if x.is_finite() && y.is_finite() {
            return window.set_position(tauri::LogicalPosition::new(x, y));
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (x, y);
    window.start_dragging()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SetupInfo {
    platform: &'static str,
    extension_folder: PathBuf,
}

#[tauri::command]
fn setup_info(monitor: State<'_, Monitor>) -> SetupInfo {
    SetupInfo {
        platform: std::env::consts::OS,
        extension_folder: monitor.support.join("extension"),
    }
}

#[tauri::command]
fn open_extension_folder(monitor: State<'_, Monitor>) -> Result<(), String> {
    platform::open_folder(&monitor.support.join("extension")).map_err(|e| e.to_string())
}
#[tauri::command]
fn open_chrome_extensions() -> Result<(), String> {
    platform::open_extensions()
        .map_err(|e| format!("无法打开扩展页，可在 Chrome 地址栏输入 chrome://extensions/。{e}"))
}
#[tauri::command]
fn hide_panel(window: WebviewWindow) -> tauri::Result<()> {
    window.hide()
}
#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0)
}

fn show_panel(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn main() {
    let application = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_panel(app)
        }))
        .invoke_handler(tauri::generate_handler![
            read_snapshot,
            request_tab_detail,
            read_tab_detail,
            get_alert_settings,
            set_alert_settings,
            set_compact,
            drag_panel,
            setup_info,
            open_extension_folder,
            open_chrome_extensions,
            hide_panel,
            quit_app
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let monitor = Monitor {
                support: platform::support_dir()?,
                resources: platform::resources(app)?,
                child: Mutex::new(None),
                stopping: AtomicBool::new(false),
                layout: Mutex::new(PanelLayout {
                    compact: true,
                    expanded: LogicalSize::new(432.0, 520.0),
                    orb_inset: LogicalSize::new(0.0, 0.0),
                }),
                settings_write: Mutex::new(()),
                latest: Mutex::new(Ok(disconnected())),
            };
            monitor.prepare()?;
            monitor.start_collector()?;
            app.manage(monitor);
            let show = MenuItem::with_id(app, "show", "显示悬浮窗", true, None::<&str>)?;
            let hide = MenuItem::with_id(app, "hide", "隐藏悬浮窗", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出 TabMemory", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &hide, &quit])?;
            let tray = TrayIconBuilder::with_id("memory");
            #[cfg(target_os = "macos")]
            let tray = tray.icon_templated(tauri::include_image!("icons/tray-template.png"));
            #[cfg(not(target_os = "macos"))]
            let tray = tray.icon(tauri::include_image!("icons/icon.png"));
            tray.tooltip("TabMemory · 标签页内存")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_panel(app),
                    "hide" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.hide();
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            if w.is_visible().unwrap_or(false) {
                                let _ = w.hide();
                            } else {
                                show_panel(app);
                            }
                        }
                    }
                })
                .build(app)?;
            let window = app.get_webview_window("main").unwrap();
            #[cfg(not(target_os = "linux"))]
            window.set_resizable(false)?;
            if let Ok(Some(display)) = window.primary_monitor() {
                let position = initial_orb_position(display.work_area(), display.scale_factor());
                let _ = window.set_position(position);
            }
            window.show()?;
            watch_collector(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("TabMemory could not initialize");
    application.run(|app, event| match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => show_panel(app),
        tauri::RunEvent::Exit => {
            if let Some(monitor) = app.try_state::<Monitor>() {
                monitor.stop();
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod position_tests {
    use super::*;

    fn area(x: i32, y: i32, width: u32, height: u32) -> PhysicalRect<i32, u32> {
        PhysicalRect {
            position: PhysicalPosition::new(x, y),
            size: PhysicalSize::new(width, height),
        }
    }

    #[test]
    fn default_insets_and_expanded_corner_follow_work_area_and_scale() {
        for scale in [1.0, 1.25, 2.0] {
            let work = area(-2500, -120, 2040, 1440);
            let orb = ORB_SIZE.to_physical::<u32>(scale);
            let panel = LogicalSize::new(432.0, 520.0).to_physical::<u32>(scale);
            let initial = initial_orb_position(&work, scale);
            assert_eq!(
                initial.x + orb.width as i32,
                -460 - (112.0 * scale).round() as i32
            );
            assert_eq!(
                initial.y + orb.height as i32,
                1320 - (120.0 * scale).round() as i32
            );
            let zero = PhysicalSize::new(0, 0);
            let (expanded, inset) = position_after_resize(initial, orb, panel, zero, Some(&work));
            assert_eq!(inset, zero);
            assert_eq!(
                expanded.y + panel.height as i32,
                initial.y + orb.height as i32
            );
            assert_eq!(
                position_after_resize(expanded, panel, orb, inset, Some(&work)).0,
                initial
            );
        }
    }

    #[test]
    fn clamped_expansion_restores_dragged_orb_and_follows_moved_panel() {
        let work = area(0, 24, 1280, 960);
        let orb = PhysicalSize::new(160, 192);
        let panel = PhysicalSize::new(432, 520);
        let initial = PhysicalPosition::new(15, 37);
        let (expanded, inset) =
            position_after_resize(initial, orb, panel, PhysicalSize::new(0, 0), Some(&work));
        assert_eq!(expanded, work.position);
        assert_eq!(
            position_after_resize(expanded, panel, orb, inset, Some(&work)).0,
            initial
        );
        let moved = PhysicalPosition::new(expanded.x + 40, expanded.y + 55);
        assert_eq!(
            position_after_resize(moved, panel, orb, inset, Some(&work)).0,
            PhysicalPosition::new(55, 92)
        );
    }

    #[test]
    fn tiny_work_area_uses_available_space() {
        let work = area(-15, 85, 210, 200);
        assert_eq!(
            expanded_bounds(&work, 1.0),
            (
                LogicalSize::new(210.0, 200.0),
                LogicalSize::new(210.0, 200.0)
            )
        );
        assert_eq!(
            initial_orb_position(&work, 1.0),
            PhysicalPosition::new(-15, 85)
        );
        let smaller_than_orb = area(-5, 9, 120, 90);
        assert_eq!(
            initial_orb_position(&smaller_than_orb, 1.0),
            smaller_than_orb.position
        );
    }
}
