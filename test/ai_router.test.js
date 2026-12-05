const test = require("node:test");
const assert = require("node:assert/strict");
const {
    DEFAULT_OPENROUTER_MODEL,
    sanitizeMessages,
    buildModelCandidates,
    createAiChatHandler,
} = require("../ai_router");

function createMockRes() {
    const res = {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
    return res;
}

test("sanitizeMessages rejects empty array and clamps valid roles", () => {
    const bad = sanitizeMessages([]);
    assert.ok(bad.error);

    const parsed = sanitizeMessages([
        { role: "system", content: " Be concise " },
        { role: "invalid", content: "ignored" },
        { role: "user", content: "Hello" },
        { role: "assistant", content: "   " },
    ]);
    assert.equal(parsed.messages.length, 2);
    assert.deepEqual(parsed.messages[0], { role: "system", content: "Be concise" });
    assert.deepEqual(parsed.messages[1], { role: "user", content: "Hello" });

    const largeSystem = "x".repeat(25000);
    const largeParsed = sanitizeMessages([
        { role: "system", content: largeSystem },
        { role: "user", content: "Count?" },
    ]);
    assert.equal(largeParsed.messages[0].content.length, 25000);
});

test("buildModelCandidates deduplicates requested, default, and fallbacks", () => {
    const models = buildModelCandidates("custom/model", {
        OPENROUTER_MODEL: DEFAULT_OPENROUTER_MODEL,
        OPENROUTER_FALLBACK_MODELS: "custom/model, fallback/one",
    });
    assert.deepEqual(models, [
        "custom/model",
        DEFAULT_OPENROUTER_MODEL,
        "fallback/one",
    ]);

    const migrated = buildModelCandidates(
        "cognitivecomputations/dolphin-mistral-24b-venice-edition:free",
        {
            OPENROUTER_MODEL: DEFAULT_OPENROUTER_MODEL,
            OPENROUTER_FALLBACK_MODELS: "fallback/one",
        },
    );
    assert.deepEqual(migrated, [DEFAULT_OPENROUTER_MODEL, "fallback/one"]);
});

test("aiChatHandler fails closed without API key", async () => {
    const handler = createAiChatHandler({
        admin: { apps: [{}] },
        env: {},
    });
    const res = createMockRes();
    await handler(
        { headers: {}, body: { messages: [{ role: "user", content: "hi" }] } },
        res,
    );
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, "missing_api_key");
});

test("aiChatHandler requires verified Firebase token for server key", async () => {
    const handler = createAiChatHandler({
        admin: {
            apps: [{}],
            auth: () => ({
                verifyIdToken: async () => {
                    throw new Error("bad token");
                },
            }),
        },
        env: { OPENROUTER_API_KEY: "sk-server-test" },
    });

    const missingAuthRes = createMockRes();
    await handler(
        { headers: {}, body: { messages: [{ role: "user", content: "hi" }] } },
        missingAuthRes,
    );
    assert.equal(missingAuthRes.statusCode, 401);

    const badAuthRes = createMockRes();
    await handler(
        {
            headers: { authorization: "Bearer bad" },
            body: { messages: [{ role: "user", content: "hi" }] },
        },
        badAuthRes,
    );
    assert.equal(badAuthRes.statusCode, 401);
});

test("aiChatHandler forwards to OpenRouter and supports fallback models", async () => {
    const calls = [];
    const handler = createAiChatHandler({
        admin: {
            apps: [{}],
            auth: () => ({
                verifyIdToken: async () => ({ uid: "user_1" }),
            }),
        },
        env: {
            OPENROUTER_API_KEY: "sk-server-test",
            OPENROUTER_MODEL: DEFAULT_OPENROUTER_MODEL,
            OPENROUTER_FALLBACK_MODELS: "fallback/uncensored:free",
        },
        fetchFn: async (_url, options) => {
            const payload = JSON.parse(options.body);
            calls.push(payload.model);
            if (calls.length === 1) {
                return {
                    ok: false,
                    status: 429,
                    text: async () =>
                        JSON.stringify({ error: { message: "rate limited" } }),
                };
            }
            return {
                ok: true,
                status: 200,
                text: async () =>
                    JSON.stringify({
                        model: payload.model,
                        choices: [
                            { message: { content: "Royal greeting back!" } },
                        ],
                        usage: { total_tokens: 42 },
                    }),
            };
        },
    });

    const res = createMockRes();
    await handler(
        {
            headers: { authorization: "Bearer valid-token" },
            body: { messages: [{ role: "user", content: "Say hello" }] },
        },
        res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.reply, "Royal greeting back!");
    assert.equal(res.body.model, "fallback/uncensored:free");
    assert.deepEqual(calls, [
        DEFAULT_OPENROUTER_MODEL,
        "fallback/uncensored:free",
    ]);
});

test("aiChatHandler allows userApiKey override without server key", async () => {
    let seenAuth = "";
    const handler = createAiChatHandler({
        admin: { apps: [] },
        env: {},
        fetchFn: async (_url, options) => {
            seenAuth = options.headers.Authorization;
            return {
                ok: true,
                status: 200,
                text: async () =>
                    JSON.stringify({
                        model: DEFAULT_OPENROUTER_MODEL,
                        choices: [{ message: { content: "Custom key works" } }],
                    }),
            };
        },
    });

    const res = createMockRes();
    await handler(
        {
            headers: {},
            body: {
                userApiKey: "sk-or-v1-user",
                messages: [{ role: "user", content: "Ping" }],
            },
        },
        res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.reply, "Custom key works");
    assert.equal(seenAuth, "Bearer sk-or-v1-user");
});
