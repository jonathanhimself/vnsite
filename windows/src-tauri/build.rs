fn main() {
    // Los comandos se invocan desde el origen local
    // http://127.0.0.1:<puerto> (capabilities/default.json), así que hay
    // que declararlos en el manifiesto para que la ACL de Tauri v2 genere
    // sus permisos allow-<comando-en-kebab-case>: allow-save-file,
    // allow-list-monitors, allow-span-window, allow-fullscreen-one y
    // allow-restore-window. Si falta uno, tauri-build falla con
    // «Permission allow-... not found».
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "save_file",
                "list_monitors",
                "span_window",
                "fullscreen_one",
                "restore_window",
            ]),
        ),
    )
    .expect("falló tauri-build");
}
