// Hàng đợi nhắc khách (follow-up). (chạy: npm test)
import assert from "node:assert/strict";
import { test } from "node:test";
import { alreadyNudged, claimDue, processFollowups } from "../src/followup.js";
import { bot, fakeKV, msg } from "./helpers.mjs";

test("claimDue takes due items out of the queue", () => {
  const now = 1_000_000_000_000;
  const q = { a: { due: now - 1, from: now - 10 }, b: { due: now + 1000, from: now }, old: { due: now + 1, from: now - 9 * 86400000 } };
  const [due, rest, changed] = claimDue(q, now, 8);
  assert.deepEqual(
    due.map((x) => x[0]),
    ["a"]
  );
  assert.deepEqual(Object.keys(rest), ["b"]);
  assert.equal(changed, true);
  assert.equal(claimDue({ b: q.b }, now, 8)[2], false);
});

test("processFollowups saves the queue before working, and never nudges twice", async () => {
  const now = Date.now();
  const KB = fakeKV({ "fu:queue": JSON.stringify({ s1: { w: "w", step: "nudge", kind: "answer", from: now - 60000, due: now - 1 } }) });
  const sent = [];
  let queueDuringSend = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opt) => {
    if (opt.method === "POST") {
      queueDuringSend = KB.m.get("fu:queue");
      sent.push(JSON.parse(opt.body).content);
      return new Response(JSON.stringify({ error: false, data: {} }));
    }
    const history = [msg("user", "q", 1), bot("answer", 2), ...sent.map((c, i) => bot(c, 3 + i))];
    return new Response(JSON.stringify({ error: false, data: history }));
  };
  try {
    const e = { KB, CRISP_IDENTIFIER: "i", CRISP_KEY: "k", BOT_MODE: "always", BOT_NAME: "Bot" };
    await processFollowups(e);
    assert.equal(sent.length, 1);
    assert.equal(queueDuringSend, "{}"); // the due item was already out of the saved queue while the nudge was being sent
    // A second, overlapping run that still holds the old item must not nudge again
    KB.m.set("fu:queue", JSON.stringify({ s1: { w: "w", step: "nudge", kind: "answer", from: now - 60000, due: now - 1 } }));
    await processFollowups(e);
    assert.equal(sent.length, 1);
    assert.equal(alreadyNudged(e, [bot(sent[0], 5)], sent[0]), true);
  } finally {
    globalThis.fetch = realFetch;
  }
});
