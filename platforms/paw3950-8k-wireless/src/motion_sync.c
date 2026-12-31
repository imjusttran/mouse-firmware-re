#include "motion_sync.h"

#include <limits.h>

static int16_t clamp_drain_i32_to_i16(int32_t *accum)
{
	int32_t v = *accum;
	if (v > INT16_MAX) {
		*accum = v - INT16_MAX;
		return INT16_MAX;
	}
	if (v < INT16_MIN) {
		*accum = v - INT16_MIN;
		return INT16_MIN;
	}
	*accum = 0;
	return (int16_t)v;
}

static int8_t clamp_drain_i16_to_i8(int16_t *accum)
{
	int16_t v = *accum;
	if (v > INT8_MAX) {
		*accum = (int16_t)(v - INT8_MAX);
		return INT8_MAX;
	}
	if (v < INT8_MIN) {
		*accum = (int16_t)(v - INT8_MIN);
		return INT8_MIN;
	}
	*accum = 0;
	return (int8_t)v;
}

static int32_t saturating_add_i32(int32_t a, int32_t b)
{
	if (b > 0 && a > INT32_MAX - b) {
		return INT32_MAX;
	}
	if (b < 0 && a < INT32_MIN - b) {
		return INT32_MIN;
	}
	return a + b;
}

void motion_accum_init(struct motion_accum *acc, uint32_t slot_period_us, uint32_t spi_margin_us,
		       bool motion_sync_enabled)
{
	if (acc == 0) {
		return;
	}
	acc->dx = 0;
	acc->dy = 0;
	acc->wheel = 0;
	acc->slot_period_us = slot_period_us;
	acc->spi_margin_us = spi_margin_us;
	acc->motion_sync_enabled = motion_sync_enabled;
}

bool motion_accum_push_burst(struct motion_accum *acc, const uint8_t *burst, uint32_t len,
			     bool swap_xy, bool invert_x, bool invert_y)
{
	if (acc == 0 || burst == 0 || len < PAW3950_BURST_MIN_LEN) {
		return false;
	}
	if ((burst[0] & PAW3950_MOTION_BIT) == 0u) {
		return false;
	}

	int16_t raw_x = (int16_t)((uint16_t)burst[2] | ((uint16_t)burst[3] << 8));
	int16_t raw_y = (int16_t)((uint16_t)burst[4] | ((uint16_t)burst[5] << 8));

	int32_t dx = raw_x;
	int32_t dy = raw_y;

	if (swap_xy) {
		int32_t tmp = dx;
		dx = dy;
		dy = tmp;
	}
	if (invert_x) {
		dx = -dx;
	}
	if (invert_y) {
		dy = -dy;
	}

	acc->dx = saturating_add_i32(acc->dx, dx);
	acc->dy = saturating_add_i32(acc->dy, dy);
	return dx != 0 || dy != 0;
}

void motion_accum_push_wheel(struct motion_accum *acc, int8_t steps)
{
	if (acc == 0) {
		return;
	}
	int32_t next = (int32_t)acc->wheel + (int32_t)steps;
	if (next > INT16_MAX) {
		acc->wheel = INT16_MAX;
	} else if (next < INT16_MIN) {
		acc->wheel = INT16_MIN;
	} else {
		acc->wheel = (int16_t)next;
	}
}

struct motion_delta_i16 motion_accum_drain(struct motion_accum *acc)
{
	struct motion_delta_i16 out = { 0, 0, 0 };
	if (acc == 0) {
		return out;
	}
	out.dx = clamp_drain_i32_to_i16(&acc->dx);
	out.dy = clamp_drain_i32_to_i16(&acc->dy);
	out.wheel = clamp_drain_i16_to_i8(&acc->wheel);
	return out;
}

uint32_t motion_spi_burst_us(uint32_t sclk_hz, uint32_t t_srad_motbr_us, uint32_t payload_bytes,
			     uint32_t t_bexit_us)
{
	if (sclk_hz == 0u || payload_bytes == 0u) {
		return 0u;
	}
	/* 1 command byte (0x16) + payload_bytes clocked at sclk_hz, ceiling-rounded to us. */
	uint64_t total_bits = (1ull + (uint64_t)payload_bytes) * 8ull;
	uint64_t clk_us = (total_bits * 1000000ull + (uint64_t)sclk_hz - 1ull) / (uint64_t)sclk_hz;
	uint64_t total_us = clk_us + (uint64_t)t_srad_motbr_us + (uint64_t)t_bexit_us;
	return (total_us > UINT32_MAX) ? UINT32_MAX : (uint32_t)total_us;
}

uint32_t motion_read_offset_us(const struct motion_accum *acc)
{
	if (acc == 0 || acc->slot_period_us == 0u || acc->spi_margin_us >= acc->slot_period_us) {
		return 0u;
	}
	return acc->slot_period_us - acc->spi_margin_us;
}

uint32_t motion_sync_added_latency_us(const struct motion_accum *acc)
{
	if (acc == 0 || !acc->motion_sync_enabled) {
		return 0u;
	}
	return acc->slot_period_us / 2u;
}
