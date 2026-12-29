#ifndef PAW3950_8K_RF_FRAME_H
#define PAW3950_8K_RF_FRAME_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define RF_1K_SLOT_US       1000u
#define RF_2K_SLOT_US       500u
#define RF_4K_SLOT_US       250u
#define RF_8K_SLOT_US       125u
#define RF_8K_PAYLOAD_BYTES 7u /* seq(1) + buttons(1) + dx(2) + dy(2) + wheel(1) */

enum rf_poll_rate {
	RF_POLL_1K = 1000u,
	RF_POLL_2K = 2000u,
	RF_POLL_4K = 4000u,
	RF_POLL_8K = 8000u,
};

struct rf_8k_report {
	uint8_t seq;
	uint8_t buttons;
	int16_t dx;
	int16_t dy;
	int8_t wheel;
};

struct rf_link_profile {
	uint8_t phy_mbps;         /* 2 or 4 */
	uint8_t preamble_bytes;   /* 1 or 2 */
	uint8_t addr_bytes;       /* 4 or 5 */
	uint8_t header_bytes;     /* 1 (minimal raw) or 2 (ESB) */
	uint8_t crc_bytes;        /* 2 */
	uint16_t tx_ramp_us;      /* 0 if warm TXIDLE (noack only), 40 for fast ramp-up */
	uint16_t tx_disable_us;   /* ~4..6 us on nRF52840 */
	uint16_t rx_ramp_us;      /* ~40 us on nRF52840 fast switching */
	bool ack_per_packet;      /* false = noack / periodic ACK */
};

/* USB 2.0 High-Speed Interrupt endpoint bInterval: period_us = 2^(bInterval - 1) * 125 us. */
uint8_t rf_usb_hs_binterval(enum rf_poll_rate rate);

/* Polling slot period in microseconds (1000 / 500 / 250 / 125), or 0 if invalid. */
uint32_t rf_slot_period_us(enum rf_poll_rate rate);

void rf_8k_encode(const struct rf_8k_report *rep, uint8_t out[RF_8K_PAYLOAD_BYTES]);
void rf_8k_decode(const uint8_t in[RF_8K_PAYLOAD_BYTES], struct rf_8k_report *rep);

/* Returns total radio transaction air-time (in us) for one frame; 0 if profile invalid. */
uint32_t rf_8k_transaction_us(const struct rf_link_profile *p, uint8_t payload_bytes);

/* True iff one radio transaction fits within slot_us with >= min_margin_us spare. */
bool rf_8k_fits_slot(const struct rf_link_profile *p, uint8_t payload_bytes, uint32_t slot_us,
		     uint32_t min_margin_us);

/*
 * Maximum full TX(+ACK) attempts fitting inside one slot_us while preserving min_margin_us
 * (for SPI burst + CPU pack + ACK-miss timeout guard + jitter). E.g. at 2K (500 us) with
 * 2 Mbps ESB TX+ACK (193 us), 2 attempts fit cleanly (1 fast in-slot retransmit on missed ACK).
 */
uint8_t rf_max_in_slot_attempts(const struct rf_link_profile *p, uint8_t payload_bytes,
				uint32_t slot_us, uint32_t min_margin_us);

/*
 * Dongle-side USB SOF phase-lock error (signed us, clamped to [-max_step_us, +max_step_us]).
 * Positive return value means the mouse arrived LATE relative to (next_sof_us - target_lead_us),
 * so the mouse should SHORTEN its next slot by that amount; negative means EARLY (lengthen slot).
 * Eliminates up to 1 full slot (250-500 us at 4K/2K) of beat-frequency USB buffering latency.
 */
int8_t rf_sof_compute_phase_correction(uint32_t rx_end_us, uint32_t next_sof_us,
				       uint32_t target_lead_us, uint32_t slot_us,
				       int8_t max_step_us);

/*
 * Mouse-side next TIMER compare value after receiving ack_delta_us from the dongle.
 * Clamps adjustment to [-max_step_us, +max_step_us] and guarantees a positive period.
 */
uint32_t rf_sof_next_slot_us(uint32_t slot_us, int8_t ack_delta_us, int8_t max_step_us);

/*
 * True iff enough idle headroom remains in the current 2K/4K slot to fire an immediate
 * asynchronous click-priority RF packet without colliding with the next scheduled slot.
 * Note: for noack profiles, set p->tx_ramp_us > 0 if the radio sleeps/disables between slots.
 */
bool rf_can_send_async_click(uint32_t elapsed_in_slot_us, uint32_t slot_us,
			     const struct rf_link_profile *p, uint8_t payload_bytes,
			     uint32_t spi_guard_us);

#ifdef __cplusplus
}
#endif

#endif /* PAW3950_8K_RF_FRAME_H */
