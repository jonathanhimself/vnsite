#!/usr/bin/env python3
"""vnsite para escritorio Debian: ventana GTK4 con WebKitGTK.

Arquitectura: la app levanta el backend Node de vnsite en loopback
(127.0.0.1, puerto libre) en modo monousuario sin contraseña
(VNSITE_SINGLE_USER=1) y muestra el cliente web de siempre embebido.
Así VNC (noVNC), RDP (IronRDP WASM), SSH/SFTP/Terminal sync, libreta y
portapapeles se reutilizan tal cual, sin duplicar lógica en nativo.

Datos del usuario: ~/.local/share/vnsite (XDG_DATA_HOME), permisos 700.
El backend solo escucha en loopback y muere con la ventana.
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import gi

gi.require_version("Gtk", "4.0")
try:  # Debian 13 (trixie): WebKitGTK 6.0
    gi.require_version("WebKit", "6.0")
    from gi.repository import WebKit
except (ValueError, ImportError):  # Debian 12 (bookworm): WebKit2GTK 4.1
    gi.require_version("WebKit2", "4.1")
    from gi.repository import WebKit2 as WebKit

from gi.repository import Gdk, Gio, GLib, Gtk

APP_ID = "pro.gutierrez.vnsite"


def app_home() -> Path:
    """Directorio con server.js y public/: paquete .deb o repo en desarrollo."""
    env = os.environ.get("VNSITE_HOME")
    if env:
        return Path(env)
    for cand in (Path("/usr/share/vnsite"), Path(__file__).resolve().parent.parent):
        if (cand / "server.js").exists():
            return cand
    return Path("/usr/share/vnsite")


def node_binary(home: Path) -> str:
    """Node >= 22.5 (node:sqlite). El .deb trae el suyo; en desarrollo, el del PATH."""
    bundled = Path("/usr/lib/vnsite/node/bin/node")
    if bundled.exists():
        return str(bundled)
    return shutil.which("node") or "node"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class VnSiteApp(Gtk.Application):
    def __init__(self):
        super().__init__(application_id=APP_ID,
                         flags=Gio.ApplicationFlags.DEFAULT_FLAGS)
        self.backend = None
        self.port = free_port()

    def start_backend(self):
        home = app_home()
        data_dir = Path(GLib.get_user_data_dir()) / "vnsite"
        data_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        env = dict(os.environ,
                   HOST="127.0.0.1", PORT=str(self.port),
                   VNSITE_SINGLE_USER="1",
                   VNSITE_DATA_DIR=str(data_dir))
        self.backend = subprocess.Popen(
            [node_binary(home), str(home / "server.js")],
            cwd=home, env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        url = f"http://127.0.0.1:{self.port}/health"
        for _ in range(100):  # hasta ~10 s
            if self.backend.poll() is not None:
                raise RuntimeError("El backend de vnsite no arrancó "
                                   "(¿Node >= 22.5 instalado?)")
            try:
                with urllib.request.urlopen(url, timeout=1) as r:
                    if r.status == 200:
                        return
            except OSError:
                time.sleep(0.1)
        raise RuntimeError("El backend de vnsite no responde en loopback")

    def stop_backend(self):
        if self.backend and self.backend.poll() is None:
            self.backend.terminate()
            try:
                self.backend.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.backend.kill()
        self.backend = None

    def do_activate(self):
        win = self.props.active_window
        if win:
            win.present()
            return
        try:
            self.start_backend()
        except RuntimeError as err:
            dlg = Gtk.AlertDialog(message="vnsite no pudo arrancar",
                                  detail=str(err))
            dlg.show(None)
            self.quit()
            return

        # Puente JS->Python para guardar la libreta exportada: la página
        # pide el guardado y aquí abrimos el diálogo nativo. El manager
        # debe crearse antes que la vista (propiedad construct-only).
        # No dependemos de la descarga de un blob: en WebKitGTK ese clic
        # no llegaba a download-started y no salía ningún explorador.
        manager = None
        try:
            manager = WebKit.UserContentManager()
            manager.connect("script-message-received::vnsiteSaveFile",
                            self.on_save_file_message)
            # Spike multimonitor: pantallas locales y ventana abarcando.
            manager.connect("script-message-received::vnsiteMonitors",
                            self.on_monitors_message)
            for handler in ("vnsiteSaveFile", "vnsiteMonitors"):
                try:  # WebKitGTK 6.0: (nombre, mundo)
                    manager.register_script_message_handler(handler, None)
                except TypeError:  # WebKit2GTK 4.1: solo nombre
                    manager.register_script_message_handler(handler)
        except Exception:
            manager = None  # sin puente se cae a la descarga de siempre
        try:
            webview = (WebKit.WebView(user_content_manager=manager)
                       if manager is not None else WebKit.WebView())
        except TypeError:
            webview = WebKit.WebView()
        self.webview = webview
        settings = webview.get_settings()
        # Portapapeles compartido VNC/RDP: la Clipboard API en loopback es
        # contexto seguro; WebKitGTK además exige permitir el acceso JS.
        for prop in ("javascript-can-access-clipboard",
                     "enable-javascript-clipboard"):
            try:
                settings.set_property(prop, True)
            except TypeError:
                pass
        # Señales opcionales: si alguna no existe en esta versión de
        # WebKitGTK, la app debe arrancar igual (sin esa comodidad).
        def connect_optional(obj, signal, handler):
            try:
                obj.connect(signal, handler)
            except TypeError:
                pass

        connect_optional(webview, "permission-request", self.on_permission)
        connect_optional(webview, "decide-policy", self.on_decide_policy)
        # Descargas (exportar la libreta): diálogo nativo para elegir
        # carpeta y nombre, como en el navegador con showSaveFilePicker.
        # Ojo: "download-started" es señal de WebContext, no de WebView;
        # conectarla en la vista lanza TypeError y la app no arranca.
        try:
            context = webview.get_context()
        except AttributeError:
            context = None
        if context is not None:
            connect_optional(context, "download-started",
                             self.on_download_started)
        webview.load_uri(f"http://127.0.0.1:{self.port}/")

        self.window = None
        win = Gtk.ApplicationWindow(application=self, title="vnsite")
        self.window = win
        win.set_default_size(1280, 800)
        win.set_icon_name("vnsite")
        win.set_child(webview)
        win.connect("close-request", lambda *_: self.stop_backend())
        win.present()

    def on_permission(self, _view, request):
        # Solo peticiones del propio cliente local (portapapeles).
        request.allow()
        return True

    def on_decide_policy(self, _view, decision, decision_type):
        # Enlaces externos: al navegador del sistema, no dentro de la app.
        if decision_type == WebKit.PolicyDecisionType.NAVIGATION_ACTION:
            uri = decision.get_navigation_action().get_request().get_uri() or ""
            # Solo enlaces web externos al navegador del sistema. Antes
            # también caían aquí los blob:/data: de descargar la libreta:
            # se lanzaban fuera y se ignoraban, sin diálogo de guardar.
            if uri.startswith(("http://", "https://")) and not uri.startswith(
                    f"http://127.0.0.1:{self.port}/"):
                Gio.AppInfo.launch_default_for_uri(uri, None)
                decision.ignore()
                return True
        return False

    def _save_chooser(self, suggested_filename):
        chooser = Gtk.FileChooserNative(
            title="Guardar libreta de vnsite",
            transient_for=self.window,
            action=Gtk.FileChooserAction.SAVE,
            accept_label="Guardar",
            cancel_label="Cancelar")
        if suggested_filename:
            chooser.set_current_name(suggested_filename)
        json_filter = Gtk.FileFilter()
        json_filter.set_name("Libreta de vnsite (JSON)")
        json_filter.add_mime_type("application/json")
        json_filter.add_pattern("*.json")
        chooser.add_filter(json_filter)
        return chooser

    def _notify_save_result(self, detail):
        # Devuelve el resultado a la página para que avise al usuario.
        script = ("window.dispatchEvent(new CustomEvent("
                  "'vnsite-save-result', {detail: %s}))" % json.dumps(detail))
        try:
            self.webview.evaluate_javascript(script, -1, None, None, None, None)
        except Exception:
            try:
                self.webview.evaluate_javascript(script, None, None, None)
            except Exception:
                pass

    def on_save_file_message(self, _manager, value):
        # Payload estrecho y validado: nombre sugerido + texto JSON. La
        # ruta la elige siempre el usuario en el diálogo nativo.
        try:
            raw = value.to_string()  # WebKitGTK 6.0: JSCValue
        except AttributeError:
            raw = value.get_js_value().to_string()  # WebKit2GTK 4.1
        try:
            payload = json.loads(raw)
            text = payload["text"]
            filename = os.path.basename(str(payload.get("filename") or ""))
            if not filename.endswith(".json"):
                filename = "vnsite-libreta.json"
            if not isinstance(text, str) or len(text) > 20_000_000:
                raise ValueError("contenido no válido")
            json.loads(text)  # debe ser el JSON de la libreta
        except Exception:
            self._notify_save_result(
                {"status": "error", "message": "contenido no válido"})
            return
        chooser = self._save_chooser(filename)

        def on_response(dialog, response):
            if response == Gtk.ResponseType.ACCEPT:
                file = dialog.get_file()
                path = file.get_path() if file is not None else None
                if path:
                    try:
                        with open(path, "w", encoding="utf-8") as fh:
                            fh.write(text)
                        os.chmod(path, 0o600)
                    except OSError as err:
                        self._notify_save_result(
                            {"status": "error", "message": str(err)})
                    else:
                        self._notify_save_result(
                            {"status": "saved", "name": os.path.basename(path)})
                    dialog.destroy()
                    return
            self._notify_save_result({"status": "cancelled"})
            dialog.destroy()

        chooser.connect("response", on_response)
        chooser.show()


    # ----- Spike multimonitor: puente de pantallas -----
    def _monitors(self):
        display = Gdk.Display.get_default()
        monitors = []
        if display is None:
            return monitors
        model = display.get_monitors()
        for i in range(model.get_n_items()):
            mon = model.get_item(i)
            geo = mon.get_geometry()
            scale = mon.get_scale_factor() or 1
            monitors.append({
                "left": geo.x * scale, "top": geo.y * scale,
                "width": geo.width * scale, "height": geo.height * scale,
                "scale": scale, "physical": True,
                "primary": geo.x == 0 and geo.y == 0,
                "name": mon.get_model() or mon.get_connector() or "",
            })
        return monitors

    def _notify_monitors_result(self, detail):
        script = ("window.dispatchEvent(new CustomEvent("
                  "'vnsite-monitors-result', {detail: %s}))" % json.dumps(detail))
        try:
            self.webview.evaluate_javascript(script, -1, None, None, None, None)
        except Exception:
            try:
                self.webview.evaluate_javascript(script, None, None, None)
            except Exception:
                pass

    def on_monitors_message(self, _manager, value):
        try:
            raw = value.to_string()
        except AttributeError:
            raw = value.get_js_value().to_string()
        req_id = None
        try:
            payload = json.loads(raw)
            req_id = payload.get("id")
            action = payload.get("action")
            win = self.window
            if action == "list":
                result = self._monitors()
            elif action == "span":
                rect = payload.get("rect") or {}
                width = int(rect.get("width") or 0)
                height = int(rect.get("height") or 0)
                if width < 200 or height < 200:
                    raise ValueError("rectángulo no válido")
                # En Wayland el compositor decide posición y tamaño: esto
                # es un intento, y el spike lo registra tal cual salga.
                win.unfullscreen()
                win.set_decorated(False)
                win.set_default_size(width, height)
                win.present()
                result = {"note": "GTK: tamaño pedido; en Wayland manda el compositor"}
            elif action == "fullscreen-one":
                win.fullscreen()
                result = {"note": "GTK fullscreen en la pantalla actual"}
            elif action == "restore":
                win.unfullscreen()
                win.set_decorated(True)
                win.set_default_size(1280, 800)
                win.present()
                result = {"note": "ventana restaurada"}
            else:
                raise ValueError("acción no válida")
            self._notify_monitors_result(
                {"id": req_id, "ok": True, "result": result})
        except Exception as err:
            self._notify_monitors_result(
                {"id": req_id, "ok": False, "error": str(err)})

    def on_download_started(self, _view, download):
        download.connect("decide-destination", self.on_download_destination)

    def on_download_destination(self, download, suggested_filename):
        # Respaldo para descargas que sí lleguen por WebKit (la libreta
        # ya va por el puente JS->Python de arriba).
        try:
            download.set_allow_overwrite(True)
        except Exception:
            pass
        chooser = self._save_chooser(suggested_filename)

        def on_response(dialog, response):
            if response == Gtk.ResponseType.ACCEPT:
                file = dialog.get_file()
                if file is not None:
                    download.set_destination(file.get_uri())
                    dialog.destroy()
                    return
            download.cancel()
            dialog.destroy()

        chooser.connect("response", on_response)
        chooser.show()
        return True

    def do_shutdown(self):
        self.stop_backend()
        Gtk.Application.do_shutdown(self)


def main():
    Gtk.Window.set_default_icon_name("vnsite")
    return VnSiteApp().run(sys.argv)


if __name__ == "__main__":
    sys.exit(main())
