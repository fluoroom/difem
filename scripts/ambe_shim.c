/* Thin C ABI around xombe for the difem wasm frontend.
 *
 * xombe is MIT (c) 2026 x0rro. Its decoder/encoder state is caller-managed and
 * static here, so the wasm module needs no allocator. AMBE+2 is patented by
 * DVSI; this shim only exposes xombe's reverse-engineered codec.
 */
#include <stdint.h>
#include <stddef.h>
#include "xombe.h"

static xombe_dec_mem dec_mem;
static xombe_enc_mem enc_mem;
static xombe_dec *dec;
static xombe_enc *enc;
static int dec_codec = -1;
static int enc_codec = -1;
static uint8_t frame_in[XOMBE_FRAME_BYTES];
static uint8_t frame_out[XOMBE_FRAME_BYTES];
static int16_t pcm_in[160];
static int16_t pcm_out[160];

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define EXPORT
#endif

EXPORT uint8_t *js_frame_in(void) { return frame_in; }
EXPORT uint8_t *js_frame_out(void) { return frame_out; }
EXPORT int16_t *js_pcm_in(void) { return pcm_in; }
EXPORT int16_t *js_pcm_out(void) { return pcm_out; }

EXPORT int js_dec_init(int codec) {
    if (codec != dec_codec || dec == NULL) {
        dec = xombe_dec_init(&dec_mem, codec ? XOMBE_DSTAR : XOMBE_DMR);
        dec_codec = codec;
    }
    return dec != NULL;
}

/* Returns 1 when pcm_out holds 160 samples. */
EXPORT int js_dec_frame(void) {
    if (dec == NULL) return -1;
    for (int i = 0; i < 2; i++) {
        if (xombe_dec_frame(dec, frame_in, 0, pcm_out) == 1) return 1;
    }
    return 0;
}

EXPORT int js_enc_init(int codec) {
    if (codec != enc_codec || enc == NULL) {
        xombe_enc_cfg cfg;
        xombe_enc_cfg_default(&cfg);
        cfg.outputs = codec ? XOMBE_ENC_DSTAR : XOMBE_ENC_DMR;
        enc = xombe_enc_init(&enc_mem, &cfg);
        enc_codec = codec;
    }
    return enc != NULL;
}

EXPORT int js_enc_delay(void) { return enc ? xombe_enc_delay(enc) : 0; }

/* Reads pcm_in (160 samples), writes frame_out. Returns 1 when the frame
 * corresponds to the input 3/4 calls ago; before that it is silence. */
EXPORT int js_enc_frame(void) {
    if (enc == NULL) return -1;
    return enc_codec ? xombe_enc_frame(enc, pcm_in, NULL, NULL, frame_out)
                     : xombe_enc_frame(enc, pcm_in, NULL, frame_out, NULL);
}

EXPORT int js_enc_flush(void) {
    if (enc == NULL) return -1;
    return enc_codec ? xombe_enc_frame(enc, NULL, NULL, NULL, frame_out)
                     : xombe_enc_frame(enc, NULL, NULL, frame_out, NULL);
}
