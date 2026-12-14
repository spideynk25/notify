const express = require('express');
const bodyParser = require("body-parser");
const admin = require("firebase-admin");
const { registerAiRoutes } = require("./ai_router");

// Load service account json or fallback to environment variable
let serviceAccount;
try {
    serviceAccount = require("./serviceAccountKey.json");
} catch (e) {
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        try {
            serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
        } catch (jsonErr) {
            console.error("Could not parse FIREBASE_SERVICE_ACCOUNT environment variable:", jsonErr);
        }
    } else {
        console.error("Could not load serviceAccountKey.json and no FIREBASE_SERVICE_ACCOUNT env var:", e);
    }
}

if (!admin.apps.length && serviceAccount) {
    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
    });
}

const app = express();

app.use(bodyParser.json());

// Health check endpoint
app.get("/", (req, res) => {
    res.status(200).send("Worship Chat Notification Server is healthy");
});

// Helper: ensure all data values are strings (FCM requirement)
function sanitizeData(data) {
    if (!data || typeof data !== 'object') return {};
    const sanitized = {};
    for (const [key, value] of Object.entries(data)) {
        sanitized[key] = String(value ?? '');
    }
    return sanitized;
}

// Helper: build an FCM payload that triggers Dart handlers on Android without
// generating a second OS system-tray duplicate notification, while preserving APNs
// alert banners for iOS devices.
function buildFcmMessage({ title, body, data, tag, token, tokens, topic }) {
    const notifTag = tag || (data && (data.tag || data.groupId || data.senderUid));
    const payloadData = sanitizeData({
        ...(data || {}),
        title: title,
        body: body,
        tag: notifTag ? String(notifTag) : '',
    });

    const cleanMessageId = data && data.messageId != null
        ? String(data.messageId).trim()
        : '';
    const cleanUpdateCode = data && data.type === 'app_update' && data.versionCode != null
        ? String(data.versionCode).trim()
        : '';
    const rawCollapseId = cleanMessageId || (cleanUpdateCode ? `app_update_${cleanUpdateCode}` : '');
    const collapseId = rawCollapseId ? rawCollapseId.slice(0, 64) : '';

    const androidConfig = {
        priority: 'high',
    };
    const apnsConfig = {
        payload: {
            aps: {
                alert: {
                    title: title,
                    body: body,
                },
                sound: 'default',
                contentAvailable: true,
                badge: 1,
            },
        },
    };

    if (collapseId) {
        androidConfig.collapseKey = collapseId;
        apnsConfig.headers = {
            'apns-collapse-id': collapseId,
        };
    }

    const message = {
        data: payloadData,
        android: androidConfig,
        apns: apnsConfig,
    };

    if (token) message.token = String(token).trim();
    if (tokens) message.tokens = tokens;
    if (topic) message.topic = topic;
    return message;
}

app.post("/send-single", async (req, res) => {
    const { title, body, token, data, tag } = req.body;
    const cleanToken = String(token ?? "").trim();
    console.log("send-single received:", { title, body, tag, hasToken: !!cleanToken });

    if (!title || !body) {
        return res.status(400).send("Title and body are required");
    }

    if (!cleanToken) {
        return res.status(400).send("No device token provided");
    }

    const message = buildFcmMessage({ title, body, data, tag, token: cleanToken });

    try {
        const response = await admin.messaging().send(message);
        console.log("Notification sent successfully:", response);
        return res.status(200).send("Notification sent successfully");
    } catch (e) {
        console.error("Error sending notification:", e);
        return res.status(500).send("Error sending notification");
    }
});

app.post("/send-multiple", async (req, res) => {
    const { title, body, tokens, data, tag } = req.body;
    console.log("send-multiple received:", { title, body, tag, tokenCount: tokens?.length });

    if (!title || !body) {
        return res.status(400).send("Title and body are required");
    }

    if (!tokens || !Array.isArray(tokens) || tokens.length === 0) {
        return res.status(400).send("A list of device tokens is required");
    }

    const uniqueTokens = Array.from(
        new Set(tokens.map((t) => String(t ?? "").trim()).filter(Boolean))
    );
    if (uniqueTokens.length === 0) {
        return res.status(400).send("A list of valid device tokens is required");
    }

    const message = buildFcmMessage({ title, body, data, tag, tokens: uniqueTokens });

    try {
        const response = await admin.messaging().sendEachForMulticast(message);
        console.log("Successfully sent messages:", response.successCount);
        console.log("Failed messages:", response.failureCount);

        return res.status(200).send({
            success: response.successCount,
            failure: response.failureCount,
            responses: response.responses
        });
    } catch (e) {
        console.error("Error sending notifications:", e);
        return res.status(500).send("Error sending notifications");
    }
});

app.post("/notify-update", async (req, res) => {
    const { versionName, versionCode, releaseNotes, forceUpdate } = req.body || {};
    const cleanVersion = String(versionName || "").replace(/^v/i, "").trim();
    const buildNum = String(versionCode || "").trim();

    if (!cleanVersion && !buildNum) {
        return res.status(400).send("versionName or versionCode is required");
    }

    const displayVersion = cleanVersion || `b${buildNum}`;
    const isForced = forceUpdate === true || forceUpdate === "true";
    const title = isForced
        ? `⚡ Required Update: Worship Chat v${displayVersion}`
        : `✨ Worship Chat v${displayVersion} Available`;

    const summary = String(releaseNotes || "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !/^sha256\s*:/i.test(line))
        .slice(0, 2)
        .join(" • ");
    const body = summary
        ? (summary.length > 140 ? summary.slice(0, 137) + "..." : summary)
        : `Tap to download and install Build ${buildNum || "latest"}.`;

    const message = buildFcmMessage({
        title,
        body,
        tag: "app_update",
        topic: "app_updates",
        data: {
            type: "app_update",
            versionName: displayVersion,
            versionCode: buildNum,
            releaseNotes: String(releaseNotes || "").trim(),
            forceUpdate: isForced ? "true" : "false",
        },
    });

    try {
        const response = await admin.messaging().send(message);
        console.log("Update topic notification sent:", response);
        return res.status(200).send({ messageId: response });
    } catch (e) {
        console.error("Error sending update notification:", e);
        return res.status(500).send("Error sending update notification");
    }
});

registerAiRoutes(app, { admin });

const PORT = process.env.PORT || 3000;
if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`Server is running on port ${PORT}`);
    });
}

app.app = app;
app.buildFcmMessage = buildFcmMessage;
app.sanitizeData = sanitizeData;
module.exports = app;
