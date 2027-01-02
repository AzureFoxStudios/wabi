//! The program that carries private access lives exactly as long as this server, however
//! the server ends. The system itself sees to it:
//!
//! - Linux: the program gets a signal when its parent is gone (`PR_SET_PDEATHSIG`).
//!   "Parent" means the thread that started it, so one thread starts all of them and
//!   lives as long as the server does.
//! - Windows: a job that ends everything in it when its last handle closes.
//! - Mac and the rest: a small shell beside the program reads from a pipe that only this
//!   server holds open, and ends the program when it closes.
//!
//! A program that cannot be tied is not started.

use std::io;
use std::path::Path;
use std::process::{ExitStatus, Stdio};

use tokio::process::{Child, ChildStdin, Command};

/// A running program that ends with its holder and with this server.
pub(crate) struct Tied {
    child: Child,
    /// What the shell beside it reads from. Taken out of `child`, whose `wait` closes it.
    _open: Option<ChildStdin>,
}

/// Which of the two the server listens to. The other goes nowhere.
#[derive(Clone, Copy)]
pub(crate) enum Heard {
    Output,
    Errors,
}

impl Heard {
    fn on(self, command: &mut Command) {
        let (output, errors) = match self {
            Self::Output => (Stdio::piped(), Stdio::null()),
            Self::Errors => (Stdio::null(), Stdio::piped()),
        };
        command.stdout(output).stderr(errors).kill_on_drop(true);
    }
}

impl Tied {
    pub(crate) async fn start(command: Command, heard: Heard) -> io::Result<Self> {
        Ok(Self::holding(how::start(command, heard).await?))
    }

    fn holding(mut child: Child) -> Self {
        let _open = child.stdin.take();
        Self { child, _open }
    }

    pub(crate) fn output(&mut self) -> Option<tokio::process::ChildStdout> {
        self.child.stdout.take()
    }

    pub(crate) fn errors(&mut self) -> Option<tokio::process::ChildStderr> {
        self.child.stderr.take()
    }

    /// Until it ended by itself.
    pub(crate) async fn wait(&mut self) -> io::Result<ExitStatus> {
        let status = self.child.wait().await;
        self._open = None;
        status
    }

    pub(crate) async fn end(&mut self) {
        let _ = self.child.start_kill();
        let _ = self.wait().await;
    }
}

#[cfg(target_os = "linux")]
mod how {
    use super::*;
    use std::sync::{mpsc, OnceLock};

    type Job = Box<dyn FnOnce() + Send>;

    fn parent() -> &'static mpsc::Sender<Job> {
        static PARENT: OnceLock<mpsc::Sender<Job>> = OnceLock::new();
        PARENT.get_or_init(|| {
            let (jobs, waiting) = mpsc::channel::<Job>();
            // Without the thread `start` says that nothing could be started.
            let _ = std::thread::Builder::new()
                .name("private-access".into())
                .spawn(move || waiting.into_iter().for_each(|job| job()));
            jobs
        })
    }

    pub(super) async fn start(mut command: Command, heard: Heard) -> io::Result<Child> {
        heard.on(command.stdin(Stdio::null()));
        let server = std::process::id();
        // SAFETY: only system calls between fork and exec, and no memory is asked for.
        unsafe {
            command.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                    return Err(io::Error::last_os_error());
                }
                // The server ended in between: then no signal comes any more.
                if libc::getppid() as u32 != server {
                    return Err(io::Error::from_raw_os_error(libc::ESRCH));
                }
                Ok(())
            });
        }
        let runtime = tokio::runtime::Handle::current();
        let (say, said) = tokio::sync::oneshot::channel();
        let job: Job = Box::new(move || {
            let _inside = runtime.enter();
            // Nobody waits for it any more: the answer comes back and is dropped, and the program ends.
            let _ = say.send(command.spawn());
        });
        let lost = || io::Error::other("the thread that starts it has ended");
        parent().send(job).map_err(|_| lost())?;
        said.await.map_err(|_| lost())?
    }
}

#[cfg(windows)]
mod how {
    use super::*;
    use std::sync::OnceLock;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// One for the whole server. Its handle is never closed by hand and never handed on.
    fn job() -> io::Result<HANDLE> {
        static JOB: OnceLock<Result<usize, i32>> = OnceLock::new();
        JOB.get_or_init(|| {
            let failed = || io::Error::last_os_error().raw_os_error().unwrap_or_default();
            // SAFETY: plain calls; the structure is made of numbers and is as long as it says.
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return Err(failed());
                }
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let size = std::mem::size_of_val(&limits) as u32;
                if SetInformationJobObject(job, JobObjectExtendedLimitInformation, (&raw const limits).cast(), size) == 0 {
                    return Err(failed());
                }
                Ok(job as usize)
            }
        })
        .map(|job| job as HANDLE)
        .map_err(io::Error::from_raw_os_error)
    }

    pub(super) async fn start(mut command: Command, heard: Heard) -> io::Result<Child> {
        heard.on(command.stdin(Stdio::null()));
        let job = job()?;
        let child = command.spawn()?;
        // One that has ended already has no handle and needs no tie.
        if let Some(program) = child.raw_handle() {
            // SAFETY: both handles are open.
            if unsafe { AssignProcessToJobObject(job, program as HANDLE) } == 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(child)
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
use beside as how;

/// The shell becomes the program, so its number is the program's.
#[cfg(all(unix, any(test, not(target_os = "linux"))))]
mod beside {
    use super::*;

    const SHELL: &str = r#"exec 3<&0
( while read -r _; do :; done <&3; kill -9 $$ ) >/dev/null 2>&1 &
exec 3<&-
exec "$@" </dev/null"#;

    pub(super) async fn start(command: Command, heard: Heard) -> io::Result<Child> {
        let asked = command.as_std();
        let mut shell = Command::new("/bin/sh");
        shell.args(["-c", SHELL, "private-access"]).arg(asked.get_program()).args(asked.get_args());
        for (name, value) in asked.get_envs() {
            match value {
                Some(value) => shell.env(name, value),
                None => shell.env_remove(name),
            };
        }
        heard.on(shell.stdin(Stdio::piped()));
        shell.spawn()
    }
}

/// Ends every program that serves from this folder without being ours. Call it before the
/// first start. Only one server at a time can have the folder (WabiDB's lock), so nobody
/// else needs such a program.
pub(crate) fn end_leftovers(folder: &Path) {
    #[cfg(unix)]
    for program in leftovers::of(folder) {
        tracing::warn!("[tailcat] ending a program of private access that is not this server's ({program})");
        // SAFETY: a plain system call.
        unsafe { libc::kill(program, libc::SIGKILL) };
    }
    // On Windows nothing is left: see the job above.
    #[cfg(not(unix))]
    let _ = folder;
}

#[cfg(target_os = "linux")]
mod leftovers {
    use super::*;
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;

    pub(super) fn of(folder: &Path) -> Vec<libc::pid_t> {
        // The folder itself counts, not its name: two containers can use the same one.
        let Ok(ours) = std::fs::metadata(folder).map(|it| (it.dev(), it.ino())) else { return Vec::new() };
        let Ok(running) = std::fs::read_dir("/proc") else { return Vec::new() };
        running
            .filter_map(|one| one.ok()?.file_name().to_str()?.parse().ok())
            .filter(|program| serves_from(*program, ours).unwrap_or(false))
            .collect()
    }

    fn serves_from(program: libc::pid_t, ours: (u64, u64)) -> Option<bool> {
        let about = Path::new("/proc").join(program.to_string());
        let words = std::fs::read(about.join("cmdline")).ok()?;
        let words: Vec<&[u8]> = words.split(|byte| *byte == 0).collect();
        if !words.contains(&b"serve".as_slice()) {
            return None;
        }
        let parent = std::fs::read_to_string(about.join("status")).ok()?;
        let parent = parent.lines().find_map(|line| line.strip_prefix("PPid:"))?.trim();
        if parent == std::process::id().to_string() {
            return None;
        }
        let surroundings = std::fs::read(about.join("environ")).unwrap_or_default();
        let files = words
            .iter()
            .filter_map(|word| word.strip_prefix(b"--key="))
            .chain(surroundings.split(|byte| *byte == 0).filter_map(|one| one.strip_prefix(b"TAILCAT_ADDR_FILE=")));
        Some(files.filter_map(|file| Path::new(OsStr::from_bytes(file)).parent()).any(|folder| {
            // As the program sees it.
            let seen = match folder.strip_prefix("/") {
                Ok(from_the_root) => about.join("root").join(from_the_root),
                Err(_) => about.join("cwd").join(folder),
            };
            std::fs::metadata(seen).is_ok_and(|it| (it.dev(), it.ino()) == ours)
        }))
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
mod leftovers {
    use super::*;

    pub(super) fn of(folder: &Path) -> Vec<libc::pid_t> {
        let said = std::process::Command::new("/bin/ps").args(["-axww", "-o", "pid=,ppid=,command="]).output();
        let said = said.map(|said| String::from_utf8_lossy(&said.stdout).into_owned()).unwrap_or_default();
        super::in_list(&said, folder, std::process::id())
    }
}

/// From what `ps` says: its number, its parent's, the command.
#[cfg(all(unix, any(test, not(target_os = "linux"))))]
fn in_list(said: &str, folder: &Path, server: u32) -> Vec<libc::pid_t> {
    if !folder.is_absolute() {
        return Vec::new();
    }
    let key = format!(" --key={}/", folder.display());
    said.lines()
        .filter_map(|line| {
            let (program, rest) = line.trim_start().split_once(' ')?;
            let (parent, command) = rest.trim_start().split_once(' ')?;
            let ours = command.contains(" serve ") && command.contains(&key) && parent != server.to_string();
            program.parse().ok().filter(|_| ours)
        })
        .collect()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Duration;

    const FIXTURE: &str = "WABI_TIED_FIXTURE";

    fn sleeping() -> Command {
        let mut command = Command::new("sleep");
        command.arg("600");
        command
    }

    fn is_there(program: libc::pid_t) -> bool {
        // SAFETY: asks only. One that ended and waits to be fetched does not count.
        let there = unsafe { libc::kill(program, 0) } == 0;
        there && !std::fs::read_to_string(format!("/proc/{program}/stat")).is_ok_and(|stat| stat.contains(") Z "))
    }

    async fn goes(program: libc::pid_t) -> bool {
        for _ in 0..100 {
            if !is_there(program) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }

    /// The server of the next test, in a process of its own.
    #[tokio::test]
    async fn a_server_for_the_next_test() {
        let Ok(way) = std::env::var(FIXTURE) else { return };
        let child = match way.as_str() {
            "own" => Tied::start(sleeping(), Heard::Errors).await.unwrap(),
            _ => Tied::holding(beside::start(sleeping(), Heard::Errors).await.unwrap()),
        };
        println!("\nprogram {}", child.child.id().unwrap());
        tokio::time::sleep(Duration::from_secs(120)).await;
    }

    #[tokio::test]
    async fn the_program_ends_with_a_server_that_is_killed() {
        for way in ["own", "beside"] {
            let mut server = Command::new(std::env::current_exe().unwrap());
            server.args(["a_server_for_the_next_test", "--nocapture"]).env(FIXTURE, way);
            let mut server = server.stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
            let mut lines = tokio::io::AsyncBufReadExt::lines(tokio::io::BufReader::new(server.stdout.take().unwrap()));
            let program: libc::pid_t = loop {
                let line = lines.next_line().await.unwrap().expect("it says its program");
                if let Some(number) = line.strip_prefix("program ") {
                    break number.parse().unwrap();
                }
            };
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(is_there(program), "{way}: it runs while the server does");
            server.kill().await.unwrap();
            let gone = goes(program).await;
            unsafe { libc::kill(program, libc::SIGKILL) };
            assert!(gone, "{way}: it went on without its server");
        }
    }

    /// The thread that asked for it may end: threads come and go in a server.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_program_goes_on_when_only_a_thread_ends() {
        let runtime = tokio::runtime::Handle::current();
        let asked = std::thread::spawn(move || runtime.block_on(Tied::start(sleeping(), Heard::Output)));
        let mut program = asked.join().unwrap().unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(program.child.try_wait().unwrap().is_none());
        program.end().await;
    }

    #[tokio::test]
    async fn with_a_shell_beside_it_the_program_is_the_same_one() {
        let mut command = Command::new("sh");
        command.args(["-c", "echo \"$1 $WORD\"; cat; exit 7", "x", "two words"]).env("WORD", "here");
        let mut program = Tied::holding(beside::start(command, Heard::Output).await.unwrap());
        let mut output = program.output().unwrap();
        assert_eq!(program.wait().await.unwrap().code(), Some(7), "its input is empty, and its answer comes back");
        let mut said = String::new();
        tokio::io::AsyncReadExt::read_to_string(&mut output, &mut said).await.unwrap();
        assert_eq!(said, "two words here\n");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn only_what_serves_from_this_folder_and_is_not_ours_is_left_over() {
        let (mine, other) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        // `sh -c` with a script that is not a single command stays there, with all its words.
        let words = |folder: &Path| ["-c".into(), "sleep 600; :".into(), "x".into(), "serve".into(), format!("--key={}/door.private.json", folder.display())];
        // The outer shell ends at once, so that its child has another parent than this test.
        let orphan = |folder: &Path| {
            let said = std::process::Command::new("sh")
                .args(["-c", "sh \"$@\" >/dev/null 2>&1 & echo $!", "x"])
                .args(words(folder))
                .output()
                .unwrap();
            String::from_utf8(said.stdout).unwrap().trim().parse::<libc::pid_t>().unwrap()
        };
        let (left, others) = (orphan(mine.path()), orphan(other.path()));
        let mut ours = Command::new("sh");
        let mut ours = ours.args(words(mine.path())).kill_on_drop(true).spawn().unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        let found = leftovers::of(mine.path());
        end_leftovers(mine.path());
        let (gone, stays) = (goes(left).await, is_there(others) && ours.try_wait().unwrap().is_none());
        for program in [left, others] {
            unsafe { libc::kill(program, libc::SIGKILL) };
        }
        assert_eq!(found, [left]);
        assert!(gone && stays);
    }

    #[test]
    fn a_leftover_is_found_in_what_ps_says() {
        let said = "  41     1 /Apps/Wabi.app/tailcat serve --json --key=/Users/mia/My Wabi/tailcat/door.private.json --allow=nodekey:a 3002\n\
                    \x20 42    77 /Apps/Wabi.app/tailcat serve --json --key=/Users/mia/My Wabi/tailcat/invited.private.json --allow=nodekey:a 3003\n\
                    \x20 43     1 /Apps/Wabi.app/tailcat serve --json --key=/Users/mia/Other/tailcat/door.private.json --allow=nodekey:a 3002\n\
                    \x20 44     1 vi --key=/Users/mia/My Wabi/tailcat/door.private.json\n";
        assert_eq!(in_list(said, Path::new("/Users/mia/My Wabi/tailcat"), 77), [41]);
        assert!(in_list(said, Path::new("tailcat"), 77).is_empty());
    }
}
