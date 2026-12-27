/// SplitMix64. Fixtures must be identical on every machine, so the generator lives here.
#[derive(Clone)]
pub struct Rng(u64);

impl Rng {
    /// Independent stream for one named thing, so adding a fixture never shifts the others.
    pub fn for_item(seed: u64, item: u64) -> Self {
        // The start state must itself be mixed: SplitMix64 streams whose states differ by a
        // multiple of its increment are the same stream, shifted.
        let mixed_seed = Self(seed).next();
        Self(Self(mixed_seed ^ item).next())
    }
    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    pub fn unit(&mut self) -> f32 {
        (self.next() >> 40) as f32 / (1u64 << 24) as f32
    }
    pub fn range(&mut self, lo: f32, hi: f32) -> f32 {
        lo + (hi - lo) * self.unit()
    }
    /// `lo..=hi`
    pub fn int(&mut self, lo: i32, hi: i32) -> i32 {
        lo + (self.next() % (hi - lo + 1) as u64) as i32
    }
    pub fn chance(&mut self, p: f32) -> bool {
        self.unit() < p
    }
}
