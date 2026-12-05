const DEFAULT_OPENROUTER_MODEL = "openrouter/free";
const RETIRED_FREE_MODELS = new Set([
    "cognitivecomputations/dolphin-mistral-24b-venice-edition:free",
]);
const DEFAULT_FALLBACK_MODELS = [
    "nvidia/nemotron-3.5-lightning:free",
    "baidu/ernie-5.5-flash-preview:free",
    "liquid/lfm-3-1.7b:free",
];
const DEFAULT_OPENROUTER_URL =
    "https://openrouter.ai/api/v1/chat/completions";
const ALLOWED_ROLES = new Set(["system", "user", "assistant"]);
const MAX_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 64000;
const FALLBACK_RETRY_STATUSES = new Set([404, 429, 502, 503, 504, 529]);

/**
 * Validates and clamps incoming chat messages to safe OpenAI format.
 */
function sanitizeMessages(rawMessages) {
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
        return { error: "A non-empty messages array is required." };
    }

    const trimmed = rawMessages.slice(-MAX_MESSAGES);
    const cleaned = [];

    for (const item of trimmed) {
        if (!item || typeof item !== "object") continue;
        const role = String(item.role || "").trim().toLowerCase();
        if (!ALLOWED_ROLES.has(role)) continue;

        let content = "";
        if (typeof item.content === "string") {
            content = item.content.trim();
        } else if (item.content != null) {
            content = String(item.content).trim();
        }
        if (!content) continue;

        if (content.length > MAX_MESSAGE_CHARS) {
            content = content.slice(0, MAX_MESSAGE_CHARS);
        }
        cleaned.push({ role, content });
    }

    if (cleaned.length === 0) {
        return { error: "No valid messages provided." };
    }

    return { messages: cleaned };
}

/**
 * Builds deduplicated ordered OpenRouter model candidates.
 */
function buildModelCandidates(requestedModel, env = process.env) {
    const defaultModel =
        (env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL).trim();
    const rawFallbacks = String(env.OPENROUTER_FALLBACK_MODELS || "");
    const fallbacks = rawFallbacks.trim().length > 0
        ? rawFallbacks.split(",").map((m) => m.trim()).filter(Boolean)
        : DEFAULT_FALLBACK_MODELS;

    const cleanRequested =
        typeof requestedModel === "string" ? requestedModel.trim() : "";
    const usableRequested =
        cleanRequested && !RETIRED_FREE_MODELS.has(cleanRequested)
            ? cleanRequested
            : "";

    const rawList = [
        usableRequested,
        defaultModel,
        ...fallbacks,
    ].filter(Boolean);

    return [...new Set(rawList)];
}

/**
 * Extracts and verifies a Firebase Auth Bearer token from the request headers.
 */
async function verifyFirebaseAuth(req, admin) {
    const authHeader = String(req.headers?.authorization || "").trim();
    if (!authHeader.startsWith("Bearer ")) {
        return { ok: false, reason: "missing_token" };
    }

    const idToken = authHeader.slice("Bearer ".length).trim();
    if (!idToken) {
        return { ok: false, reason: "missing_token" };
    }

    if (!admin || !Array.isArray(admin.apps) || admin.apps.length === 0) {
        return { ok: false, reason: "auth_unavailable" };
    }

    try {
        const decoded = await admin.auth().verifyIdToken(idToken);
        return { ok: true, uid: decoded.uid, decoded };
    } catch (_) {
        return { ok: false, reason: "invalid_token" };
    }
}

/**
 * Extracts assistant text cleanly from OpenAI / OpenRouter response payloads.
 */
function extractReplyText(payload) {
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    const message = choice?.message;
    if (typeof message?.content === "string") {
        return message.content.trim();
    }
    if (Array.isArray(message?.content)) {
        return message.content
            .map((part) => (typeof part?.text === "string" ? part.text : ""))
            .join("")
            .trim();
    }
    return "";
}

/**
 * Creates the Express handler for POST /ai/chat.
 */
function createAiChatHandler({
    admin,
    fetchFn = fetch,
    env = process.env,
} = {}) {
    const endpointUrl = (
        env.OPENROUTER_BASE_URL || DEFAULT_OPENROUTER_URL
    ).trim();

    return async function aiChatHandler(req, res) {
        const {
            messages: rawMessages,
            model: requestedModel,
            temperature,
            max_tokens: requestedMaxTokens,
            userApiKey,
        } = req.body || {};

        const validation = sanitizeMessages(rawMessages);
        if (validation.error) {
            return res.status(400).json({
                error: validation.error,
                code: "invalid_request",
            });
        }

        const cleanUserKey =
            typeof userApiKey === "string" ? userApiKey.trim() : "";
        const serverKey = String(env.OPENROUTER_API_KEY || "").trim();
        const apiKey = cleanUserKey || serverKey;

        if (!apiKey) {
            return res.status(503).json({
                error:
                    "AI assistant API key is not configured yet. Add OPENROUTER_API_KEY in Vercel or enter your own OpenRouter key in AI Assistant Settings.",
                code: "missing_api_key",
                retryable: false,
            });
        }

        // Protect the shared server key with Firebase Auth ID token verification.
        if (!cleanUserKey) {
            const authResult = await verifyFirebaseAuth(req, admin);
            if (!authResult.ok) {
                return res.status(401).json({
                    error:
                        "Please sign in to Worship Chat before using the cloud assistant.",
                    code: authResult.reason,
                    retryable: false,
                });
            }
        }

        const clampedTemp =
            typeof temperature === "number" && Number.isFinite(temperature)
                ? Math.min(2, Math.max(0, temperature))
                : 0.7;
        const clampedMaxTokens =
            typeof requestedMaxTokens === "number" &&
            Number.isFinite(requestedMaxTokens)
                ? Math.min(4096, Math.max(64, Math.round(requestedMaxTokens)))
                : 2048;

        const candidates = buildModelCandidates(requestedModel, env);
        let lastStatus = 502;
        let lastErrorMessage = "Failed to reach OpenRouter.";

        for (let i = 0; i < candidates.length; i++) {
            const candidateModel = candidates[i];
            try {
                const upstream = await fetchFn(endpointUrl, {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                        "Content-Type": "application/json",
                        "HTTP-Referer":
                            env.OPENROUTER_REFERER ||
                            "https://worshipchatnotification.vercel.app",
                        "X-Title":
                            env.OPENROUTER_APP_TITLE ||
                            "Worship Chat Assistant",
                    },
                    body: JSON.stringify({
                        model: candidateModel,
                        messages: validation.messages,
                        temperature: clampedTemp,
                        max_tokens: clampedMaxTokens,
                        reasoning: { effort: "low", exclude: true },
                    }),
                    signal:
                        typeof AbortSignal !== "undefined" &&
                        typeof AbortSignal.timeout === "function"
                            ? AbortSignal.timeout(45000)
                            : undefined,
                });

                const rawBody = await upstream.text();
                let parsed = null;
                try {
                    parsed = rawBody ? JSON.parse(rawBody) : null;
                } catch (_) {
                    parsed = null;
                }

                if (upstream.ok) {
                    const reply = extractReplyText(parsed);
                    if (!reply) {
                        lastStatus = 502;
                        lastErrorMessage =
                            "Upstream model returned an empty response.";
                        continue;
                    }
                    return res.status(200).json({
                        reply,
                        model: parsed?.model || candidateModel,
                        usage: parsed?.usage || null,
                        provider: "openrouter",
                    });
                }

                lastStatus = upstream.status || 502;
                lastErrorMessage =
                    parsed?.error?.message ||
                    parsed?.message ||
                    `Upstream returned HTTP ${lastStatus}`;

                const hasFallback = i < candidates.length - 1;
                if (hasFallback && FALLBACK_RETRY_STATUSES.has(lastStatus)) {
                    continue;
                }
                break;
            } catch (err) {
                lastStatus = err?.name === "TimeoutError" ? 504 : 502;
                lastErrorMessage = err?.message || "Upstream request failed.";
                if (i < candidates.length - 1) {
                    continue;
                }
            }
        }

        if (lastStatus === 429) {
            return res.status(429).json({
                error:
                    "Free OpenRouter rate/daily limit reached. Wait a moment or add your personal key in AI Assistant Settings.",
                code: "rate_limited",
                retryable: true,
                detail: lastErrorMessage,
            });
        }

        if (lastStatus === 401 || lastStatus === 403) {
            return res.status(401).json({
                error: "OpenRouter rejected the configured API key.",
                code: "invalid_api_key",
                retryable: false,
                detail: lastErrorMessage,
            });
        }

        return res.status(lastStatus >= 400 ? lastStatus : 502).json({
            error: lastErrorMessage,
            code: "upstream_error",
            retryable: lastStatus >= 500,
        });
    };
}

/**
 * Registers /ai/config and /ai/chat endpoints on the Express app.
 */
function registerAiRoutes(app, deps = {}) {
    const env = deps.env || process.env;
    app.get("/ai/config", (_req, res) => {
        const models = buildModelCandidates("", env);
        res.status(200).json({
            ok: true,
            provider: "openrouter",
            hasServerKey: Boolean(String(env.OPENROUTER_API_KEY || "").trim()),
            defaultModel: models[0] || DEFAULT_OPENROUTER_MODEL,
            fallbackModels: models.slice(1),
            requireFirebaseAuthForServerKey: true,
        });
    });

    app.post("/ai/chat", createAiChatHandler(deps));
}

module.exports = {
    DEFAULT_OPENROUTER_MODEL,
    DEFAULT_OPENROUTER_URL,
    sanitizeMessages,
    buildModelCandidates,
    verifyFirebaseAuth,
    createAiChatHandler,
    registerAiRoutes,
};
