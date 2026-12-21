//! Response compression (http.md §8) with per-thread reuse of the encoders'
//! working memory, so each response doesn't allocate, fault in, and free it.
//!
//! **brotli.** Every encoder allocates a hash table (up to 512 KiB)
//!, plus a ring buffer and command buffer sized to the input. With the
//! stock allocator these are allocated, zero-filled, and freed on every
//! response. Here each thread keeps them for the next one.
//!
//! Every reused buffer is reset to default values, exactly as a fresh one
//! would be. The encoder depends on that: `InitializeH3` (brotli 9.1.3,
//! `enc/encode.rs`) marks a new hasher `is_prepared_: 1`, so its `Prepare`,
//! which clears the table, never runs, and `FindLongestMatch` reads any bucket
//! of the table. The output is byte-for-byte the stock allocator's
//! (`tests::brotli_output_matches_the_stock_allocator`).
//!
//! **gzip.** Each thread keeps one deflate state (~300 KB) and resets it per
//! response; the bytes are what `flate2::write::GzEncoder` writes.

use crate::util::lock;
use brotli::enc::BrotliAlloc;
use brotli::{Allocator, SliceWrapper, SliceWrapperMut};
use bytes::Bytes;
use std::any::Any;
use std::cell::RefCell;
use std::io::Write;
use std::sync::{Arc, LazyLock, Mutex, Weak};

/// Quality 3: a quarter less CPU than 4 on view bodies, for 0 to 3% more bytes.
const QUALITY: u32 = 3;

/// The window for a body: 256 KiB (2^18) when it fits, else 4 MiB. A larger window than the body needs finds
/// nothing more and costs up to 40% more time.
fn window(len: usize) -> u32 {
    if len <= 1 << 18 { 18 } else { 22 }
}

/// Brotli at `QUALITY`.
pub(crate) fn brotli(body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len() / 4);
    {
        let mut alloc = PoolAlloc;
        let buffer = <PoolAlloc as Allocator<u8>>::alloc_cell(&mut alloc, 4096);
        let mut w = brotli::enc::writer::CompressorWriterCustomAlloc::new(
            &mut out,
            buffer,
            alloc,
            QUALITY,
            window(body.len()),
        );
        w.write_all(body).expect("in-memory brotli");
    }
    out
}

thread_local! {
    static DEFLATE: RefCell<flate2::Compress> =
        RefCell::new(flate2::Compress::new(flate2::Compression::new(6), false));
}

/// gzip, level 6: the same bytes as `GzEncoder::new(_, Compression::new(6))`.
pub(crate) fn gzip(body: &[u8]) -> Vec<u8> {
    // GzEncoder's default header: no name or mtime, XFL 0, OS 255 (unknown).
    let mut out = Vec::with_capacity(body.len() / 4 + 32);
    out.extend_from_slice(&[0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]);
    DEFLATE.with(|d| {
        let mut d = d.borrow_mut();
        d.reset();
        loop {
            if out.capacity() - out.len() < 64 {
                out.reserve(out.capacity());
            }
            let read = d.total_in() as usize;
            let status = d
                .compress_vec(&body[read..], &mut out, flate2::FlushCompress::Finish)
                .expect("in-memory gzip");
            if status == flate2::Status::StreamEnd {
                break;
            }
        }
    });
    let mut crc = flate2::Crc::new();
    crc.update(body);
    out.extend_from_slice(&crc.sum().to_le_bytes());
    out.extend_from_slice(&crc.amount().to_le_bytes());
    out
}

/// Buffers smaller than this come from the global allocator as usual.
const MIN_BYTES: usize = 16 << 10;
/// Buffers larger than this aren't kept (bodies of 1 MiB or more use a 4 MiB H54 table).
const MAX_BYTES: usize = 1 << 20;
/// At most this many buffers are kept per thread (a run frees three to five).
const MAX_KEPT: usize = 8;

thread_local! {
    static FREE: RefCell<Vec<Box<dyn Any>>> = const { RefCell::new(Vec::new()) };
}

fn keep(bytes: usize) -> bool {
    (MIN_BYTES..=MAX_BYTES).contains(&bytes)
}

/// A buffer of exactly the requested length (its capacity may be larger).
pub(crate) struct Buf<T>(Vec<T>);

impl<T> Default for Buf<T> {
    fn default() -> Self {
        Buf(Vec::new())
    }
}

impl<T> SliceWrapper<T> for Buf<T> {
    fn slice(&self) -> &[T] {
        &self.0
    }
}

impl<T> SliceWrapperMut<T> for Buf<T> {
    fn slice_mut(&mut self) -> &mut [T] {
        &mut self.0
    }
}

#[derive(Default, Clone, Copy)]
pub(crate) struct PoolAlloc;

impl<T: Clone + Default + 'static> Allocator<T> for PoolAlloc {
    type AllocatedMemory = Buf<T>;

    fn alloc_cell(&mut self, len: usize) -> Buf<T> {
        if keep(len.saturating_mul(size_of::<T>())) {
            let reused = FREE.with(|f| {
                let mut f = f.borrow_mut();
                let i = f.iter().rposition(|b| {
                    b.downcast_ref::<Vec<T>>()
                        .is_some_and(|v| v.capacity() >= len)
                })?;
                f.swap_remove(i).downcast::<Vec<T>>().ok()
            });
            if let Some(mut v) = reused {
                v.clear();
                v.resize(len, T::default());
                return Buf(*v);
            }
        }
        Buf(vec![T::default(); len])
    }

    fn free_cell(&mut self, data: Buf<T>) {
        let v = data.0;
        if keep(v.capacity() * size_of::<T>()) {
            FREE.with(|f| {
                let mut f = f.borrow_mut();
                if f.len() == MAX_KEPT {
                    // Drop the oldest: the buffers every run frees stay.
                    f.remove(0);
                }
                f.push(Box::new(v));
            });
        }
    }
}

impl BrotliAlloc for PoolAlloc {}

// ── Shared-history gzip for SSE (streaming §2.6) ────────────────────────────
//
// Segments are raw deflate with a preset dictionary, which needs flate2's `zlib`
// feature. A compressor is only used while a segment is compressed (one per
// thread, reset for each), so its state is per worker thread, not per connection.

thread_local! {
    /// This thread's segment compressor: level 6, an 8 KB window.
    static SEGMENT: RefCell<flate2::Compress> = RefCell::new(
        flate2::Compress::new_with_window_bits(flate2::Compression::new(6), false, 13),
    );
}

/// `bytes` as sync-flushed raw deflate, compressed against `dictionary` (what the decoder holds; may be empty).
fn segment(dictionary: &[u8], bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() / 2 + 64);
    SEGMENT.with_borrow_mut(|z| {
        z.reset();
        if !dictionary.is_empty() {
            z.set_dictionary(dictionary)
                .expect("a reset compressor takes a dictionary");
        }
        deflate_into(z, bytes, &mut out, flate2::FlushCompress::Sync);
    });
    out
}

/// The gzip header `GzEncoder` writes (no name or mtime, XFL 0, OS 255).
pub(crate) const GZIP_HEADER: [u8; 10] = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff];

/// History a shared SSE compression state keeps (streaming §2.6): the bytes a
/// client's gzip decoder has most recently received, which the next message is
/// compressed against. 4 KB holds a channel message or two; more barely helps.
pub(crate) const SSE_HISTORY: usize = 4096;
/// How many recent transitions a state remembers (one per variant a publish fans out to, at least).
const TRANSITIONS: usize = 8;

/// The last `SSE_HISTORY` bytes of `window` followed by `bytes`.
fn tail(window: &[u8], bytes: &[u8]) -> Box<[u8]> {
    if bytes.len() >= SSE_HISTORY {
        return bytes[bytes.len() - SSE_HISTORY..].into();
    }
    let keep = window.len().min(SSE_HISTORY - bytes.len());
    let mut out = Vec::with_capacity(keep + bytes.len());
    out.extend_from_slice(&window[window.len() - keep..]);
    out.extend_from_slice(bytes);
    out.into()
}

/// A message's identity: the buffer it is in, shared by every clone of the `Bytes`.
fn same(a: &Bytes, b: &Bytes) -> bool {
    a.as_ptr() == b.as_ptr() && a.len() == b.len()
}

/// What a client's gzip decoder holds on an SSE connection: the recent bytes it
/// was sent. Every connection that was sent the same bytes in the same order is
/// in the same state, and they share it (an `Arc`), so the deflate segment that
/// takes them to the next state is compressed once for all of them: a publish
/// to 100,000 subscribers compresses once per variant, not 100,000 times. A
/// segment is sync-flushed raw deflate that refers back only into this state's
/// history, so it continues any stream whose decoder holds that history.
///
/// A connection whose history is its own (it also gets a per-user channel,
/// say) is alone in its state and gets its own segments: the same compression
/// a per-connection compressor would do, never less.
///
/// States are shared only while connections are in them: a state remembers the
/// states after it weakly, so chains of past states don't build up. A message
/// is identified by its buffer (pointer and length); a state holds the message
/// that led to it, so while the state is alive, its buffer can't be reused for
/// another message.
pub(crate) struct GzipHistory {
    /// The history: the last bytes sent, at most `SSE_HISTORY`.
    window: Box<[u8]>,
    /// The compressed bytes that led to this state from the one before.
    segment: Bytes,
    /// The message that led here (empty for `EMPTY`): the key of the transition into this state.
    message: Bytes,
    /// The states after this one, oldest first, at most `TRANSITIONS`.
    after: Mutex<Vec<Weak<GzipHistory>>>,
    /// `EMPTY`'s next states instead, held strongly, most recently used last: they're what new and
    /// idle connections share (the hello, pings, standalone broadcasts), and nobody stays in them
    /// to keep them alive. Empty for every other state.
    kept: Mutex<Vec<Arc<GzipHistory>>>,
}

/// The state of a decoder that holds nothing (a new stream, or one whose history was forgotten).
static EMPTY: LazyLock<Arc<GzipHistory>> = LazyLock::new(|| {
    Arc::new(GzipHistory {
        window: Box::default(),
        segment: Bytes::new(),
        message: Bytes::new(),
        after: Mutex::default(),
        kept: Mutex::default(),
    })
});

impl GzipHistory {
    fn is_empty(&self) -> bool {
        std::ptr::eq(self, &**EMPTY)
    }

    /// The state after `bytes` that `self` already remembers.
    fn known(&self, bytes: &Bytes) -> Option<Arc<GzipHistory>> {
        if self.is_empty() {
            let mut kept = lock(&self.kept);
            let i = kept.iter().position(|s| same(&s.message, bytes))?;
            let state = kept.remove(i);
            kept.push(state.clone());
            return Some(state);
        }
        lock(&self.after)
            .iter()
            .filter_map(Weak::upgrade)
            .find(|s| same(&s.message, bytes))
    }

    /// The state after `bytes` (compressed on first use; the same message finds it again).
    fn next(&self, bytes: &Bytes) -> Arc<GzipHistory> {
        if let Some(known) = self.known(bytes) {
            return known;
        }
        // Compressed outside the lock: another thread may do the same, and the first to finish wins;
        // each connection writes the segment of the state it ends up in.
        let state = Arc::new(GzipHistory {
            segment: Bytes::from(segment(&self.window, bytes)),
            window: tail(&self.window, bytes),
            message: bytes.clone(),
            after: Mutex::default(),
            kept: Mutex::default(),
        });
        if self.is_empty() {
            let mut kept = lock(&self.kept);
            if let Some(won) = kept.iter().find(|s| same(&s.message, bytes)) {
                return won.clone();
            }
            if kept.len() >= TRANSITIONS {
                kept.remove(0);
            }
            kept.push(state.clone());
            return state;
        }
        let mut after = lock(&self.after);
        if let Some(won) = after
            .iter()
            .filter_map(Weak::upgrade)
            .find(|s| same(&s.message, bytes))
        {
            return won;
        }
        after.retain(|w| w.strong_count() > 0);
        if after.len() >= TRANSITIONS {
            after.remove(0);
        }
        after.push(Arc::downgrade(&state));
        state
    }
}

/// A gzip body for a long-lived SSE connection, compressed through shared
/// [`GzipHistory`] states instead of a compressor of its own: the connection
/// holds a state and the gzip CRC. The gzip header and trailer are written
/// here; the body between them is the segments (the length is `crc.amount()`).
pub(crate) struct SseGzip {
    state: Arc<GzipHistory>,
    crc: flate2::Crc,
}

impl SseGzip {
    pub(crate) fn new() -> SseGzip {
        SseGzip {
            state: EMPTY.clone(),
            crc: flate2::Crc::new(),
        }
    }

    /// Compresses one message: the segment is shared with every connection in the same state sent the same `bytes`.
    pub(crate) fn write(&mut self, bytes: &Bytes) -> Bytes {
        self.crc.update(bytes);
        self.state = self.state.next(bytes);
        self.state.segment.clone()
    }

    /// Writes without taking on history when the connection holds none (pings
    /// on idle connections): the bytes go out as a standalone segment and the
    /// connection stays in the empty state, which every idle connection shares.
    pub(crate) fn write_light(&mut self, bytes: &Bytes) -> Bytes {
        if !self.state.is_empty() {
            return self.write(bytes);
        }
        self.crc.update(bytes);
        EMPTY.next(bytes).segment.clone()
    }

    /// Forgets the history (an idle connection). The client's decoder keeps its
    /// window; later segments just don't refer back into it.
    pub(crate) fn release(&mut self) {
        self.state = EMPTY.clone();
    }

    /// Whether the connection holds history.
    pub(crate) fn active(&self) -> bool {
        !self.state.is_empty()
    }

    /// The final block and the gzip trailer.
    pub(crate) fn end(mut self) -> Vec<u8> {
        self.release();
        let mut out = Vec::with_capacity(16);
        // A final, empty fixed-Huffman block.
        out.extend_from_slice(&[0x03, 0x00]);
        out.extend_from_slice(&self.crc.sum().to_le_bytes());
        out.extend_from_slice(&self.crc.amount().to_le_bytes());
        out
    }
}

// ── Line-by-line compression (NDJSON progressive documents) ─────────────────

/// One compressor for a whole streamed response, flushed after every write
/// so each line decodes as soon as it arrives (streaming §1.1).
pub(crate) enum LineEncoder {
    Gzip {
        z: flate2::Compress,
        crc: flate2::Crc,
        started: bool,
    },
    Br(Box<brotli::CompressorWriter<Vec<u8>>>),
}

impl LineEncoder {
    /// `"br"` or `"gzip"`.
    pub(crate) fn new(encoding: &str) -> LineEncoder {
        if encoding == "br" {
            LineEncoder::Br(Box::new(brotli::CompressorWriter::new(
                Vec::new(),
                4096,
                QUALITY,
                22,
            )))
        } else {
            LineEncoder::Gzip {
                z: flate2::Compress::new(flate2::Compression::new(6), false),
                crc: flate2::Crc::new(),
                started: false,
            }
        }
    }

    pub(crate) fn write(&mut self, bytes: &[u8]) -> Vec<u8> {
        match self {
            LineEncoder::Gzip { z, crc, started } => {
                let mut out = Vec::with_capacity(bytes.len() / 2 + 64);
                if !std::mem::replace(started, true) {
                    out.extend_from_slice(&GZIP_HEADER);
                }
                crc.update(bytes);
                deflate_into(z, bytes, &mut out, flate2::FlushCompress::Sync);
                out
            }
            LineEncoder::Br(w) => {
                // Writes into a Vec can't fail.
                let _ = w.write_all(bytes);
                let _ = w.flush();
                std::mem::take(w.get_mut())
            }
        }
    }

    pub(crate) fn finish(self) -> Vec<u8> {
        match self {
            LineEncoder::Gzip {
                mut z,
                crc,
                started,
            } => {
                let mut out = Vec::with_capacity(32);
                if !started {
                    out.extend_from_slice(&GZIP_HEADER);
                }
                deflate_into(&mut z, &[], &mut out, flate2::FlushCompress::Finish);
                out.extend_from_slice(&crc.sum().to_le_bytes());
                out.extend_from_slice(&crc.amount().to_le_bytes());
                out
            }
            LineEncoder::Br(w) => w.into_inner(),
        }
    }
}

fn deflate_into(
    z: &mut flate2::Compress,
    input: &[u8],
    out: &mut Vec<u8>,
    flush: flate2::FlushCompress,
) {
    let start = z.total_in();
    loop {
        if out.capacity() - out.len() < 64 {
            out.reserve(input.len() / 2 + 128);
        }
        let read = (z.total_in() - start) as usize;
        let status = z
            .compress_vec(&input[read..], out, flush)
            .expect("in-memory deflate");
        let consumed = (z.total_in() - start) as usize == input.len();
        let room = out.capacity() > out.len();
        match flush {
            flate2::FlushCompress::Finish if status == flate2::Status::StreamEnd => break,
            flate2::FlushCompress::Finish => {}
            // A flush is complete once the input is consumed and deflate left output space unused.
            _ if consumed && room => break,
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use bytes::Bytes;
    use proptest::prelude::*;
    use std::io::Write;

    fn stock_gzip(body: &[u8]) -> Vec<u8> {
        let mut w = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
        w.write_all(body).unwrap();
        w.finish().unwrap()
    }

    fn stock(body: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let w = super::window(body.len());
            let mut w = brotli::CompressorWriter::new(&mut out, 4096, super::QUALITY, w);
            w.write_all(body).unwrap();
        }
        out
    }

    /// Deterministic JSON-like text of about `n` bytes.
    fn sample(n: usize, seed: u64) -> Vec<u8> {
        let mut x = seed | 1;
        let mut out = Vec::with_capacity(n + 64);
        let words = [
            "\"type\":",
            "\"Text\"",
            "\"props\":{",
            "}",
            ",",
            "\"id\":",
            "post-",
            "liked-",
        ];
        while out.len() < n {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            if x.is_multiple_of(3) {
                out.extend_from_slice(format!("{}", x % 100_000).as_bytes());
            } else {
                out.extend_from_slice(words[(x % words.len() as u64) as usize].as_bytes());
            }
        }
        out
    }

    #[test]
    fn brotli_output_matches_the_stock_allocator() {
        // Mixed sizes in one thread, so reused buffers hold data from other inputs.
        let sizes = [
            3_000, 200_000, 1_100, 12_000, 70_000, 40, 1_500_000, 3_000, 64_000, 200, 9_000,
        ];
        for round in 0..3u64 {
            for (i, &n) in sizes.iter().enumerate() {
                let body = sample(n, round * 100 + i as u64 + 1);
                assert_eq!(
                    super::brotli(&body),
                    stock(&body),
                    "{n} bytes, round {round}"
                );
            }
        }
    }

    #[test]
    fn gzip_output_matches_gz_encoder() {
        for (i, n) in [0, 1, 1_100, 3_000, 70_000, 9_000, 1_500_000, 200]
            .into_iter()
            .enumerate()
        {
            let body = sample(n, i as u64 + 7);
            assert_eq!(super::gzip(&body), stock_gzip(&body), "{n} bytes");
        }
    }

    fn gunzip(bytes: &[u8]) -> Vec<u8> {
        use std::io::Read;
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(bytes)
            .read_to_end(&mut out)
            .expect("a valid gzip stream");
        out
    }

    /// One way to drive an SSE gzip body: messages, releases, and pings.
    #[derive(Debug, Clone)]
    enum Step {
        Write(Vec<u8>),
        Light(Vec<u8>),
        Release,
    }

    /// Runs the steps (and the end) through an `SseGzip`.
    fn sse(steps: &[Step]) -> (Vec<u8>, Vec<u8>) {
        let mut g = super::SseGzip::new();
        let mut wire = super::GZIP_HEADER.to_vec();
        let mut plain = Vec::new();
        for s in steps {
            match s {
                Step::Write(b) => {
                    plain.extend_from_slice(b);
                    wire.extend(g.write(&Bytes::from(b.clone())));
                }
                Step::Light(b) => {
                    plain.extend_from_slice(b);
                    wire.extend(g.write_light(&Bytes::from(b.clone())));
                }
                Step::Release => g.release(),
            }
        }
        wire.extend(g.end());
        (wire, plain)
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig { cases: 96, ..Default::default() })]

        /// Any sequence of writes, pings, and releases decodes to exactly the bytes written.
        #[test]
        fn sse_gzip_round_trips(
            steps in proptest::collection::vec(
                proptest::prop_oneof![
                    (0usize..6_000, 0u64..1000).prop_map(|(n, seed)| Step::Write(sample(n, seed))),
                    (0usize..300, 0u64..1000).prop_map(|(n, seed)| Step::Light(sample(n, seed))),
                    proptest::prelude::Just(Step::Release),
                ],
                0..12,
            ),
        ) {
            let (wire, plain) = sse(&steps);
            proptest::prop_assert_eq!(gunzip(&wire), plain);
        }

        /// The NDJSON line encoder: every flush pattern decodes to the lines written.
        #[test]
        fn line_gzip_round_trips(lines in proptest::collection::vec((0usize..30_000, 0u64..1000), 0..12)) {
            let mut z = super::LineEncoder::new("gzip");
            let (mut wire, mut plain) = (Vec::new(), Vec::new());
            for (n, seed) in lines {
                let b = sample(n, seed);
                plain.extend_from_slice(&b);
                wire.extend(z.write(&b));
            }
            wire.extend(z.finish());
            proptest::prop_assert_eq!(gunzip(&wire), plain);
        }
    }

    /// Decodes `segments` as one raw deflate stream, as a client's gzip decoder does.
    fn inflate(segments: &[&[u8]]) -> Vec<u8> {
        let mut d = flate2::Decompress::new(false);
        let mut out = Vec::new();
        for seg in segments {
            let mut buf = vec![0u8; 1 << 20];
            let before = d.total_out();
            d.decompress(seg, &mut buf, flate2::FlushDecompress::Sync)
                .expect("a valid segment");
            out.extend_from_slice(&buf[..(d.total_out() - before) as usize]);
        }
        out
    }

    #[test]
    fn segments_survive_many_sizes() {
        for n in [
            0, 1, 2, 63, 64, 65, 1023, 1024, 4096, 65_535, 65_536, 300_000,
        ] {
            let a = sample(n, n as u64);
            let b = sample(n, n as u64 ^ 1);
            // The second segment is compressed against the first's tail, as the decoder holds it.
            let first = super::segment(&[], &a);
            let second = super::segment(&super::tail(&[], &a), &b);
            let mut plain = a;
            plain.extend_from_slice(&b);
            assert_eq!(inflate(&[&first, &second]), plain, "{n} bytes");
        }
    }

    #[test]
    fn an_idle_connection_writes_valid_standalone_segments() {
        let mut g = super::SseGzip::new();
        let mut wire = super::GZIP_HEADER.to_vec();
        let ping = Bytes::from_static(b": ping\n\n");
        let big = Bytes::from(vec![b'x'; 70_000]);
        wire.extend(g.write_light(&ping));
        wire.extend(g.write_light(&big));
        assert!(!g.active(), "pings don't take on history");
        wire.extend(g.end());
        let mut plain = ping.to_vec();
        plain.extend_from_slice(&big);
        assert_eq!(gunzip(&wire), plain);
    }

    // ── Shared history (streaming §2.6) ──

    /// The history tests share the process-wide `EMPTY` state, whose small transition table another test could evict from: they run one at a time.
    fn serial() -> std::sync::MutexGuard<'static, ()> {
        static M: std::sync::Mutex<()> = std::sync::Mutex::new(());
        M.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn frame(n: usize, extra: &str) -> Bytes {
        Bytes::from(format!(
            "data: {{\"channel\":\"shop/prices\",\"seq\":{n},\"ops\":[{{\"op\":\"update\",\"id\":\"price\",\"props\":{{\"cents\":{}}}}}]}}{extra}\n\n",
            1000 + n
        ))
    }

    fn text(b: &Bytes) -> String {
        String::from_utf8(b.to_vec()).unwrap()
    }

    #[test]
    fn the_same_bytes_from_the_same_state_give_the_same_state() {
        let _serial = serial();
        use std::sync::Arc;
        let a = frame(1, "");
        let s1 = super::EMPTY.next(&a);
        assert!(Arc::ptr_eq(&super::EMPTY.next(&a), &s1));
        let b = frame(2, "");
        assert!(Arc::ptr_eq(&s1.next(&b), &s1.next(&b)));
        // Equal content in another buffer is another message as far as sharing goes (identity is the key).
        assert!(!Arc::ptr_eq(&super::EMPTY.next(&frame(1, "")), &s1));
    }

    #[test]
    fn segments_continue_one_deflate_stream_and_later_ones_use_the_history() {
        let _serial = serial();
        let frames: Vec<Bytes> = (0..20).map(|i| frame(i, "")).collect();
        let mut state = super::EMPTY.clone();
        let mut segments = Vec::new();
        let mut held = Vec::new();
        for f in &frames {
            state = state.next(f);
            segments.push(state.segment.clone());
            held.push(state.clone());
        }
        let refs: Vec<&[u8]> = segments.iter().map(|s| &s[..]).collect();
        let want: String = frames.iter().map(text).collect();
        assert_eq!(String::from_utf8(inflate(&refs)).unwrap(), want);
        let standalone = super::EMPTY.next(&frames[19]).segment.len();
        assert!(segments[19].len() < standalone / 2);
    }

    #[test]
    fn history_is_capped_and_a_forgotten_one_still_decodes() {
        let _serial = serial();
        let big = frame(1, &(" ".repeat(super::SSE_HISTORY * 2) + &"x".repeat(100)));
        let first = super::EMPTY.next(&frame(0, ""));
        let s = first.next(&big);
        assert_eq!(s.window.len(), super::SSE_HISTORY);
        // Forgetting (the idle path): the next segment comes from EMPTY and refers to nothing before it.
        let after = super::EMPTY.next(&frame(3, ""));
        let out = inflate(&[&first.segment, &s.segment, &after.segment]);
        assert!(String::from_utf8(out).unwrap().contains("\"seq\":3"));
    }

    #[test]
    fn a_fan_out_to_many_states_keeps_working_past_the_transition_cache() {
        let _serial = serial();
        let base = super::EMPTY.next(&frame(0, ""));
        let outs: Vec<Bytes> = (0..20).map(|i| frame(100 + i, "")).collect();
        let states: Vec<_> = outs.iter().map(|f| base.next(f)).collect();
        for (st, out) in states.iter().zip(&outs) {
            let got = inflate(&[&base.segment, &st.segment]);
            assert_eq!(
                String::from_utf8(got).unwrap(),
                text(&frame(0, "")) + &text(out)
            );
        }
    }

    #[test]
    fn connections_whose_histories_differ_each_get_a_delta_against_their_own() {
        let _serial = serial();
        // 50 connections, each with its own first message (a per-user channel), then two broadcasts.
        let firsts: Vec<_> = (0..50)
            .map(|i| super::EMPTY.next(&frame(1000 + i, "")))
            .collect();
        let (b1, b2) = (frame(1, "broadcast"), frame(2, "broadcast"));
        let after1: Vec<_> = firsts.iter().map(|s| s.next(&b1)).collect();
        let after2: Vec<_> = after1.iter().map(|s| s.next(&b2)).collect();
        let standalone = super::EMPTY.next(&b2).segment.len();
        for i in 0..50 {
            assert!(after2[i].segment.len() < standalone);
            let out = inflate(&[&firsts[i].segment, &after1[i].segment, &after2[i].segment]);
            assert!(String::from_utf8(out).unwrap().ends_with(&text(&b2)));
        }
    }

    #[test]
    fn empty_keeps_its_next_states_most_recently_used_longest() {
        let _serial = serial();
        let ping = Bytes::from_static(b": ping\n\n");
        let ping_state = super::EMPTY.next(&ping);
        // Nobody holds the ping's state, and one-off standalone messages come and go: it stays.
        for i in 0..7 {
            super::EMPTY.next(&frame(5000 + i, ""));
            assert!(std::sync::Arc::ptr_eq(
                &super::EMPTY.next(&ping),
                &ping_state
            ));
        }
        let weak = std::sync::Arc::downgrade(&ping_state);
        drop(ping_state);
        assert!(weak.upgrade().is_some());
    }

    #[test]
    fn connections_in_one_state_share_its_segments_and_release_forgets() {
        let _serial = serial();
        let m = frame(77, "shared");
        let mut a = super::SseGzip::new();
        let mut b = super::SseGzip::new();
        let (sa, sb) = (a.write(&m), b.write(&m));
        assert_eq!(sa.as_ptr(), sb.as_ptr()); // the same buffer: compressed once
        assert!(a.active());
        a.release();
        assert!(!a.active());
        drop(b);
        a.end();
    }
}
