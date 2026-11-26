// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
/* Durable Object giữ dữ liệu nhiều hội thoại cùng sửa: hàng đợi nhắc khách, số liệu tháng, nhật ký câu trả lời.
   Cả bot chỉ có 1 object (tên "main"), nên mọi lần đọc/ghi đi qua một chỗ và không đè nhau. Cách dùng: xem store.js.

   Mỗi tài liệu là một chuỗi JSON kèm số phiên bản. write(key, json, ifVer) chỉ ghi khi phiên bản vẫn là ifVer
   (chưa ai sửa từ lúc đọc); lệch thì trả { ok: false } để nơi gọi đọc lại và làm lại.

   Chuỗi dài được cắt thành nhiều đoạn (mỗi giá trị trong Durable Object tối đa 2 MB): "m:<key>" = { ver, n } (n đoạn),
   "c:<key>:<i>" = đoạn thứ i. Các lệnh ghi liền nhau, không await xen giữa, được lưu trọn một lần.

   Lần đầu đọc một key chưa có ở đây: lấy bản đang nằm trong KV (dữ liệu trước khi có Store) rồi giữ từ đó.
   Bản trong KV để nguyên, không dùng nữa.

   Khai trong wrangler.jsonc: durable_objects (binding STORE) + migrations. */
import { DurableObject } from "cloudflare:workers";

const CHUNK = 400000; // ký tự mỗi đoạn (chữ có dấu tốn 2 byte mỗi ký tự: vẫn dưới 2 MB)
const metaKey = (key) => `m:${key}`;
const chunkKey = (key, i) => `c:${key}:${i}`;

export class Store extends DurableObject {
  async read(key) {
    let meta = await this.ctx.storage.get(metaKey(key));
    if (!meta) {
      // Trong lúc chờ KV, lượt gọi khác có thể đã chép xong: kiểm lại trước khi ghi
      const old = this.env.KB ? await this.env.KB.get(key) : null;
      meta = await this.ctx.storage.get(metaKey(key));
      if (!meta) return { ver: this.#put(key, old, 0), json: old };
    }
    if (!meta.n) return { ver: meta.ver, json: null };
    const parts = await this.ctx.storage.get(Array.from({ length: meta.n }, (_, i) => chunkKey(key, i)));
    return { ver: meta.ver, json: Array.from({ length: meta.n }, (_, i) => parts.get(chunkKey(key, i)) ?? "").join("") };
  }

  /** json = null: xoá tài liệu. ifVer bỏ trống: ghi đè, không kiểm phiên bản. */
  async write(key, json, ifVer) {
    const meta = await this.ctx.storage.get(metaKey(key));
    const ver = meta?.ver || 0;
    if (ifVer != null && ifVer !== ver) return { ok: false, ver };
    return { ok: true, ver: this.#put(key, json, meta?.n || 0, ver) };
  }

  // Không await ở đây: mọi lệnh ghi của một tài liệu được lưu trọn một lần
  #put(key, json, oldChunks, ver = 0) {
    const n = json == null ? 0 : Math.max(1, Math.ceil(json.length / CHUNK));
    const entries = { [metaKey(key)]: { ver: ver + 1, n } };
    for (let i = 0; i < n; i++) entries[chunkKey(key, i)] = json.slice(i * CHUNK, (i + 1) * CHUNK);
    this.ctx.storage.put(entries);
    if (oldChunks > n) this.ctx.storage.delete(Array.from({ length: oldChunks - n }, (_, i) => chunkKey(key, n + i)));
    return ver + 1;
  }
}
