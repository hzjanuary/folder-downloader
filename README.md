# Folder Downloader (`mpass-dl`) — Tải thư mục OneDrive / SharePoint dùng offline

Công cụ **Node.js không cần cài thêm thư viện (0 dependencies)** giúp tải toàn bộ nội dung thư mục OneDrive/SharePoint đang mở trên trình duyệt (Brave/Chrome có extension **browse**) về ổ đĩa, giữ nguyên cấu trúc thư mục con để sử dụng offline.

Bao gồm **giao diện web cục bộ trực quan (`mpass-ui.cmd`)** và **công cụ dòng lệnh (`mpass-dl.cmd`)**.

> **Lưu ý quan trọng:** Tool chỉ tải được những file mà tài khoản của bạn **được phép tải xuống**. File/thư mục đang ở chế độ *chỉ xem, chặn tải* (HTTP 403) sẽ được ghi rõ vào danh sách `*-blocked.txt` và bỏ qua — tool không vượt qua giới hạn quyền của người chia sẻ.

---

## Yêu cầu

- **Node.js 18+** (không cần chạy `npm install`).
- CLI **`browse`** đã cài và extension đang ở trạng thái **Connected** trên trình duyệt đã đăng nhập sẵn OneDrive/SharePoint. Kiểm tra bằng `browse status`.

---

## Cách 1 — Dùng Giao Diện (Khuyên dùng, không cần gõ lệnh)

1. Nháy đúp vào file **`mpass-ui.cmd`** (hoặc chạy `node ui-server.mjs` / `npm run ui`).
2. Trình duyệt sẽ tự mở giao diện tại `http://127.0.0.1:3847`:
   - **Chọn nguồn:** chọn trực tiếp **tab OneDrive đang mở** (đã *lend* cho `browse`) hoặc chuyển sang **Dán link thư mục**.
   - **Chọn nơi lưu:** bấm **Chọn...** để mở hộp thoại chọn thư mục trên Windows, bấm **Mở** để mở nhanh trong Explorer.
   - **Lọc tùy chọn:** lọc nhanh theo từ khóa/regex (`Slides`, `Material`, `Homework`...), chọn độ trễ tránh giới hạn tần suất SharePoint (`250–1000 ms`), hoặc chọn tải đè.
   - **Xem trước file (`--dry-run`)** hoặc **Bắt đầu tải thư mục**: theo dõi tiến độ thời gian thực, danh sách từng file (*Đã tải / Đã có sẵn / Bị chặn 403 / Lỗi*), mở nhanh danh sách file bị chặn và xem lại **Lịch sử đã tải**.

---

## Cách 2 — Dùng Dòng Lệnh (CLI)

### Dùng tab đang mở (đã lend cho browse)
```powershell
.\mpass-dl.cmd
# hoặc: node mpass-dl.mjs
```

### Truyền trực tiếp link thư mục OneDrive (`--url`)
```powershell
.\mpass-dl.cmd --url "https://...sharepoint.com/personal/.../onedrive.aspx?...&id=%2Fpersonal%2F..."
```

### Các tùy chọn CLI

| Tùy chọn | Ý nghĩa |
|---|---|
| `--out <thư mục>` / `-o` | Thư mục lưu (mặc định `.\downloads`) |
| `--match <regex>` | Chỉ tải file có đường dẫn tương đối khớp regex (VD `--match "Slides"`) |
| `--exclude <regex>` | Bỏ qua file có đường dẫn khớp regex (VD `--exclude "Homework"`) |
| `--dry-run` | Chỉ liệt kê file & dung lượng, không tải |
| `--force` / `-f` | Tải lại cả file đã có đủ dung lượng |
| `--delay <ms>` | Nghỉ giữa 2 file để tránh HTTP 429/503 (mặc định `250`) |
| `--url <link>` | Tự mở thư mục bằng link này trong tab của agent |
| `--tab <id>` | Dùng tab browse cụ thể |
| `--keep-open` | Với `--url`: giữ tab lại sau khi tải xong |

---

## Cấu trúc thư mục kết quả

```text
downloads/
  <Tên thư mục OneDrive>/
    03. Material/...
    04. Homework/...
  _mpass-logs/
    <ten-thu-muc>.json            # Manifest: trạng thái chi tiết từng file
    <ten-thu-muc>-blocked.txt     # Danh sách file bị chặn tải HTTP 403 (nếu có)
```

Chạy lại tool bất cứ lúc nào để **tải tiếp (resume)**: file đã có đủ dung lượng sẽ tự được bỏ qua.
