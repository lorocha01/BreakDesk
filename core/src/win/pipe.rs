//! Named pipes between the app (normal user) and the service (SYSTEM).
//!
//! Each side checks the other. The service only talks to the BreakDesk programs of its own
//! folder, where a normal user cannot write; the app only talks to a pipe owned by SYSTEM, so
//! another program cannot pose as the service. This does not stop a program already running as
//! the same user from tampering with the app itself: Windows has no such barrier.

use std::fs::File;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{bail, ensure, Context, Result};
use windows::core::{HSTRING, PWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::Security::Authorization::*;
use windows::Win32::Security::*;
use windows::Win32::Storage::FileSystem::*;
use windows::Win32::System::Pipes::*;
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::Threading::*;

/// Read and write, without FILE_CREATE_PIPE_INSTANCE: clients cannot add their own instances.
const CLIENT_ACCESS: u32 = 0x0012_019B;
const BUFFER: u32 = 1 << 20;

/// Owned by SYSTEM; whoever is logged on at the computer may connect, nobody from the network.
pub const SYSTEM_SDDL: &str = "O:SYD:P(D;;GA;;;NU)(A;;GA;;;SY)(A;;0x12019b;;;IU)";

pub struct Listener {
    name: HSTRING,
    descriptor: PSECURITY_DESCRIPTOR,
    next: Option<HANDLE>,
}

// The descriptor is a private heap block and the handle may be used from any thread.
unsafe impl Send for Listener {}

impl Listener {
    /// Fails if another process already holds this name.
    pub fn new(name: &str, sddl: &str) -> Result<Self> {
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                &HSTRING::from(sddl),
                SDDL_REVISION_1,
                &mut descriptor,
                None,
            )
        }
        .context("SDDL")?;
        let mut l = Self {
            name: HSTRING::from(name),
            descriptor,
            next: None,
        };
        l.next = Some(l.instance(true)?);
        Ok(l)
    }

    fn instance(&self, first: bool) -> Result<HANDLE> {
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.descriptor.0,
            bInheritHandle: false.into(),
        };
        let mut open = PIPE_ACCESS_DUPLEX;
        if first {
            open |= FILE_FLAG_FIRST_PIPE_INSTANCE;
        }
        let h = unsafe {
            CreateNamedPipeW(
                &self.name,
                open,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                BUFFER,
                BUFFER,
                0,
                Some(&sa),
            )
        };
        if h.is_invalid() {
            return Err(windows::core::Error::from_thread()).context("CreateNamedPipe");
        }
        Ok(h)
    }

    /// Waits for the next client. There is always an instance waiting, so nobody finds the pipe
    /// missing between two clients.
    pub fn accept(&mut self) -> Result<File> {
        let h = match self.next.take() {
            Some(h) => h,
            None => self.instance(false)?,
        };
        let r = unsafe { ConnectNamedPipe(h, None) };
        self.next = self.instance(false).ok();
        match r {
            Ok(()) => {}
            Err(e) if e.code() == ERROR_PIPE_CONNECTED.to_hresult() => {}
            Err(e) => {
                let _ = unsafe { CloseHandle(h) };
                return Err(e).context("ConnectNamedPipe");
            }
        }
        Ok(unsafe { File::from_raw_handle(h.0) })
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        unsafe {
            if let Some(h) = self.next.take() {
                let _ = CloseHandle(h);
            }
            let _ = LocalFree(Some(HLOCAL(self.descriptor.0)));
        }
    }
}

pub struct Peer {
    pub path: PathBuf,
    pub session: u32,
}

/// Program at the other end of an accepted connection.
pub fn client(pipe: &File) -> Result<Peer> {
    unsafe {
        let mut pid = 0;
        GetNamedPipeClientProcessId(HANDLE(pipe.as_raw_handle()), &mut pid)?;
        let mut session = 0;
        ProcessIdToSessionId(pid, &mut session)?;
        let p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)?;
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let r =
            QueryFullProcessImageNameW(p, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = CloseHandle(p);
        r?;
        Ok(Peer {
            path: String::from_utf16_lossy(&buf[..len as usize]).into(),
            session,
        })
    }
}

/// The peer must be one of `programs`, from the same folder as this program.
pub fn check_client(pipe: &File, programs: &[&str]) -> Result<Peer> {
    let peer = client(pipe)?;
    let me = std::env::current_exe()?;
    let dir = me.parent().context("sem pasta")?;
    let same = |p: &str| {
        dir.join(p)
            .to_string_lossy()
            .eq_ignore_ascii_case(&peer.path.to_string_lossy())
    };
    ensure!(
        programs.iter().any(|p| same(p)),
        "programa não autorizado: {}",
        peer.path.display()
    );
    Ok(peer)
}

/// Connects as a client. With `system`, only to a pipe that belongs to SYSTEM.
pub fn connect(name: &str, system: bool) -> Result<File> {
    let wide = HSTRING::from(name);
    let mut tries = 0;
    let h = loop {
        let r = unsafe {
            CreateFileW(
                &wide,
                CLIENT_ACCESS,
                FILE_SHARE_NONE,
                None,
                OPEN_EXISTING,
                // The server may learn who we are, not act as us.
                SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                None,
            )
        };
        match r {
            Ok(h) => break h,
            Err(e) if e.code() == ERROR_PIPE_BUSY.to_hresult() && tries < 20 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(e.into()),
        }
    };
    let file = unsafe { File::from_raw_handle(h.0) };
    if system && !owned_by_system(h)? {
        bail!("o canal {name} não pertence ao Windows");
    }
    Ok(file)
}

fn owned_by_system(h: HANDLE) -> Result<bool> {
    unsafe {
        let mut owner = PSID::default();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        GetSecurityInfo(
            h,
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION,
            Some(&mut owner),
            None,
            None,
            None,
            Some(&mut sd),
        )
        .ok()
        .context("GetSecurityInfo")?;
        let ok = IsWellKnownSid(owner, WinLocalSystemSid).as_bool();
        let _ = LocalFree(Some(HLOCAL(sd.0)));
        Ok(ok)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::{read_msg, write_msg};

    const SDDL: &str = "D:P(A;;GA;;;WD)";

    #[test]
    fn talks_and_identifies_the_client() {
        let name = r"\\.\pipe\breakdesk-teste-1";
        let mut l = Listener::new(name, SDDL).unwrap();
        assert!(Listener::new(name, SDDL).is_err(), "nome já em uso");
        let t = std::thread::spawn(move || {
            for i in 0..3u32 {
                let mut f = connect(name, false).unwrap();
                write_msg(&mut f, &i).unwrap();
                assert_eq!(read_msg::<u32>(&mut f).unwrap(), i + 1);
            }
        });
        for _ in 0..3 {
            let mut c = l.accept().unwrap();
            let me = std::env::current_exe().unwrap();
            let file = me.file_name().unwrap().to_str().unwrap();
            check_client(&c, &[file]).unwrap();
            assert!(check_client(&c, &["BreakDesk.exe"]).is_err());
            let n: u32 = read_msg(&mut c).unwrap();
            write_msg(&mut c, &(n + 1)).unwrap();
        }
        t.join().unwrap();
    }

    #[test]
    fn refuses_an_impostor_of_the_service() {
        let name = r"\\.\pipe\breakdesk-teste-2";
        let mut l = Listener::new(name, SDDL).unwrap();
        let t = std::thread::spawn(move || l.accept().is_ok());
        assert!(connect(name, true).is_err());
        assert!(t.join().unwrap());
    }
}
