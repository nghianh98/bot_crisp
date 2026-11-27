// Lưu dữ liệu dùng chung (Durable Object Store). (chạy: npm test)
import assert from "node:assert/strict";
import { test } from "node:test";
import { localNow } from "../src/time.js";
import { scheduleFollowup, unscheduleFollowup } from "../src/followup.js";
import { appendLog, recordStats } from "../src/stats.js";
import { loadDoc, updateDoc } from "../src/store.js";
import { fakeKV } from "./helpers.mjs";

// Binding STORE giả, cùng cách hoạt động với Durable Object Store (store-object.js): mỗi tài liệu có số phiên bản,
// write chỉ ghi khi phiên bản vẫn là ifVer. Mỗi lệnh gọi nhường lượt một nhịp, như một lệnh gọi qua mạng thật.
function fakeStore(KB) {
  const docs = new Map();
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const obj = {
    writes: 0,
    conflicts: 0,
    async read(key) {
      await tick();
      if (!docs.has(key)) docs.set(key, { ver: 1, json: (await KB.get(key)) ?? null });
      return { ...docs.get(key) };
    },
    async write(key, json, ifVer) {
      await tick();
      const ver = docs.get(key)?.ver || 0;
      if (ifVer != null && ifVer !== ver) return (obj.conflicts++, { ok: false, ver });
      docs.set(key, { ver: ver + 1, json });
      obj.writes++;
      return { ok: true, ver: ver + 1 };
    },
  };
  return { obj, idFromName: (n) => n, get: () => obj };
}

test("store: many conversations changing the same data at once lose nothing", async () => {
  const KB = fakeKV({ "fu:queue": JSON.stringify({ old: { w: "w", step: "nudge", due: 1, from: 1 } }) });
  const STORE = fakeStore(KB);
  const e = { KB, STORE, UTC_OFFSET_HOURS: "7" };
  const sids = Array.from({ length: 5 }, (_, i) => `s${i}`);
  // 5 hội thoại cùng lúc: đặt lịch nhắc, đếm khách, ghi nhật ký; và lịch cũ (đang nằm trong KV) bị huỷ
  await Promise.all([
    unscheduleFollowup(e, "old"),
    ...sids.map((sid) => scheduleFollowup(e, sid, { w: "w", step: "nudge", due: 2, from: 2 })),
    ...sids.map((sid) => recordStats(e, (s, day) => ((s.conv[sid] = day), s.bot.answers++, true))),
    ...sids.map((sid) => appendLog(e, { id: sid, sid, t: 1 })),
  ]);
  assert.ok(STORE.obj.conflicts > 0); // có lần ghi bị từ chối vì nơi khác vừa sửa, và đã được làm lại
  assert.deepEqual(Object.keys(await loadDoc(e, "fu:queue")).sort(), sids);
  const { month } = localNow(e);
  const stats = await loadDoc(e, `stats:${month}`);
  assert.deepEqual([Object.keys(stats.conv).sort(), stats.bot.answers], [sids, 5]);
  assert.deepEqual((await loadDoc(e, `log:${month}`)).items.map((x) => x.id).sort(), sids);
  assert.equal(JSON.parse(KB.m.get("fu:queue")).old.due, 1); // bản cũ trong KV không bị đụng tới
});

test("store: nothing is written when the change returns undefined", async () => {
  const STORE = fakeStore(fakeKV());
  const e = { KB: fakeKV(), STORE };
  assert.equal(await updateDoc(e, "k", () => undefined), undefined);
  await unscheduleFollowup(e, "nobody");
  assert.equal(STORE.obj.writes, 0);
  assert.deepEqual(await updateDoc(e, "k", (v) => ({ n: (v?.n || 0) + 1 })), { n: 1 });
  assert.deepEqual(await loadDoc(e, "k"), { n: 1 });
});
