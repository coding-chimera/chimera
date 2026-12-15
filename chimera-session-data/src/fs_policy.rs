use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DbFsPolicy {
    pub(crate) journal_mode: &'static str,
    pub(crate) allow_mmap: bool,
    pub(crate) fs_kind: &'static str,
}

pub(crate) const LOCAL_POLICY: DbFsPolicy = DbFsPolicy {
    journal_mode: "WAL",
    allow_mmap: true,
    fs_kind: "local",
};

const OVERLAYFS_SUPER_MAGIC: u64 = 0x794c_7630;

const NETWORK_FS_MAGICS: &[u64] = &[
    0x6969,       // NFS_SUPER_MAGIC
    0x517b,       // SMB_SUPER_MAGIC
    0xfe53_4d42,  // SMB2_MAGIC_NUMBER
    0xff53_4d42,  // CIFS_MAGIC_NUMBER
    0x6573_5546,  // FUSE_SUPER_MAGIC
    0x6573_5543,  // FUSE_CTL_SUPER_MAGIC
    0x0102_1997,  // V9FS_MAGIC (WSL / VirtIO 9p)
    0x00c3_6400,  // CEPH_SUPER_MAGIC
    0x0bd0_0bd0,  // LL_SUPER_MAGIC (Lustre)
    0x4750_4653,  // GPFS_SUPER_MAGIC
    0x1983_0326,  // BEEGFS_MAGIC
    0x564c,       // NCP_SUPER_MAGIC
    0x7373_6866,  // SSHFS (FUSE variant)
    0x786f_4256,  // VBOXSF_SUPER_MAGIC
    0x6175_6673,  // AUFS_SUPER_MAGIC
];

pub(crate) fn policy_for_linux_fs_magic(magic: u64) -> DbFsPolicy {
    if magic == OVERLAYFS_SUPER_MAGIC {
        return DbFsPolicy {
            journal_mode: "WAL",
            allow_mmap: false,
            fs_kind: "overlayfs",
        };
    }
    if NETWORK_FS_MAGICS.contains(&magic) {
        return DbFsPolicy {
            journal_mode: "TRUNCATE",
            allow_mmap: false,
            fs_kind: "network",
        };
    }
    LOCAL_POLICY
}

fn is_memory_path(path: &str) -> bool {
    path.is_empty() || path == ":memory:" || path.starts_with("file::memory:")
}

#[cfg(target_os = "linux")]
fn statfs_magic_for_path(db_path: &str) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let mut cur = Path::new(db_path).parent().or_else(|| Some(Path::new(".")));
    while let Some(dir) = cur {
        let probe = if dir.as_os_str().is_empty() {
            Path::new(".")
        } else {
            dir
        };
        if probe.exists() {
            let c_dir = CString::new(probe.as_os_str().as_bytes()).ok()?;
            let mut buf = std::mem::MaybeUninit::<libc::statfs>::uninit();
            let rc = unsafe { libc::statfs(c_dir.as_ptr(), buf.as_mut_ptr()) };
            if rc == 0 {
                let st = unsafe { buf.assume_init() };
                return Some((st.f_type as u64) & 0xffff_ffff);
            }
            return None;
        }
        cur = dir.parent();
    }
    None
}

pub(crate) fn classify_db_filesystem(db_path: &str) -> DbFsPolicy {
    if is_memory_path(db_path) {
        return LOCAL_POLICY;
    }
    if std::env::var("CHIMERA_SQLITE_FS_POLICY")
        .map(|v| v.eq_ignore_ascii_case("default"))
        .unwrap_or(false)
    {
        return LOCAL_POLICY;
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(magic) = statfs_magic_for_path(db_path) {
            return policy_for_linux_fs_magic(magic);
        }
    }

    let _ = Path::new(db_path);
    LOCAL_POLICY
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_magic_classifies_network_overlay_and_local_filesystems() {
        for magic in [0x6969, 0xfe53_4d42, 0xff53_4d42, 0x6573_5546, 0x0102_1997, 0x00c3_6400] {
            let policy = policy_for_linux_fs_magic(magic);
            assert_eq!(policy.journal_mode, "TRUNCATE", "magic {magic:#x}");
            assert!(!policy.allow_mmap, "magic {magic:#x}");
            assert_eq!(policy.fs_kind, "network");
        }

        let overlay = policy_for_linux_fs_magic(OVERLAYFS_SUPER_MAGIC);
        assert_eq!(overlay.journal_mode, "WAL");
        assert!(!overlay.allow_mmap);
        assert_eq!(overlay.fs_kind, "overlayfs");

        for local in [0xef53, 0x0102_1994, 0x9123_683e, 0x5846_5342] {
            assert_eq!(policy_for_linux_fs_magic(local), LOCAL_POLICY);
        }
    }

    #[test]
    fn memory_paths_always_use_local_policy() {
        assert_eq!(classify_db_filesystem(":memory:"), LOCAL_POLICY);
        assert_eq!(classify_db_filesystem("file::memory:?cache=shared"), LOCAL_POLICY);
    }
}
