#include <assert.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>

#include "click_debounce.h"
#include "motion_sync.h"
#include "rf_8k_frame.h"

static void test_eager_spst(void)
{
	struct click_button_cfg cfgs[CLICK_MAX_BUTTONS] = { 0 };
	cfgs[0] = (struct click_button_cfg){
		.mode = CLICK_MODE_EAGER_SPST,
		.press_lockout_us = 2000u,
		.release_lockout_us = 4000u,
	};
	struct click_bank bank;
	click_bank_init(&bank, cfgs);

	/* First edge reports immediately (0 us added latency). */
	assert(click_update_spst(&bank, 0, true, 1000u) == true);
	assert((bank.mask & 1u) == 1u);

	/* Contact bounce inside 2000 us press lockout is suppressed (exact boundary check). */
	assert(click_update_spst(&bank, 0, false, 1500u) == false);
	assert(click_update_spst(&bank, 0, false, 2999u) == false);
	assert((bank.mask & 1u) == 1u);

	/* Release accepted once lockout expires. */
	assert(click_update_spst(&bank, 0, false, 3000u) == true);
	assert((bank.mask & 1u) == 0u);

	/* Asymmetric release bounce inside 4000 us is suppressed (exact boundary check). */
	assert(click_update_spst(&bank, 0, true, 6999u) == false);
	assert(click_update_spst(&bank, 0, true, 7000u) == true);
	assert((bank.mask & 1u) == 1u);

	/* 32-bit microsecond wraparound safety for release and press lockouts. */
	assert(click_update_spst(&bank, 0, false, 0xFFFFFFF0u) == true);
	assert(click_update_spst(&bank, 0, true, 0x00000F8Fu) == false); /* 3999 us elapsed */
	assert(click_update_spst(&bank, 0, true, 0x00000F90u) == true);  /* 4000 us elapsed */
	assert(click_update_spst(&bank, 0, false, 0x0000175Fu) == false); /* 1999 us elapsed; raw_pressed=false saved */
	/* At 2000 us expiry, snapshot reconciles raw_pressed=false so edge-only ISR cannot stick pressed! */
	assert(click_bank_snapshot(&bank, 0x00001760u) == 0u);
	assert(bank.btn[0].reported_pressed == false);
	assert(click_update_spst(&bank, 0, false, 0x00001760u) == false);

	/* Out-of-bounds & null guards. */
	assert(click_update_spst(&bank, CLICK_MAX_BUTTONS, true, 0u) == false);
	assert(click_update_spdt(&bank, CLICK_MAX_BUTTONS, true, false, 0u) == false);
	assert(click_update_spst(0, 0, true, 0u) == false);
}

static void test_eager_press_defer_release_and_late_latch(void)
{
	struct click_button_cfg cfgs[CLICK_MAX_BUTTONS] = { 0 };
	cfgs[0] = (struct click_button_cfg){
		.mode = CLICK_MODE_EAGER_PRESS_DEFER_RELEASE,
		.press_lockout_us = 1000u,
		.release_lockout_us = 3000u,
	};
	struct click_bank bank;
	click_bank_init(&bank, cfgs);

	/* Press fires immediately (0 us latency) and sets urgent edge for late-latch. */
	bool urgent = false;
	assert(click_update_spst(&bank, 0, true, 100u) == true);
	assert(click_bank_late_latch(&bank, 100u, &urgent) == 1u && urgent == true);
	/* Second late-latch with no new edge clears urgent flag. */
	assert(click_bank_late_latch(&bank, 120u, &urgent) == 1u && urgent == false);

	/* Holding button past press_lockout_us keeps it pressed with release_pending == false. */
	assert(click_bank_late_latch(&bank, 1200u, &urgent) == 1u && urgent == false);
	assert(bank.btn[0].release_pending == false && bank.btn[0].raw_pressed == true);

	/* Release inside press lockout (1000 us) is suppressed, but raw_pressed=false is retained! */
	assert(click_update_spst(&bank, 0, false, 1500u) == false);
	assert(click_update_spst(&bank, 0, true, 1600u) == false);
	assert(click_update_spst(&bank, 0, false, 5000u) == false);
	assert(click_bank_late_latch(&bank, 8000u, &urgent) == 0u && urgent == true);

	/* Re-press at 9000 us, quick release inside 1000 us lockout (at 9500 us), NO further GPIO edge. */
	assert(click_update_spst(&bank, 0, true, 9000u) == true);
	assert(click_bank_late_latch(&bank, 9000u, &urgent) == 1u && urgent == true);
	assert(click_update_spst(&bank, 0, false, 9500u) == false);
	assert(bank.btn[0].raw_pressed == false && (bank.mask & 1u) == 1u);
	/* Even with NO further GPIO edge, late-latch reconciles after press lockout (t=10000) + 3000 us defer (t=13000)! */
	assert(click_bank_late_latch(&bank, 10000u, &urgent) == 1u && urgent == false);
	assert(bank.btn[0].release_pending == true);
	assert(click_bank_late_latch(&bank, 12999u, &urgent) == 1u && urgent == false);
	assert(click_bank_late_latch(&bank, 13000u, &urgent) == 0u && urgent == true);

	/* Re-press, start defer release, then cancel via transient chatter back to pressed. */
	assert(click_update_spst(&bank, 0, true, 15000u) == true);
	assert(click_update_spst(&bank, 0, false, 16500u) == false);
	assert(bank.btn[0].release_pending == true && (bank.mask & 1u) == 1u);
	assert(click_update_spst(&bank, 0, true, 18000u) == false);
	assert(bank.btn[0].release_pending == false && (bank.mask & 1u) == 1u);

	/* Direct expiry path via click_update_spst() (not just snapshot) + 32-bit wraparound. */
	assert(click_update_spst(&bank, 0, false, 0xFFFFFC00u) == false);
	assert(click_update_spst(&bank, 0, false, 0x000007B7u) == false); /* 2999 us */
	assert(click_update_spst(&bank, 0, false, 0x000007B8u) == true);  /* 3000 us */
	assert((bank.mask & 1u) == 0u);

	/* Zero-lockout variant + NULL guards on init/late-latch. */
	click_bank_init(0, 0);
	click_bank_init(&bank, 0);
	cfgs[1] = (struct click_button_cfg){
		.mode = CLICK_MODE_EAGER_PRESS_DEFER_RELEASE,
		.press_lockout_us = 0u,
		.release_lockout_us = 0u,
	};
	click_bank_init(&bank, cfgs);
	assert(click_update_spst(&bank, 1, true, 10u) == true && (bank.mask & 2u) == 2u);
	assert(click_update_spst(&bank, 1, false, 11u) == true && (bank.mask & 2u) == 0u);
	urgent = true;
	assert(click_bank_late_latch(0, 0u, &urgent) == 0u && urgent == false);

	/* Delayed update after release inside press lockout reconciles from expiry_us (matches snapshot). */
	click_bank_init(&bank, cfgs);
	assert(click_update_spst(&bank, 0, true, 0u) == true);
	assert(click_update_spst(&bank, 0, false, 500u) == false);
	assert(click_update_spst(&bank, 0, false, 4000u) == true);
	assert((bank.mask & 1u) == 0u);
	assert(click_update_spst(&bank, 0, true, 5000u) == true);
	assert(click_update_spst(&bank, 0, false, 5500u) == false);
	assert(click_update_spst(&bank, 0, false, 6500u) == false); /* defer started at expiry=6000 */
	assert(click_update_spst(&bank, 0, false, 8999u) == false);
	assert(click_update_spst(&bank, 0, false, 9000u) == true && (bank.mask & 1u) == 0u);
}

static void test_optical_and_spdt(void)
{
	struct click_button_cfg cfgs[CLICK_MAX_BUTTONS] = { 0 };
	cfgs[0] = (struct click_button_cfg){ .mode = CLICK_MODE_OPTICAL_BYPASS };
	cfgs[1] = (struct click_button_cfg){
		.mode = CLICK_MODE_SPDT_BREAK_FIRST,
		.press_lockout_us = 1000u,
		.release_lockout_us = 2000u,
	};
	struct click_bank bank;
	click_bank_init(&bank, cfgs);

	/* Optical bypass reports every edge instantly and ignores duplicate state. */
	assert(click_update_spst(&bank, 0, true, 10u) == true && (bank.mask & 1u) == 1u);
	assert(click_update_spst(&bank, 0, true, 10u) == false);
	assert(click_update_spst(&bank, 0, false, 11u) == true && (bank.mask & 1u) == 0u);
	assert(click_update_spst(&bank, 0, true, 12u) == true && (bank.mask & 1u) == 1u);

	/* SPDT break-first: press fires on NC open even before NO closes. */
	assert(click_update_spdt(&bank, 1, true, false, 100u) == true);
	assert((bank.mask & 2u) == 2u);
	/* NC rebound inside press lockout is suppressed. */
	assert(click_update_spdt(&bank, 1, false, false, 500u) == false);
	/* NO bounce while NC remains open does not trigger release. */
	assert(click_update_spdt(&bank, 1, true, true, 1200u) == false);
	assert(click_update_spdt(&bank, 1, true, false, 1400u) == false);
	assert((bank.mask & 2u) == 2u);
	/* Release only when NC closes AND NO is open after lockout. */
	assert(click_update_spdt(&bank, 1, false, false, 1500u) == true);
	assert((bank.mask & 2u) == 0u);
	/* Fault/noise case (nc_open == false && no_closed == true) respects release lockout. */
	assert(click_update_spdt(&bank, 1, false, true, 3499u) == false);
	assert(click_update_spdt(&bank, 1, false, true, 3500u) == true);
	assert((bank.mask & 2u) == 2u);
	/* Non-SPDT button calling click_update_spdt falls back to SPST on no_closed. */
	assert(click_update_spdt(&bank, 0, false, false, 4000u) == true && (bank.mask & 1u) == 0u);
}

static void test_motion_accum_and_spi_timing(void)
{
	/* Exact SPI Motion_Burst ceiling durations: 4 MHz = 19 + 5 = 24 us; 8 MHz = 12 + 5 = 17 us. */
	assert(motion_spi_burst_us(4000000u, 5u, PAW3950_BURST_MIN_LEN, 5u) == 24u);
	assert(motion_spi_burst_us(8000000u, 5u, PAW3950_BURST_MIN_LEN, 5u) == 17u);
	assert(motion_spi_burst_us(0u, 5u, 6u, 5u) == 0u);
	/* Ensure (1 + UINT32_MAX) saturates to UINT32_MAX instead of wrapping/truncating to 0. */
	assert(motion_spi_burst_us(8000000u, 0u, UINT32_MAX, 0u) == UINT32_MAX);

	/* 4K slot (250 us), 30 us SPI margin, Motion Sync OFF (0 us) vs ON (125 us). */
	struct motion_accum acc;
	motion_accum_init(&acc, RF_4K_SLOT_US, 30u, false);
	assert(motion_read_offset_us(&acc) == 220u);
	assert(motion_sync_added_latency_us(&acc) == 0u);
	acc.motion_sync_enabled = true;
	assert(motion_sync_added_latency_us(&acc) == 125u);

	/* 2K slot (500 us) Motion Sync ON adds 250 us avg. */
	acc.slot_period_us = RF_2K_SLOT_US;
	assert(motion_sync_added_latency_us(&acc) == 250u);
	motion_accum_init(0, RF_4K_SLOT_US, 30u, false);
	assert(motion_accum_push_burst(0, 0, 0, false, false, false) == false);

	/* Burst with motion bit clear is ignored. */
	uint8_t idle[6] = { 0x00, 0, 0x10, 0x00, 0x20, 0x00 };
	assert(motion_accum_push_burst(&acc, idle, sizeof(idle), false, false, false) == false);

	/* Two bursts accumulate with carry-over across INT16_MAX. */
	uint8_t big_pos[6] = { 0x80, 0, 0x00, 0x50, 0xFF, 0xFF }; /* dx=+20480, dy=-1 */
	assert(motion_accum_push_burst(&acc, big_pos, sizeof(big_pos), false, false, false) == true);
	assert(motion_accum_push_burst(&acc, big_pos, sizeof(big_pos), false, false, false) == true);
	struct motion_delta_i16 d1 = motion_accum_drain(&acc);
	assert(d1.dx == INT16_MAX && d1.dy == -2);
	struct motion_delta_i16 d2 = motion_accum_drain(&acc);
	assert(d2.dx == (40960 - INT16_MAX) && d2.dy == 0);
}

static void test_rf_2k_4k_8k_and_sof_pll(void)
{
	/* USB 2.0 High-Speed bInterval mapping. */
	assert(rf_usb_hs_binterval(RF_POLL_8K) == 1u && rf_slot_period_us(RF_POLL_8K) == 125u);
	assert(rf_usb_hs_binterval(RF_POLL_4K) == 2u && rf_slot_period_us(RF_POLL_4K) == 250u);
	assert(rf_usb_hs_binterval(RF_POLL_2K) == 3u && rf_slot_period_us(RF_POLL_2K) == 500u);
	assert(rf_usb_hs_binterval(RF_POLL_1K) == 4u && rf_slot_period_us(RF_POLL_1K) == 1000u);
	assert(rf_usb_hs_binterval((enum rf_poll_rate)500) == 0u);

	/* Payload encode/decode round-trip + NULL guards. */
	struct rf_8k_report in = { .seq = 255u, .buttons = 0x05u, .dx = -1234, .dy = 5678, .wheel = -3 };
	uint8_t wire[RF_8K_PAYLOAD_BYTES];
	struct rf_8k_report out = { 0 };
	rf_8k_encode(0, wire);
	rf_8k_decode(0, &out);
	rf_8k_encode(&in, wire);
	rf_8k_decode(wire, &out);
	assert(out.seq == in.seq && out.buttons == in.buttons);
	assert(out.dx == in.dx && out.dy == in.dy && out.wheel == in.wheel);

	/* Invalid: per-packet ACK cannot keep warm TXIDLE (tx_ramp_us == 0). */
	struct rf_link_profile invalid_ack = {
		.phy_mbps = 4u, .preamble_bytes = 1u, .addr_bytes = 4u,
		.header_bytes = 1u, .crc_bytes = 2u, .tx_ramp_us = 0u,
		.tx_disable_us = 5u, .rx_ramp_us = 40u, .ack_per_packet = true,
	};
	assert(rf_8k_transaction_us(&invalid_ack, RF_8K_PAYLOAD_BYTES) == 0u);

	/* 2 Mbps ESB TX+ACK (193 us): fails 8K (125 us), fits 4K (250 us, 1 attempt), fits 2K (500 us, 2 attempts!). */
	struct rf_link_profile esb_2m_ack = {
		.phy_mbps = 2u, .preamble_bytes = 2u, .addr_bytes = 4u,
		.header_bytes = 2u, .crc_bytes = 2u, .tx_ramp_us = 40u,
		.tx_disable_us = 5u, .rx_ramp_us = 40u, .ack_per_packet = true,
	};
	assert(rf_8k_transaction_us(&esb_2m_ack, RF_8K_PAYLOAD_BYTES) == 193u);
	assert(rf_max_in_slot_attempts(&esb_2m_ack, RF_8K_PAYLOAD_BYTES, RF_8K_SLOT_US, 0u) == 0u);
	assert(rf_max_in_slot_attempts(&esb_2m_ack, RF_8K_PAYLOAD_BYTES, RF_4K_SLOT_US, 30u) == 1u);
	assert(rf_max_in_slot_attempts(&esb_2m_ack, RF_8K_PAYLOAD_BYTES, RF_2K_SLOT_US, 30u) == 2u);

	/* 2 Mbps minimal raw TX+ACK (177 us): fits 4K with 73 us spare, 2K with 2 attempts. */
	struct rf_link_profile raw_2m_ack = {
		.phy_mbps = 2u, .preamble_bytes = 1u, .addr_bytes = 4u,
		.header_bytes = 1u, .crc_bytes = 2u, .tx_ramp_us = 40u,
		.tx_disable_us = 5u, .rx_ramp_us = 40u, .ack_per_packet = true,
	};
	assert(rf_8k_transaction_us(&raw_2m_ack, RF_8K_PAYLOAD_BYTES) == 177u);
	assert(rf_8k_fits_slot(&raw_2m_ack, RF_8K_PAYLOAD_BYTES, RF_4K_SLOT_US, 70u) == true);
	assert(rf_max_in_slot_attempts(&raw_2m_ack, RF_8K_PAYLOAD_BYTES, RF_2K_SLOT_US, 30u) == 2u);

	/* 4 Mbps minimal raw TX+ACK (131 us w/ 40 us ramp): fits 4K (119 us spare), 2K (3 attempts!). */
	struct rf_link_profile raw_4m_ack = raw_2m_ack;
	raw_4m_ack.phy_mbps = 4u;
	assert(rf_8k_transaction_us(&raw_4m_ack, RF_8K_PAYLOAD_BYTES) == 131u);
	assert(rf_max_in_slot_attempts(&raw_4m_ack, RF_8K_PAYLOAD_BYTES, RF_4K_SLOT_US, 30u) == 1u);
	assert(rf_max_in_slot_attempts(&raw_4m_ack, RF_8K_PAYLOAD_BYTES, RF_2K_SLOT_US, 30u) == 3u);

	/* 2 Mbps minimal raw noack warm TX (65 us): fits 8K and allows async click TX inside 2K/4K slots. */
	struct rf_link_profile raw_2m_warm_noack = {
		.phy_mbps = 2u, .preamble_bytes = 1u, .addr_bytes = 4u,
		.header_bytes = 1u, .crc_bytes = 2u, .tx_ramp_us = 0u,
		.tx_disable_us = 5u, .rx_ramp_us = 0u, .ack_per_packet = false,
	};
	assert(rf_8k_transaction_us(&raw_2m_warm_noack, RF_8K_PAYLOAD_BYTES) == 65u);
	assert(rf_can_send_async_click(100u, RF_4K_SLOT_US, &raw_2m_warm_noack, RF_8K_PAYLOAD_BYTES, 30u) == true);
	assert(rf_can_send_async_click(180u, RF_4K_SLOT_US, &raw_2m_warm_noack, RF_8K_PAYLOAD_BYTES, 30u) == false);

	/* Closed-loop USB SOF phase-locking (eliminates 0..250/500 us beat-frequency latency). */
	/* Target arrival = next_sof (1000) - lead (25) = 975. Arrived at 985 (+10 us late) -> shorten by 10 us. */
	int8_t corr_late = rf_sof_compute_phase_correction(985u, 1000u, 25u, RF_4K_SLOT_US, 15);
	assert(corr_late == 10);
	assert(rf_sof_next_slot_us(RF_4K_SLOT_US, corr_late, 15) == 240u);

	/* Arrived at 950 (-25 us early) -> clamped to -15 us -> lengthen next slot to 265 us. */
	int8_t corr_early = rf_sof_compute_phase_correction(950u, 1000u, 25u, RF_4K_SLOT_US, 15);
	assert(corr_early == -15);
	assert(rf_sof_next_slot_us(RF_4K_SLOT_US, corr_early, 15) == 265u);

	/* 32-bit timer wraparound across 0xFFFFFFFF: next_sof=0x10, lead=0x20 -> target=0xFFFFFFF0, rx=0xFFFFFFF8 (+8 late). */
	assert(rf_sof_compute_phase_correction(0xFFFFFFF8u, 0x00000010u, 0x20u, RF_4K_SLOT_US, 15) == 8);
	/* Guard against slot_us > INT32_MAX and signed overflow near INT32_MAX. */
	assert(rf_sof_compute_phase_correction(100u, 200u, 10u, 0x80000001u, 15) == 0);
	assert(rf_sof_next_slot_us(0x80000001u, 10, 15) == 0x80000001u);
	assert(rf_sof_next_slot_us((uint32_t)INT32_MAX, -10, 15) == (uint32_t)INT32_MAX + 10u);
	assert(rf_sof_next_slot_us(10u, 15, 15) == 1u);
}

int main(void)
{
	test_eager_spst();
	test_eager_press_defer_release_and_late_latch();
	test_optical_and_spdt();
	test_motion_accum_and_spi_timing();
	test_rf_2k_4k_8k_and_sof_pll();
	puts("paw3950-8k-wireless core tests passed (5/5)");
	return 0;
}
