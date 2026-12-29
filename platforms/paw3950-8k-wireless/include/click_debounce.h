#ifndef PAW3950_8K_CLICK_DEBOUNCE_H
#define PAW3950_8K_CLICK_DEBOUNCE_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define CLICK_MAX_BUTTONS 8u

enum click_switch_mode {
	/* Optical switch: zero electrical bounce, immediate press and release. */
	CLICK_MODE_OPTICAL_BYPASS = 0,
	/* Standard SPST mechanical switch: 0 us added press & release latency + asymmetric lockout. */
	CLICK_MODE_EAGER_SPST = 1,
	/* Dual-contact SPDT switch (NC + NO): press immediately on NC break, release on NC make. */
	CLICK_MODE_SPDT_BREAK_FIRST = 2,
	/*
	 * Asymmetric Eager-Press + Defer-Release (SPST):
	 *  - 0 us added press latency (reports press immediately + press_lockout_us blanking).
	 *  - Release is deferred until the button stays continuously released for release_lockout_us,
	 *    eliminating premature release chatter / dropped holds on worn switches with 0 press penalty.
	 */
	CLICK_MODE_EAGER_PRESS_DEFER_RELEASE = 3,
};

struct click_button_cfg {
	enum click_switch_mode mode;
	uint32_t press_lockout_us;
	uint32_t release_lockout_us;
};

struct click_button_state {
	struct click_button_cfg cfg;
	bool reported_pressed;
	bool raw_pressed;      /* latest physical SPST state, tracked even during lockout */
	bool raw_nc_open;      /* latest physical SPDT NC state, tracked even during lockout */
	bool raw_no_closed;    /* latest physical SPDT NO state, tracked even during lockout */
	bool lockout_active;
	uint32_t lockout_start_us;
	bool release_pending;
	uint32_t release_start_us;
};

/*
 * Concurrency contract (zero-lock critical path):
 *   On Cortex-M with CONFIG_ZERO_LATENCY_IRQS=y, standard irq_lock() does NOT mask zero-latency
 *   IRQs. Run GPIOTE IN and SPIM END direct ISRs at the SAME NVIC priority so they cannot preempt
 *   each other (zero lock cost), OR briefly mask only the GPIOTE NVIC IRQ around
 *   click_bank_snapshot() / click_bank_late_latch().
 */
struct click_bank {
	struct click_button_state btn[CLICK_MAX_BUTTONS];
	uint8_t mask;
	uint8_t urgent_edges; /* bitmask of buttons that changed since last late-latch consume */
};

void click_bank_init(struct click_bank *bank, const struct click_button_cfg cfgs[CLICK_MAX_BUTTONS]);

/*
 * Process one button sample (active-high logical state: pressed == true).
 * Records raw_pressed even while locked out so edge-only GPIOTE ISRs never drop a quick release.
 * Returns true if the reported button mask changed.
 */
bool click_update_spst(struct click_bank *bank, uint8_t idx, bool pressed, uint32_t now_us);

/*
 * Dual-contact SPDT update (nc_open == true when top contact breaks; no_closed == true when
 * bottom contact makes). Reports press immediately on NC break, ignoring NO bounce.
 * Note: without a hardware SR latch, set a small non-zero press_lockout_us/release_lockout_us
 * to suppress spurious release/re-press if NC rebounds before NO closes.
 * Returns true if the reported button mask changed.
 */
bool click_update_spdt(struct click_bank *bank, uint8_t idx, bool nc_open, bool no_closed,
		       uint32_t now_us);

/*
 * Advance expired lockouts (reconciling any raw state edge observed during lockout) and pending
 * deferred releases against now_us, returning the current latched button mask.
 * Call before deep sleep / on wake to avoid 32-bit (~71.5 min) timestamp wraparound.
 */
uint8_t click_bank_snapshot(struct click_bank *bank, uint32_t now_us);

/*
 * Late-latch right AFTER SPI Motion_Burst completes and right BEFORE sealing the RF TX packet:
 * advances timers/reconciliation to now_us, atomically consumes urgent_edges, and returns the
 * freshest button mask. Sets *had_urgent_edge = true if any button changed since last consume.
 */
uint8_t click_bank_late_latch(struct click_bank *bank, uint32_t now_us, bool *had_urgent_edge);

#ifdef __cplusplus
}
#endif

#endif /* PAW3950_8K_CLICK_DEBOUNCE_H */
