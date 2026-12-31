/*
 * PixArt PAW3950 Ultra-Low-Latency Zephyr Driver Skeleton (2K / 4K / 8K Wireless)
 *
 * Latency-minimization design verified across Nordic nRF52840 / nRF54L15 references:
 *   1. Zero fabricated NDA register magic: board must supply paw3950_board_get_init_table(),
 *      paw3950_board_check_id(), and optionally paw3950_board_get_perf_table() (HP/Corded/
 *      20K FPS + Rest/Sleep disable) from an authorized datasheet or logic-analyzer capture.
 *   2. Critical-path architecture:
 *        - Default slot-aligned mode: TIMER (250 us for 4K / 500 us for 2K, phase-locked to
 *          dongle USB HS SOF via ACK delta) triggers PPI/DPPI -> 2-stage SPIM EasyDMA
 *          (1B 0x16 -> delay_TIMER t_SRAD_MOTBR -> 6B RX) with sub-us jitter and zero RTOS
 *          context switches; SPIM END direct ISR (IRQ_DIRECT_CONNECT + ZERO_LATENCY_IRQS)
 *          drains motion, LATE-LATCHES click_bank after SPI completes, and fires RADIO TX.
 *        - Fallback Zephyr portable mode (implemented below): dedicated K_PRIO_COOP(1) thread
 *          woken by GPIOTE IN semaphore (never k_sys_work_q) + spinlock-protected paw3950_drain().
 *   3. Motion Sync defaults OFF at 2K/4K (saves ~250 us avg at 2K and ~125 us avg at 4K)
 *      because slot-aligned SPI reads already sample right before the RF TX deadline.
 *
 * SPDX-License-Identifier: MIT
 */

#define DT_DRV_COMPAT pixart_paw3950

#include <errno.h>
#include <stdbool.h>
#include <stdint.h>

#include <zephyr/device.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/drivers/spi.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/sys/atomic.h>

#include "motion_sync.h"

#ifdef CONFIG_INPUT_LOG_LEVEL
LOG_MODULE_REGISTER(paw3950, CONFIG_INPUT_LOG_LEVEL);
#else
LOG_MODULE_REGISTER(paw3950);
#endif

/* Standard PixArt high-end SPI register addresses (public convention). */
#define PAW3950_REG_PRODUCT_ID   0x00u
#define PAW3950_REG_MOTION_BURST 0x16u
#define PAW3950_WRITE_BIT        0x80u
/* Max consecutive bursts per wake in IRQ mode before yielding to prevent starvation. */
#define PAW3950_MAX_IRQ_BURSTS   16u

struct paw3950_reg_pair {
	uint8_t reg;
	uint8_t val;
};

/*
 * NDA-gated hooks: supply from your licensed PAW3950 datasheet / board package.
 * Weak defaults intentionally fail closed with -ENOTSUP / false instead of guessing magic blobs.
 */
__weak const struct paw3950_reg_pair *paw3950_board_get_init_table(size_t *count)
{
	*count = 0u;
	return NULL;
}

/*
 * Optional NDA-gated competitive tuning hook: apply HP / Corded / 20K FPS lock and disable
 * Rest1/Rest2 sleep downclocking to eliminate first-flick wake-up latency spikes.
 */
__weak const struct paw3950_reg_pair *paw3950_board_get_perf_table(size_t *count)
{
	*count = 0u;
	return NULL;
}

__weak bool paw3950_board_check_id(uint8_t product_id)
{
	ARG_UNUSED(product_id);
	return false;
}

struct paw3950_config {
	struct spi_dt_spec spi;
	struct gpio_dt_spec irq_gpio;
	uint32_t t_srad_us;
	uint32_t t_srad_motbr_us;
	uint32_t t_sww_us;
	uint32_t t_srw_us;
	uint32_t t_bexit_us;
	uint32_t slot_period_us;
	uint32_t spi_margin_us;
	bool motion_sync;
	bool swap_xy;
	bool invert_x;
	bool invert_y;
};

struct paw3950_data {
	const struct device *dev;
	struct gpio_callback irq_cb;
	struct k_sem poll_sem;
	struct k_thread poll_thread;
	K_KERNEL_STACK_MEMBER(poll_stack, 1024);
	struct k_spinlock accum_lock;
	struct motion_accum accum;
	atomic_t slot_mode;
};

static int paw3950_reg_read(const struct device *dev, uint8_t reg, uint8_t *val)
{
	const struct paw3950_config *cfg = dev->config;
	uint8_t tx = reg & 0x7Fu;
	uint8_t rx = 0u;

	const struct spi_buf tx_buf = { .buf = &tx, .len = 1 };
	const struct spi_buf_set tx_set = { .buffers = &tx_buf, .count = 1 };
	const struct spi_buf rx_buf = { .buf = &rx, .len = 1 };
	const struct spi_buf_set rx_set = { .buffers = &rx_buf, .count = 1 };

	int err = spi_write_dt(&cfg->spi, &tx_set);
	if (err == 0) {
		k_busy_wait(cfg->t_srad_us);
		err = spi_read_dt(&cfg->spi, &rx_set);
	}
	(void)spi_release_dt(&cfg->spi);
	k_busy_wait(cfg->t_srw_us);
	if (err == 0) {
		*val = rx;
	}
	return err;
}

static int paw3950_reg_write(const struct device *dev, uint8_t reg, uint8_t val)
{
	const struct paw3950_config *cfg = dev->config;
	uint8_t tx[2] = { (uint8_t)(reg | PAW3950_WRITE_BIT), val };

	const struct spi_buf tx_buf = { .buf = tx, .len = sizeof(tx) };
	const struct spi_buf_set tx_set = { .buffers = &tx_buf, .count = 1 };

	int err = spi_write_dt(&cfg->spi, &tx_set);
	(void)spi_release_dt(&cfg->spi);
	k_busy_wait(cfg->t_sww_us);
	return err;
}

static int paw3950_apply_table(const struct device *dev, const struct paw3950_reg_pair *table,
			       size_t count)
{
	for (size_t i = 0; i < count; i++) {
		int err = paw3950_reg_write(dev, table[i].reg, table[i].val);
		if (err < 0) {
			return err;
		}
	}
	return 0;
}

static int paw3950_burst_read(const struct device *dev, uint8_t out[PAW3950_BURST_MIN_LEN])
{
	const struct paw3950_config *cfg = dev->config;
	uint8_t cmd = PAW3950_REG_MOTION_BURST;

	const struct spi_buf tx_buf = { .buf = &cmd, .len = 1 };
	const struct spi_buf_set tx_set = { .buffers = &tx_buf, .count = 1 };
	const struct spi_buf rx_buf = { .buf = out, .len = PAW3950_BURST_MIN_LEN };
	const struct spi_buf_set rx_set = { .buffers = &rx_buf, .count = 1 };

	int err = spi_write_dt(&cfg->spi, &tx_set);
	if (err == 0) {
		k_busy_wait(cfg->t_srad_motbr_us);
		err = spi_read_dt(&cfg->spi, &rx_set);
	}
	(void)spi_release_dt(&cfg->spi);
	return err;
}

/*
 * Thread-safe consumer API for the 2K/4K/8K radio/USB frame packer.
 * Call immediately after SPI burst completion, followed by click_bank_late_latch().
 */
int paw3950_drain(const struct device *dev, struct motion_delta_i16 *out)
{
	if (dev == NULL || out == NULL) {
		return -EINVAL;
	}
	struct paw3950_data *data = dev->data;
	k_spinlock_key_t key = k_spin_lock(&data->accum_lock);
	*out = motion_accum_drain(&data->accum);
	k_spin_unlock(&data->accum_lock, key);
	return 0;
}

/*
 * Slot-timer entry point: wake the dedicated cooperative burst thread directly at
 * motion_read_offset_us() (slot_period_us - spi_margin_us) for polling-aligned reads
 * on platforms not using bare-metal PPI/DPPI SPIM chaining.
 * When driving reads via slot timer, disable the GPIO edge IRQ during active polling
 * to avoid duplicate mid-slot SPI transactions.
 */
void paw3950_trigger_slot_read(const struct device *dev)
{
	if (dev == NULL) {
		return;
	}
	struct paw3950_data *data = dev->data;
	atomic_set(&data->slot_mode, 1);
	k_sem_give(&data->poll_sem);
}

static void paw3950_poll_thread_fn(void *p1, void *p2, void *p3)
{
	ARG_UNUSED(p2);
	ARG_UNUSED(p3);
	const struct device *dev = p1;
	const struct paw3950_config *cfg = dev->config;
	struct paw3950_data *data = dev->data;
	uint8_t burst[PAW3950_BURST_MIN_LEN];

	for (;;) {
		(void)k_sem_take(&data->poll_sem, K_FOREVER);
		/* Skip SPI bus traffic when idle (active-low MOTION normalized > 0 by Zephyr DT). */
		if (gpio_pin_get_dt(&cfg->irq_gpio) <= 0) {
			continue;
		}
		/*
		 * Slot-timer mode: strictly ONE burst read per wake so a 4K/8K slot is never
		 * overrun. IRQ mode: drain while MOTION stays asserted (bounded, then backoff)
		 * so edge-triggered IRQs cannot stall when MOTION stays low across a burst read.
		 */
		uint32_t max_bursts = (atomic_get(&data->slot_mode) != 0) ? 1u
									  : PAW3950_MAX_IRQ_BURSTS;
		for (uint32_t i = 0; i < max_bursts; i++) {
			int err = paw3950_burst_read(dev, burst);
			if (err == 0) {
				k_spinlock_key_t key = k_spin_lock(&data->accum_lock);
				(void)motion_accum_push_burst(&data->accum, burst, sizeof(burst),
							      cfg->swap_xy, cfg->invert_x,
							      cfg->invert_y);
				k_spin_unlock(&data->accum_lock, key);
			}
			/* Enforce CS-high exit time after publishing burst so drain sees data sooner. */
			k_busy_wait(cfg->t_bexit_us);
			if (max_bursts == 1u) {
				break;
			}
			if (err != 0) {
				if (gpio_pin_get_dt(&cfg->irq_gpio) > 0) {
					k_msleep(1);
					k_sem_give(&data->poll_sem);
				}
				break;
			}
			if (gpio_pin_get_dt(&cfg->irq_gpio) <= 0) {
				break;
			}
			if (i + 1u == max_bursts) {
				k_msleep(1);
				k_sem_give(&data->poll_sem);
			}
		}
	}
}

static void paw3950_motion_isr(const struct device *port, struct gpio_callback *cb,
			       gpio_port_pins_t pins)
{
	ARG_UNUSED(port);
	ARG_UNUSED(pins);
	struct paw3950_data *data = CONTAINER_OF(cb, struct paw3950_data, irq_cb);
	k_sem_give(&data->poll_sem);
}

static int paw3950_init(const struct device *dev)
{
	const struct paw3950_config *cfg = dev->config;
	struct paw3950_data *data = dev->data;
	size_t init_len = 0u;
	size_t perf_len = 0u;
	const struct paw3950_reg_pair *init_table = paw3950_board_get_init_table(&init_len);
	const struct paw3950_reg_pair *perf_table = paw3950_board_get_perf_table(&perf_len);
	uint8_t pid = 0u;
	int err;

	data->dev = dev;
	atomic_clear(&data->slot_mode);
	motion_accum_init(&data->accum, cfg->slot_period_us, cfg->spi_margin_us, cfg->motion_sync);
	k_sem_init(&data->poll_sem, 0, 1);

	if (!spi_is_ready_dt(&cfg->spi) || !gpio_is_ready_dt(&cfg->irq_gpio)) {
		return -ENODEV;
	}
	if (init_table == NULL || init_len == 0u) {
		LOG_ERR("PAW3950 init table missing: implement paw3950_board_get_init_table()");
		return -ENOTSUP;
	}

	err = paw3950_reg_read(dev, PAW3950_REG_PRODUCT_ID, &pid);
	if (err < 0) {
		return err;
	}
	if (!paw3950_board_check_id(pid)) {
		LOG_ERR("PAW3950 product ID 0x%02x rejected by board hook", pid);
		return -ENODEV;
	}

	err = paw3950_apply_table(dev, init_table, init_len);
	if (err < 0) {
		return err;
	}
	if (perf_table != NULL && perf_len > 0u) {
		err = paw3950_apply_table(dev, perf_table, perf_len);
		if (err < 0) {
			return err;
		}
	}

	err = gpio_pin_configure_dt(&cfg->irq_gpio, GPIO_INPUT);
	if (err < 0) {
		return err;
	}
	gpio_init_callback(&data->irq_cb, paw3950_motion_isr, BIT(cfg->irq_gpio.pin));
	err = gpio_add_callback(cfg->irq_gpio.port, &data->irq_cb);
	if (err < 0) {
		return err;
	}

	/* Omit sense-edge-mask in DT so Zephyr allocates a dedicated GPIOTE IN channel. */
	err = gpio_pin_interrupt_configure_dt(&cfg->irq_gpio, GPIO_INT_EDGE_TO_ACTIVE);
	if (err < 0) {
		(void)gpio_remove_callback(cfg->irq_gpio.port, &data->irq_cb);
		return err;
	}

	k_thread_create(&data->poll_thread, data->poll_stack,
			K_KERNEL_STACK_SIZEOF(data->poll_stack), paw3950_poll_thread_fn,
			(void *)dev, NULL, NULL, K_PRIO_COOP(1), 0, K_NO_WAIT);

	/* Kick the thread once if MOTION is already asserted at boot. */
	if (gpio_pin_get_dt(&cfg->irq_gpio) > 0) {
		k_sem_give(&data->poll_sem);
	}
	return 0;
}

#define PAW3950_SPI_OP                                                                             \
	(SPI_WORD_SET(8) | SPI_TRANSFER_MSB | SPI_MODE_CPOL | SPI_MODE_CPHA |                      \
	 SPI_OP_MODE_MASTER | SPI_HOLD_ON_CS | SPI_LOCK_ON)

#ifdef CONFIG_INPUT_INIT_PRIORITY
#define PAW3950_INIT_PRIORITY CONFIG_INPUT_INIT_PRIORITY
#else
#define PAW3950_INIT_PRIORITY CONFIG_KERNEL_INIT_PRIORITY_DEVICE
#endif

#define PAW3950_DEFINE(n)                                                                          \
	static const struct paw3950_config paw3950_cfg_##n = {                                     \
		/* [U] Verify t_NCS_SCLK / t_SCLK_NCS CS delay against the PAW3950 NDA datasheet. */ \
		.spi = SPI_DT_SPEC_INST_GET(n, PAW3950_SPI_OP, 0),                                 \
		.irq_gpio = GPIO_DT_SPEC_INST_GET(n, irq_gpios),                                   \
		.t_srad_us = DT_INST_PROP(n, t_srad_us),                                           \
		.t_srad_motbr_us = DT_INST_PROP(n, t_srad_motbr_us),                               \
		.t_sww_us = DT_INST_PROP(n, t_sww_us),                                             \
		.t_srw_us = DT_INST_PROP(n, t_srw_us),                                             \
		.t_bexit_us = DT_INST_PROP(n, t_bexit_us),                                         \
		.slot_period_us = DT_INST_PROP(n, slot_period_us),                                 \
		.spi_margin_us = DT_INST_PROP(n, spi_margin_us),                                   \
		.motion_sync = DT_INST_PROP(n, motion_sync),                                       \
		.swap_xy = DT_INST_PROP(n, swap_xy),                                               \
		.invert_x = DT_INST_PROP(n, invert_x),                                             \
		.invert_y = DT_INST_PROP(n, invert_y),                                             \
	};                                                                                         \
	static struct paw3950_data paw3950_data_##n;                                               \
	DEVICE_DT_INST_DEFINE(n, paw3950_init, NULL, &paw3950_data_##n, &paw3950_cfg_##n,          \
			      POST_KERNEL, PAW3950_INIT_PRIORITY, NULL);

DT_INST_FOREACH_STATUS_OKAY(PAW3950_DEFINE)
