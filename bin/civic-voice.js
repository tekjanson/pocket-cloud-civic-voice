#!/usr/bin/env node
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { createDemocracyClient } = require("../lib/democracy-client");
const { createStore, redactProfile } = require("../lib/store");
const { validateDraft } = require("../lib/draft-validator");
const { buildCivicDigest } = require("../lib/matcher");

const REPO_ROOT = path.resolve(__dirname, "..");

function parseFlag(args, flag, fallback = "") {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return fallback;
}

function hasFlag(args, flag) {
  return args.includes(flag);
}

function printHelp() {
  console.log(`civic-voice — Talk to your AI, make your opinions count via Democracy.io

Usage:
  civic-voice status [--json]
  civic-voice init [--first-name X --last-name Y --email E --street S --city C --state ST --zip Z] [--phone P] [--prefix X]
  civic-voice reps [--state XX] [--refresh] [--json]
  civic-voice topics [--json]
  civic-voice campaigns [--topic SLUG] [--limit N] [--json]
  civic-voice campaign <slug> [--json]
  civic-voice stance list [--json]
  civic-voice stance add --title "..." --position "..." [--topic SLUG] [--why "..."] [--keywords a,b] [--intensity low|medium|high]
  civic-voice stance remove <id>
  civic-voice digest [--topic SLUG] [--limit N] [--json]
  civic-voice prepare [--subject "..." --message "..." | --campaign SLUG] [--recipients A,B] [--dry-run] [--force] [--json]
  civic-voice history [--limit N] [--mark ID --status prepared|sent|skipped] [--json]
  civic-voice install [--harness agy|claude|codex|all] [--mcp-only] [--dry-run] [--mcp-config PATH] [--skills-config PATH]

All personal info is stored locally at ~/.civic-voice/ (mode 0600, never in git).
Override data dir with CIVIC_VOICE_DIR.
Democracy.io always emails a single-use 24h link — nothing is sent until you press Send.`);
}

function extractCampaignList(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.campaigns)) return raw.campaigns;
  return [];
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function readJsonFile(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return fallback;
  return JSON.parse(raw);
}

async function promptLine(rl, label, current = "") {
  return new Promise((resolve) => {
    const suffix = current ? ` [${current}]` : "";
    rl.question(`${label}${suffix}: `, (answer) => {
      const trimmed = String(answer || "").trim();
      resolve(trimmed || current);
    });
  });
}

function installMcpIntoJson(configPath, entry, dryRun, label, quiet = false) {
  const cfg = readJsonFile(configPath, {});
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw new Error(`Unexpected JSON structure in ${configPath}`);
  }
  if (!cfg.mcpServers || typeof cfg.mcpServers !== "object" || Array.isArray(cfg.mcpServers)) {
    cfg.mcpServers = {};
  }
  const prev = cfg.mcpServers["civic-voice"];
  const already =
    prev &&
    prev.command === entry.command &&
    Array.isArray(prev.args) &&
    prev.args.length === entry.args.length &&
    prev.args.every((v, i) => v === entry.args[i]);

  if (already) {
    if (!quiet) console.log(`[civic-voice] ${label} MCP 'civic-voice' already up-to-date (${configPath}).`);
    return { updated: false, path: configPath };
  }
  if (dryRun) {
    if (!quiet) console.log(`[civic-voice] [dry-run] Would register 'civic-voice' in ${configPath}`);
    return { updated: true, dryRun: true, path: configPath };
  }
  cfg.mcpServers["civic-voice"] = entry;
  writeJsonAtomic(configPath, cfg);
  if (!quiet) console.log(`[civic-voice] Registered 'civic-voice' MCP in ${configPath}.`);
  return { updated: true, path: configPath };
}

function installSkillsPath(skillsConfigPath, skillsDir, dryRun, quiet = false) {
  const cfg = readJsonFile(skillsConfigPath, { entries: [] });
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw new Error(`Unexpected JSON structure in ${skillsConfigPath}`);
  }
  if (!Array.isArray(cfg.entries)) cfg.entries = [];

  if (cfg.entries.some((e) => e && e.path === skillsDir)) {
    if (!quiet) console.log(`[civic-voice] Skills path already registered in ${skillsConfigPath}.`);
    return { updated: false, path: skillsConfigPath };
  }
  if (dryRun) {
    if (!quiet) console.log(`[civic-voice] [dry-run] Would register skills path '${skillsDir}' in ${skillsConfigPath}`);
    return { updated: true, dryRun: true, path: skillsConfigPath };
  }
  cfg.entries.push({ path: skillsDir });
  writeJsonAtomic(skillsConfigPath, cfg);
  if (!quiet) console.log(`[civic-voice] Registered skills path '${skillsDir}' in ${skillsConfigPath}.`);
  return { updated: true, path: skillsConfigPath };
}

function installCodexToml(codexCfgPath, serverPath, dryRun, quiet = false) {
  const existing = fs.existsSync(codexCfgPath) ? fs.readFileSync(codexCfgPath, "utf8") : "";
  const sectionHeader = "[mcp_servers.civic-voice]";
  const escapedPath = serverPath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const block = `${sectionHeader}\ncommand = "node"\nargs = ["${escapedPath}"]\n`;

  if (existing.includes(sectionHeader) && existing.includes(serverPath)) {
    if (!quiet) console.log(`[civic-voice] Codex MCP 'civic-voice' already up-to-date (${codexCfgPath}).`);
    return { updated: false, path: codexCfgPath };
  }
  if (dryRun) {
    if (!quiet) console.log(`[civic-voice] [dry-run] Would register ${sectionHeader} in ${codexCfgPath}`);
    return { updated: true, dryRun: true, path: codexCfgPath };
  }
  let nextText;
  if (existing.includes(sectionHeader)) {
    nextText = existing.replace(/\[mcp_servers\.civic-voice\][\s\S]*?(?=\n\[|\s*$)/, block.trimEnd());
  } else {
    nextText = (existing.trimEnd() ? existing.trimEnd() + "\n\n" : "") + block;
  }
  fs.mkdirSync(path.dirname(codexCfgPath), { recursive: true });
  const tmp = `${codexCfgPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, nextText.endsWith("\n") ? nextText : nextText + "\n", "utf8");
  fs.renameSync(tmp, codexCfgPath);
  if (!quiet) console.log(`[civic-voice] Registered Codex MCP 'civic-voice' in ${codexCfgPath}.`);
  return { updated: true, path: codexCfgPath };
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || "help";
  const asJson = hasFlag(args, "--json");

  if (cmd === "help" || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  const store = createStore();
  const client = createDemocracyClient();

  if (cmd === "status") {
    const profile = redactProfile(store.getProfile());
    const stances = store.listStances();
    const history = store.listHistory();
    const voice = store.readVoiceGuide();
    const summary = { dataDir: store.dataDir, profile, stances_count: stances.length, voice_guide: { available: Boolean(voice.source), source: voice.source, kind: voice.kind }, history_count: history.length };
    if (asJson) return console.log(JSON.stringify(summary, null, 2));

    console.log(`Civic Voice Status (${store.dataDir})`);
    console.log(`  Profile    : ${profile.complete ? "Complete" : "Incomplete"}`);
    if (profile.first_name || profile.last_name) {
      console.log(`  Name/Email : ${profile.first_name || ""} ${profile.last_name || ""} <${profile.email || "unset"}>`);
    }
    if (profile.street || profile.zip) {
      console.log(`  Address    : ${profile.street || ""}, ${profile.city || ""} ${profile.state || ""} ${profile.zip || ""}`.trim());
    }
    console.log(`  Reps Cache : ${profile.legislator_cache.count} legislators (token fresh: ${profile.legislator_cache.token_fresh ? "yes" : "no"})`);
    console.log(`  Stances    : ${stances.length}`);
    console.log(`  Voice Guide: ${voice.source ? `${voice.kind} (${voice.source})` : "none (optional: ~/.civic-voice/voice.md)"}`);
    console.log(`  History    : ${history.length} entries`);
    if (!profile.complete) {
      console.log("\nMissing:");
      for (const issue of profile.missing_or_invalid) console.log(`  - ${issue}`);
      console.log("Run: civic-voice init");
    }
    return;
  }

  if (cmd === "init") {
    const flagPatch = {};
    const map = [
      ["--first-name", "first_name"],
      ["--last-name", "last_name"],
      ["--email", "email"],
      ["--street", "street"],
      ["--city", "city"],
      ["--state", "state"],
      ["--zip", "zip"],
      ["--phone", "phone"],
      ["--prefix", "prefix"],
    ];
    for (const [flag, key] of map) {
      const val = parseFlag(args, flag, "");
      if (val) flagPatch[key] = val;
    }

    let patch = flagPatch;
    if (Object.keys(flagPatch).length === 0) {
      const existing = store.getProfile();
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        console.log("Set up your local Civic Voice profile (stored at ~/.civic-voice/profile.json, mode 0600):");
        patch = {
          first_name: await promptLine(rl, "First name", existing.first_name || ""),
          last_name: await promptLine(rl, "Last name", existing.last_name || ""),
          email: await promptLine(rl, "Email", existing.email || ""),
          street: await promptLine(rl, "Street address", existing.street || ""),
          city: await promptLine(rl, "City", existing.city || ""),
          state: await promptLine(rl, "State (2-letter)", existing.state || ""),
          zip: await promptLine(rl, "ZIP code", existing.zip || ""),
          phone: await promptLine(rl, "Phone (optional)", existing.phone || ""),
          prefix: await promptLine(rl, "Prefix (optional, e.g. Mr./Ms./Mx.)", existing.prefix || ""),
        };
      } finally {
        rl.close();
      }
    }

    const updated = store.setProfile(patch);
    const redacted = redactProfile(updated);
    if (asJson) return console.log(JSON.stringify({ saved: true, profile: redacted }, null, 2));
    console.log(`Saved profile to ${store.profilePath} (complete: ${redacted.complete}).`);
    if (!redacted.complete) {
      for (const issue of redacted.missing_or_invalid) console.log(`  - ${issue}`);
    }
    return;
  }

  if (cmd === "reps") {
    const state = parseFlag(args, "--state", "");
    const refresh = hasFlag(args, "--refresh");
    const result = state
      ? await client.findLegislators({ state })
      : await store.ensureFreshLegislators(client, { force: refresh });

    if (asJson) return console.log(JSON.stringify(result, null, 2));
    const primary = result && Array.isArray(result.matches) && result.matches[0] ? result.matches[0] : result;
    const list = Array.isArray(primary && primary.legislators) ? primary.legislators : [];
    for (const leg of list) {
      console.log(`  ${leg.bioguide_id}  ${leg.name} (${leg.party}, ${leg.seat}) — ${leg.phone || "no phone"}`);
    }
    return;
  }

  if (cmd === "topics") {
    const res = await client.listTopics();
    if (asJson) return console.log(JSON.stringify(res, null, 2));
    const trending = Array.isArray(res && res.trending_this_week) ? res.trending_this_week : [];
    console.log("Trending this week on Democracy.io:");
    for (const t of trending) {
      console.log(`  - ${t.name} [${t.slug}] (${t.people || 0} people)`);
    }
    return;
  }

  if (cmd === "campaigns") {
    const topic = parseFlag(args, "--topic", "");
    const limit = parseInt(parseFlag(args, "--limit", "10"), 10) || 10;
    const res = await client.listCampaigns({ topic: topic || undefined, limit });
    const campaigns = extractCampaignList(res);
    if (asJson) return console.log(JSON.stringify({ count: campaigns.length, campaigns }, null, 2));
    for (const c of campaigns) {
      console.log(`  - ${c.title} [${c.slug}] (${c.letters_sent || 0} sent)`);
      if (c.summary) console.log(`    ${c.summary}`);
    }
    return;
  }

  if (cmd === "campaign") {
    const slug = args[1];
    if (!slug) throw new Error("Usage: civic-voice campaign <slug> [--json]");
    const res = await client.getCampaign(slug);
    if (asJson) return console.log(JSON.stringify(res, null, 2));
    console.log(`${res.title} (${res.slug})`);
    console.log(`  URL      : ${res.url}`);
    console.log(`  Organizer: ${res.organizer || "n/a"} | Sent: ${res.people_joined || 0}`);
    if (res.letter && res.letter.text) {
      console.log(`\nSubject: ${res.letter.subject}\n\n${res.letter.text}`);
    }
    return;
  }

  if (cmd === "stance") {
    const sub = args[1] || "list";
    if (sub === "list") {
      const stances = store.listStances();
      if (asJson) return console.log(JSON.stringify({ count: stances.length, stances }, null, 2));
      if (!stances.length) {
        console.log('No stances saved yet. Add one: civic-voice stance add --title "..." --position "..."');
        return;
      }
      for (const s of stances) {
        console.log(`  [${s.id}] (${s.intensity}${s.topic ? ` | ${s.topic}` : ""}) ${s.title}: ${s.position}`);
      }
      return;
    }
    if (sub === "add") {
      const stance = store.addStance({
        title: parseFlag(args, "--title", ""),
        position: parseFlag(args, "--position", ""),
        topic: parseFlag(args, "--topic", ""),
        why: parseFlag(args, "--why", ""),
        keywords: parseFlag(args, "--keywords", ""),
        intensity: parseFlag(args, "--intensity", "medium"),
      });
      if (asJson) return console.log(JSON.stringify({ saved: true, stance }, null, 2));
      console.log(`Saved stance [${stance.id}]: ${stance.title}`);
      return;
    }
    if (sub === "remove" || sub === "rm" || sub === "delete") {
      const id = args[2];
      const res = store.removeStance(id);
      if (asJson) return console.log(JSON.stringify(res, null, 2));
      console.log(res.removed ? `Removed stance '${id}'.` : `Stance not found: '${id}'.`);
      return;
    }
    throw new Error(`Unknown stance subcommand '${sub}' (expected list, add, remove).`);
  }

  if (cmd === "digest") {
    const topic = parseFlag(args, "--topic", "");
    const limit = parseInt(parseFlag(args, "--limit", "5"), 10) || 5;
    const [topics, rawCampaigns] = await Promise.all([
      client.listTopics(),
      client.listCampaigns({ topic: topic || undefined, limit: 30 }),
    ]);
    const digest = buildCivicDigest({
      topics,
      campaigns: extractCampaignList(rawCampaigns),
      stances: store.listStances(),
      history: store.listHistory(),
      limit,
    });
    if (asJson) return console.log(JSON.stringify(digest, null, 2));
    const list = digest.hasStances ? digest.matchedCampaigns : digest.fallbackTrendingCampaigns;
    console.log(
      digest.hasStances
        ? `Civic Digest — ${list.length} stance-matched campaign(s) (skipped ${digest.skippedCount} already seen):`
        : `Civic Digest — No stances saved yet; showing ${list.length} trending campaign(s):`
    );
    list.forEach((c, idx) => {
      console.log(`  ${idx + 1}. ${c.title} [${c.slug}]${c.score !== undefined ? ` (score ${c.score})` : ""}`);
      if (c.summary) console.log(`     ${c.summary}`);
    });
    return;
  }

  if (cmd === "prepare") {
    const subject = parseFlag(args, "--subject", "");
    const message = parseFlag(args, "--message", "");
    const campaignSlug = parseFlag(args, "--campaign", "");
    const recipientsRaw = parseFlag(args, "--recipients", "");
    const recipients = recipientsRaw ? recipientsRaw.split(",").map((s) => s.trim()).filter(Boolean) : null;
    const dryRun = hasFlag(args, "--dry-run");
    const force = hasFlag(args, "--force");

    const profile = store.getProfile();
    const campaign = campaignSlug ? await client.getCampaign(campaignSlug) : null;
    const validation = validateDraft({
      profile,
      subject,
      message,
      campaign,
      campaign_slug: campaignSlug || null,
      recipients,
      history: store.listHistory(),
      force,
      autoClean: true,
    });

    if (!validation.ok) {
      throw new Error(validation.errors.join(" | "));
    }

    if (dryRun) {
      const out = { dry_run: true, valid: true, warnings: validation.warnings, subject: subject || (campaign && campaign.letter && campaign.letter.subject) || null, campaign_slug: campaignSlug || null, message: validation.cleanedMessage || null };
      if (asJson) return console.log(JSON.stringify(out, null, 2));
      console.log("Dry run valid — ready to prepare via Democracy.io.");
      for (const w of validation.warnings) console.log(`  Note: ${w}`);
      return;
    }

    const cached = await store.ensureFreshLegislators(client);
    const apiRes = await client.prepareMessage({
      address_token: cached.address_token,
      first_name: profile.first_name,
      last_name: profile.last_name,
      email: profile.email,
      phone: profile.phone || undefined,
      prefix: profile.prefix || undefined,
      recipients: recipients || undefined,
      subject: subject || undefined,
      message: validation.cleanedMessage || undefined,
      campaign_slug: campaignSlug || undefined,
    });
    const entry = store.recordHistory({
      status: "prepared",
      campaign_slug: campaignSlug || null,
      subject: subject || (campaign && campaign.title) || "Letter to Congress",
      recipients: recipients || (cached.legislators || []).map((l) => l.bioguide_id),
      messagePreview: validation.cleanedMessage || "",
      deliveryNote: "Prepared via CLI — awaiting human click on 24h email link.",
    });

    if (asJson) return console.log(JSON.stringify({ prepared: true, history_entry: entry, democracy_io: apiRes, warnings: validation.warnings }, null, 2));
    console.log("Prepared! Check your email for the single-use Democracy.io link (valid 24h) and press Send.");
    return;
  }

  if (cmd === "history") {
    const markId = parseFlag(args, "--mark", "");
    if (markId) {
      const status = parseFlag(args, "--status", "");
      const updated = store.updateHistoryStatus(markId, status);
      if (!updated) throw new Error(`History entry not found: ${markId}`);
      if (asJson) return console.log(JSON.stringify({ updated: true, entry: updated }, null, 2));
      console.log(`Updated ${markId} -> ${status}`);
      return;
    }
    const limit = parseInt(parseFlag(args, "--limit", "20"), 10) || 20;
    const entries = store.listHistory({ limit });
    if (asJson) return console.log(JSON.stringify({ count: entries.length, entries }, null, 2));
    if (!entries.length) {
      console.log("No Civic Voice history entries yet.");
      return;
    }
    for (const e of entries) {
      console.log(`  [${e.id}] ${e.status.toUpperCase()} ${e.createdAt} — ${e.subject || e.campaign_slug || "letter"}`);
    }
    return;
  }

  if (cmd === "install") {
    const harness = parseFlag(args, "--harness", "agy");
    if (!["agy", "claude", "codex", "all"].includes(harness)) {
      throw new Error(`Invalid --harness '${harness}' (expected agy|claude|codex|all).`);
    }
    const dryRun = hasFlag(args, "--dry-run");
    const mcpOnly = hasFlag(args, "--mcp-only");
    const mcpConfigPath = parseFlag(args, "--mcp-config", path.join(os.homedir(), ".gemini", "config", "mcp_config.json"));
    const skillsConfigPath = parseFlag(args, "--skills-config", path.join(os.homedir(), ".gemini", "config", "skills.json"));
    const claudeCfgPath = parseFlag(args, "--claude-config", path.join(os.homedir(), ".claude.json"));
    const codexCfgPath = parseFlag(args, "--codex-config", path.join(os.homedir(), ".codex", "config.toml"));
    const serverPath = path.join(REPO_ROOT, "bin", "civic-voice-mcp.js");
    const skillsDir = path.join(REPO_ROOT, "skills");

    const results = [];
    if (harness === "agy" || harness === "all") {
      results.push(installMcpIntoJson(mcpConfigPath, { command: "node", args: [serverPath] }, dryRun, "AGY", asJson));
      if (!mcpOnly) {
        results.push(installSkillsPath(skillsConfigPath, skillsDir, dryRun, asJson));
      } else if (!asJson) {
        console.log("[civic-voice] Skipping skills.json registration (--mcp-only).");
      }
    }
    if (harness === "claude" || harness === "all") {
      results.push(
        installMcpIntoJson(claudeCfgPath, { type: "stdio", command: "node", args: [serverPath] }, dryRun, "Claude Code", asJson)
      );
    }
    if (harness === "codex" || harness === "all") {
      results.push(installCodexToml(codexCfgPath, serverPath, dryRun, asJson));
    }

    if (asJson) console.log(JSON.stringify({ ok: true, harness, dryRun, mcpOnly, results }, null, 2));
    return;
  }

  throw new Error(`Unknown command '${cmd}'. Run 'civic-voice help'.`);
}

main().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
