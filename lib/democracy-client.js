"use strict";

const DEFAULT_ENDPOINT = "https://democracy.io/mcp";
const DEFAULT_TIMEOUT_MS = 20000;

function parseSseMessages(bodyText) {
  const messages = [];
  const normalized = String(bodyText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blocks = normalized.split("\n\n");

  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (!dataLines.length) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      messages.push(JSON.parse(payload));
    } catch {
      // Ignore non-JSON keepalive or comment frames
    }
  }

  return messages;
}

function parseRpcBody(bodyText, contentType, expectedId) {
  const ct = String(contentType || "").toLowerCase();
  const raw = String(bodyText || "").trim();
  if (!raw) {
    throw new Error("Democracy.io MCP returned an empty response body.");
  }

  let messages = [];
  if (ct.includes("text/event-stream") || raw.startsWith("event:") || raw.startsWith("data:")) {
    messages = parseSseMessages(raw);
    if (!messages.length) {
      throw new Error("Could not parse any JSON-RPC message from Democracy.io SSE stream.");
    }
  } else {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON response from Democracy.io MCP: ${err.message}`);
    }
    messages = Array.isArray(parsed) ? parsed : [parsed];
  }

  if (expectedId !== undefined) {
    const match = messages.find((m) => m && m.id === expectedId);
    if (match) return match;
  }
  return messages[messages.length - 1];
}

function extractToolResult(result) {
  if (!result || typeof result !== "object") {
    return result;
  }
  const content = Array.isArray(result.content) ? result.content : [];
  const textEntry = content.find((c) => c && c.type === "text" && typeof c.text === "string");
  const rawText = textEntry ? textEntry.text : "";

  if (result.isError) {
    throw new Error(rawText || "Democracy.io MCP tool call failed.");
  }

  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    return result.structuredContent;
  }

  if (rawText) {
    try {
      return JSON.parse(rawText);
    } catch {
      return rawText;
    }
  }

  return result;
}

function stripEmpty(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && v.trim() === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out;
}

function createDemocracyClient({
  endpoint = process.env.DEMOCRACY_IO_MCP_URL || DEFAULT_ENDPOINT,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is unavailable; Node >= 18 or a custom fetchImpl is required.");
  }

  let nextId = 1;

  async function rpc(method, params = {}) {
    const id = nextId++;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params,
        }),
        signal: controller ? controller.signal : undefined,
      });

      const bodyText = await res.text();
      if (!res.ok) {
        const snippet = bodyText.slice(0, 240).replace(/\s+/g, " ").trim();
        throw new Error(`Democracy.io MCP HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`);
      }

      const contentType = res.headers && typeof res.headers.get === "function" ? res.headers.get("content-type") : "";
      const message = parseRpcBody(bodyText, contentType, id);
      if (message && message.error) {
        const code = message.error.code !== undefined ? ` (${message.error.code})` : "";
        throw new Error(`Democracy.io MCP error${code}: ${message.error.message || JSON.stringify(message.error)}`);
      }
      return message ? message.result : null;
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error(`Democracy.io MCP request timed out after ${timeoutMs}ms (${method}).`);
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function callTool(name, args = {}) {
    const result = await rpc("tools/call", {
      name,
      arguments: stripEmpty(args),
    });
    return extractToolResult(result);
  }

  return {
    endpoint,
    rpc,
    callTool,
    async initialize() {
      return rpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "pocket-cloud-civic-voice", version: "1.0.0" },
      });
    },
    async listTools() {
      const result = await rpc("tools/list", {});
      return Array.isArray(result && result.tools) ? result.tools : [];
    },
    async findLegislators({ street, city, zip, state } = {}) {
      if (state && !street && !zip) {
        return callTool("find_legislators", { state: String(state).trim().toUpperCase() });
      }
      return callTool("find_legislators", { street, city, zip, state });
    },
    async listTopics() {
      return callTool("list_topics", {});
    },
    async listCampaigns({ topic, limit } = {}) {
      return callTool("list_campaigns", { topic, limit });
    },
    async getCampaign(slug) {
      if (!slug || !String(slug).trim()) {
        throw new Error("Campaign slug is required.");
      }
      return callTool("get_campaign", { slug: String(slug).trim() });
    },
    async prepareMessage({
      address_token,
      first_name,
      last_name,
      email,
      recipients,
      subject,
      message,
      campaign_slug,
      phone,
      prefix,
    } = {}) {
      const payload = stripEmpty({
        address_token,
        first_name,
        last_name,
        email,
        recipients,
        subject,
        message,
        campaign_slug,
        phone,
        prefix,
      });
      return callTool("prepare_message", payload);
    },
  };
}

module.exports = {
  DEFAULT_ENDPOINT,
  parseSseMessages,
  parseRpcBody,
  extractToolResult,
  createDemocracyClient,
};
