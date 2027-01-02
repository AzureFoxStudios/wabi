//! `wabidb-cli`: look at the data of a server, from a terminal.
//!
//! Every command only reads. It works while the server runs, and on a backup that
//! cannot be written to. The exit code is 0 when all is well, 1 when it is not, and
//! 2 when the command makes no sense.

use std::path::Path;
use std::process::ExitCode;
use wabidb::error::Result;
use wabidb::inspect;

const USAGE: &str = "\
usage: wabidb-cli check  <DATA_DIR>            is the database sound
       wabidb-cli status <DATA_DIR>            what is in it, and what takes the room
       wabidb-cli copy   <DATA_DIR> <NEW_FILE> write a copy of it as it is now

DATA_DIR is the folder with wabi.sqlite3, e.g. data/wabi-server/wabidb. The server
may be running.";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let sound = match args[..] {
        ["check", folder] => check(folder.as_ref()),
        ["status", folder] => status(folder.as_ref()),
        ["copy", folder, target] => inspect::copy(folder.as_ref(), target.as_ref()).map(|newest| {
            println!("{target} holds everything up to change {newest}");
            true
        }),
        _ => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    match sound {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn check(folder: &Path) -> Result<bool> {
    let mut sound = true;
    for wrong in [inspect::problems, inspect::unreadable] {
        for line in wrong(folder)? {
            println!("{line}");
            sound = false;
        }
    }
    if sound {
        println!("sound, up to change {}", inspect::contents(folder)?.newest_change);
    }
    Ok(sound)
}

fn status(folder: &Path) -> Result<bool> {
    let found = inspect::contents(folder)?;
    println!("up to change {}", found.newest_change);
    println!("{:>12} {:>10}  table", "KB", "rows");
    for table in found.tables {
        println!("{:>12} {:>10}  {}", table.bytes / 1000, table.rows, table.name);
    }
    let left = inspect::left_behind(folder)?;
    if left.messages > 0 {
        println!("{} messages are left in {} rooms that were deleted", left.messages, left.rooms);
    }
    Ok(true)
}
