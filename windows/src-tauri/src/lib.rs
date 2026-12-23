//! vnsite para escritorio Windows: ventana Tauri (WebView2) que levanta
//! el backend Node de vnsite en loopback (127.0.0.1, puerto libre) en
//! modo monousuario sin contraseña (VNSITE_SINGLE_USER=1) y muestra el
//! cliente web de siempre embebido. Así VNC (noVNC), RDP (IronRDP WASM),
//! SSH/SFTP/Terminal sync, libreta, ayuda integrada y portapapeles se
//! reutilizan tal cual, sin duplicar lógica en nativo. Es el equivalente
//! Windows de la app GTK de Debian (gtk/).
//!
//! Datos del usuario: %LOCALAPPDATA%\vnsite. El backend solo escucha en
//! loopback y muere con la ventana. Node va empaquetado como sidecar
//! (externalBin), porque vnsite necesita Node >= 22.5 (node:sqlite) y no
//! se puede dar por hecho que Windows lo tenga instalado.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize, RunEvent,
    WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

/// Puente JS->Rust para guardar la libreta exportada, equivalente al
/// puente JS->Python de la app GTK: la página ya sabe hablar con
/// `window.webkit.messageHandlers.vnsiteSaveFile.postMessage(json)` y
/// espera un evento `vnsite-save-result`, así que el frontend compartido
/// no necesita ningún cambio para Windows. Aquí se define ese objeto y
/// se reenvía al comando `save_file`, que abre el diálogo nativo.
const SAVE_BRIDGE: &str = r#"
window.webkit = window.webkit || {};
window.webkit.messageHandlers = window.webkit.messageHandlers || {};
window.webkit.messageHandlers.vnsiteSaveFile = {
  postMessage: function (payload) {
    window.__TAURI__.core.invoke('save_file', { payload: payload })
      .then(function (detail) {
        window.dispatchEvent(new CustomEvent('vnsite-save-result', { detail: detail }));
      })
      .catch(function (err) {
        window.dispatchEvent(new CustomEvent('vnsite-save-result', {
          detail: { status: 'error', message: String(err) }
        }));
      });
  }
};
"#;

struct Backend(Mutex<Option<Child>>);

/// Spike multimonitor: puente de pantallas para el cliente compartido,
/// misma interfaz window.vnsiteMonitors que en la app GTK.
const MONITORS_BRIDGE: &str = r#"
window.vnsiteMonitors = {
  list: function () { return window.__TAURI__.core.invoke('list_monitors'); },
  span: function (rect) { return window.__TAURI__.core.invoke('span_window', { rect: rect }); },
  restore: function () { return window.__TAURI__.core.invoke('restore_window'); },
  fullscreenOne: function () { return window.__TAURI__.core.invoke('fullscreen_one'); }
};
"#;

/// Geometría previa a abarcar pantallas, para restaurar al salir.
struct SavedWindow(Mutex<Option<(PhysicalPosition<i32>, PhysicalSize<u32>, bool)>>);

#[derive(serde::Deserialize)]
struct SpanRect {
    left: i32,
    top: i32,
    width: u32,
    height: u32,
}

#[tauri::command]
fn list_monitors(window: tauri::WebviewWindow) -> Result<serde_json::Value, String> {
    let primary = window.primary_monitor().map_err(|e| e.to_string())?;
    let monitors = window.available_monitors().map_err(|e| e.to_string())?;
    let list: Vec<serde_json::Value> = monitors
        .iter()
        .map(|m| {
            let pos = m.position();
            let size = m.size();
            let is_primary = primary
                .as_ref()
                .map(|p| p.position() == pos && p.size() == size)
                .unwrap_or(pos.x == 0 && pos.y == 0);
            serde_json::json!({
                "left": pos.x, "top": pos.y,
                "width": size.width, "height": size.height,
                "scale": m.scale_factor(),
                "physical": true,
                "primary": is_primary,
                "name": m.name().cloned().unwrap_or_default(),
            })
        })
        .collect();
    Ok(serde_json::Value::Array(list))
}

#[tauri::command]
fn span_window(
    window: tauri::WebviewWindow,
    saved: tauri::State<'_, SavedWindow>,
    rect: SpanRect,
) -> Result<serde_json::Value, String> {
    if rect.width < 200 || rect.height < 200 {
        return Err("rectángulo no válido".to_string());
    }
    {
        let mut guard = saved.0.lock().map_err(|e| e.to_string())?;
        if guard.is_none() {
            let pos = window.outer_position().map_err(|e| e.to_string())?;
            let size = window.outer_size().map_err(|e| e.to_string())?;
            let decorated = window.is_decorated().unwrap_or(true);
            *guard = Some((pos, size, decorated));
        }
    }
    let _ = window.set_fullscreen(false);
    let _ = window.set_decorations(false);
    window
        .set_position(PhysicalPosition::new(rect.left, rect.top))
        .map_err(|e| e.to_string())?;
    window
        .set_size(PhysicalSize::new(rect.width, rect.height))
        .map_err(|e| e.to_string())?;
    let _ = window.set_focus();
    let inner = window.inner_size().unwrap_or(PhysicalSize::new(0, 0));
    let outer = window.outer_size().unwrap_or(PhysicalSize::new(0, 0));
    let pos = window
        .outer_position()
        .unwrap_or(PhysicalPosition::new(0, 0));
    Ok(serde_json::json!({
        "note": format!(
            "ventana extendida; inner físico {}x{}, outer {}x{} en {},{}",
            inner.width, inner.height, outer.width, outer.height, pos.x, pos.y
        )
    }))
}

#[tauri::command]
fn fullscreen_one(window: tauri::WebviewWindow) -> Result<serde_json::Value, String> {
    window.set_fullscreen(true).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "note": "pantalla completa en la pantalla actual" }))
}

#[tauri::command]
fn restore_window(
    window: tauri::WebviewWindow,
    saved: tauri::State<'_, SavedWindow>,
) -> Result<serde_json::Value, String> {
    let _ = window.set_fullscreen(false);
    let previous = {
        let mut guard = saved.0.lock().map_err(|e| e.to_string())?;
        guard.take()
    };
    if let Some((pos, size, decorated)) = previous {
        let _ = window.set_decorations(decorated);
        let _ = window.set_position(pos);
        let _ = window.set_size(size);
    } else {
        let _ = window.set_decorations(true);
        let _ = window.set_size(LogicalSize::new(1280.0, 800.0));
        let _ = window.set_position(LogicalPosition::new(80.0, 80.0));
    }
    Ok(serde_json::json!({ "note": "ventana restaurada" }))
}


fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .expect("sin puerto libre en loopback")
        .local_addr()
        .expect("dirección local")
        .port()
}

/// %LOCALAPPDATA%\vnsite, como pide el diseño Windows. Si la variable no
/// existe (no debería pasar), se cae al directorio de datos local de Tauri.
fn data_dir(app: &AppHandle) -> PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.is_empty() {
            return PathBuf::from(local).join("vnsite");
        }
    }
    app.path()
        .app_local_data_dir()
        .expect("directorio de datos local")
}

/// Carpeta con server.js y public/: recursos del instalador en producción
/// (bundle.resources -> app/) o la raíz del repo en desarrollo.
fn app_dir(app: &AppHandle) -> PathBuf {
    if let Ok(resources) = app.path().resource_dir() {
        let bundled = resources.join("app");
        if bundled.join("server.js").exists() {
            return bundled;
        }
    }
    // Desarrollo: windows/src-tauri -> raíz del repo.
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// Node >= 22.5 (node:sqlite). El instalador trae el suyo como sidecar
/// junto al ejecutable (externalBin); en desarrollo, el del PATH.
fn node_binary() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = dir.join("node.exe");
            if bundled.exists() {
                return bundled;
            }
        }
    }
    PathBuf::from("node")
}

fn start_backend(app: &AppHandle, port: u16) -> Result<Child, String> {
    let home = app_dir(app);
    let data = data_dir(app);
    std::fs::create_dir_all(&data).map_err(|e| format!("no se pudo crear {}: {e}", data.display()))?;

    let mut cmd = Command::new(node_binary());
    cmd.arg(home.join("server.js"))
        .current_dir(&home)
        .env("HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("VNSITE_SINGLE_USER", "1")
        .env("VNSITE_DATA_DIR", &data)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("el backend de vnsite no arrancó (¿Node >= 22.5?): {e}"))?;

    // Esperar a /health, como hace la app GTK (hasta ~10 s).
    for _ in 0..100 {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!("el backend de vnsite terminó al arrancar ({status})"));
        }
        if health_ok(port) {
            return Ok(child);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    Err("el backend de vnsite no responde en loopback".to_string())
}

fn health_ok(port: u16) -> bool {
    let addr = format!("127.0.0.1:{port}");
    let Ok(mut stream) = TcpStream::connect(&addr) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
    let req = format!("GET /health HTTP/1.0\r\nHost: {addr}\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 64];
    match stream.read(&mut buf) {
        Ok(n) => String::from_utf8_lossy(&buf[..n]).contains(" 200 "),
        Err(_) => false,
    }
}

fn stop_backend(app: &AppHandle) {
    if let Some(state) = app.try_state::<Backend>() {
        if let Ok(mut guard) = state.0.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

/// Nombre de archivo seguro para la libreta: solo el nombre base, siempre
/// .json, igual que en la app GTK.
fn sanitize_filename(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if base.to_lowercase().ends_with(".json") && base.len() > 5 {
        base
    } else {
        "vnsite-libreta.json".to_string()
    }
}

/// Valida el payload del puente: nombre sugerido + texto JSON de la
/// libreta. La ruta la elige siempre el usuario en el diálogo nativo.
fn parse_save_payload(payload: &str) -> Result<(String, String), String> {
    let value: serde_json::Value =
        serde_json::from_str(payload).map_err(|_| "contenido no válido".to_string())?;
    let text = value
        .get("text")
        .and_then(|t| t.as_str())
        .ok_or("contenido no válido")?;
    if text.len() > 20_000_000 {
        return Err("contenido no válido".to_string());
    }
    // Debe ser el JSON de la libreta, no cualquier texto.
    serde_json::from_str::<serde_json::Value>(text).map_err(|_| "contenido no válido".to_string())?;
    let filename = sanitize_filename(
        value
            .get("filename")
            .and_then(|f| f.as_str())
            .unwrap_or(""),
    );
    Ok((filename, text.to_string()))
}

/// Diálogo nativo de guardar para exportar la libreta, equivalente al de
/// la app GTK. Resuelve {status:"saved",name} o {status:"cancelled"}.
#[tauri::command]
async fn save_file(payload: String) -> Result<serde_json::Value, String> {
    let (filename, text) = parse_save_payload(&payload)?;
    let handle = rfd::AsyncFileDialog::new()
        .set_title("Guardar libreta de vnsite")
        .set_file_name(filename.clone())
        .add_filter("Libreta de vnsite (JSON)", &["json"])
        .save_file()
        .await;
    match handle {
        Some(handle) => {
            let path = handle.path().to_path_buf();
            std::fs::write(&path, text).map_err(|e| e.to_string())?;
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or(filename);
            Ok(serde_json::json!({ "status": "saved", "name": name }))
        }
        None => Ok(serde_json::json!({ "status": "cancelled" })),
    }
}

pub fn run() {
    let port = free_port();
    let app = tauri::Builder::default()
        // Una sola instancia, como la app GTK: la segunda apertura enfoca
        // la ventana existente en vez de levantar otro backend.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
            }
        }))
        .manage(SavedWindow(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            save_file,
            list_monitors,
            span_window,
            fullscreen_one,
            restore_window
        ])
        .setup(move |app| {
            let child = start_backend(app.handle(), port)
                .map_err(|e| -> Box<dyn std::error::Error> { e.into() })?;
            app.manage(Backend(Mutex::new(Some(child))));

            let url: tauri::Url = format!("http://127.0.0.1:{port}/")
                .parse()
                .expect("URL local válida");
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Cliente VNC/RDP/SSH")
                .inner_size(1280.0, 800.0)
                .initialization_script(SAVE_BRIDGE)
                .initialization_script(MONITORS_BRIDGE)
                .on_navigation(move |url| {
                    // Solo el cliente local dentro de la app; los enlaces
                    // externos van al navegador del sistema, como en GTK.
                    let local = url.host_str() == Some("127.0.0.1")
                        && url.port() == Some(port);
                    if !local && matches!(url.scheme(), "http" | "https") {
                        let _ = open::that(url.as_str());
                        return false;
                    }
                    local
                })
                .build()?;

            let handle = app.handle().clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { .. } = event {
                    stop_backend(&handle);
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error al construir la app de vnsite");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            stop_backend(app_handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_filename_solo_nombre_base_json() {
        assert_eq!(sanitize_filename("vnsite-libreta-2026-12-23.json"),
                   "vnsite-libreta-2026-12-23.json");
        assert_eq!(sanitize_filename("C:\\Users\\jon\\libreta.json"), "libreta.json");
        assert_eq!(sanitize_filename("../../etc/passwd"), "vnsite-libreta.json");
        assert_eq!(sanitize_filename(""), "vnsite-libreta.json");
        assert_eq!(sanitize_filename(".json"), "vnsite-libreta.json");
    }

    #[test]
    fn parse_save_payload_valida_json_y_tamano() {
        let (name, text) = parse_save_payload(
            r#"{"filename":"libreta.json","text":"{\"a\":1}"}"#).unwrap();
        assert_eq!(name, "libreta.json");
        assert_eq!(text, "{\"a\":1}");
        assert!(parse_save_payload(r#"{"filename":"x.json","text":"no json"}"#).is_err());
        assert!(parse_save_payload(r#"{"filename":"x.json"}"#).is_err());
        assert!(parse_save_payload("nope").is_err());
    }
}
