// Xin review sau khi chat ổn. (chạy: npm test)
import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewAsk } from "../src/bot.js";
import { apiSettings } from "../src/admin/api.js";
import { localNow } from "../src/time.js";
import { REVIEW_TEXT_MAX, normFollowup, reviewMessage, reviewProblem, withConfig } from "../src/config.js";
import { merchantKey } from "../src/crisp.js";
import { fakeKV } from "./helpers.mjs";

test("review ask: off until there is a link; the link must be from the App Store and the words neutral", () => {
  const d = normFollowup({});
  assert.equal(d.review, false);
  assert.equal(d.reviewLink, "");
  assert.ok(d.reviewText.includes("{link}"));
  assert.equal(reviewProblem(d), ""); // off: nothing to check
  const on = { ...d, review: true, reviewLink: "https://apps.shopify.com/transtore#modal-show=WriteReviewModal" };
  assert.equal(reviewProblem(on), "");
  assert.match(reviewProblem({ ...on, reviewLink: "" }), /Add the review link/);
  assert.match(reviewProblem({ ...on, reviewLink: "https://example.com/review" }), /apps\.shopify\.com/);
  assert.match(reviewProblem({ ...on, reviewText: "Please review us" }), /\{link\}/);
  for (const bad of [
    "Leave us a 5 star review {link}",
    "Positive feedback keeps us going! {link}",
    "Get a discount for a review {link}",
    "Leave a great review {link} ⭐",
  ])
    assert.match(reviewProblem({ ...on, reviewText: bad }), /Remove/, bad);
  assert.equal(reviewProblem({ ...on, reviewText: "Feel free to share your experience: {link}" }), ""); // neutral wording is fine
  assert.equal(merchantKey({ email: "A@B.com", data: { plan: "pro", Shop_Domain: " X.myshopify.com " } }), "x.myshopify.com");
  assert.equal(merchantKey({ email: "A@B.com", data: {} }), "a@b.com");
  assert.equal(merchantKey({}), null);
});

test("review ask: only after a chat that went well, once per merchant", async () => {
  const e = await withConfig({ KB: fakeKV(), BOT_NAME: "Bot", PRODUCT_NAME: "Transtore", CRISP_IDENTIFIER: "i", CRISP_KEY: "k" });
  e.__fu = { ...e.__fu, review: true, reviewLink: "https://apps.shopify.com/transtore#modal-show=WriteReviewModal" };
  const month = localNow(e).month;
  const seed = async (stats, items) => {
    e.KB.m.set(`stats:${month}`, JSON.stringify({ conv: {}, botConv: {}, human: {}, ...stats }));
    e.KB.m.set(`log:${month}`, JSON.stringify({ items, legacy: true }));
  };
  const shops = {
    s1: "one.myshopify.com",
    s2: "one.myshopify.com",
    s3: "two.myshopify.com",
    s4: "three.myshopify.com",
    s5: "four.myshopify.com",
    s6: "five.myshopify.com",
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const sid = /conversation\/(\w+)\/meta/.exec(String(url))?.[1];
    return new Response(JSON.stringify({ error: false, data: { data: { shop: shops[sid] } } }));
  };
  try {
    const ok = (sid) => ({ id: `${sid}a`, sid, act: "answer", t: 1 });
    const allOk = { botConv: { s1: "bot", s2: "bot", s3: "bot", s4: "bot", s5: "bot", s6: "bot" } };
    await seed(allOk, ["s1", "s2", "s3"].map(ok));
    const text = await reviewAsk(e, "w", "s1");
    assert.ok(text.includes("https://apps.shopify.com/transtore#modal-show=WriteReviewModal") && text.includes("Transtore") && !/[{}]/.test(text)); // {link} and {app} are filled in
    assert.equal(await reviewAsk(e, "w", "s1"), ""); // a second click in the same chat
    assert.equal(await reviewAsk(e, "w", "s2"), ""); // another chat of the same store
    assert.ok(await reviewAsk(e, "w", "s3")); // another store
    // chats that did not go well are never asked, and don't use up the merchant's one time
    await seed({ botConv: { ...allOk.botConv, s4: "handoff" } }, [ok("s4")]);
    assert.equal(await reviewAsk(e, "w", "s4"), "");
    await seed({ ...allOk, human: { s4: "27" } }, [ok("s4")]);
    assert.equal(await reviewAsk(e, "w", "s4"), "");
    for (const bad of [{ urg: true }, { gap: true }, { act: "handoff" }, { fb: "down" }]) {
      await seed(allOk, [ok("s4"), { ...ok("s4"), id: "x", ...bad }]);
      assert.equal(await reviewAsk(e, "w", "s4"), "", JSON.stringify(bad));
    }
    await seed(allOk, [ok("s4")]);
    assert.ok(await reviewAsk(e, "w", "s4")); // the same store, once the chat is fine
    // off, or a link that is not from the App Store: nothing
    await seed(allOk, [ok("s5")]);
    e.__fu = { ...e.__fu, review: false };
    assert.equal(await reviewAsk(e, "w", "s5"), "");
    e.__fu = { ...e.__fu, review: true, reviewLink: "https://example.com/x" };
    assert.equal(await reviewAsk(e, "w", "s5"), "");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("review ask: the admin page can't save a review message that breaks Shopify's rules", async () => {
  const KB = fakeKV();
  const env = await withConfig({ KB });
  const link = "https://apps.shopify.com/transtore#modal-show=WriteReviewModal";
  await assert.rejects(apiSettings(env, { followup: { review: true } }, "Linh"), /Add the review link/);
  await assert.rejects(apiSettings(env, { followup: { reviewLink: "https://example.com/x" } }, "Linh"), /apps\.shopify\.com/);
  await assert.rejects(apiSettings(env, { followup: { review: true, reviewLink: link, reviewText: "Leave a 5 star review {link}" } }, "Linh"), /Remove/);
  assert.equal((await getJSONFromKV(KB, "cfg:settings"))?.followup?.review, undefined); // nothing was saved
  const saved = await apiSettings(env, { followup: { review: true, reviewLink: ` ${link} ` } }, "Linh");
  assert.equal(saved.followup.review, true);
  assert.equal(saved.followup.reviewLink, link);
  // saving something else while a review message is off never trips over it
  await apiSettings(await withConfig({ KB }), { followup: { review: false, thanksText: "Thanks!" } }, "Linh");
});
const getJSONFromKV = async (KB, key) => JSON.parse((await KB.get(key)) || "null");

test("review ask: the team's own long message works; {app} and {link} are filled in; unknown {…} is refused", () => {
  const link = "https://apps.shopify.com/transtore-language-and-currency#modal-show=WriteReviewModal";
  const long = `I'm really glad to hear everything looks good now. Thank you so much! 😊

If you have a moment, I'd truly appreciate it if you could share your experience with {app} by leaving us a review: {link}

I'd love to hear your thoughts about: the quality of our support, your experience using the app, or any features you like or suggestions for improvement.

Your feedback means a lot to us and motivates our team to keep improving both our app and support service.

Thank you again for choosing {app}!`;
  assert.ok(long.length > 300 && long.length < REVIEW_TEXT_MAX);
  const f = { ...normFollowup({}), review: true, reviewLink: link, reviewText: long };
  assert.equal(reviewProblem(f), ""); // passes Shopify's wording rules
  assert.equal(normFollowup(f).reviewText, long); // not cut, line breaks kept
  assert.equal(normFollowup({ reviewText: "x".repeat(REVIEW_TEXT_MAX + 500) }).reviewText.length, REVIEW_TEXT_MAX);
  const sent = reviewMessage(f, "Transtore");
  assert.ok(sent.includes(`review: ${link}\n`) && sent.includes("choosing Transtore!") && !/[{}]/.test(sent));
  assert.match(reviewProblem({ ...f, reviewText: "Thanks for choosing {tên app}! {link}" }), /Unknown \{tên app\}/);
  assert.match(reviewProblem({ ...f, reviewText: "Thanks! {Link}" }), /Unknown \{Link\}/);
});
