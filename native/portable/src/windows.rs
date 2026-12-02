// A limited-query handle suffices for creation time, private committed memory,
// and the process command line on supported Windows versions.
use super::Entry;
use std::{collections::BTreeMap, io, mem::size_of, ptr, slice};
use windows_sys::{
    Wdk::System::Threading::{NtQueryInformationProcess, ProcessCommandLineInformation},
    Win32::{
        Foundation::{
            CloseHandle, LocalFree, FILETIME, HANDLE, INVALID_HANDLE_VALUE, UNICODE_STRING,
        },
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                TH32CS_SNAPPROCESS,
            },
            ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX},
            Threading::{
                GetProcessTimes, OpenProcess, QueryFullProcessImageNameW,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
        UI::Shell::CommandLineToArgvW,
    },
};

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn open(pid: u32) -> Option<Handle> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    (!handle.is_null()).then(|| Handle(handle))
}

pub(super) fn entries() -> io::Result<BTreeMap<u32, Entry>> {
    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let list = Handle(raw);
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut entries = BTreeMap::new();
    let mut more = unsafe { Process32FirstW(list.0, &mut entry) };
    while more != 0 {
        let len = entry
            .szExeFile
            .iter()
            .position(|&ch| ch == 0)
            .unwrap_or(entry.szExeFile.len());
        entries.insert(
            entry.th32ProcessID,
            Entry {
                pid: entry.th32ProcessID,
                parent: entry.th32ParentProcessID,
                name: String::from_utf16_lossy(&entry.szExeFile[..len]),
            },
        );
        more = unsafe { Process32NextW(list.0, &mut entry) };
    }
    Ok(entries)
}

fn creation(handle: &Handle) -> Option<u64> {
    let mut c = FILETIME::default();
    let (mut exit, mut cpu, mut user) = (c, c, c);
    if unsafe { GetProcessTimes(handle.0, &mut c, &mut exit, &mut cpu, &mut user) } == 0 {
        return None;
    }
    Some((u64::from(c.dwHighDateTime) << 32) | u64::from(c.dwLowDateTime))
}

pub(crate) fn start_time(pid: u32) -> Option<u64> {
    creation(&open(pid)?)
}

fn command_line(handle: &Handle) -> Option<Vec<String>> {
    // The kernel returns a UNICODE_STRING followed by UTF-16 in the same buffer.
    let mut bytes = 0;
    unsafe {
        NtQueryInformationProcess(
            handle.0,
            ProcessCommandLineInformation,
            ptr::null_mut(),
            0,
            &mut bytes,
        );
    }
    if !(size_of::<UNICODE_STRING>()..=256 * 1024).contains(&(bytes as usize)) {
        return None;
    }
    let mut storage = vec![0usize; (bytes as usize).div_ceil(size_of::<usize>())];
    let base = storage.as_mut_ptr();
    let status = unsafe {
        NtQueryInformationProcess(
            handle.0,
            ProcessCommandLineInformation,
            base.cast(),
            bytes,
            &mut bytes,
        )
    };
    if status < 0 {
        return None;
    }
    let command = unsafe { &*base.cast::<UNICODE_STRING>() };
    let address = command.Buffer as usize;
    let length = usize::from(command.Length);
    if length == 0
        || !length.is_multiple_of(2)
        || !address.is_multiple_of(2)
        || address < base as usize
        || address.checked_add(length)? > base as usize + storage.len() * size_of::<usize>()
    {
        return None;
    }
    let mut wide = unsafe { slice::from_raw_parts(command.Buffer, length / 2) }.to_vec();
    wide.push(0);
    let mut count = 0;
    let argv = unsafe { CommandLineToArgvW(wide.as_ptr(), &mut count) };
    if argv.is_null() {
        return None;
    }
    let mut result = Vec::new();
    for &arg in unsafe { slice::from_raw_parts(argv, count as usize) } {
        let mut len = 0;
        while unsafe { *arg.add(len) } != 0 {
            len += 1;
        }
        result.push(String::from_utf16_lossy(unsafe {
            slice::from_raw_parts(arg, len)
        }));
    }
    unsafe {
        LocalFree(argv.cast());
    }
    Some(result)
}

pub(super) fn browser_identity(pid: u32) -> Option<(String, u64, Vec<String>)> {
    let handle = open(pid)?;
    let mut image = vec![0u16; 32768];
    let mut len = image.len() as u32;
    if unsafe { QueryFullProcessImageNameW(handle.0, 0, image.as_mut_ptr(), &mut len) } == 0 {
        return None;
    }
    let path = String::from_utf16_lossy(&image[..len as usize]);
    let name = std::path::Path::new(&path)
        .file_name()?
        .to_str()?
        .to_owned();
    Some((name, creation(&handle)?, command_line(&handle)?))
}

pub(super) fn sample(pid: u32) -> Option<(u64, i64, Vec<String>)> {
    let handle = open(pid)?;
    let start = creation(&handle)?;
    let size = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
    let mut memory = PROCESS_MEMORY_COUNTERS_EX {
        cb: size,
        ..Default::default()
    };
    if unsafe {
        K32GetProcessMemoryInfo(
            handle.0,
            (&mut memory as *mut PROCESS_MEMORY_COUNTERS_EX).cast(),
            size,
        )
    } == 0
    {
        return None;
    }
    Some((
        start,
        i64::try_from(memory.PrivateUsage).ok()?,
        command_line(&handle).unwrap_or_default(),
    ))
}
