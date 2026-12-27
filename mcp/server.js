"use strict";

const readline = require("readline");
const { createDemocracyClient } = require("../lib/democracy-client");
const { createStore, redactProfile, isProfileComplete } = require("../lib/store");
const { validateDraft } = require("../lib/draft-validator");
const { buildCivicDigest } = require("../lib/matcher");

const SERVER_INFO = {
  name: "civic-voice",
  version: "1.0.0",
};

const TOOLS = [
  {
    name: "civic_status",
    description:
      "Inspect your local Civic Voice setup: profile completeness (redacted PII), cached legislators, saved stances count, voice guide source, and recent history summary.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "civic_profile_set",
    description:
      "Save your real constituent profile locally (~/.civic-voice/profile.json, mode 0600, never committed to git). Never invent or guess personal details — always ask the user. Changing your address clears the cached legislator token.",
    inputSchema: {
      type: "object",
      properties: {
        first_name: { type: "string", maxLength: 60 },
        last_name: { type: "string", maxLength: 60 },
        email: { type: "string", maxLength: 200 },
        street: { type: "string", maxLength: 200 },
        city: { type: "string", maxLength: 100 },
        state: { type: "string", minLength: 2, maxLength: 2 },
        zip: { type: "string", maxLength: 10 },
        phone: { type: "string", maxLength: 30 },
        prefix: { type: "string", maxLength: 10 },
      },
    },
  },
  {
    name: "civic_legislators",
    description:
      "Look up US senators and representative via Democracy.io. Uses your saved profile address by default (caching the 6h address_token for up to 5h), or pass street/zip explicitly, or pass state alone to list a state's delegation.",
    inputSchema: {
      type: "object",
      properties: {
        street: { type: "string", maxLength: 200 },
        city: { type: "string", maxLength: 100 },
        zip: { type: "string", maxLength: 10 },
        state: { type: "string", minLength: 2, maxLength: 2 },
        refresh: { type: "boolean", description: "Force refresh cached legislators and address_token." },
      },
    },
  },
  {
    name: "civic_stance_add",
    description:
      "Save or update a personal policy stance in your local stance bank so your AI can spot matching Congress campaigns automatically.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short issue title, e.g. 'Right to Repair'" },
        position: { type: "string", description: "Your plain-English stance, e.g. 'Support national right-to-repair laws'" },
        topic: { type: "string", description: "Optional Democracy.io topic slug (from civic_topics)" },
        why: { type: "string", description: "Optional personal reason/story in your own words" },
        keywords: {
          type: "array",
          items: { type: "string" },
          description: "Optional keywords for campaign matching",
        },
        intensity: { type: "string", enum: ["low", "medium", "high"] },
      },
      required: ["title", "position"],
    },
  },
  {
    name: "civic_stance_list",
    description: "List all saved personal stances from your local stance bank.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "civic_stance_remove",
    description: "Remove a saved stance by id or exact title.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Stance id or exact title" },
      },
      required: ["id"],
    },
  },
  {
    name: "civic_topics",
    description: "Fetch trending topics people are writing to Congress about this week and official policy areas from Democracy.io.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "civic_campaigns",
    description: "List active Democracy.io campaigns. Optionally filter by topic slug.",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", maxLength: 80 },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      },
    },
  },
  {
    name: "civic_campaign_get",
    description: "Read a Democracy.io campaign's full text, metadata, and sample letter by slug.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", maxLength: 80 },
      },
      required: ["slug"],
    },
  },
  {
    name: "civic_digest",
    description:
      "Build a personalized 'too lazy to care' civic digest: matches live Democracy.io campaigns and trending topics against your saved stances, skipping campaigns you already prepared, sent, or skipped.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 30, description: "Max campaigns to return (default: 5)" },
        topic: { type: "string", maxLength: 80, description: "Optional topic slug filter" },
      },
    },
  },
  {
    name: "civic_prepare_message",
    description:
      "Validate and prepare a letter to your own US representative and senators via Democracy.io. This NEVER sends anything automatically: Democracy.io emails you a single-use 24h link, and delivery only happens after you open it, review it, and press Send. Pass dry_run=true to validate locally without calling prepare_message.",
    inputSchema: {
      type: "object",
      properties: {
        subject: { type: "string", maxLength: 200 },
        message: { type: "string", maxLength: 10000 },
        campaign_slug: { type: "string", maxLength: 80 },
        recipients: {
          type: "array",
          maxItems: 3,
          items: { type: "string", maxLength: 10 },
          description: "Optional bioguide_ids; defaults to all of your legislators",
        },
        dry_run: { type: "boolean", description: "Validate draft and show cleaned message without emailing a link" },
        force: { type: "boolean", description: "Bypass 14-day duplicate-send guard" },
        auto_clean: { type: "boolean", description: "Automatically strip leading greeting/trailing sign-off (default: true)" },
      },
    },
  },
  {
    name: "civic_history",
    description: "Inspect recent prepared/sent/skipped letters, or update an entry's status (e.g. mark a prepared letter as sent or skipped).",
    inputSchema: {
      type: "object",
      properties: {
        mark_id: { type: "string", description: "History entry id to update" },
        status: { type: "string", enum: ["prepared", "sent", "skipped"], description: "New status for mark_id" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max entries to return (default: 20)" },
      },
    },
  },
];

const RESOURCES = [
  {
    uri: "civic://status",
    name: "Civic Voice Status",
    description: "Redacted constituent profile completeness, legislator cache, stance count, and recent activity.",
    mimeType: "application/json",
  },
  {
    uri: "civic://stances",
    name: "Saved Policy Stances",
    description: "Local stance bank used to match Democracy.io campaigns and trending topics.",
    mimeType: "application/json",
  },
  {
    uri: "civic://voice-guide",
    name: "Personal Voice Guide",
    description: "Local voice.md or Pocket Cloud my-voice-pack.md used to preserve the user's natural tone.",
    mimeType: "text/markdown",
  },
  {
    uri: "civic://history",
    name: "Civic Voice History",
    description: "Log of prepared, sent, and skipped Democracy.io drafts.",
    mimeType: "application/json",
  },
];

const PROMPTS = [
  {
    name: "lazy-rant-to-congress",
    description: "Turn a casual rant or quick opinion into a short, authentic personal letter prepared via Democracy.io.",
    arguments: [
      {
        name: "rant",
        description: "The user's raw opinion, voice note, or one-sentence rant.",
        required: true,
      },
    ],
  },
  {
    name: "weekly-civic-digest",
    description: "Pull live Democracy.io campaigns matching the user's saved stances and shortlist 3 quick actions.",
    arguments: [],
  },
  {
    name: "civic-onboarding",
    description: "Run a quick 60-second setup collecting real constituent info and 3-5 core policy stances.",
    arguments: [],
  },
];

function extractCampaignList(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.campaigns)) return raw.campaigns;
  return [];
}

function buildStatus(store) {
  const profile = store.getProfile();
  const stances = store.listStances();
  const history = store.listHistory();
  const voice = store.readVoiceGuide();

  const statusCounts = { prepared: 0, sent: 0, skipped: 0 };
  for (const entry of history) {
    if (statusCounts[entry.status] !== undefined) statusCounts[entry.status]++;
  }

  return {
    dataDir: store.dataDir,
    profile: redactProfile(profile),
    stances_count: stances.length,
    stances_preview: stances.slice(0, 5).map((s) => ({ id: s.id, title: s.title, topic: s.topic, intensity: s.intensity })),
    voice_guide: {
      available: Boolean(voice.source),
      kind: voice.kind,
      source: voice.source,
      truncated: voice.truncated,
    },
    history: {
      total: history.length,
      counts: statusCounts,
      recent: history.slice(0, 5),
    },
    delivery_model:
      "Human-confirmed only via Democracy.io: prepare_message emails you a single-use 24h link; nothing is sent until you press Send.",
  };
}

function createMcpHandler({
  store = createStore(),
  client = createDemocracyClient(),
} = {}) {
  async function runTool(name, args = {}) {
    switch (name) {
      case "civic_status":
        return buildStatus(store);

      case "civic_profile_set": {
        const updated = store.setProfile(args);
        return {
          saved: true,
          profile: redactProfile(updated),
        };
      }

      case "civic_legislators": {
        if (args.state && !args.street && !args.zip) {
          return client.findLegislators({ state: args.state });
        }
        if (args.street && args.zip) {
          return client.findLegislators({ street: args.street, city: args.city, zip: args.zip });
        }
        const cached = await store.ensureFreshLegislators(client, { force: Boolean(args.refresh) });
        return {
          cached: !args.refresh,
          legislators: cached.legislators || [],
          token_fetched_at: cached.tokenFetchedAt || null,
          normalized_address: cached.normalizedAddress || null,
        };
      }

      case "civic_stance_add": {
        const saved = store.addStance(args);
        return { saved: true, stance: saved };
      }

      case "civic_stance_list": {
        const stances = store.listStances();
        return { count: stances.length, stances };
      }

      case "civic_stance_remove": {
        return store.removeStance(args.id);
      }

      case "civic_topics": {
        return client.listTopics();
      }

      case "civic_campaigns": {
        const raw = await client.listCampaigns({ topic: args.topic, limit: args.limit });
        const campaigns = extractCampaignList(raw);
        return { count: campaigns.length, campaigns };
      }

      case "civic_campaign_get": {
        return client.getCampaign(args.slug);
      }

      case "civic_digest": {
        const limit = args.limit || 5;
        const [topics, rawCampaigns] = await Promise.all([
          client.listTopics(),
          client.listCampaigns({ topic: args.topic, limit: 30 }),
        ]);
        const campaigns = extractCampaignList(rawCampaigns);
        const stances = store.listStances();
        const history = store.listHistory();
        const digest = buildCivicDigest({ topics, campaigns, stances, history, limit });
        return {
          stances_count: stances.length,
          ...digest,
          note: digest.hasStances
            ? "Shortlist of unactioned campaigns matching your stances. Ask the user which numbers to draft & prepare."
            : "No saved stances yet — showing trending campaigns instead. Ask the user for 3-5 opinions to personalize future digests.",
        };
      }

      case "civic_prepare_message": {
        const profile = store.getProfile();
        const history = store.listHistory();
        const campaignSlug = args.campaign_slug ? String(args.campaign_slug).trim() : "";
        let campaign = null;

        if (campaignSlug) {
          campaign = await client.getCampaign(campaignSlug);
        }

        const validation = validateDraft({
          profile,
          subject: args.subject,
          message: args.message,
          campaign,
          campaign_slug: campaignSlug || null,
          recipients: args.recipients || null,
          history,
          force: Boolean(args.force),
          autoClean: args.auto_clean !== false,
        });

        if (!validation.ok) {
          throw new Error(validation.errors.join(" | "));
        }

        const finalMessage = validation.cleanedMessage;
        const finalSubject = args.subject ? String(args.subject).trim() : campaign && campaign.letter ? campaign.letter.subject : undefined;

        if (args.dry_run) {
          return {
            dry_run: true,
            valid: true,
            warnings: validation.warnings,
            subject: finalSubject || null,
            campaign_slug: campaignSlug || null,
            message: finalMessage || null,
            recipients: args.recipients || (profile.cachedLegislators && profile.cachedLegislators.legislators
              ? profile.cachedLegislators.legislators.map((l) => l.bioguide_id)
              : null),
            next_step: "Dry run passed. Re-run without dry_run after user confirmation to email the Democracy.io review link.",
          };
        }

        const cached = await store.ensureFreshLegislators(client);
        const targetRecipients =
          Array.isArray(args.recipients) && args.recipients.length > 0
            ? args.recipients
            : undefined;

        const apiRes = await client.prepareMessage({
          address_token: cached.address_token,
          first_name: profile.first_name,
          last_name: profile.last_name,
          email: profile.email,
          phone: profile.phone || undefined,
          prefix: profile.prefix || undefined,
          recipients: targetRecipients,
          subject: finalSubject,
          message: finalMessage || undefined,
          campaign_slug: campaignSlug || undefined,
        });

        const loggedRecipients =
          targetRecipients ||
          (Array.isArray(cached.legislators) ? cached.legislators.map((l) => l.bioguide_id) : []);

        const historyEntry = store.recordHistory({
          status: "prepared",
          campaign_slug: campaignSlug || null,
          subject: finalSubject || (campaign && campaign.title) || "Letter to Congress",
          recipients: loggedRecipients,
          messagePreview: finalMessage || (campaign && campaign.letter && campaign.letter.text) || "",
          deliveryNote: "Prepared via Democracy.io MCP — awaiting human click on 24h email link.",
        });

        return {
          prepared: true,
          sent: false,
          warnings: validation.warnings,
          history_entry: historyEntry,
          democracy_io: apiRes,
          next_step:
            "Check your email for the single-use Democracy.io review link (valid for 24 hours). Review the message and press Send — nothing is delivered until you do.",
        };
      }

      case "civic_history": {
        if (args.mark_id) {
          if (!args.status) throw new Error("status is required when mark_id is provided.");
          const updated = store.updateHistoryStatus(args.mark_id, args.status);
          if (!updated) throw new Error(`History entry not found: ${args.mark_id}`);
          return { updated: true, entry: updated };
        }
        const entries = store.listHistory({ limit: args.limit || 20 });
        return { count: entries.length, entries };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  function readResource(uri) {
    if (uri === "civic://status") {
      return { uri, mimeType: "application/json", text: JSON.stringify(buildStatus(store), null, 2) };
    }
    if (uri === "civic://stances") {
      return { uri, mimeType: "application/json", text: JSON.stringify(store.listStances(), null, 2) };
    }
    if (uri === "civic://voice-guide") {
      const voice = store.readVoiceGuide();
      const text = voice.source
        ? voice.text
        : "# No Voice Guide Configured\n\nAdd `~/.civic-voice/voice.md` (or build Pocket Cloud's `my-voice-pack.md`) to customize your letter tone.";
      return { uri, mimeType: "text/markdown", text };
    }
    if (uri === "civic://history") {
      return { uri, mimeType: "application/json", text: JSON.stringify(store.listHistory({ limit: 50 }), null, 2) };
    }
    throw new Error(`Unknown resource URI: ${uri}`);
  }

  function getPrompt(name, args = {}) {
    if (name === "lazy-rant-to-congress") {
      const rant = String(args.rant || "").trim();
      return {
        description: "Turn a raw opinion into a short, authentic letter prepared via Democracy.io.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "Use the civic-voice workflow to turn my opinion below into a crisp, authentic constituent letter to my US representative and senators via Democracy.io:",
                rant ? `\nMy raw opinion: "${rant}"` : "",
                "\nSteps: (1) check civic_status (ask me for real details if incomplete — never guess PII); (2) read civic://voice-guide if available; (3) draft a short personal letter with NO greeting and NO signature; (4) show me the draft + recipients for a quick OK; (5) call civic_prepare_message and remind me to click the 24h email link.",
              ].join(""),
            },
          },
        ],
      };
    }
    if (name === "weekly-civic-digest") {
      return {
        description: "Pull a stance-matched shortlist of Democracy.io campaigns.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: "Run my weekly civic digest using civic_digest. Present a tight shortlist of up to 3 unactioned campaigns matching my saved stances (or trending topics if I have no stances yet), and ask me which numbers to draft and prepare via Democracy.io.",
            },
          },
        ],
      };
    }
    if (name === "civic-onboarding") {
      return {
        description: "60-second Civic Voice setup.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: "Help me set up Civic Voice in 60 seconds. Check civic_status, ask for my real name, email, and US home address so you can save my profile and look up my legislators (never invent personal info), then ask me for 3-5 issues I care about and save them with civic_stance_add.",
            },
          },
        ],
      };
    }
    throw new Error(`Unknown prompt: ${name}`);
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return null;
    const { id, method, params } = msg;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    try {
      if (method === "initialize") {
        const protocolVersion = (params && params.protocolVersion) || "2024-11-05";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: SERVER_INFO,
          },
        };
      }
      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }
      if (method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
      }
      if (method === "tools/call") {
        const toolName = params && params.name;
        const toolArgs = (params && params.arguments) || {};
        try {
          const result = await runTool(toolName, toolArgs);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
              isError: false,
            },
          };
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ error: err.message }, null, 2) }],
              isError: true,
            },
          };
        }
      }
      if (method === "resources/list") {
        return { jsonrpc: "2.0", id, result: { resources: RESOURCES } };
      }
      if (method === "resources/read") {
        const uri = params && params.uri;
        return { jsonrpc: "2.0", id, result: { contents: [readResource(uri)] } };
      }
      if (method === "prompts/list") {
        return { jsonrpc: "2.0", id, result: { prompts: PROMPTS } };
      }
      if (method === "prompts/get") {
        const promptName = params && params.name;
        const promptArgs = (params && params.arguments) || {};
        return { jsonrpc: "2.0", id, result: getPrompt(promptName, promptArgs) };
      }
      if (id !== undefined) {
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
      }
      return null;
    } catch (err) {
      if (id !== undefined) {
        return { jsonrpc: "2.0", id, error: { code: -32603, message: err.message } };
      }
      return null;
    }
  }

  return {
    TOOLS,
    RESOURCES,
    PROMPTS,
    runTool,
    readResource,
    getPrompt,
    handleMessage,
    isProfileComplete,
  };
}

function startStdioServer({
  store = createStore(),
  client = createDemocracyClient(),
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const handler = createMcpHandler({ store, client });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    const response = await handler.handleMessage(msg);
    if (response) {
      output.write(JSON.stringify(response) + "\n");
    }
  });

  return { handler, rl };
}

module.exports = {
  SERVER_INFO,
  TOOLS,
  RESOURCES,
  PROMPTS,
  createMcpHandler,
  startStdioServer,
};
