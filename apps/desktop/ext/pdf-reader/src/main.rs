//! `phala-pdf-reader <bytes>`: reads a PDF from standard input and writes one
//! JSON line per page, until the text is longer than `<bytes>`.
//! `phala-pdf-reader picture <side>`: reads a picture and writes it with at most
//! `<side>` pixels on its longer side. The file comes from anywhere, so the program gives up files, network and other programs
//! before it looks at it. The app that starts it limits its time.

use std::io::{Read, Write};

/// A file of 50 MB with its pages unpacked. An allocation over it ends the program.
const MEMORY: usize = 1024 * 1024 * 1024;

#[global_allocator]
static ALLOCATOR: cap::Cap<std::alloc::System> = cap::Cap::new(std::alloc::System, MEMORY);

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut arguments = std::env::args().skip(1);
    let first = arguments.next().ok_or("no limit")?;
    if first == "picture" {
        return shrink(arguments.next().ok_or("no limit")?.parse()?);
    }
    let mut left: usize = first.parse()?;
    let mut file = Vec::new();
    std::io::stdin().read_to_end(&mut file)?;
    give_up_rights()?;
    // Deeply nested files need a deep stack.
    let reader = std::thread::Builder::new()
        .stack_size(64 * 1024 * 1024)
        .spawn(move || {
            let mut out = std::io::stdout().lock();
            let mut write = |report: &pdf_reader::Report| {
                let line = serde_json::to_string(report).unwrap_or_default();
                writeln!(out, "{line}")
                    .and_then(|()| out.flush())
                    .map(|()| line.len())
            };
            let result = pdf_reader::read(file, |report| match write(&report) {
                Ok(length) => {
                    let more = left >= length;
                    left = left.saturating_sub(length);
                    more
                }
                Err(_) => false,
            });
            if let Err(trouble) = result {
                let _ = write(&pdf_reader::Report::Trouble { trouble });
            }
        })?;
    reader.join().map_err(|_| "stopped")?;
    Ok(())
}

fn shrink(side: u32) -> Result<(), Box<dyn std::error::Error>> {
    let mut file = Vec::new();
    std::io::stdin().read_to_end(&mut file)?;
    give_up_rights()?;
    let small = pdf_reader::shrink(&file, side, MEMORY as u64 * 3 / 4)?;
    std::io::stdout().write_all(&small)?;
    Ok(())
}

/// From here on: no new files, connections or programs, for every thread.
#[cfg(target_os = "linux")]
fn give_up_rights() -> Result<(), Box<dyn std::error::Error>> {
    use seccompiler::{BpfProgram, SeccompAction, SeccompFilter};
    let mut denied = vec![
        libc::SYS_socket,
        libc::SYS_socketpair,
        libc::SYS_connect,
        libc::SYS_openat,
        libc::SYS_openat2,
        libc::SYS_open_by_handle_at,
        libc::SYS_execve,
        libc::SYS_execveat,
        libc::SYS_unlinkat,
        libc::SYS_renameat2,
        libc::SYS_ptrace,
        libc::SYS_process_vm_readv,
        libc::SYS_process_vm_writev,
        libc::SYS_pidfd_getfd,
        libc::SYS_kill,
        libc::SYS_io_uring_setup,
        libc::SYS_bpf,
    ];
    #[cfg(target_arch = "x86_64")]
    denied.extend([
        libc::SYS_open,
        libc::SYS_creat,
        libc::SYS_unlink,
        libc::SYS_rename,
    ]);
    let filter: BpfProgram = SeccompFilter::new(
        denied.into_iter().map(|call| (call, vec![])).collect(),
        SeccompAction::Allow,
        SeccompAction::Errno(libc::EPERM as u32),
        std::env::consts::ARCH.try_into()?,
    )?
    .try_into()?;
    seccompiler::apply_filter_all_threads(&filter)?;
    Ok(())
}

/// The profile for programs that only compute: no files, network or programs.
#[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
fn give_up_rights() -> Result<(), Box<dyn std::error::Error>> {
    use std::ffi::{c_char, c_int};
    extern "C" {
        /// An array in C, so its address is the name.
        static kSBXProfilePureComputation: c_char;
        fn sandbox_init(profile: *const c_char, flags: u64, error: *mut *mut c_char) -> c_int;
    }
    const SANDBOX_NAMED: u64 = 1;
    let mut error = std::ptr::null_mut();
    // SAFETY: both are declared so in <sandbox.h>, and `error` outlives the call.
    let done = unsafe {
        let profile = &raw const kSBXProfilePureComputation;
        sandbox_init(profile, SANDBOX_NAMED, &mut error)
    };
    match done {
        0 => Ok(()),
        _ => Err("no sandbox".into()),
    }
}

/// Windows has no such call for a running program, and the App Store build
/// starts inside the app's own sandbox. The parser itself opens nothing.
#[cfg(not(any(
    target_os = "linux",
    all(target_os = "macos", not(feature = "mac-app-store"))
)))]
fn give_up_rights() -> Result<(), Box<dyn std::error::Error>> {
    Ok(())
}

/// Alone in this file: the rights are gone for every test of this program.
#[cfg(all(
    test,
    any(target_os = "linux", target_os = "macos"),
    not(feature = "mac-app-store")
))]
#[test]
fn nothing_can_be_opened_reached_or_started() {
    assert!(std::fs::File::open("/etc/hosts").is_ok());
    give_up_rights().unwrap();
    assert!(std::fs::File::open("/etc/hosts").is_err());
    assert!(std::fs::write(std::env::temp_dir().join("phala-pdf"), "x").is_err());
    assert!(std::net::TcpListener::bind("127.0.0.1:0").is_err());
    assert!(std::process::Command::new("/bin/echo").status().is_err());
    assert_eq!(std::thread::spawn(|| 1 + 1).join().unwrap(), 2);
}
