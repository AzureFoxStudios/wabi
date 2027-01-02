//! A stand-in for the `tailcat` program, without a network.
//!
//! - `version` prints one.
//! - `genkey` writes the key file, unless a file named `offline` stands beside
//!   the program: then it fails, as it does when no relay can be reached.
//! - `serve` writes its arguments into `args_log`, one line a start, says an
//!   address and sleeps. The listener for members says it in the file it was
//!   given; the one for invitations on its output, and its arguments go into
//!   `<args_log>.invited`. While a file named `members-fail` stands beside the
//!   program, the one for members ends at once.
//!
//! It also holds the program's own rule that flags come before the rest, so a
//! wrong order fails here and not just in the field.

#[path = "fake_program.rs"]
mod fake_program;

use std::path::{Path, PathBuf};

pub fn write_mock_binary(dir: &Path, args_log: &Path) -> PathBuf {
    let path = dir.join("tailcat-mock.sh");
    let script = r#"#!/usr/bin/env bash
if [ "$1" = "version" ]; then echo "v0.4.0-mock"; exit 0; fi
if [ "$1" = "genkey" ]; then
  [ -e "$(dirname "$0")/offline" ] && exit 1
  for arg in "$@"; do
    case "$arg" in --key=*) echo '{"Private":"mock"}' > "${arg#--key=}"; exit 0;; esac
  done
  exit 1
fi
if [ "$1" = "serve" ]; then
  shift
  seen_positional=0
  for arg in "$@"; do
    if [[ "$arg" == --* ]]; then
      if [ "$seen_positional" = "1" ]; then
        echo "mock: flag after positional arg: $arg" >&2
        exit 1
      fi
    else
      seen_positional=1
    fi
  done
  if [ -n "$TAILCAT_ADDR_FILE" ]; then
    echo "$@" >> "ARGS_LOG"
    [ -e "$(dirname "$0")/members-fail" ] && exit 1
    printf 'tcMOCKADDRESS1234567890' > "$TAILCAT_ADDR_FILE"
  else
    echo "$@" >> "ARGS_LOG.invited"
    echo '{"listenAddr":"tcINVITED1234567890"}'
  fi
  exec sleep 600
fi
exit 1
"#;
    fake_program::install_program(&path, script.replace("ARGS_LOG", &args_log.display().to_string()));
    path
}
