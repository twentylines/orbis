//! Backup files on the way to and from the disk: compressed, sealed with a key, and checked piece by piece.

use std::io::{self, Read, Write};

use aes::cipher::{BlockEncrypt, KeyInit, KeyIvInit, StreamCipher};
use argon2::{Algorithm, Argon2, Params, Version};
use ghash::GHash;
use ghash::universal_hash::UniversalHash;
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::archive::DAMAGED;
use crate::auth::random;
use crate::http::{invalid, refuse};

const MAGIC: &[u8; 8] = b"ORBISBK2";
/// Backups made before 0.9.15 beta 2.
const FIRST: &[u8; 8] = b"ORBISBK1";
const PIECE: usize = 1 << 20;
const TAG: usize = 16;
const HEAD: usize = 8 + 1 + 16 + 7;

pub const WRONG: &str = "This backup could not be opened. Check its password.";

#[derive(Clone, PartialEq, Eq)]
pub struct Key([u8; 32]);

impl Key {
    pub fn bytes(&self) -> &[u8] {
        &self.0
    }

    pub fn from(bytes: &[u8]) -> Option<Self> {
        bytes.try_into().ok().map(Self)
    }

    /// For copies that stay on this server. It protects against damage, not against people.
    pub fn local() -> Self {
        Self(Sha256::digest(b"orbis-local-backup-v1").into())
    }

    fn modern(password: &str, salt: &[u8]) -> io::Result<Self> {
        let mut key = [0; 32];
        Params::new(32 << 10, 3, 1, Some(32))
            .and_then(|costs| {
                Argon2::new(Algorithm::Argon2id, Version::V0x13, costs).hash_password_into(
                    password.as_bytes(),
                    salt,
                    &mut key,
                )
            })
            .map_err(|_| invalid(WRONG))?;
        Ok(Self(key))
    }

    fn first(password: &str, salt: &[u8]) -> io::Result<Self> {
        let mut key = [0; 32];
        let costs = scrypt::Params::new(15, 8, 1, 32).map_err(|_| invalid(WRONG))?;
        scrypt::scrypt(password.as_bytes(), salt, &costs, &mut key).map_err(|_| invalid(WRONG))?;
        Ok(Self(key))
    }
}

/// What the first bytes of a file say about how to open it.
pub struct Lock([u8; HEAD]);

impl Lock {
    pub fn new(password: bool) -> io::Result<Self> {
        let mut head = [0; HEAD];
        head[..8].copy_from_slice(MAGIC);
        head[8] = u8::from(password);
        head[9..].copy_from_slice(&random::<{ HEAD - 9 }>()?);
        Ok(Self(head))
    }

    pub fn read(source: &mut impl Read) -> io::Result<Self> {
        let mut head = [0; HEAD];
        source.read_exact(&mut head[..8])?;
        let rest = match &head[..8] {
            text if text == MAGIC => HEAD,
            // The first format has a longer nonce, which follows, and no kind of key.
            text if text == FIRST => 24,
            _ => return Err(invalid("This file is not an Orbis backup.")),
        };
        source.read_exact(&mut head[8..rest])?;
        Ok(Self(head))
    }

    /// Together with its key, as handed to the program that seals a new backup.
    pub fn with(&self, key: &Key) -> Vec<u8> {
        [&self.0[..], key.bytes()].concat()
    }

    pub fn split(both: &[u8]) -> Option<(Self, Key)> {
        let (head, key) = both.split_at_checked(HEAD)?;
        Some((Self(head.try_into().ok()?), Key::from(key)?))
    }

    fn is_first(&self) -> bool {
        &self.0[..8] == FIRST
    }

    pub fn needs_password(&self) -> bool {
        self.is_first() || self.0[8] != 0
    }

    pub fn key(&self, password: Option<&str>) -> io::Result<Key> {
        match (self.needs_password(), password) {
            (false, _) => Ok(Key::local()),
            (true, None) => Err(invalid("Enter the password of this backup.")),
            (true, Some(password)) if self.is_first() => Key::first(password, &self.0[8..24]),
            (true, Some(password)) => Key::modern(password, &self.0[9..25]),
        }
    }
}

fn nonce(lock: &Lock, piece: u32, last: bool) -> Nonce {
    let mut nonce = [0; 12];
    nonce[..7].copy_from_slice(&lock.0[25..]);
    nonce[7..11].copy_from_slice(&piece.to_be_bytes());
    nonce[11] = u8::from(last);
    Nonce::assume_unique_for_key(nonce)
}

fn cipher(key: &Key) -> io::Result<LessSafeKey> {
    let key = UnboundKey::new(&AES_256_GCM, key.bytes()).map_err(|_| invalid(WRONG))?;
    Ok(LessSafeKey::new(key))
}

pub struct Sealer<W: Write> {
    output: W,
    lock: Lock,
    cipher: LessSafeKey,
    waiting: Vec<u8>,
    piece: u32,
}

impl<W: Write> Sealer<W> {
    pub fn new(mut output: W, lock: Lock, key: &Key) -> io::Result<Self> {
        output.write_all(&lock.0)?;
        Ok(Self {
            output,
            lock,
            cipher: cipher(key)?,
            waiting: Vec::with_capacity(PIECE),
            piece: 0,
        })
    }

    fn seal(&mut self, last: bool) -> io::Result<()> {
        let small = lz4_flex::block::compress_prepend_size(&self.waiting);
        let mut data = if small.len() < self.waiting.len() {
            [&[1], &small[..]].concat()
        } else {
            [&[0], &self.waiting[..]].concat()
        };
        self.waiting.clear();
        let failed = |_| refuse("The backup could not be sealed");
        self.cipher
            .seal_in_place_append_tag(nonce(&self.lock, self.piece, last), Aad::from(&self.lock.0), &mut data)
            .map_err(failed)?;
        self.piece = self
            .piece
            .checked_add(1)
            .ok_or_else(|| invalid("The backup is too large"))?;
        self.output.write_all(&(data.len() as u32).to_be_bytes())?;
        self.output.write_all(&data)
    }

    pub fn finish(mut self) -> io::Result<W> {
        self.seal(true)?;
        self.output.flush()?;
        Ok(self.output)
    }
}

impl<W: Write> Write for Sealer<W> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if self.waiting.len() == PIECE {
            self.seal(false)?;
        }
        let count = data.len().min(PIECE - self.waiting.len());
        self.waiting.extend_from_slice(&data[..count]);
        Ok(count)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct Pieces<R: Read> {
    source: R,
    lock: Lock,
    cipher: LessSafeKey,
    data: Vec<u8>,
    at: usize,
    piece: u32,
    over: bool,
}

impl<R: Read> Pieces<R> {
    fn next(&mut self) -> io::Result<()> {
        let mut length = [0; 4];
        self.source.read_exact(&mut length).map_err(|_| invalid(DAMAGED))?;
        let length = u32::from_be_bytes(length) as usize;
        if !(TAG + 1..=PIECE + PIECE / 8).contains(&length) {
            return Err(invalid(DAMAGED));
        }
        let mut sealed = vec![0; length];
        self.source.read_exact(&mut sealed).map_err(|_| invalid(DAMAGED))?;
        let mut open = |last: bool| {
            let mut data = sealed.clone();
            let nonce = nonce(&self.lock, self.piece, last);
            let size = self
                .cipher
                .open_in_place(nonce, Aad::from(&self.lock.0), &mut data)
                .ok()?
                .len();
            data.truncate(size);
            self.over = last;
            Some(data)
        };
        let wrong = if self.piece == 0 { WRONG } else { DAMAGED };
        let data = open(false).or_else(|| open(true)).ok_or_else(|| invalid(wrong))?;
        self.piece += 1;
        self.at = 0;
        self.data = match data.split_first() {
            Some((0, rest)) => rest.to_vec(),
            // The size comes first, so check it before making room for it.
            Some((1, rest)) if fits(rest) => {
                lz4_flex::block::decompress_size_prepended(rest).map_err(|_| invalid(DAMAGED))?
            }
            _ => return Err(invalid(DAMAGED)),
        };
        Ok(())
    }
}

fn fits(rest: &[u8]) -> bool {
    rest.first_chunk::<4>()
        .is_some_and(|size| u32::from_le_bytes(*size) as usize <= PIECE)
}

impl<R: Read> Read for Pieces<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        while self.at == self.data.len() {
            if self.over {
                return Ok(0);
            }
            self.next()?;
        }
        let count = out.len().min(self.data.len() - self.at);
        out[..count].copy_from_slice(&self.data[self.at..self.at + count]);
        self.at += count;
        Ok(count)
    }
}

/// The first format is one sealed piece of any size. Its data can only be trusted once all of it was read.
struct Whole<R: Read> {
    source: R,
    stream: ctr::Ctr32BE<aes::Aes256>,
    hash: GHash,
    mask: [u8; 16],
    /// Read but not yet known to be data: the last bytes of the file are its seal.
    tail: Vec<u8>,
    part: Vec<u8>,
    length: u64,
    over: bool,
}

impl<R: Read> Whole<R> {
    fn new(source: R, header: &[u8], key: &Key) -> Self {
        let block = aes::Aes256::new_from_slice(key.bytes()).expect("the key has the right size");
        let mut subkey = aes::Block::default();
        block.encrypt_block(&mut subkey);
        let mut hash = GHash::new(&subkey);
        hash.update_padded(header);
        let mut counter = [0; 16];
        counter[..12].copy_from_slice(&header[24..36]);
        counter[15] = 1;
        let mut mask = aes::Block::from(counter);
        block.encrypt_block(&mut mask);
        counter[15] = 2;
        Self {
            source,
            stream: ctr::Ctr32BE::new(key.bytes().into(), &counter.into()),
            hash,
            mask: mask.into(),
            tail: Vec::new(),
            part: Vec::new(),
            length: 0,
            over: false,
        }
    }

    fn check(&mut self) -> io::Result<()> {
        self.hash.update_padded(&std::mem::take(&mut self.part));
        let mut sizes = [0; 16];
        sizes[..8].copy_from_slice(&(36u64 * 8).to_be_bytes());
        sizes[8..].copy_from_slice(&(self.length * 8).to_be_bytes());
        self.hash.update(&[sizes.into()]);
        let mut seal: [u8; 16] = self.hash.clone().finalize().into();
        seal.iter_mut().zip(self.mask).for_each(|(byte, mask)| *byte ^= mask);
        if bool::from(seal[..].ct_eq(&self.tail)) {
            Ok(())
        } else {
            Err(invalid("This backup could not be opened. Check its password and file."))
        }
    }
}

impl<R: Read> Read for Whole<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        while !self.over && !out.is_empty() {
            let mut data = std::mem::take(&mut self.tail);
            let known = data.len();
            data.resize(known + out.len().min(64 << 10), 0);
            let count = self.source.read(&mut data[known..])?;
            data.truncate(known + count);
            if count == 0 {
                self.over = true;
                self.tail = data;
                self.check()?;
                break;
            }
            self.tail = data.split_off(data.len().saturating_sub(TAG));
            if data.is_empty() {
                continue;
            }
            self.length += data.len() as u64;
            self.part.extend_from_slice(&data);
            let rest = self.part.split_off(self.part.len() / 16 * 16);
            self.hash.update_padded(&std::mem::replace(&mut self.part, rest));
            self.stream.apply_keystream(&mut data);
            out[..data.len()].copy_from_slice(&data);
            return Ok(data.len());
        }
        Ok(0)
    }
}

struct Unzipped<R: Read>(flate2::read::GzDecoder<Whole<R>>);

impl<R: Read> Read for Unzipped<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        let count = match self.0.read(out) {
            Ok(count) => count,
            // With the wrong key, what comes out is not an archive.
            Err(error) if error.kind() == io::ErrorKind::InvalidInput => return Err(invalid(WRONG)),
            Err(error) => return Err(error),
        };
        if count == 0 && !out.is_empty() {
            // The seal comes after everything else.
            io::copy(self.0.get_mut(), &mut io::sink())?;
        }
        Ok(count)
    }
}

/// Opens a backup of any version. The result is its archive.
pub fn open<'a>(
    mut source: impl Read + 'a,
    password: Option<&str>,
    key: Option<&Key>,
) -> io::Result<Box<dyn Read + 'a>> {
    let lock = Lock::read(&mut source)?;
    let key = key.map_or_else(|| lock.key(password), |key| Ok(key.clone()))?;
    if lock.is_first() {
        let mut header = [0; 36];
        header[..24].copy_from_slice(&lock.0[..24]);
        source.read_exact(&mut header[24..])?;
        return Ok(Box::new(Unzipped(flate2::read::GzDecoder::new(Whole::new(
            source, &header, &key,
        )))));
    }
    Ok(Box::new(Pieces {
        source,
        cipher: cipher(&key)?,
        lock,
        data: Vec::new(),
        at: 0,
        piece: 0,
        over: false,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::{SecureRandom, SystemRandom};

    fn sealed(data: &[u8], password: Option<&str>) -> Vec<u8> {
        let lock = Lock::new(password.is_some()).unwrap();
        let key = lock.key(password).unwrap();
        let mut sealer = Sealer::new(Vec::new(), lock, &key).unwrap();
        sealer.write_all(data).unwrap();
        sealer.finish().unwrap()
    }

    fn opened(data: &[u8], password: Option<&str>) -> io::Result<Vec<u8>> {
        let mut out = Vec::new();
        open(data, password, None)?.read_to_end(&mut out)?;
        Ok(out)
    }

    fn noise(size: usize) -> Vec<u8> {
        let mut data = vec![0; size];
        SystemRandom::new().fill(&mut data).unwrap();
        data
    }

    #[test]
    fn opens_what_it_sealed_and_nothing_else() {
        for data in [
            vec![],
            b"small".to_vec(),
            noise(PIECE),
            [vec![7; PIECE * 2], noise(PIECE + 5)].concat(),
        ] {
            let file = sealed(&data, Some("correct horse"));
            assert_eq!(opened(&file, Some("correct horse")).unwrap(), data);
            assert_eq!(opened(&file, Some("wrong horse")).unwrap_err().to_string(), WRONG);
            assert!(opened(&file, None).is_err());
            assert!(opened(&file[..file.len() - 1], Some("correct horse")).is_err());
            let mut changed = file.clone();
            *changed.last_mut().unwrap() ^= 1;
            assert!(opened(&changed, Some("correct horse")).is_err());
        }
        assert!(sealed(&vec![7; PIECE * 4], None).len() < PIECE / 8);
        assert_eq!(opened(&sealed(b"local", None), None).unwrap(), b"local");
    }

    #[test]
    fn a_file_cut_between_two_pieces_is_not_complete() {
        let file = sealed(&noise(PIECE * 2), None);
        let first = u32::from_be_bytes(file[HEAD..HEAD + 4].try_into().unwrap()) as usize;
        assert!(opened(&file[..HEAD + 4 + first], None).is_err());
    }

    #[test]
    fn opens_backups_of_earlier_versions() {
        for data in [b"x".to_vec(), noise(200_001)] {
            let mut archive = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            archive.write_all(&data).unwrap();
            let mut body = archive.finish().unwrap();
            let header = [&FIRST[..], &noise(28)].concat();
            let key = Key::first("correct horse", &header[8..24]).unwrap();
            cipher(&key)
                .unwrap()
                .seal_in_place_append_tag(
                    Nonce::try_assume_unique_for_key(&header[24..]).unwrap(),
                    Aad::from(&header),
                    &mut body,
                )
                .unwrap();
            let file = [header, body].concat();
            assert_eq!(opened(&file, Some("correct horse")).unwrap(), data);
            assert_eq!(opened(&file, Some("wrong horse")).unwrap_err().to_string(), WRONG);
            let mut changed = file.clone();
            *changed.last_mut().unwrap() ^= 1;
            assert!(opened(&changed, Some("correct horse")).is_err());
        }
    }
}
