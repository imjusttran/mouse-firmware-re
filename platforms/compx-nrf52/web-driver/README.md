# Compx / Series One Pro — Web Driver

Giao diện WebHID không phụ thuộc thư viện ngoài (zero-dependency ES modules) cho chuột không dây **Glorious Series One Pro** / nền tảng **Compx nRF52840** (`VID 0x258a`).

## Chạy cục bộ

ES modules + WebHID cần origin `http://localhost` (hoặc HTTPS). Không mở trực tiếp qua `file://`.

```bash
cd platforms/compx-nrf52/web-driver
python -m http.server 8080
```

Mở trình duyệt: `http://localhost:8080`

## Hỗ trợ trình duyệt

- **WebHID trực tiếp:** Google Chrome hoặc Microsoft Edge (desktop).
- **Firefox / Safari:** không hỗ trợ WebHID — giao diện sẽ hiện thông báo và cho phép dùng **Chế độ Demo** để kiểm thử đầy đủ tab Tổng quan, Nút bấm & Profile, kiểm tra file `.hex`, và quy trình Bootloader giả lập.

## Chính sách an toàn

- **Cấm lệnh receiver-local `0x00` / `0x0A`** trên receiver `258a:2031` (lớp `protocol.js` + ẩn/khóa nút trên UI).
- **Cấm lệnh đọc brightness lỗi** (`group 2, cmd 0x82`).
- **RF ID (`0x8A`)** được che mặc định để tránh lộ khi chụp màn hình.
- **Profile** luôn giới hạn trong khoảng `1..N`, không bao giờ gửi `0`.
- **Phân tích `.hex` 100% cục bộ** trong trình duyệt, không tải file lên máy chủ.
- **Flash Bootloader chuột (`258a:2103`)** bị khóa trừ khi đủ đồng thời:
  1. Đúng đích `mouse` (`minAddr === 0x6000`, `endExclusive <= 0x36800`).
  2. `GetBLFW` khớp `b0010000`.
  3. Đã tick ô xác nhận thủ công.
  4. Lệnh `Exit` chỉ được gọi sau khi read-back verify khớp 100%.
- **Receiver (`258a:2113`)** bị khóa flash hoàn toàn.

## Trạng thái kiểm thử

- **Chế độ Demo (offline):** đã kiểm tra logic protocol/transport/hex và cú pháp JS bằng Node (`node --check`, `tests/test_protocol.mjs`, `tests/test_hex.mjs`).
- **Phần cứng thật (`258a:2018`, `258a:2031`, `258a:2103`):** **chưa kiểm thử trong môi trường này** (không có thiết bị USB vật lý đi kèm).
