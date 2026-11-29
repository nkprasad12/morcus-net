use std::io::Write;

use super::BuildResult;
use super::serialization::StoredEntry;
use super::util::{checked_add_u32, write_u32_slice, write_u64_slice};

/// Stores postings as a bitmask when denser than 1 in 32 tokens (`count * 32 > num_tokens`),
/// where a 1-bit-per-token bitmask is smaller than a 32-bit-per-posting list.
#[inline]
pub(super) fn uses_bitmask(count: u32, num_tokens: u32) -> bool {
    (count as u64) * 32 > (num_tokens as u64)
}

/// Unified postings storage for breaks and grammatical dimensions.
pub(super) enum PostingStorage {
    Empty,
    List(Vec<u32>),
    BitMask { bits: Vec<u64>, count: u32 },
}

impl PostingStorage {
    pub(super) fn for_count(count: u32, num_tokens: u32, bitmask_words: usize) -> Self {
        if count == 0 {
            Self::Empty
        } else if uses_bitmask(count, num_tokens) {
            Self::BitMask {
                bits: vec![0u64; bitmask_words],
                count,
            }
        } else {
            Self::List(Vec::with_capacity(count as usize))
        }
    }

    #[inline]
    pub(super) fn add(&mut self, tid: u32) {
        match self {
            Self::BitMask { bits, .. } => {
                bits[(tid as usize) >> 6] |= 1u64 << (tid & 63);
            }
            Self::List(vec) => vec.push(tid),
            Self::Empty => {}
        }
    }

    pub(super) fn write(
        &self,
        writer: &mut impl Write,
        offset: &mut u32,
    ) -> BuildResult<StoredEntry> {
        match self {
            Self::Empty => write_packed_u32s(writer, offset, &[]),
            Self::List(values) => write_packed_u32s(writer, offset, values),
            Self::BitMask { bits, count } => write_aligned_bitmask(writer, offset, bits, *count),
        }
    }
}

/// High-bit tag in `LemmaPostings::slots` indicating a bitmask index rather than a flat offset.
pub(super) const BITMASK_TAG: u32 = 1 << 31;
const BITMASK_IDX_MASK: u32 = !BITMASK_TAG;

/// Flat-buffer + bitmask postings table for lemmata.
///
/// Using one contiguous `flat_postings` buffer instead of ~39k individual `Vec<u32>`s avoids
/// ~400 ms of allocator and cache overhead during scatter and teardown while keeping the
/// tag-bit encoding encapsulated behind `for_counts`, `add`, and `write_entry`.
pub(super) struct LemmaPostings {
    /// Per-lemma slot: if `BITMASK_TAG` is set, the low 31 bits index `bitmasks`; otherwise it
    /// starts at `flat_offsets[lid]` and advances in place as a write cursor during `add()` until
    /// it reaches `flat_offsets[lid + 1]`.
    slots: Vec<u32>,
    bitmasks: Vec<Vec<u64>>,
    flat_offsets: Vec<u32>,
    flat_postings: Vec<u32>,
    counts: Vec<u32>,
}

impl LemmaPostings {
    pub(super) fn for_counts(
        counts: Vec<u32>,
        num_tokens: u32,
        bitmask_words: usize,
    ) -> BuildResult<Self> {
        let num_lemmata = counts.len();
        let mut slots: Vec<u32> = Vec::with_capacity(num_lemmata);
        let mut bitmasks: Vec<Vec<u64>> = Vec::new();
        let mut flat_offsets: Vec<u32> = Vec::with_capacity(num_lemmata + 1);
        let mut total_flat: u32 = 0;

        for &cnt in &counts {
            if uses_bitmask(cnt, num_tokens) {
                let bm_idx =
                    u32::try_from(bitmasks.len()).map_err(|_| "lemma bitmask count exceeds u32")?;
                if bm_idx >= BITMASK_TAG {
                    return Err("lemma bitmask count exceeds 31-bit slot index".into());
                }
                bitmasks.push(vec![0u64; bitmask_words]);
                slots.push(BITMASK_TAG | bm_idx);
                flat_offsets.push(total_flat);
            } else {
                slots.push(total_flat);
                flat_offsets.push(total_flat);
                checked_add_u32(&mut total_flat, cnt as usize, "total_flat_lemma_postings")?;
                if total_flat >= BITMASK_TAG {
                    return Err(format!(
                        "total_flat_lemma_postings ({total_flat}) reaches BITMASK_TAG ({BITMASK_TAG})"
                    )
                    .into());
                }
            }
        }
        flat_offsets.push(total_flat);
        let flat_postings = vec![0u32; total_flat as usize];

        Ok(Self {
            slots,
            bitmasks,
            flat_offsets,
            flat_postings,
            counts,
        })
    }

    #[inline]
    pub(super) fn len(&self) -> usize {
        self.slots.len()
    }

    #[inline]
    pub(super) fn add(&mut self, lid: usize, tid: u32) {
        debug_assert!(lid < self.slots.len());
        let slot = &mut self.slots[lid];
        if (*slot & BITMASK_TAG) != 0 {
            let bm_idx = (*slot & BITMASK_IDX_MASK) as usize;
            debug_assert!(((tid as usize) >> 6) < self.bitmasks[bm_idx].len());
            self.bitmasks[bm_idx][(tid as usize) >> 6] |= 1u64 << (tid & 63);
        } else {
            let pos = *slot as usize;
            debug_assert!(pos < self.flat_offsets[lid + 1] as usize);
            self.flat_postings[pos] = tid;
            *slot += 1;
        }
    }

    pub(super) fn write_entry(
        &self,
        lid: usize,
        writer: &mut impl Write,
        offset: &mut u32,
    ) -> BuildResult<StoredEntry> {
        debug_assert!(lid < self.slots.len());
        let slot = self.slots[lid];
        if (slot & BITMASK_TAG) != 0 {
            let bm_idx = (slot & BITMASK_IDX_MASK) as usize;
            write_aligned_bitmask(writer, offset, &self.bitmasks[bm_idx], self.counts[lid])
        } else {
            let start = self.flat_offsets[lid] as usize;
            let end = self.flat_offsets[lid + 1] as usize;
            debug_assert!(start <= end && end <= self.flat_postings.len());
            write_packed_u32s(writer, offset, &self.flat_postings[start..end])
        }
    }
}

fn write_aligned_bitmask(
    writer: &mut impl Write,
    offset: &mut u32,
    bits: &[u64],
    num_set: u32,
) -> BuildResult<StoredEntry> {
    let rem = *offset % 8;
    if rem != 0 {
        let pad = (8 - rem) as usize;
        writer.write_all(&[0u8; 8][..pad])?;
        checked_add_u32(offset, pad, "buffers.bin alignment offset")?;
    }
    let start_offset = *offset;
    write_u64_slice(writer, bits)?;
    let byte_len = bits
        .len()
        .checked_mul(8)
        .ok_or("bitmask byte length overflow")?;
    checked_add_u32(offset, byte_len, "buffers.bin bitmask offset")?;
    Ok(StoredEntry::BitMask {
        offset: start_offset,
        num_set,
    })
}

fn write_packed_u32s(
    writer: &mut impl Write,
    offset: &mut u32,
    values: &[u32],
) -> BuildResult<StoredEntry> {
    let start_offset = *offset;
    write_u32_slice(writer, values)?;
    let byte_len = values
        .len()
        .checked_mul(4)
        .ok_or("packed u32 byte length overflow")?;
    checked_add_u32(offset, byte_len, "buffers.bin packed offset")?;
    let len_u32 = u32::try_from(values.len()).map_err(|_| "packed u32 count exceeds u32")?;
    Ok(StoredEntry::Packed {
        offset: start_offset,
        len: len_u32,
    })
}
