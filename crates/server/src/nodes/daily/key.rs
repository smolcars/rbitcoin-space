//! Daily secrets stay on a separate private volume. Only keyed tags go to SQLite.
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{IpAddr, SocketAddr};
use std::path::Path;

use bitcoin::hashes::{Hash, HashEngine, Hmac, HmacEngine, sha256};

pub(super) struct Key {
    seed: [u8; 32],
    pub binding: [u8; 32],
}

pub(crate) async fn revoke_sampling_key(dir: &Path, network: &'static str) -> io::Result<()> {
    let dir = dir.to_owned();
    tokio::task::spawn_blocking(move || {
        let path = dir.join(format!("{network}.sampling-key"));
        match fs::remove_file(path) {
            Ok(()) => File::open(dir)?.sync_all(),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    })
    .await?
}

impl Key {
    pub fn open(
        dir: &Path,
        network: &str,
        observer: &str,
        day: u64,
        rotate: bool,
    ) -> io::Result<Self> {
        let path = dir.join(format!("{network}.sampling-key"));
        let stamp = day.to_be_bytes();
        let seed = match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() => {
                #[cfg(unix)]
                if std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o077 != 0 {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                let mut bytes = [0; 40];
                if !rotate && meta.len() == 40 {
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
                File::open(dir)?.sync_all()?;
                key
            }
        };
        let mut mac = HmacEngine::<sha256::Hash>::new(&seed);
        mac.input(format!("peer-sampling/{network}/{day}/{observer}").as_bytes());
        Ok(Self {
            seed,
            binding: Hmac::from_engine(mac).to_byte_array(),
        })
    }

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
