import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMockD1Database, createTestClock } from "@santi020k/edge-testing";
import {
  AI_CACHE_MIGRATION_SQL,
  type AiRunner,
  aiCacheKey,
  CHECK_MODEL,
  checkContent,
  createAiCache,
  generateText,
  redactContactDetails,
  TRANSLATION_MODEL,
  translateText,
  truncateGraphemes,
} from "../../src/ai/index.js";

function fakeAi(reply: (model: string, inputs: Record<string, unknown>) => unknown) {
  const calls: { inputs: Record<string, unknown>; model: string }[] = [];
  const ai: AiRunner = {
    run(model, inputs) {
      calls.push({ inputs, model });
      return Promise.resolve().then(() => reply(model, inputs));
    },
  };
  return { ai, calls };
}

describe("@santi020k/edge/ai text helpers", () => {
  it("truncates by grapheme and redacts contact details", () => {
    assert.equal(truncateGraphemes("héllo 👩‍👩‍👧 world", 7), "héllo 👩‍👩‍👧");
    assert.equal(truncateGraphemes("abc", 10), "abc");
    assert.throws(() => truncateGraphemes("abc", -1), RangeError);
    assert.equal(
      redactContactDetails("Write ana@example.co or call +57 300 123 4567 today, budget 450"),
      "Write [email] or call [phone] today, budget 450",
    );
    assert.equal(redactContactDetails("mail a@b.co", { email: "[correo]" }), "mail [correo]");
  });

  it("translates with M2M100, trims and truncates, and turns failures into null", async () => {
    const { ai, calls } = fakeAi(() => ({ translated_text: "  hola mundo  " }));
    assert.equal(await translateText(ai, { from: "en", maxGraphemes: 4, text: "hello world", to: "es" }), "hola");
    assert.deepEqual(calls[0], {
      inputs: { source_lang: "en", target_lang: "es", text: "hello world" },
      model: TRANSLATION_MODEL,
    });
    assert.equal(await translateText(ai, { from: "en", text: "same", to: "EN" }), null);
    assert.equal(await translateText(ai, { from: "en", text: "   ", to: "es" }), null);
    assert.equal(calls.length, 1);
    await assert.rejects(translateText(ai, { from: "english", text: "x", to: "es" }), TypeError);

    const errors: unknown[] = [];
    const broken = fakeAi(() => {
      throw new Error("AI unavailable");
    });
    assert.equal(
      await translateText(broken.ai, { from: "en", onError: (error) => errors.push(error), text: "hi", to: "es" }),
      null,
    );
    assert.equal(errors.length, 1);
    assert.equal(await translateText(fakeAi(() => ({})).ai, { from: "en", text: "hi", to: "es" }), null);
  });

  it("generates chat replies with the system prompt kept apart from the data", async () => {
    const { ai, calls } = fakeAi(() => ({ response: " Summary. " }));
    assert.equal(await generateText(ai, { prompt: '{"lead":1}', system: "Summarize." }), "Summary.");
    assert.deepEqual(calls[0]?.inputs, {
      max_tokens: 256,
      messages: [
        { content: "Summarize.", role: "system" },
        { content: '{"lead":1}', role: "user" },
      ],
      temperature: 0.2,
    });
    assert.equal(await generateText(fakeAi(() => ({ response: "" })).ai, { prompt: "x" }), null);
    await assert.rejects(generateText(ai, { maxTokens: 0, prompt: "x" }), RangeError);
  });

  it("answers yes/no content checks and reports unknown on failure or odd replies", async () => {
    const yes = fakeAi(() => ({ response: "Yes." }));
    assert.equal(await checkContent(yes.ai, { content: "A real post", question: "Is this meaningful?" }), "yes");
    assert.equal(yes.calls[0]?.model, CHECK_MODEL);
    const messages = (yes.calls[0]?.inputs.messages ?? []) as { content: string }[];
    assert.match(String(messages[1]?.content), /---\nA real post\n---/u);
    assert.equal(await checkContent(fakeAi(() => ({ response: '"no"' })).ai, { content: "x", question: "q" }), "no");
    assert.equal(
      await checkContent(fakeAi(() => ({ response: "maybe" })).ai, { content: "x", question: "q" }),
      "unknown",
    );
    assert.equal(
      await checkContent(fakeAi(() => ({ response: "Not sure" })).ai, { content: "x", question: "q" }),
      "unknown",
    );
    const down = fakeAi(() => {
      throw new Error("down");
    });
    assert.equal(await checkContent(down.ai, { content: "x", question: "q" }), "unknown");
  });
});

describe("@santi020k/edge/ai D1 cache", () => {
  it("keys by every input, reuses output, skips failures, and expires", async () => {
    const db = createMockD1Database();
    const clock = createTestClock(1_800_000_000_000);
    try {
      await db.exec(AI_CACHE_MIGRATION_SQL);
      await db.exec(AI_CACHE_MIGRATION_SQL);
      const cache = createAiCache(db, { now: () => clock.now() });
      const key = await aiCacheKey("lead-summary", ["model", "instructions", "context"]);
      assert.match(key, /^lead-summary:[\da-f]{64}$/u);
      assert.notEqual(key, await aiCacheKey("lead-summary", ["model", "instructions v2", "context"]));
      await assert.rejects(aiCacheKey("bad namespace", []), TypeError);

      let produced = 0;
      const produce = () => {
        produced += 1;
        return Promise.resolve(`summary ${produced}`);
      };
      assert.equal(await cache.getOrCreate(key, produce, { ttlSeconds: 60 }), "summary 1");
      assert.equal(await cache.getOrCreate(key, produce, { ttlSeconds: 60 }), "summary 1");
      assert.equal(produced, 1);

      clock.advance(60_000);
      assert.equal(await cache.get(key), null);
      assert.equal(await cache.getOrCreate(key, produce), "summary 2");
      clock.advance(10_000_000_000);
      assert.equal(await cache.get(key), "summary 2");

      const other = await aiCacheKey("translation", ["en", "es", "hi"]);
      assert.equal(await cache.getOrCreate(other, async () => null), null);
      assert.equal(await cache.get(other), null);
      await assert.rejects(cache.set(other, "x", { ttlSeconds: 0 }), RangeError);
    } finally {
      db.close();
    }
  });
});
