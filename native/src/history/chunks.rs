//! Cuts files where their contents say so. A change in the middle of a large file then only makes one or two new pieces.

use std::io::{self, Read};

use sha2::{Digest, Sha256};

const LEAST: usize = 512 << 10;
const USUAL: usize = 1 << 20;
const MOST: usize = 8 << 20;
/// Cuts are rare before the usual size and frequent after it.
const RARE: u64 = !0 << (64 - 22);
const FREQUENT: u64 = !0 << (64 - 18);

pub struct Chunker {
    /// Made from the key, so that the sizes of the pieces do not tell which files they are.
    gear: Box<[u64; 256]>,
    buffer: Vec<u8>,
}

impl Chunker {
    pub fn new(secret: &[u8]) -> Self {
        let gear = std::array::from_fn(|at| {
            let hash = Sha256::new()
                .chain_update(b"orbis-history-gear")
                .chain_update(secret)
                .chain_update([at as u8])
                .finalize();
            hash[..8].iter().fold(0, |value, byte| value << 8 | u64::from(*byte))
        });
        Self {
            gear: Box::new(gear),
            buffer: Vec::new(),
        }
    }

    fn cut(&self, data: &[u8]) -> usize {
        let end = data.len().min(MOST);
        let mut hash = 0u64;
        for (at, byte) in data[..end].iter().enumerate().skip(LEAST) {
            hash = (hash << 1).wrapping_add(self.gear[usize::from(*byte)]);
            if hash & if at < USUAL { RARE } else { FREQUENT } == 0 {
                return at + 1;
            }
        }
        end
    }

    /// Fails if `take` fails. What happened to the source itself is the result.
    pub fn each(
        &mut self,
        mut source: impl Read,
        mut take: impl FnMut(&[u8]) -> io::Result<()>,
    ) -> io::Result<io::Result<u64>> {
        if self.buffer.is_empty() {
            self.buffer = vec![0; MOST * 2];
        }
        let (mut from, mut to, mut over, mut bytes) = (0, 0, false, 0);
        loop {
            while !over && to - from < MOST {
                if to == self.buffer.len() {
                    self.buffer.copy_within(from..to, 0);
                    (from, to) = (0, to - from);
                }
                match source.read(&mut self.buffer[to..]) {
                    Ok(0) => over = true,
                    Ok(count) => to += count,
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                    Err(error) => return Ok(Err(error)),
                }
            }
            if from == to {
                return Ok(Ok(bytes));
            }
            let size = self.cut(&self.buffer[from..to]);
            take(&self.buffer[from..from + size])?;
            from += size;
            bytes += size as u64;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    fn noise(size: usize) -> Vec<u8> {
        let mut state = 88_172_645_463_325_252_u64;
        std::iter::repeat_with(|| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state as u8
        })
        .take(size)
        .collect()
    }

    /// Hands out as little as a slow network drive does.
    struct Slow<'a>(&'a [u8]);

    impl Read for Slow<'_> {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            let count = out.len().min(70_001).min(self.0.len());
            out[..count].copy_from_slice(&self.0[..count]);
            self.0 = &self.0[count..];
            Ok(count)
        }
    }

    #[test]
    fn a_change_in_the_middle_keeps_the_other_pieces() {
        let mut chunker = Chunker::new(b"key");
        let mut pieces = |data: &[u8]| {
            let mut found = Vec::new();
            let bytes = chunker.each(Slow(data), |piece| {
                found.push(piece.to_vec());
                Ok(())
            });
            assert_eq!(bytes.unwrap().unwrap(), data.len() as u64);
            assert_eq!(found.concat(), data);
            assert!(found.iter().all(|piece| piece.len() <= MOST));
            assert!(found.iter().rev().skip(1).all(|piece| piece.len() > LEAST));
            found
        };
        let data = noise(40 << 20);
        let before = pieces(&data);
        assert!((25..=60).contains(&before.len()), "{} pieces", before.len());
        let mut changed = data.clone();
        changed.splice(20 << 20..20 << 20, *b"seven more");
        let known = BTreeSet::from_iter(before);
        let fresh = pieces(&changed).iter().filter(|piece| !known.contains(*piece)).count();
        assert!((1..=3).contains(&fresh), "{fresh} new pieces");
        assert_eq!(pieces(&vec![0; 20 << 20]).len(), 3);
        assert!(pieces(b"").is_empty());
        assert_eq!(pieces(b"small").len(), 1);
    }

    #[test]
    fn a_broken_source_is_not_mistaken_for_a_broken_history() {
        struct Broken;
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("bad sector"))
            }
        }
        let mut chunker = Chunker::new(b"key");
        assert!(chunker.each(Broken, |_| Ok(())).unwrap().is_err());
        assert!(chunker.each(&b"x"[..], |_| Err(io::Error::other("disk full"))).is_err());
    }
}
