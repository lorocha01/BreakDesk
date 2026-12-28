fn main() {
    // Sem isto, trocar o ícone não regrava o recurso do .exe numa compilação incremental.
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
