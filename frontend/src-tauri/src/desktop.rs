use std::fs::{self, File, TryLockError};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
use objc2_app_kit::{NSWindow, NSWindowButton};
use rand::Rng;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::Manager;

use crate::machine;
use crate::update;

#[tauri::command]
async fn get_backend_port(state: tauri::State<'_, Arc<OnceLock<Result<u16, String>>>>) -> Result<u16, String> {
    let cell = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || cell.wait().clone())
        .await
        .map_err(|e| e.to_string())?
}

fn data_dir() -> std::path::PathBuf {
    dirs::data_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("com.agentrove.app")
}

fn acquire_instance_lock(data_dir: &std::path::Path, wait: Duration) -> Result<File, TryLockError> {
    let file = fs::create_dir_all(data_dir)
        .and_then(|()| File::create(data_dir.join(".instance.lock")))
        .map_err(TryLockError::Error)?;
    let deadline = Instant::now() + wait;
    loop {
        match file.try_lock() {
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(100));
            }
            result => return result.map(|()| file),
        }
    }
}

fn ensure_secret_key(data_dir: &std::path::Path) -> String {
    fs::create_dir_all(data_dir).ok();
    let key_path = data_dir.join(".secret_key");
    if let Ok(key) = fs::read_to_string(&key_path) {
        let key = key.trim().to_string();
        if key.len() >= 32 {
            return key;
        }
    }
    let mut rng = rand::rng();
    let key: String = (0..32)
        .map(|_| format!("{:02x}", rng.random_range(0u8..=255)))
        .collect();
    fs::write(&key_path, &key).ok();
    key
}

fn resolve_backend_binary(package_info: &tauri::PackageInfo) -> std::path::PathBuf {
    #[cfg(debug_assertions)]
    {
        let dev_binary = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("backend-sidecar")
            .join("agentrove-backend");
        if dev_binary.exists() {
            return dev_binary;
        }
    }

    let resource_dir = tauri::utils::platform::resource_dir(package_info, &tauri::Env::default())
        .expect("failed to resolve resource dir");

    let binary = resource_dir
        .join("_up_")
        .join("backend-sidecar")
        .join("agentrove-backend");
    if binary.exists() {
        return binary;
    }

    let direct = resource_dir.join("backend-sidecar").join("agentrove-backend");
    if direct.exists() {
        return direct;
    }

    panic!(
        "Backend binary not found at {:?} or {:?}",
        binary, direct
    );
}

fn pick_available_port() -> u16 {
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("failed to bind ephemeral port");
    listener.local_addr().unwrap().port()
}

fn backend_ready(port: u16) -> bool {
    let mut stream = match TcpStream::connect(("127.0.0.1", port)) {
        Ok(stream) => stream,
        Err(_) => return false,
    };
    let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
    let request =
        b"GET /api/v1/readyz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    if stream.write_all(request).is_err() {
        return false;
    }
    let mut response = String::new();
    if stream.read_to_string(&mut response).is_err() {
        return false;
    }
    response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.0 200")
}

fn terminate_backend_process(backend: &Arc<Mutex<Option<Child>>>) {
    if let Ok(mut guard) = backend.lock() {
        if let Some(ref mut child) = *guard {
            let pid = child.id() as libc::pid_t;
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
            let _ = child.wait();
        }
        *guard = None;
    }
}

fn pipe_output<R: Read + Send + 'static>(stream: R, is_err: bool) {
    std::thread::spawn(move || {
        let reader = BufReader::new(stream);
        for line in reader.lines().map_while(Result::ok) {
            if is_err {
                eprintln!("[backend] {}", line);
            } else {
                println!("[backend] {}", line);
            }
        }
    });
}

fn spawn_backend(
    package_info: &tauri::PackageInfo,
    data_dir: &std::path::Path,
    secret_key: &str,
    port: u16,
) -> Child {
    let backend_bin = resolve_backend_binary(package_info);
    let mut backend_path = std::env::var("PATH").unwrap_or_default();
    if let Some(home) = dirs::home_dir() {
        // OpenCode lives in ~/.opencode/bin; Tauri gives the backend an explicit PATH.
        backend_path.push_str(&format!(":{}/.opencode/bin", home.display()));
        backend_path.push_str(&format!(":{}/.local/bin", home.display()));
    }
    backend_path.push_str(":/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin");

    let db_path = data_dir.join("agentrove.db").to_string_lossy().to_string();
    let mut command = Command::new(&backend_bin);
    command
        .env("SECRET_KEY", secret_key)
        .env("BASE_URL", format!("http://127.0.0.1:{port}"))
        .env("DATABASE_URL", format!("sqlite+aiosqlite:///{db_path}"))
        .env("PATH", backend_path)
        .env(
            "STORAGE_PATH",
            data_dir.join("storage").to_string_lossy().to_string(),
        )
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    unsafe {
        command.pre_exec(|| {
            if libc::setpgid(0, 0) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    let mut child = command.spawn().expect("failed to spawn backend process");

    if let Some(stdout) = child.stdout.take() {
        pipe_output(stdout, false);
    }
    if let Some(stderr) = child.stderr.take() {
        pipe_output(stderr, true);
    }

    child
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show Agentrove", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Agentrove", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;

    TrayIconBuilder::new()
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("Agentrove")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;

    Ok(())
}

pub fn run() {
    let context = tauri::generate_context!();
    let data_dir = data_dir();
    // Debug builds skip the lock so `desktop:dev` can run beside the installed app.
    let mut instance_lock = if cfg!(debug_assertions) {
        None
    } else {
        // An updater restart starts the new process before the old one has exited.
        match acquire_instance_lock(&data_dir, Duration::from_secs(2)) {
            Ok(lock) => Some(lock),
            Err(TryLockError::WouldBlock) => std::process::exit(0),
            Err(TryLockError::Error(error)) => {
                eprintln!("[instance] lock unavailable: {error}");
                None
            }
        }
    };
    let secret_key = ensure_secret_key(&data_dir);
    let port = pick_available_port();
    let backend_port: Arc<OnceLock<Result<u16, String>>> = Arc::new(OnceLock::new());
    let backend_process: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));
    let backend_for_exit = backend_process.clone();

    let child = spawn_backend(context.package_info(), &data_dir, &secret_key, port);
    *backend_process.lock().unwrap() = Some(child);

    // A setup panic aborts on macOS (raised in an extern "C" callback), so no unwinding cleanup runs.
    let backend_for_panic = backend_process.clone();
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        terminate_backend_process(&backend_for_panic);
        default_hook(info);
    }));

    let port_ref = backend_port.clone();
    std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < deadline {
            if backend_ready(port) {
                let _ = port_ref.set(Ok(port));
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        eprintln!("[backend] readyz timeout");
        let _ = port_ref.set(Err(
            "Backend failed readiness checks within startup timeout".to_string(),
        ));
    });

    tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(backend_port.clone())
        .manage(machine::MachineLocks::default())
        .manage(update::UpdateLifecycle::default())
        .invoke_handler(tauri::generate_handler![
            get_backend_port,
            machine::machine_pair,
            machine::machine_refresh,
            machine::machine_unpair,
            machine::machine_forget,
            machine::machine_probe,
            update::update_check,
            update::update_download,
            update::update_install
        ])
        .on_window_event(|window, event| {
            // Close = hide to tray; real exit is tray Quit (app.exit bypasses this).
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(move |app| {
            // Keep a titled overlay bar so minimize works (borderless can't on macOS);
            // hide native traffic lights — frontend draws custom ones.
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(ns_window) = window.ns_window() {
                    unsafe {
                        let ns_window = &*(ns_window as *const NSWindow);
                        for kind in [
                            NSWindowButton::CloseButton,
                            NSWindowButton::MiniaturizeButton,
                            NSWindowButton::ZoomButton,
                        ] {
                            if let Some(button) = ns_window.standardWindowButton(kind) {
                                button.setHidden(true);
                            }
                        }
                    }
                }
            }

            build_tray(app)?;

            let _ = std::panic::take_hook();
            Ok(())
        })
        .build(context)
        .expect("error while running tauri application")
        .run(move |_app, event| {
            if matches!(
                event,
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
            ) {
                terminate_backend_process(&backend_for_exit);
            }
            // The auth store is saved by now: plugins handle Exit before this callback.
            if matches!(event, tauri::RunEvent::Exit) {
                drop(instance_lock.take());
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_data_dir(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("agentrove-{name}-{}", std::process::id()))
    }

    #[test]
    fn instance_lock_admits_one_holder_at_a_time() {
        let dir = temp_data_dir("instance-lock");
        let wait = Duration::from_millis(10);

        let first = acquire_instance_lock(&dir, wait).unwrap();
        assert!(matches!(
            acquire_instance_lock(&dir, wait),
            Err(TryLockError::WouldBlock)
        ));
        drop(first);
        assert!(acquire_instance_lock(&dir, wait).is_ok());

        let not_a_directory = dir.join(".instance.lock");
        assert!(matches!(
            acquire_instance_lock(&not_a_directory, wait),
            Err(TryLockError::Error(_))
        ));

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn instance_lock_released_during_the_wait_is_acquired() {
        let dir = temp_data_dir("instance-lock-wait");
        let held = acquire_instance_lock(&dir, Duration::ZERO).unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            drop(held);
        });

        assert!(acquire_instance_lock(&dir, Duration::from_secs(1)).is_ok());

        release.join().unwrap();
        fs::remove_dir_all(dir).unwrap();
    }
}
