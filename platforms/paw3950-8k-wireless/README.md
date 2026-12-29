# PAW3950 Wireless Ultra-Low-Latency Firmware Architecture (2K / 4K / 8K)

Separate platform target for high-performance **PixArt PAW3950** wireless gaming mice tuned for **2K–4K (500 µs / 250 µs)** and **8K (125 µs)** polling with minimized end-to-end sensor, click, radio, and USB latency.

> **Why this is separate from `devices/glorious-series-one-pro/`:** the Glorious Series One Pro physically uses **PAW3370 + nRF52840**. The nRF52840 native USB controller is Full-Speed (12 Mbps), capped at 1000 Hz (1 ms `bInterval`). Keeping this target isolated preserves verified hardware documentation and CI checks.

## Hardware Architecture Options

| Architecture | Mouse MCU | Dongle / USB HS (480 Mbps) | Radio PHY | Supported Polling |
| :--- | :--- | :--- | :--- | :--- |
| **Option A (Recommended)** | Nordic **nRF54L15** (no native USB) | **nRF54H20** or **WCH CH32V305** | 4 Mbps proprietary | 1K / 2K / 4K / 8K wireless |
| **Option B (Single-chip)** | **nRF54H20** or **Realtek RTL87x2G** | Same MCU family | 4 Mbps / vendor | 1K / 2K / 4K / 8K wired & wireless |
| **Option C (Legacy split)** | **nRF52840** | **WCH CH32V305** (USB HS) | 2 Mbps TX+ACK (2K–4K) / `noack` (8K) | 1K / 2K / 4K (ACK) & 8K (`noack`) wireless |

## USB 2.0 High-Speed `bInterval` & Radio Slot Budgets (7-Byte Payload)

USB 2.0 HS interrupt endpoint period: `2^(bInterval - 1) × 125 µs`:
- **8000 Hz:** `bInterval = 1` (`125 µs`)
- **4000 Hz:** `bInterval = 2` (`250 µs`)
- **2000 Hz:** `bInterval = 3` (`500 µs`)
- **1000 Hz:** `bInterval = 4` (`1000 µs`)

All TX+ACK figures below include cold RX→TX fast ramp-up (`tx_ramp_us = 40 µs`), `tx_disable_us = 5 µs`, and `rx_ramp_us = 40 µs` (nRF54L15 exact fast ramp-up is `[U]`; 40 µs is a conservative nRF52840 bound):

| PHY & Framing | Data / ACK | 1× TX+ACK | 4K (`250 µs`) | 2K (`500 µs`) In-Slot Retransmit | 8K (`125 µs`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **2 Mbps ESB (10 B hdr)** | 68 / 40 µs | **193 µs** | Fits (`57 µs` margin) | **2× attempts** (`386 µs`, `114 µs` margin) | Exceeds |
| **2 Mbps raw (8 B hdr)** | 60 / 32 µs | **177 µs** | Fits (`73 µs` margin) | **2× attempts** (`354 µs`, `146 µs` margin) | Exceeds |
| **4 Mbps raw (8 B hdr)** | 30 / 16 µs | **131 µs*** | Fits (`119 µs`* margin) | **3× attempts** (`393 µs`*, `107 µs`* margin) | Needs ≤37 µs symmetric ramp (no margin) or periodic ACK |
| **2 Mbps raw `noack` warm** | 60 µs | **65 µs** | Fits (`185 µs` margin) | Fits | Fits (`60 µs` margin) |
| **4 Mbps raw `noack` warm** | 30 µs | **35 µs** | Fits (`215 µs` margin) | Fits | Fits (`90 µs` margin) |

## Maximum Latency-Reduction Techniques Implemented

1. **Zero-Beat-Frequency USB SOF Phase-Locking (`rf_sof_compute_phase_correction`, `rf_sof_next_slot_us`):**
   - Dongle timestamps RF packet `END` vs next USB HS `SOF` and returns a signed `int8_t` phase correction in the ACK.
   - Mouse steers its next hardware `TIMER` compare by `±max_step_us` so packets land just `target_lead_us` before the host USB HS `IN` token — eliminating `0..250 µs` (4K) / `0..500 µs` (2K) beat-frequency queuing spikes.
2. **Hardware-Aligned SPI Burst & Zero-Context-Switch Critical Path (`motion_spi_burst_us`, `paw3950_driver.c`):**
   - `Motion_Burst` (`0x16`, 6 B): **24 µs** at 4 MHz (`19 + 5 µs t_BEXIT`) or **17 µs** at 8 MHz (`12 + 5 µs`).
   - On nRF52840/nRF54L15, chain `TIMER -> PPI/DPPI -> SPIM (1B 0x16) -> delay_TIMER (t_SRAD_MOTBR) -> SPIM (6B RX)` into `IRQ_DIRECT_CONNECT` (`CONFIG_ZERO_LATENCY_IRQS=y`) to remove Zephyr thread scheduling jitter (`10–50+ µs`).
   - **Motion Sync defaults OFF** at 2K/4K (saves **~250 µs** avg at 2K and **~125 µs** avg at 4K) because slot-aligned reads already sample immediately before TX.
   - Optional NDA hook `paw3950_board_get_perf_table()` locks HP / Corded / 20K FPS mode and disables Rest1/Rest2 downclocking to eliminate first-flick wake-up spikes.
3. **Sub-Millisecond Click Pipeline (`click_debounce.h/.c`, `rf_can_send_async_click`):**
   - **4 switch modes:** `CLICK_MODE_OPTICAL_BYPASS` (`0 µs`), `CLICK_MODE_EAGER_SPST` (`0 µs` press + asymmetric lockout), `CLICK_MODE_EAGER_PRESS_DEFER_RELEASE` (`0 µs` press + deferred release eliminating chatter on worn switches), and `CLICK_MODE_SPDT_BREAK_FIRST` (press immediately on NC break).
   - **Late-latching (`click_bank_late_latch`):** reads GPIOTE-updated button mask *after* SPI burst finishes and right before `RADIO->TASKS_START` so clicks occurring during SPI catch the current slot instead of waiting an extra `250–500 µs`.
   - **Async out-of-slot click TX (`rf_can_send_async_click`):** in 2K/4K idle headroom, fires a click-priority packet immediately when enough time remains before the next scheduled SPI+TX window.
   - **In-slot fast retransmit (`rf_max_in_slot_attempts`):** at 2K (`500 µs`), retries a missed ACK inside the same slot rather than waiting `500 µs`.

## NDA-Gated Items (Never Fabricated)

PixArt's PAW3950 datasheet is NDA-restricted. `zephyr/paw3950_driver.c` fails closed (`-ENOTSUP` / `-ENODEV`) until the board supplies:
- `paw3950_board_get_init_table()` and optional `paw3950_board_get_perf_table()` (banked init, HP/Corded/20K FPS, Rest disable, CPI/LOD tables)
- `paw3950_board_check_id()` (expected `Product_ID` at `0x00`)
- Verified datasheet timing constants (`SCLK` max, `t_SRAD`, `t_SRAD_MOTBR`, `t_SWW`, `t_SRW`, `t_NCS_SCLK`, `t_BEXIT`, and `Motion_Burst` byte offsets)

## Offline Verification

```bash
gcc -std=c11 -Wall -Wextra -Werror -O2 -Iplatforms/paw3950-8k-wireless/include \
  platforms/paw3950-8k-wireless/src/click_debounce.c \
  platforms/paw3950-8k-wireless/src/motion_sync.c \
  platforms/paw3950-8k-wireless/src/rf_8k_frame.c \
  platforms/paw3950-8k-wireless/tests/test_core.c \
  -o /tmp/test_paw3950_8k && /tmp/test_paw3950_8k
```
