#include "click_debounce.h"

static inline uint32_t active_lockout_window(const struct click_button_state *s)
{
	return s->reported_pressed ? s->cfg.press_lockout_us : s->cfg.release_lockout_us;
}

static inline bool lockout_expired(const struct click_button_state *s, uint32_t now_us)
{
	return (uint32_t)(now_us - s->lockout_start_us) >= active_lockout_window(s);
}

static void set_bit(struct click_bank *bank, uint8_t idx, bool pressed)
{
	uint8_t bit = (uint8_t)(1u << idx);
	if (pressed) {
		bank->mask |= bit;
	} else {
		bank->mask &= (uint8_t)(~bit);
	}
#if defined(__GNUC__) || defined(__clang__)
	__atomic_fetch_or(&bank->urgent_edges, bit, __ATOMIC_RELEASE);
#else
	bank->urgent_edges |= bit;
#endif
}

static bool advance_defer_release(struct click_bank *bank, uint8_t idx, uint32_t now_us)
{
	struct click_button_state *s = &bank->btn[idx];
	if (!s->release_pending) {
		return false;
	}
	if ((uint32_t)(now_us - s->release_start_us) >= s->cfg.release_lockout_us) {
		s->release_pending = false;
		s->reported_pressed = false;
		set_bit(bank, idx, false);
		return true;
	}
	return false;
}

/*
 * Reconcile latest observed physical pin state once a lockout window expires.
 * Prevents stuck-button bugs when an edge-only GPIOTE ISR observes a release/press
 * inside a lockout window and no further physical edge arrives afterwards.
 */
static void reconcile_after_lockout(struct click_bank *bank, uint8_t idx, uint32_t now_us)
{
	struct click_button_state *s = &bank->btn[idx];
	uint32_t expiry_us = s->lockout_start_us + active_lockout_window(s);
	s->lockout_active = false;

	if (s->cfg.mode == CLICK_MODE_EAGER_PRESS_DEFER_RELEASE) {
		if (!s->reported_pressed && s->raw_pressed) {
			s->reported_pressed = true;
			s->release_pending = false;
			set_bit(bank, idx, true);
			if (s->cfg.press_lockout_us > 0u) {
				s->lockout_active = true;
				s->lockout_start_us = now_us;
			}
		} else if (s->reported_pressed && !s->raw_pressed) {
			if (s->cfg.release_lockout_us == 0u) {
				s->release_pending = false;
				s->reported_pressed = false;
				set_bit(bank, idx, false);
			} else if (!s->release_pending) {
				s->release_pending = true;
				s->release_start_us = expiry_us;
			}
			(void)advance_defer_release(bank, idx, now_us);
		}
		return;
	}

	if (s->cfg.mode == CLICK_MODE_EAGER_SPST) {
		if (s->reported_pressed != s->raw_pressed) {
			s->reported_pressed = s->raw_pressed;
			set_bit(bank, idx, s->raw_pressed);
			uint32_t window = s->raw_pressed ? s->cfg.press_lockout_us : s->cfg.release_lockout_us;
			if (window > 0u) {
				s->lockout_active = true;
				s->lockout_start_us = now_us;
			}
		}
		return;
	}

	if (s->cfg.mode == CLICK_MODE_SPDT_BREAK_FIRST) {
		if (!s->reported_pressed && (s->raw_nc_open || s->raw_no_closed)) {
			s->reported_pressed = true;
			set_bit(bank, idx, true);
			if (s->cfg.press_lockout_us > 0u) {
				s->lockout_active = true;
				s->lockout_start_us = now_us;
			}
		} else if (s->reported_pressed && !s->raw_nc_open && !s->raw_no_closed) {
			s->reported_pressed = false;
			set_bit(bank, idx, false);
			if (s->cfg.release_lockout_us > 0u) {
				s->lockout_active = true;
				s->lockout_start_us = now_us;
			}
		}
	}
}

void click_bank_init(struct click_bank *bank, const struct click_button_cfg cfgs[CLICK_MAX_BUTTONS])
{
	if (bank == 0 || cfgs == 0) {
		return;
	}
	bank->mask = 0u;
	bank->urgent_edges = 0u;
	for (uint8_t i = 0; i < CLICK_MAX_BUTTONS; i++) {
		bank->btn[i].cfg = cfgs[i];
		bank->btn[i].reported_pressed = false;
		bank->btn[i].raw_pressed = false;
		bank->btn[i].raw_nc_open = false;
		bank->btn[i].raw_no_closed = false;
		bank->btn[i].lockout_active = false;
		bank->btn[i].lockout_start_us = 0u;
		bank->btn[i].release_pending = false;
		bank->btn[i].release_start_us = 0u;
	}
}

bool click_update_spst(struct click_bank *bank, uint8_t idx, bool pressed, uint32_t now_us)
{
	if (bank == 0 || idx >= CLICK_MAX_BUTTONS) {
		return false;
	}
	struct click_button_state *s = &bank->btn[idx];
	bool prev_raw = s->raw_pressed;
	/* Always record latest physical pin level before checking lockout. */
	s->raw_pressed = pressed;

	if (s->cfg.mode == CLICK_MODE_OPTICAL_BYPASS) {
		if (s->reported_pressed == pressed) {
			return false;
		}
		s->reported_pressed = pressed;
		set_bit(bank, idx, pressed);
		return true;
	}

	if (s->cfg.mode == CLICK_MODE_EAGER_PRESS_DEFER_RELEASE) {
		if (s->lockout_active) {
			if (!lockout_expired(s, now_us)) {
				return false;
			}
			if (!pressed && !prev_raw && s->reported_pressed) {
				reconcile_after_lockout(bank, idx, now_us);
				return !s->reported_pressed;
			}
			s->lockout_active = false;
		}

		if (pressed) {
			/* Cancel any pending release bounce immediately. */
			s->release_pending = false;
			if (s->reported_pressed) {
				return false;
			}
			/* Eager press: 0 us added latency + press lockout. */
			s->reported_pressed = true;
			set_bit(bank, idx, true);
			if (s->cfg.press_lockout_us > 0u) {
				s->lockout_active = true;
				s->lockout_start_us = now_us;
			}
			return true;
		}

		/* Released sample while currently reported pressed: defer for release_lockout_us. */
		if (!s->reported_pressed) {
			return false;
		}
		if (s->cfg.release_lockout_us == 0u) {
			s->release_pending = false;
			s->reported_pressed = false;
			set_bit(bank, idx, false);
			return true;
		}
		if (!s->release_pending) {
			s->release_pending = true;
			s->release_start_us = now_us;
			return false;
		}
		return advance_defer_release(bank, idx, now_us);
	}

	if (s->lockout_active) {
		if (!lockout_expired(s, now_us)) {
			return false;
		}
		s->lockout_active = false;
	}

	if (s->reported_pressed == pressed) {
		return false;
	}

	/* Eager edge: emit transition immediately, then blank bounces for the asymmetric window. */
	s->reported_pressed = pressed;
	set_bit(bank, idx, pressed);
	uint32_t window = pressed ? s->cfg.press_lockout_us : s->cfg.release_lockout_us;
	if (window > 0u) {
		s->lockout_active = true;
		s->lockout_start_us = now_us;
	}
	return true;
}

bool click_update_spdt(struct click_bank *bank, uint8_t idx, bool nc_open, bool no_closed,
		       uint32_t now_us)
{
	if (bank == 0 || idx >= CLICK_MAX_BUTTONS) {
		return false;
	}
	struct click_button_state *s = &bank->btn[idx];

	if (s->cfg.mode != CLICK_MODE_SPDT_BREAK_FIRST) {
		return click_update_spst(bank, idx, no_closed, now_us);
	}

	/* Always record latest physical contacts before checking lockout. */
	s->raw_nc_open = nc_open;
	s->raw_no_closed = no_closed;

	if (s->lockout_active) {
		if (!lockout_expired(s, now_us)) {
			return false;
		}
		s->lockout_active = false;
	}

	/*
	 * Break-first SPDT (Kailh GX Speed Mode style):
	 *  - Press immediately when NC opens (even before NO makes).
	 *  - Release only when NC closes again and NO is open (SR-latch immunity to NO bounce).
	 */
	if (!s->reported_pressed && (nc_open || no_closed)) {
		s->reported_pressed = true;
		set_bit(bank, idx, true);
		if (s->cfg.press_lockout_us > 0u) {
			s->lockout_active = true;
			s->lockout_start_us = now_us;
		}
		return true;
	}

	if (s->reported_pressed && !nc_open && !no_closed) {
		s->reported_pressed = false;
		set_bit(bank, idx, false);
		if (s->cfg.release_lockout_us > 0u) {
			s->lockout_active = true;
			s->lockout_start_us = now_us;
		}
		return true;
	}

	return false;
}

uint8_t click_bank_snapshot(struct click_bank *bank, uint32_t now_us)
{
	if (bank == 0) {
		return 0u;
	}
	for (uint8_t i = 0; i < CLICK_MAX_BUTTONS; i++) {
		struct click_button_state *s = &bank->btn[i];
		if (s->lockout_active) {
			if (lockout_expired(s, now_us)) {
				reconcile_after_lockout(bank, i, now_us);
			}
		} else if (s->release_pending) {
			(void)advance_defer_release(bank, i, now_us);
		}
	}
	return bank->mask;
}

uint8_t click_bank_late_latch(struct click_bank *bank, uint32_t now_us, bool *had_urgent_edge)
{
	if (bank == 0) {
		if (had_urgent_edge != 0) {
			*had_urgent_edge = false;
		}
		return 0u;
	}
	uint8_t mask = click_bank_snapshot(bank, now_us);
#if defined(__GNUC__) || defined(__clang__)
	uint8_t edges = __atomic_exchange_n(&bank->urgent_edges, 0u, __ATOMIC_ACQ_REL);
#else
	uint8_t edges = bank->urgent_edges;
	bank->urgent_edges = 0u;
#endif
	if (had_urgent_edge != 0) {
		*had_urgent_edge = (edges != 0u);
	}
	return mask;
}
