fn main() {
    // El comando save_file se invoca desde el origen local
    // http://127.0.0.1:<puerto> (capabilities/default.json), así que hay
    // que declararlo en el manifiesto para que la ACL de Tauri v2 genere
    // el permiso allow-save-file.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["save_file"])),
    )
    .expect("falló tauri-build");
}
