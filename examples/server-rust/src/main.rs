//! The example server, ported from examples/server to the Rust SDK.
//!
//! `cargo run` serves on http://127.0.0.1:8789 (`HOST` and `PORT` override them), with CORS for
//! the browser client: `VITE_VIEWDAT_URL=http://localhost:8789` in examples/web.
//! `cargo run -- sections-manifest` prints the section manifest.

mod app;
mod components;
mod data;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let app = app::app();
    if std::env::args().nth(1).as_deref() == Some("sections-manifest") {
        println!("{}", app.sections_manifest());
        return Ok(());
    }
    let port = std::env::var("PORT").unwrap_or_else(|_| "8789".to_owned());
    app.serve_at(&format!(":{port}")).await
}
