# Quy tắc hình ảnh

Giao diện "B" (từ 18/12/2026): nền sáng, thẻ ảnh bo góc, tiêu đề đen lớn, một màu nhấn xanh Lucas.
Code: `scripts/render.mjs`. Mẫu tham chiếu: tiêu đề + thẻ ảnh kiểu trang sản phẩm Apple.

## Khung

- Luôn 1080 × 1920 (9:16). Không xuất tỉ lệ khác.
- **Vùng an toàn:** chừa 220px trên và 320px dưới. UI của TikTok/Reels che chỗ đó.
- Lề trái/phải 100px. Cột nút bên phải của Reels nằm ngoài x 980.
- Bố cục cố định (y tính từ mép trên):

| Phần | y | Ghi chú |
|---|---|---|
| Thanh tiến độ | 206 | mỗi cảnh một vạch, vạch đang chạy tô xanh |
| Dòng thương hiệu | 234–284 | "Lucas.vn" trái, chip "Chính hãng" phải |
| Thẻ ảnh | 304–1184 | 880×880, bo góc 56px, đổ bóng |
| Tiêu đề / khối giá | từ 1214 | tối đa 2 dòng |
| Phụ đề | 1456–1590 | tối đa 2 dòng, không xuống dưới 1600 |

## Màu

| Dùng cho | Mã |
|---|---|
| Nền | `#F4F5F8` (chuyển nhẹ `#F8F9FC` → `#EDEFF4`) |
| Điểm nhấn: cụm chữ trong tiêu đề, chữ đang đọc, thẻ −X% | `#1D5BFF` xanh Lucas |
| Chữ chính, giá | `#0B0F19` |
| Chữ phụ (nhãn "Chỉ từ", giá gạch) | `#59606E` / `#8A909C` |

Chỉ một màu nhấn. Muốn nhấn thì dùng độ đậm, kích thước hoặc màu xanh, không thêm màu thứ hai.
Nền có quầng xanh nhạt phía trên và một bản ảnh sản phẩm làm mờ thật mạnh (độ đậm ≤ 0.18) để ăn màu với sản phẩm.

## Ảnh sản phẩm

- Lấy từ WooCommerce, dùng ảnh `src` gốc, không dùng thumbnail.
- Ảnh gần vuông (lệch ≤12%) phủ kín thẻ; ảnh lệch tỉ lệ đặt trọn trong thẻ nền trắng, không cắt mất sản phẩm.
- Không tách nền tự động: ảnh Lucas đã đẹp, tách nền hay làm rách viền.
- Claude xem ảnh thật và chọn ảnh hợp nội dung từng câu (gen-scenes.mjs). Hai cảnh liền nhau không dùng chung một ảnh.
- Một cảnh một sản phẩm. Ghép nhiều sản phẩm vào một khung chỉ dùng cho format `threads`.

## Chuyển động

- Ảnh trong thẻ zoom chậm 1.0 → 1.07 suốt cảnh. Ảnh đứng yên trông như lỗi.
- Chuyển cảnh: thẻ mới hiện dần đè lên thẻ cũ (≈0.45s). Không để hai ảnh mờ chồng nhau, không hiệu ứng loè loẹt.
- Tiêu đề: từng chữ trồi lên lần lượt; tiêu đề cũ phải tắt hẳn trước khi cảnh sau bắt đầu.
- Khung đầu tiên (frame 0) đã có đủ ảnh và tiêu đề hook, vì nó cũng là ảnh bìa.

## Chữ

- Font Be Vietnam Pro (Medium/SemiBold/Bold) trong `assets/fonts/`. Đủ dấu tiếng Việt; đổi font thì phải kiểm glyph trước.
- **Tiêu đề** (`headline`): hook ≤44 ký tự, cảnh khác 2–5 chữ ≤28 ký tự. Cảnh giá không có tiêu đề.
  Không "siêu/nhất/số 1/hàng đầu", không viết HOA cả câu, không dấu chấm cuối. Số trong tiêu đề phải có trong lời thoại hoặc dữ liệu sản phẩm.
- **Phụ đề** karaoke: chữ đã đọc đậm, chữ đang đọc xanh, chữ sắp đọc xám nhạt. Ẩn ở cảnh hook (tiêu đề đã là câu hook) và cảnh giá.
  Cảnh không có tiêu đề thì phụ đề hiện to ở chỗ tiêu đề.
- Cắt phụ đề theo chỗ ngắt hơi (dấu phẩy, dấu chấm) trước, rồi mới theo độ dài.

## Khối giá

- Ở cảnh `price`, thay chỗ tiêu đề: nhãn nhỏ → con số lớn → giá gạch + thẻ −X%.
- Có `price_is_from: true` thì nhãn phải là "Chỉ từ". Không được bỏ. Không có thì "Giá tại Lucas".
- Không giảm giá thì thay thẻ −X% bằng chip "Chính hãng".

## Cần kiểm trước khi giao

1. Xuất đúng 1080×1920 chưa
2. Chữ có bị vùng an toàn cắt không
3. Dấu tiếng Việt có hiện đủ không
4. Nhãn "Chỉ từ" có đúng với `price_is_from` không
5. Chuyển cảnh có chữ cũ đè chữ mới không
6. Có audio track không, có bị vỡ tiếng không
