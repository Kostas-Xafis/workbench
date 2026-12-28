// Wyhash, for the existing per-database report filenames and day-page
// change stamps. Match Bun.hash on the UTF-8 bytes of the input.
const a = 0xa0761d6478bd642fn, b = 0xe7037ed1a0b428dbn;
const c = 0x8ebc6af09c88c6e3n, d = 0x589965cc75374cc3n;
const low = (n: bigint) => BigInt.asUintN(64, n);
const fold = (n: bigint) => low(n) ^ (n >> 64n);

export function cacheKey(text: string) {
    const data = Buffer.from(text);
    const n = data.length;
    const u32 = (i: number) => BigInt(data.readUInt32LE(i));
    const u64 = (i: number) => data.readBigUInt64LE(i);
    let seed = fold(a * b), x = 0n, y = 0n;
    if (n <= 16) {
        if (n >= 4) {
            const offset = (n >> 3) * 4;
            x = (u32(0) << 32n) | u32(offset);
            y = (u32(n - 4) << 32n) | u32(n - 4 - offset);
        } else if (n) {
            x = BigInt((data[0] << 16) | (data[n >> 1] << 8) | data[n - 1]);
        }
    } else {
        let i = 0;
        if (n > 48) {
            let second = seed, third = seed;
            for (; i + 48 < n; i += 48) {
                seed = fold((u64(i) ^ b) * (u64(i+8) ^ seed));
                second = fold((u64(i+16) ^ c) * (u64(i+24) ^ second));
                third = fold((u64(i+32) ^ d) * (u64(i+40) ^ third));
            }
            seed ^= second ^ third;
        }
        for (; i + 16 < n; i += 16) seed = fold((u64(i) ^ b) * (u64(i+8) ^ seed));
        x = u64(n-16);
        y = u64(n-8);
    }
    const last = (x ^ b) * (y ^ seed);
    return fold((low(last) ^ a ^ BigInt(n)) * ((last >> 64n) ^ b));
}
