use std::collections::HashMap;
use std::fs::File;
use std::hash::{BuildHasherDefault, Hasher};
use std::io::Write;
use std::path::Path;

#[inline]
pub(super) fn checked_add_u32(acc: &mut u32, delta: usize, label: &str) -> Result<(), String> {
    let delta_u32 = u32::try_from(delta).map_err(|_| format!("{label} exceeds u32: {delta}"))?;
    *acc = acc
        .checked_add(delta_u32)
        .ok_or_else(|| format!("{label} overflowed u32: {acc} + {delta_u32}"))?;
    Ok(())
}

/// Lightweight non-cryptographic Fx-style hasher for internal build-time string interning
/// (avoids SipHash overhead across 7.86M+ token lookups without adding an external crate).
#[derive(Default)]
pub(super) struct FastHasher {
    hash: u64,
}

impl Hasher for FastHasher {
    #[inline]
    fn finish(&self) -> u64 {
        self.hash
    }

    #[inline]
    fn write(&mut self, mut bytes: &[u8]) {
        const K: u64 = 0x517c_c1b7_2722_0a95;
        let mut h = self.hash;
        while bytes.len() >= 8 {
            let chunk = u64::from_ne_bytes([
                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            ]);
            h = (h.rotate_left(5) ^ chunk).wrapping_mul(K);
            bytes = &bytes[8..];
        }
        if bytes.len() >= 4 {
            let chunk = u32::from_ne_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64;
            h = (h.rotate_left(5) ^ chunk).wrapping_mul(K);
            bytes = &bytes[4..];
        }
        for &b in bytes {
            h = (h.rotate_left(5) ^ (b as u64)).wrapping_mul(K);
        }
        self.hash = h;
    }
}

pub(super) type FastHashMap<K, V> = HashMap<K, V, BuildHasherDefault<FastHasher>>;

#[inline]
pub(super) fn set_bit(bits: &mut Vec<u64>, token_id: u32) {
    let word_idx = (token_id as usize) >> 6;
    if bits.len() <= word_idx {
        bits.resize(word_idx + 1, 0);
    }
    bits[word_idx] |= 1u64 << (token_id & 63);
}

/// Writes a slice of `u32`s in little-endian byte order.
pub(super) fn write_u32_slice(writer: &mut impl Write, data: &[u32]) -> std::io::Result<()> {
    #[cfg(target_endian = "little")]
    {
        // SAFETY: `u32` has no padding bytes and target is little-endian.
        let bytes = unsafe {
            std::slice::from_raw_parts(data.as_ptr() as *const u8, std::mem::size_of_val(data))
        };
        writer.write_all(bytes)
    }
    #[cfg(not(target_endian = "little"))]
    {
        for &v in data {
            writer.write_all(&v.to_le_bytes())?;
        }
        Ok(())
    }
}

/// Writes a slice of `u32`s in little-endian byte order directly to a new file.
pub(super) fn write_u32_file(path: &Path, data: &[u32]) -> std::io::Result<()> {
    let mut file = File::create(path)?;
    write_u32_slice(&mut file, data)?;
    file.flush()
}

/// Writes a slice of `u64`s in little-endian byte order.
pub(super) fn write_u64_slice(writer: &mut impl Write, data: &[u64]) -> std::io::Result<()> {
    #[cfg(target_endian = "little")]
    {
        // SAFETY: `u64` has no padding bytes and target is little-endian.
        let bytes = unsafe {
            std::slice::from_raw_parts(data.as_ptr() as *const u8, std::mem::size_of_val(data))
        };
        writer.write_all(bytes)
    }
    #[cfg(not(target_endian = "little"))]
    {
        for &v in data {
            writer.write_all(&v.to_le_bytes())?;
        }
        Ok(())
    }
}
