#ifndef PAW3950_8K_MOTION_SYNC_H
#define PAW3950_8K_MOTION_SYNC_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * Generic PixArt Motion_Burst (0x16) minimal header layout: [motion, obs, dx_l, dx_h, dy_l, dy_h].
 * [U] Byte offsets are PixArt family convention; verify against the PAW3950 NDA datasheet/capture.
 */
#define PAW3950_BURST_MIN_LEN 6u
#define PAW3950_MOTION_BIT    0x80u

struct motion_accum {
	int32_t dx;
	int32_t dy;
	int16_t wheel;
	bool motion_sync_enabled;
	uint32_t slot_period_us;   /* 125 (8 kHz), 250 (4 kHz), 500 (2 kHz), 1000 (1 kHz) */
	uint32_t spi_margin_us;    /* lead time before TX deadline to launch PPI/SPIM burst read */
};

struct motion_delta_i16 {
	int16_t dx;
	int16_t dy;
	int8_t wheel;
};

void motion_accum_init(struct motion_accum *acc, uint32_t slot_period_us, uint32_t spi_margin_us,
		       bool motion_sync_enabled);

/* Parse a Motion_Burst (0x16) buffer and accumulate deltas without dropping counts. */
bool motion_accum_push_burst(struct motion_accum *acc, const uint8_t *burst, uint32_t len,
			     bool swap_xy, bool invert_x, bool invert_y);

void motion_accum_push_wheel(struct motion_accum *acc, int8_t steps);

/* Drain up to INT16_MAX/INT16_MIN per axis, carrying any remainder into the next slot. */
struct motion_delta_i16 motion_accum_drain(struct motion_accum *acc);

/*
 * Exact ceiling SPI bus duration (in us) for a 1-byte Motion_Burst command (0x16) +
 * t_SRAD_MOTBR delay + payload_bytes read + t_BEXIT CS-high exit time.
 * Note: lower-bound estimate; add any NDA-verified t_NCS_SCLK / t_SCLK_NCS CS setup/hold
 * overhead into spi_margin_us. Returns 0 if sclk_hz == 0 or payload_bytes == 0.
 */
uint32_t motion_spi_burst_us(uint32_t sclk_hz, uint32_t t_srad_motbr_us, uint32_t payload_bytes,
			     uint32_t t_bexit_us);

/*
 * Return the optimal offset within [0, slot_period_us) to launch the PPI/DPPI -> SPIM burst read
 * so fresh sensor data arrives right before late-latch + RF/USB TX deadline.
 */
uint32_t motion_read_offset_us(const struct motion_accum *acc);

/*
 * Estimated added sensor-to-host alignment latency (in us) for the configured Motion Sync mode
 * (~slot_period_us / 2 when enabled: ~125 us at 4K, ~250 us at 2K; 0 when disabled).
 */
uint32_t motion_sync_added_latency_us(const struct motion_accum *acc);

#ifdef __cplusplus
}
#endif

#endif /* PAW3950_8K_MOTION_SYNC_H */
