const test = require("node:test");
const assert = require("node:assert/strict");
const app = require("../index");
const { buildFcmMessage, sanitizeData } = app;

test("default export is an Express request handler function for Vercel", () => {
    assert.equal(typeof app, "function");
    assert.equal(typeof buildFcmMessage, "function");
    assert.equal(typeof sanitizeData, "function");
});

test("buildFcmMessage omits top-level notification and android.notification to prevent duplicate Android notifications", () => {
    const msg = buildFcmMessage({
        title: "Queen Pooja",
        body: "Happy Birthday!",
        tag: "group_123",
        token: "device_token_abc",
        data: {
            type: "group",
            groupId: "group_123",
            messageId: "msg_1",
        },
    });

    assert.equal(msg.token, "device_token_abc");
    assert.equal("notification" in msg, false);
    assert.equal(msg.android.priority, "high");
    assert.equal("notification" in msg.android, false);

    assert.equal(msg.data.title, "Queen Pooja");
    assert.equal(msg.data.body, "Happy Birthday!");
    assert.equal(msg.data.tag, "group_123");
    assert.equal(msg.data.groupId, "group_123");
    assert.equal(msg.data.messageId, "msg_1");

    assert.equal(msg.apns.payload.aps.alert.title, "Queen Pooja");
    assert.equal(msg.apns.payload.aps.alert.body, "Happy Birthday!");
    assert.equal(msg.android.collapseKey, "msg_1");
    assert.equal(msg.apns.headers["apns-collapse-id"], "msg_1");
});

test("buildFcmMessage supports topic updates without dual Android notification block", () => {
    const msg = buildFcmMessage({
        title: "✨ Worship Chat v1.0.11 Available",
        body: "Bug fixes",
        tag: "app_update",
        topic: "app_updates",
        data: {
            type: "app_update",
            versionName: "1.0.11",
            versionCode: 12,
        },
    });

    assert.equal(msg.topic, "app_updates");
    assert.equal("notification" in msg, false);
    assert.equal(msg.android.priority, "high");
    assert.equal("notification" in msg.android, false);
    assert.equal(msg.android.collapseKey, "app_update_12");
    assert.equal(msg.apns.headers["apns-collapse-id"], "app_update_12");
    assert.equal(msg.data.versionCode, "12");
    assert.equal(msg.data.tag, "app_update");
});

test("buildFcmMessage omits collapseKey when neither messageId nor versionCode is present", () => {
    const msg = buildFcmMessage({
        title: "Story Update",
        body: "Added a photo",
        tag: "story_alice",
        token: " token_1 ",
        data: {
            type: "story",
            senderUid: "alice",
        },
    });

    assert.equal(msg.token, "token_1");
    assert.equal("collapseKey" in msg.android, false);
    assert.equal("headers" in msg.apns, false);
});

test("sanitizeData converts all values to strings cleanly", () => {
    const out = sanitizeData({ a: 123, b: true, c: null, d: "ok" });
    assert.deepEqual(out, { a: "123", b: "true", c: "", d: "ok" });
});
