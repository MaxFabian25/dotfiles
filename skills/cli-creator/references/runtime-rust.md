# Rust CLI setup

Use this reference after choosing Rust. Check that `cargo` and `rustc` are available before scaffolding (`command -v cargo rustc`).

Prefer established crates for the capabilities needed:

- `clap` for arguments and help.
- `reqwest` for HTTP.
- `serde` and `serde_json` for structured payloads.
- `toml` for config files.
- `anyhow` for CLI error context.

Provide a documented install command, such as a `make install-local` target, that builds release and installs the binary into `~/.local/bin`.
