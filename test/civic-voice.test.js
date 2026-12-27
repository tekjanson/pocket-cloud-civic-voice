"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { parseSseMessages, parseRpcBody, createDemocracyClient } = require("../lib/democracy-client");
const { createStore, isProfileComplete, isTokenFresh, redactProfile } = require("../lib/store");
const { validateDraft } = require("../lib/draft-validator");
const { buildCivicDigest } = require("../lib/matcher");
const { createMcpHandler } = require("../mcp/server");

const REPO_ROOT = path.resolve(__dirname, "..");

function makeTmpDir(prefix = "civic-voice-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeProfile() {
  return {
    first_name: "Alice",
    last_name: "Mercer",
    email: "alice.mercer@proton.me",
    street: "742 Evergreen Terrace",
    city: "Cambridge",
    state: "MA",
    zip: "02138",
  };
}

describe("democracy-client", () => {
  it("parses SSE event-stream responses and direct JSON responses", () => {
    const sse = [
      "event: message",
      'data: {"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"{\\"ok\\":true}"}]}}',
      "",
      "",
    ].join("\r\n");

    const parsed = parseSseMessages(sse);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].id, 7);

    const picked = parseRpcBody(sse, "text/event-stream", 7);
    assert.equal(picked.result.content[0].text, '{"ok":true}');

    const jsonPicked = parseRpcBody('{"jsonrpc":"2.0","id":3,"result":{"hello":"world"}}', "application/json", 3);
    assert.equal(jsonPicked.result.hello, "world");
  });

  it("handles mocked fetch calls for all 5 Democracy.io tools and strips empty optional fields", async () => {
    const seen = [];
    const client = createDemocracyClient({
      endpoint: "https://democracy.io/mcp",
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        seen.push({ url, headers: init.headers, body });
        const toolName = body.params && body.params.name;
        const payload =
          toolName === "find_legislators"
            ? { structuredContent: { legislators: [{ bioguide_id: "M000133", name: "Sen. Ed Markey" }], address_token: "tok-123" } }
            : toolName === "list_topics"
              ? { content: [{ type: "text", text: JSON.stringify({ trending_this_week: [{ slug: "health", name: "Health", people: 12 }] }) }] }
              : toolName === "list_campaigns"
                ? { structuredContent: { campaigns: [{ slug: "repair-now", title: "Right to Repair" }] } }
                : toolName === "get_campaign"
                  ? { structuredContent: { slug: "repair-now", title: "Right to Repair", letter: { subject: "Repair", text: "Hello [NAME]" } } }
                  : { structuredContent: { ok: true, status: "check_email" } };

        const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: payload })}\n\n`;
        return {
          ok: true,
          status: 200,
          headers: { get: () => "text/event-stream" },
          text: async () => sse,
        };
      },
    });

    const reps = await client.findLegislators({ street: "742 Evergreen Terrace", zip: "02138" });
    assert.equal(reps.address_token, "tok-123");

    const topics = await client.listTopics();
    assert.equal(topics.trending_this_week[0].slug, "health");

    const campaigns = await client.listCampaigns({ topic: "health", limit: 3 });
    assert.equal(campaigns.campaigns[0].slug, "repair-now");

    const campaign = await client.getCampaign("repair-now");
    assert.equal(campaign.slug, "repair-now");

    const prepared = await client.prepareMessage({
      address_token: "tok-123",
      first_name: "Alice",
      last_name: "Mercer",
      email: "alice.mercer@proton.me",
      phone: "",
      subject: "Support Repair",
      message: "Please support right to repair.",
    });
    assert.equal(prepared.status, "check_email");

    const prepareCall = seen.find((s) => s.body.params.name === "prepare_message");
    assert.equal("phone" in prepareCall.body.params.arguments, false);
    assert.equal(prepareCall.headers.Accept, "application/json, text/event-stream");
  });

  it("throws when MCP tool returns isError: true", async () => {
    const client = createDemocracyClient({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          text: async () =>
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { isError: true, content: [{ type: "text", text: "Rate limited" }] },
            }),
        };
      },
    });
    await assert.rejects(() => client.listTopics(), /Rate limited/);
  });
});

describe("store", () => {
  it("writes 0600 files, rejects placeholders, invalidates cache on address change, and supports stances/history/voice", async () => {
    const dir = makeTmpDir();
    const fallbackVoice = path.join(dir, "my-voice-pack.md");
    fs.writeFileSync(fallbackVoice, "# Fallback Voice\nKeep it friendly.", "utf8");

    const store = createStore({ dataDir: dir, pocketCloudVoicePackPath: fallbackVoice });
    store.setProfile({ first_name: "John", last_name: "Doe", email: "test@example.com", street: "123 Main St", zip: "12345" });
    assert.equal(isProfileComplete(store.getProfile()), false);

    store.setProfile(makeFakeProfile());
    assert.equal(isProfileComplete(store.getProfile()), true);

    const mode = fs.statSync(store.profilePath).mode & 0o777;
    assert.equal(mode, 0o600);

    const redacted = redactProfile(store.getProfile());
    assert.equal(redacted.email.includes("alice.mercer"), false);
    assert.equal(redacted.street.startsWith("***"), true);

    let lookupCalls = 0;
    const mockClient = {
      async findLegislators() {
        lookupCalls++;
        return { address_token: `tok-${lookupCalls}`, legislators: [{ bioguide_id: "M000133", name: "Sen. Markey" }] };
      },
    };
    const first = await store.ensureFreshLegislators(mockClient);
    assert.equal(first.address_token, "tok-1");
    assert.equal(isTokenFresh(store.getProfile()), true);

    const second = await store.ensureFreshLegislators(mockClient);
    assert.equal(second.address_token, "tok-1");
    assert.equal(lookupCalls, 1);

    // Changing street invalidates cache
    store.setProfile({ street: "800 Massachusetts Ave" });
    assert.equal(isTokenFresh(store.getProfile()), false);
    const third = await store.ensureFreshLegislators(mockClient);
    assert.equal(third.address_token, "tok-2");
    assert.equal(lookupCalls, 2);

    // Stances CRUD
    const s1 = store.addStance({ title: "Right to Repair", position: "Support repair laws", keywords: ["repair", "warranty"], intensity: "high" });
    assert.equal(store.listStances().length, 1);
    assert.equal(store.removeStance(s1.id).removed, true);
    assert.equal(store.listStances().length, 0);

    // History CRUD
    const h = store.recordHistory({ status: "prepared", campaign_slug: "abc", subject: "Hello" });
    assert.equal(store.updateHistoryStatus(h.id, "sent").status, "sent");
    assert.equal(store.listHistory()[0].status, "sent");

    // Voice guide fallback -> local override
    assert.equal(store.readVoiceGuide().kind, "pocket-cloud-voice-pack");
    fs.writeFileSync(store.localVoicePath, "# Local Voice\nBe concise.", "utf8");
    assert.equal(store.readVoiceGuide().kind, "local-voice-md");

    // Democracy.io matches[] envelope unwrapping
    const matchClient = {
      async findLegislators() {
        return {
          matches: [
            {
              address: "800 Massachusetts Ave, Cambridge MA 02139",
              district: "MA-7",
              address_token: "tok-match-99",
              legislators: [{ bioguide_id: "P000617", name: "Rep. Ayanna Pressley" }],
            },
          ],
        };
      },
    };
    const unwrapped = await store.ensureFreshLegislators(matchClient, { force: true });
    assert.equal(unwrapped.address_token, "tok-match-99");
    assert.equal(unwrapped.district, "MA-7");
    assert.equal(unwrapped.normalizedAddress, "800 Massachusetts Ave, Cambridge MA 02139");
    assert.equal(unwrapped.legislators[0].bioguide_id, "P000617");

    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("draft-validator", () => {
  it("strips greetings/sign-offs, enforces placeholders, length limits, and 14-day duplicate guard", () => {
    const profile = makeFakeProfile();

    const cleanRes = validateDraft({
      profile,
      subject: "Protect repair rights",
      message: "Dear Senator Markey,\n\nI fix my own gear and want repair laws.\n\nSincerely,\nAlice Mercer",
    });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.cleanedMessage, "I fix my own gear and want repair laws.");
    assert.equal(cleanRes.warnings.length, 2);

    const missingPlaceholder = validateDraft({
      profile,
      campaign_slug: "fix-it",
      campaign: { letter: { text: "Please support [BILL NUMBER] for [OFFICE]." } },
      message: "Please support this bill for my state.",
    });
    assert.equal(missingPlaceholder.ok, false);
    assert.match(missingPlaceholder.errors[0], /\[BILL NUMBER\]/);

    const okPlaceholder = validateDraft({
      profile,
      campaign_slug: "fix-it",
      campaign: { letter: { text: "Please support [BILL NUMBER] for [OFFICE]." } },
      message: "Please support [BILL NUMBER] for [OFFICE]. It matters to my shop.",
    });
    assert.equal(okPlaceholder.ok, true);

    const dup = validateDraft({
      profile,
      campaign_slug: "fix-it",
      history: [{ id: "1", status: "prepared", campaign_slug: "fix-it", createdAt: new Date().toISOString() }],
    });
    assert.equal(dup.ok, false);
    assert.match(dup.errors[0], /Duplicate send guard/);

    const forced = validateDraft({
      profile,
      campaign_slug: "fix-it",
      history: [{ id: "1", status: "prepared", campaign_slug: "fix-it", createdAt: new Date().toISOString() }],
      force: true,
    });
    assert.equal(forced.ok, true);
    assert.equal(forced.warnings.length, 1);

    const tooLong = validateDraft({
      profile,
      subject: "a".repeat(201),
      message: "hi",
    });
    assert.equal(tooLong.ok, false);
  });
});

describe("matcher", () => {
  it("scores campaigns against stances, skips seen history, and handles 0 stances", () => {
    const topics = {
      trending_this_week: [
        { slug: "health", name: "Health", people: 20 },
        { slug: "science-technology-communications", name: "Science, Technology, Communications", people: 15 },
      ],
    };
    const campaigns = [
      { slug: "seen-one", title: "Privacy reform", summary: "Stop warrantless surveillance", topic: "science-technology-communications", letters_sent: 50 },
      { slug: "fresh-privacy", title: "Fix FISA privacy", summary: "Require warrants for digital privacy searches", topic: "science-technology-communications", letters_sent: 10 },
      { slug: "other-one", title: "Farm subsidies", summary: "Corn price floors", topic: "agriculture-and-food", letters_sent: 99 },
    ];
    const history = [{ id: "h1", status: "skipped", campaign_slug: "seen-one" }];

    const empty = buildCivicDigest({ topics, campaigns, stances: [], history, limit: 3 });
    assert.equal(empty.hasStances, false);
    assert.equal(empty.skippedCount, 1);
    assert.equal(empty.fallbackTrendingCampaigns[0].slug, "other-one");

    const matched = buildCivicDigest({
      topics,
      campaigns,
      stances: [{ id: "privacy", title: "Digital Privacy", position: "Require warrants", topic: "science-technology-communications", keywords: ["fisa", "warrant"], intensity: "high" }],
      history,
      limit: 3,
    });
    assert.equal(matched.hasStances, true);
    assert.equal(matched.skippedCount, 1);
    assert.equal(matched.matchedCampaigns.length, 1);
    assert.equal(matched.matchedCampaigns[0].slug, "fresh-privacy");
  });
});

describe("mcp/server", () => {
  it("handles initialize, tools, resources, prompts, dry_run prepare, and history", async () => {
    const dir = makeTmpDir();
    const store = createStore({ dataDir: dir, pocketCloudVoicePackPath: path.join(dir, "missing.md") });
    const mockClient = {
      async findLegislators() {
        return { address_token: "tok-mcp", legislators: [{ bioguide_id: "M000133", name: "Sen. Markey" }] };
      },
      async listTopics() {
        return { trending_this_week: [{ slug: "science-technology-communications", name: "Science, Technology, Communications", people: 30 }] };
      },
      async listCampaigns() {
        return { campaigns: [{ slug: "right-to-repair", title: "Right to Repair Act", summary: "Let people fix phones", topic: "science-technology-communications", letters_sent: 12 }] };
      },
      async getCampaign(slug) {
        return { slug, title: "Right to Repair Act", letter: { subject: "Repair", text: "Support repair rights." } };
      },
      async prepareMessage() {
        throw new Error("prepareMessage must not be called in dry_run test");
      },
    };

    const handler = createMcpHandler({ store, client: mockClient });

    const init = await handler.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(init.result.serverInfo.name, "civic-voice");

    const toolsList = await handler.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(toolsList.result.tools.length, 12);

    const resourcesList = await handler.handleMessage({ jsonrpc: "2.0", id: 3, method: "resources/list" });
    assert.equal(resourcesList.result.resources.length, 4);

    const promptsList = await handler.handleMessage({ jsonrpc: "2.0", id: 4, method: "prompts/list" });
    assert.equal(promptsList.result.prompts.length, 3);

    await handler.handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "civic_profile_set", arguments: makeFakeProfile() } });
    await handler.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "civic_stance_add", arguments: { title: "Repair", position: "Let people repair phones", keywords: ["repair"] } },
    });

    const digest = await handler.handleMessage({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "civic_digest", arguments: {} } });
    const digestData = JSON.parse(digest.result.content[0].text);
    assert.equal(digestData.matchedCampaigns[0].slug, "right-to-repair");

    const dryRun = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "civic_prepare_message",
        arguments: {
          subject: "Right to Repair",
          message: "Dear Representative,\n\nI want to fix my own devices.\n\nSincerely,\nAlice",
          dry_run: true,
        },
      },
    });
    const dryData = JSON.parse(dryRun.result.content[0].text);
    assert.equal(dryData.valid, true);
    assert.equal(dryData.message, "I want to fix my own devices.");

    const voiceRes = await handler.handleMessage({ jsonrpc: "2.0", id: 9, method: "resources/read", params: { uri: "civic://voice-guide" } });
    assert.match(voiceRes.result.contents[0].text, /No Voice Guide Configured/);

    const promptRes = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "prompts/get",
      params: { name: "lazy-rant-to-congress", arguments: { rant: "Junk fees are wild" } },
    });
    assert.match(promptRes.result.messages[0].content.text, /Junk fees are wild/);

    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("bin/civic-voice CLI", () => {
  it("runs status, stance add/list/remove, and install --dry-run in isolated temp dirs", () => {
    const dir = makeTmpDir();
    const env = { ...process.env, CIVIC_VOICE_DIR: dir };
    const cli = path.join(REPO_ROOT, "bin", "civic-voice.js");

    const status = JSON.parse(execFileSync(process.execPath, [cli, "status", "--json"], { env, encoding: "utf8" }));
    assert.equal(status.profile.complete, false);

    const added = JSON.parse(
      execFileSync(process.execPath, [cli, "stance", "add", "--title", "Junk Fees", "--position", "Ban hidden fees", "--json"], {
        env,
        encoding: "utf8",
      })
    );
    assert.equal(added.saved, true);

    const listed = JSON.parse(execFileSync(process.execPath, [cli, "stance", "list", "--json"], { env, encoding: "utf8" }));
    assert.equal(listed.count, 1);

    const removed = JSON.parse(execFileSync(process.execPath, [cli, "stance", "remove", added.stance.id, "--json"], { env, encoding: "utf8" }));
    assert.equal(removed.removed, true);

    const mcpCfg = path.join(dir, "mcp_config.json");
    const skillsCfg = path.join(dir, "skills.json");
    const install = JSON.parse(
      execFileSync(
        process.execPath,
        [cli, "install", "--harness", "agy", "--dry-run", "--mcp-config", mcpCfg, "--skills-config", skillsCfg, "--json"],
        { env, encoding: "utf8" }
      )
    );
    assert.equal(install.ok, true);
    assert.equal(fs.existsSync(mcpCfg), false);
    assert.equal(fs.existsSync(skillsCfg), false);

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
