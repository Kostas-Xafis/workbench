// Existing profiles and phone settings use the zero-seeded Wyhash variant
// returned by Bun.hash. Keep those names stable across the desktop upgrade.
// The input always contains a serialized pair and at least one absolute path.
#include "gateway.h"
#include <inttypes.h>

static uint64_t word(const uint8_t *p) {
    uint64_t n;
    memcpy(&n, p, sizeof n);
    return GUINT64_FROM_LE(n);
}

static uint64_t pair(const uint8_t *a, const uint8_t *b) {
    uint32_t first, second;
    memcpy(&first, a, sizeof first);
    memcpy(&second, b, sizeof second);
    return ((uint64_t)GUINT32_FROM_LE(first) << 32) | GUINT32_FROM_LE(second);
}

static uint64_t fold(uint64_t a, uint64_t b) {
    __uint128_t product = (__uint128_t)a * b;
    return (uint64_t)product ^ (uint64_t)(product >> 64);
}

static uint64_t profile_hash(const uint8_t *p, size_t length) {
    const uint64_t k[] = {0xa0761d6478bd642fULL, 0xe7037ed1a0b428dbULL,
                          0x8ebc6af09c88c6e3ULL, 0x589965cc75374cc3ULL};
    uint64_t state = fold(k[0], k[1]), a, b;
    const uint8_t *end = p + length;
    if (length <= 16) {
        size_t delta = (length / 8) * 4;
        a = pair(p, p + delta);
        b = pair(end - 4, end - 4 - delta);
    } else {
        uint64_t second = state, third = state;
        for (; end - p > 48; p += 48) {
            state = fold(word(p) ^ k[1], word(p + 8) ^ state);
            second = fold(word(p + 16) ^ k[2], word(p + 24) ^ second);
            third = fold(word(p + 32) ^ k[3], word(p + 40) ^ third);
        }
        state ^= second ^ third;
        for (; end - p > 16; p += 16) state = fold(word(p) ^ k[1], word(p + 8) ^ state);
        a = word(end - 16);
        b = word(end - 8);
    }
    __uint128_t product = (__uint128_t)(a ^ k[1]) * (b ^ state);
    return fold((uint64_t)product ^ k[0] ^ length, (uint64_t)(product >> 64) ^ k[1]);
}

char *profile_id(const char *database, const char *origin, const char *device) {
    g_autoptr(Json) key = json_object_new_array();
    json_object_array_add(key, string(database));
    if (origin) {
        g_autoptr(Json) location = json_object_new_array();
        json_object_array_add(location, string(origin));
        json_object_array_add(location, device ? string(device) : NULL);
        json_object_array_add(key, string(JSON(location)));
    } else json_object_array_add(key, NULL);
    const char *bytes = JSON(key);
    return g_strdup_printf("%016" PRIx64, profile_hash((const uint8_t *)bytes, strlen(bytes)));
}
