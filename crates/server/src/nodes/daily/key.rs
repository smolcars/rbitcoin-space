//! Daily secrets stay on a separate private volume. Only keyed tags go to SQLite.
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

use bitcoin::hashes::{Hash, HashEngine, Hmac, HmacEngine, sha256};

pub(super) struct Key {
    seed: [u8; 32],
    pub binding: [u8; 32],
}

#[derive(Clone)]
pub(crate) struct SamplingFiles {
    dir: PathBuf,
    data: PathBuf,
    network: &'static str,
}

impl SamplingFiles {
    pub fn new(dir: &Path, data: &Path, network: &'static str) -> Self {
        Self {
            dir: dir.to_owned(),
            data: data.to_owned(),
            network,
        }
    }

    fn key(&self) -> PathBuf {
        self.dir.join(format!("{}.sampling-key", self.network))
    }

    fn marker(&self) -> PathBuf {
        self.data.join(format!("{}.sampling-revoked", self.network))
    }

    pub async fn revoke(&self) -> io::Result<()> {
        let files = self.clone();
        tokio::task::spawn_blocking(move || {
            if fs::remove_file(files.key())
                .and_then(|()| File::open(&files.dir)?.sync_all())
                .is_ok()
            {
                return Ok(());
            }
            // The key mount may be missing or read-only. Never write through a closed SQLite gate.
            match File::create_new(files.marker()) {
                Ok(file) => file.sync_all()?,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists && files.marker().is_file() => {}
                Err(e) => return Err(e),
            }
            File::open(files.data)?.sync_all()
        })
        .await?
    }

    pub(super) fn open(&self, observer: &str, day: u64, rotate: bool) -> io::Result<Key> {
        let network = self.network;
        let path = self.key();
        let marker = self.marker();
        let revoked = marker.try_exists()?;
        let stamp = day.to_be_bytes();
        let seed = match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() => {
                #[cfg(unix)]
                if std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o077 != 0 {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                let mut bytes = [0; 40];
                if !revoked && !rotate && meta.len() == 40 {
                    File::open(&path)?.read_exact(&mut bytes)?;
                    let (date, key) = bytes.split_at(8);
                    if date == stamp {
                        key.try_into().ok()
                    } else {
                        None
                    }
                } else {
                    None
                }
            }
            Ok(_) => return Err(io::ErrorKind::InvalidData.into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e),
        };
        let seed = match seed {
            Some(key) => key,
            None => {
                let mut key = [0; 32];
                File::open("/dev/urandom")?.read_exact(&mut key)?;
                let tmp = path.with_extension("sampling-key.tmp");
                match fs::remove_file(&tmp) {
                    Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                    _ => (),
                }
                let mut options = OpenOptions::new();
                options.write(true).create_new(true);
                #[cfg(unix)]
                std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
                let mut file = options.open(&tmp)?;
                file.write_all(&stamp)?;
                file.write_all(&key)?;
                file.sync_all()?;
                fs::rename(tmp, path)?;
                File::open(&self.dir)?.sync_all()?;
                key
            }
        };
        // A crash before this point must leave either a revoked or a freshly rotated key.
        if revoked {
            fs::remove_file(marker)?;
            File::open(&self.data)?.sync_all()?;
        }
        let mut mac = HmacEngine::<sha256::Hash>::new(&seed);
        mac.input(format!("peer-sampling/{network}/{day}/{observer}").as_bytes());
        Ok(Key {
            seed,
            binding: Hmac::from_engine(mac).to_byte_array(),
        })
    }
}

impl Key {
    pub fn tag(&self, addr: SocketAddr) -> [u8; 32] {
        let mut mac = HmacEngine::<sha256::Hash>::new(&self.seed);
        mac.input(&self.binding);
        match addr.ip() {
            IpAddr::V4(ip) => mac.input(&ip.octets()),
            IpAddr::V6(ip) => mac.input(&ip.octets()),
        }
        mac.input(&addr.port().to_be_bytes());
        Hmac::from_engine(mac).to_byte_array()
    }
}
