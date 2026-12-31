#include "rf_8k_frame.h"

#include <limits.h>

uint8_t rf_usb_hs_binterval(enum rf_poll_rate rate)
{
	switch (rate) {
	case RF_POLL_8K:
		return 1u; /* 2^0 * 125 us = 125 us */
	case RF_POLL_4K:
		return 2u; /* 2^1 * 125 us = 250 us */
	case RF_POLL_2K:
		return 3u; /* 2^2 * 125 us = 500 us */
	case RF_POLL_1K:
		return 4u; /* 2^3 * 125 us = 1000 us */
	default:
		return 0u;
	}
}

uint32_t rf_slot_period_us(enum rf_poll_rate rate)
{
	switch (rate) {
	case RF_POLL_8K:
		return RF_8K_SLOT_US;
	case RF_POLL_4K:
		return RF_4K_SLOT_US;
	case RF_POLL_2K:
		return RF_2K_SLOT_US;
	case RF_POLL_1K:
		return RF_1K_SLOT_US;
	default:
		return 0u;
	}
}

void rf_8k_encode(const struct rf_8k_report *rep, uint8_t out[RF_8K_PAYLOAD_BYTES])
{
	if (rep == 0 || out == 0) {
		return;
	}
	uint16_t ux = (uint16_t)rep->dx;
	uint16_t uy = (uint16_t)rep->dy;

	out[0] = rep->seq;
	out[1] = rep->buttons;
	out[2] = (uint8_t)(ux & 0xFFu);
	out[3] = (uint8_t)((ux >> 8) & 0xFFu);
	out[4] = (uint8_t)(uy & 0xFFu);
	out[5] = (uint8_t)((uy >> 8) & 0xFFu);
	out[6] = (uint8_t)rep->wheel;
}

void rf_8k_decode(const uint8_t in[RF_8K_PAYLOAD_BYTES], struct rf_8k_report *rep)
{
	if (in == 0 || rep == 0) {
		return;
	}
	rep->seq = in[0];
	rep->buttons = in[1];
	rep->dx = (int16_t)((uint16_t)in[2] | ((uint16_t)in[3] << 8));
	rep->dy = (int16_t)((uint16_t)in[4] | ((uint16_t)in[5] << 8));
	rep->wheel = (int8_t)in[6];
}

uint32_t rf_8k_transaction_us(const struct rf_link_profile *p, uint8_t payload_bytes)
{
	if (p == 0 || (p->phy_mbps != 2u && p->phy_mbps != 4u)) {
		return 0u;
	}
	if (p->preamble_bytes == 0u || p->addr_bytes == 0u || p->header_bytes == 0u ||
	    p->crc_bytes == 0u) {
		return 0u;
	}
	/*
	 * Physically, per-packet ACK leaves the radio in RX mode at the end of the slot,
	 * so the next TX slot cannot use tx_ramp_us == 0 (warm TXIDLE is TX-only).
	 */
	if (p->ack_per_packet && p->tx_ramp_us == 0u) {
		return 0u;
	}

	uint32_t framing = (uint32_t)p->preamble_bytes + p->addr_bytes + p->header_bytes + p->crc_bytes;
	uint32_t us_per_byte = (p->phy_mbps == 2u) ? 4u : 2u;
	uint32_t data_air_us = (framing + payload_bytes) * us_per_byte;
	/* Note: minor rx_disable_us (~0..1 us on nRF52840) is folded into tx_ramp_us / rx_ramp_us. */
	uint32_t total_us = (uint32_t)p->tx_ramp_us + data_air_us + p->tx_disable_us;

	if (p->ack_per_packet) {
		uint32_t ack_air_us = framing * us_per_byte;
		total_us += (uint32_t)p->rx_ramp_us + ack_air_us;
	}
	return total_us;
}

bool rf_8k_fits_slot(const struct rf_link_profile *p, uint8_t payload_bytes, uint32_t slot_us,
		     uint32_t min_margin_us)
{
	uint32_t used = rf_8k_transaction_us(p, payload_bytes);
	if (used == 0u || min_margin_us > slot_us) {
		return false;
	}
	return used <= (slot_us - min_margin_us);
}

uint8_t rf_max_in_slot_attempts(const struct rf_link_profile *p, uint8_t payload_bytes,
				uint32_t slot_us, uint32_t min_margin_us)
{
	uint32_t tx_us = rf_8k_transaction_us(p, payload_bytes);
	if (tx_us == 0u || min_margin_us >= slot_us) {
		return 0u;
	}
	uint32_t budget = slot_us - min_margin_us;
	uint32_t attempts = budget / tx_us;
	return (attempts > 255u) ? 255u : (uint8_t)attempts;
}

int8_t rf_sof_compute_phase_correction(uint32_t rx_end_us, uint32_t next_sof_us,
				       uint32_t target_lead_us, uint32_t slot_us,
				       int8_t max_step_us)
{
	if (slot_us == 0u || slot_us > (uint32_t)INT32_MAX || max_step_us <= 0) {
		return 0;
	}
	/* Target arrival time is (next_sof_us - target_lead_us); positive err = arrived late. */
	uint32_t target_rx_us = next_sof_us - target_lead_us;
	int32_t err = (int32_t)(rx_end_us - target_rx_us);

	/* Wrap phase error into [-slot_us/2, +slot_us/2] to find shortest steering direction. */
	int32_t slot_i = (int32_t)slot_us;
	int32_t half = slot_i / 2;
	if (err > half || err < -half) {
		err %= slot_i;
		if (err > half) {
			err -= slot_i;
		} else if (err < -half) {
			err += slot_i;
		}
	}

	int32_t lim = (int32_t)max_step_us;
	if (err > lim) {
		return max_step_us;
	}
	if (err < -lim) {
		return (int8_t)(-max_step_us);
	}
	return (int8_t)err;
}

uint32_t rf_sof_next_slot_us(uint32_t slot_us, int8_t ack_delta_us, int8_t max_step_us)
{
	if (slot_us == 0u || slot_us > (uint32_t)INT32_MAX) {
		return slot_us;
	}
	if (max_step_us <= 0) {
		return slot_us;
	}
	int32_t step = (int32_t)ack_delta_us;
	int32_t lim = (int32_t)max_step_us;
	if (step > lim) {
		step = lim;
	} else if (step < -lim) {
		step = -lim;
	}
	if (step >= 0) {
		uint32_t dec = (uint32_t)step;
		return (slot_us > dec) ? (slot_us - dec) : 1u;
	}
	uint32_t inc = (uint32_t)(-step);
	return (slot_us <= UINT32_MAX - inc) ? (slot_us + inc) : UINT32_MAX;
}

bool rf_can_send_async_click(uint32_t elapsed_in_slot_us, uint32_t slot_us,
			     const struct rf_link_profile *p, uint8_t payload_bytes,
			     uint32_t spi_guard_us)
{
	uint32_t tx_us = rf_8k_transaction_us(p, payload_bytes);
	if (tx_us == 0u || elapsed_in_slot_us >= slot_us) {
		return false;
	}
	uint32_t remaining = slot_us - elapsed_in_slot_us;
	if (spi_guard_us >= remaining) {
		return false;
	}
	return tx_us <= (remaining - spi_guard_us);
}
