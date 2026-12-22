// Explicit local registration. The downloaded JSON never chooses an executable.
use crate::connector::{Connector, Result};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{env, fs, io::Write, path::PathBuf, process::Command};
use tokio_util::sync::CancellationToken;

fn local<T>(v: std::io::Result<T>) -> Result<T> {
    v.map_err(|_| "Cannot access the local Wabi connection. Check the path and permissions.".into())
}
pub async fn run(args: &[String]) -> Result<()> {
    let [client, input, expected] = args else {
        return Err("Use sync codex|hermes|json FILE SHA256".into());
    };
    if !matches!(client.as_str(), "codex" | "hermes" | "json") {
        return Err("Unknown client".into());
    }
    let meta = local(fs::symlink_metadata(input))?;
    if !meta.is_file() || meta.len() > 8192 {
        return Err("Expected a Wabi connection file.".into());
    }
    let bytes = local(fs::read(input))?;
    if format!("{:x}", Sha256::digest(&bytes)) != *expected {
        return Err("Wrong download. Use the file from this connection.".into());
    }
    let raw: Value = serde_json::from_slice(&bytes).map_err(|_| "Invalid connection file")?;
    let bot = raw["botUserId"]
        .as_u64()
        .filter(|id| *id > 0)
        .ok_or("Missing bot ID")?;
    let c = Connector::new(raw)?;
    c.call("project_brief", json!({}), &CancellationToken::new())
        .await?;
    let home = env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .ok_or("No home directory")?;
    let root = PathBuf::from(home).join(".wabi").join("connections");
    local(fs::create_dir_all(&root))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        local(fs::set_permissions(
            &root,
            fs::Permissions::from_mode(0o700),
        ))?;
    }
    let key = format!(
        "wabi-{bot}-{:.12}",
        format!(
            "{:x}",
            Sha256::digest(format!("{}:{}", c.server, c.channel))
        )
    );
    let saved = root.join(format!("{key}.json"));
    if saved.exists() {
        if local(fs::read(&saved))? != bytes {
            return Err(
                "Existing connection differs. Revoke it or remove its saved file first.".into(),
            );
        }
    } else {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut out = local(opts.open(&saved))?;
        local(out.write_all(&bytes))?;
        local(out.sync_all())?;
    }
    let helper = local(env::current_exe())?;
    let command = helper.to_str().ok_or("Unsupported executable path")?;
    let file = saved.to_str().ok_or("Unsupported connection path")?;
    let params = ["mcp", "--connection", file];
    if client == "json" {
        println!(
            "{}",
            json!({"mcpServers":{(key):{"command":command,"args":params}}})
        );
    } else {
        let mut proc = Command::new(client);
        proc.args(["mcp", "add", &key]);
        if client == "codex" {
            proc.args(["--", command]);
        } else {
            proc.args(["--command", command, "--args"]);
        }
        if !proc
            .args(params)
            .status()
            .map_err(|_| "Cannot start the selected client.")?
            .success()
        {
            return Err("Client did not confirm registration. Check its MCP settings.".into());
        }
        println!("Project access verified. Reload {client} and ask for project_brief.");
    }
    eprintln!("Saved a private copy. Remove the original download.");
    Ok(())
}
