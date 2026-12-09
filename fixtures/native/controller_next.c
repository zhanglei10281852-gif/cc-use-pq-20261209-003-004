/*
 * Second-generation VentTrace controller (supplier-delivered firmware stand-in).
 *
 * The frame keeps the original 40-byte width and the pointer at offset 32 so
 * the project's procfs/ELF evidence pipeline stays applicable.  The legacy
 * reserved word at offset 28 is split into two little-endian fields:
 *   quality (u16 @28): validity of the observations used for blockage
 *                       judgement: 0 unknown/unavailable, 1 valid, 2 invalid
 *   basis   (u16 @30): diagnostic caliber code; 1 is the registered
 *                       vent-diagnosis/blockage-2 caliber, anything else is
 *                       reported verbatim and cannot be confirmed by the
 *                       commissioning project.
 *
 * Fault injection for acceptance tests is via environment variables only; the
 * checkpoint protocol and the command-line condition set are unchanged.
 */
#include <dlfcn.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef int (*curve)(int);

#define VENT_MAGIC 0x544e4556u
#define VENT_ABI_NEXT 2u

#define QUALITY_UNKNOWN 0u
#define QUALITY_VALID 1u
#define QUALITY_INVALID 2u

#define BASIS_BLOCKAGE_V2 1u
#define BASIS_UNCONFIRMED 0x007fu

struct sample_next {
    uint32_t magic;        /* 0  */
    uint16_t abi;         /* 4  */
    uint16_t size;        /* 6  */
    uint32_t generation;  /* 8  */
    int32_t ambient;      /* 12, tenths of a degree C */
    int32_t inlet;        /* 16, tenths of a degree C */
    int32_t output;       /* 20, blower duty percent */
    uint32_t flags;       /* 24: bit0 warmup, bit1 blockage observed */
    uint16_t quality;      /* 28: blockage-observation validity code */
    uint16_t basis;       /* 30: diagnostic basis code */
    curve selected;        /* 32: selected strategy entry */
};

_Static_assert(sizeof(struct sample_next) == 40, "next commissioning frame width");
_Static_assert(offsetof(struct sample_next, selected) == 32, "next pointer offset");
_Static_assert(offsetof(struct sample_next, quality) == 28, "next quality offset");
_Static_assert(offsetof(struct sample_next, basis) == 30, "next basis offset");

volatile struct sample_next live_state = {
    .magic = VENT_MAGIC,
    .abi = VENT_ABI_NEXT,
    .size = 40,
};

/* Same built-in reserve strategy as the first-generation controller. */
int local_reserve(int inlet) {
    return inlet / 10 + 10;
}

static unsigned quality_mode(void) {
    const char *mode = getenv("VENT_TRACE_QUALITY");
    if (mode == NULL) return QUALITY_VALID;
    if (strcmp(mode, "invalid") == 0) return QUALITY_INVALID;
    if (strcmp(mode, "unknown") == 0) return QUALITY_UNKNOWN;
    return QUALITY_VALID;
}

static unsigned basis_mode(void) {
    const char *mode = getenv("VENT_TRACE_BASIS");
    if (mode != NULL && strcmp(mode, "unknown") == 0) return BASIS_UNCONFIRMED;
    return BASIS_BLOCKAGE_V2;
}

static void observe(unsigned generation, int ambient, int inlet, unsigned flags,
                    unsigned quality, unsigned basis, curve selected) {
    live_state.generation = generation;
    live_state.ambient = ambient;
    live_state.inlet = inlet;
    live_state.output = selected(inlet);
    live_state.flags = flags;
    live_state.quality = (uint16_t)quality;
    live_state.basis = (uint16_t)basis;
    live_state.selected = selected;
}

static int hold(unsigned phase) {
    char line[32];
    return printf("HOLD %u\n", phase) > 0 && fflush(stdout) == 0 &&
        fgets(line, sizeof(line), stdin) && strcmp(line, "continue\n") == 0;
}

int main(int argc, char **argv) {
    if (argc != 2) return 64;
    void *quiet = dlopen("./quiet.so", RTLD_NOW | RTLD_LOCAL);
    void *fresh = dlopen("./fresh.so", RTLD_NOW | RTLD_LOCAL);
    if (!quiet || !fresh) return 65;
    curve startup = (curve)dlsym(quiet, "quiet_profile");
    curve boost = (curve)dlsym(fresh, "fresh_profile");
    if (!startup || !boost) return 66;

    unsigned quality = quality_mode();
    unsigned basis = basis_mode();

    /* Opening checkpoint: warmup observations are always sound and use the
       registered caliber; the quality item concerns blockage judgement. */
    observe(1, 215, 220, 1, QUALITY_VALID, BASIS_BLOCKAGE_V2, startup);
    if (!hold(1)) return 67;
    if (strcmp(argv[1], "normal") == 0) {
        observe(2, 215, 225, 0, quality, basis, startup);
    } else if (strcmp(argv[1], "draft") == 0) {
        observe(2, 128, 141, 0, quality, basis, boost);
    } else if (strcmp(argv[1], "blocked") == 0) {
        observe(2, 128, 142, 2, quality, basis, local_reserve);
    } else {
        return 68;
    }
    if (!hold(2)) return 69;
    dlclose(fresh);
    dlclose(quiet);
    return 0;
}
