"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const DEFAULT_TOKEN_MAX_AGE_MS = 5 * 60 * 60 * 1000; // 5h (Democracy.io tokens expire at 6h)
const MAX_VOICE_GUIDE_CHARS = 4000;

const PLACEHOLDER_NAMES = new Set([
  "john doe",
  "jane doe",
  "test user",
  "your name",
  "first last",
  "foo bar",
  "example user",
]);

const PLACEHOLDER_STREETS = new Set([
  "123 main st",
  "123 main street",
  "1 main st",
  "123 elm st",
  "456 main st",
  "example street",
  "your address",
]);

const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "test.com",
  "localhost",
]);

function normalizeStr(val) {
  return String(val || "").trim();
}

function slugify(input) {
  const base = normalizeStr(input)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base || `stance-${crypto.randomBytes(3).toString("hex")}`;
}

function isPlaceholderEmail(email) {
  const clean = normalizeStr(email).toLowerCase();
  if (!clean || !clean.includes("@")) return true;
  const parts = clean.split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1] || !parts[1].includes(".")) return true;
  const [local, domain] = parts;
  if (PLACEHOLDER_EMAIL_DOMAINS.has(domain)) return true;
  if (local === "test" && (domain === "test.com" || domain.startsWith("test."))) return true;
  if (clean === "user@domain.com" || clean === "you@email.com" || clean === "email@example.com") return true;
  return false;
}

function isPlaceholderAddress(street) {
  const clean = normalizeStr(street).toLowerCase().replace(/[.,]+/g, "").replace(/\s+/g, " ");
  if (!clean) return true;
  return PLACEHOLDER_STREETS.has(clean);
}

function isPlaceholderName(firstName, lastName) {
  const first = normalizeStr(firstName).toLowerCase();
  const last = normalizeStr(lastName).toLowerCase();
  if (!first || !last) return true;
  if (PLACEHOLDER_NAMES.has(`${first} ${last}`)) return true;
  if (first === "test" && last === "test") return true;
  return false;
}

function getProfileValidationIssues(profile) {
  const p = profile && typeof profile === "object" ? profile : {};
  const issues = [];

  if (!normalizeStr(p.first_name)) {
    issues.push("first_name is required.");
  }
  if (!normalizeStr(p.last_name)) {
    issues.push("last_name is required.");
  }
  if (normalizeStr(p.first_name) && normalizeStr(p.last_name) && isPlaceholderName(p.first_name, p.last_name)) {
    issues.push("first_name/last_name look like placeholder values. Please provide your real name.");
  }

  const email = normalizeStr(p.email);
  if (!email) {
    issues.push("email is required (Democracy.io emails you the confirmation link).");
  } else if (isPlaceholderEmail(email)) {
    issues.push("email looks invalid or like a placeholder (e.g. example.com / test@test). Provide your real email.");
  }

  const street = normalizeStr(p.street);
  if (!street) {
    issues.push("street address is required to look up your US representative and senators.");
  } else if (isPlaceholderAddress(street)) {
    issues.push("street address looks like a placeholder (e.g. 123 Main St). Provide your real home address.");
  }

  const zip = normalizeStr(p.zip);
  if (!/^\d{5}(?:-\d{4})?$/.test(zip)) {
    issues.push("zip must be a valid 5-digit US ZIP code (e.g. 02138).");
  }

  return issues;
}

function isProfileComplete(profile) {
  return getProfileValidationIssues(profile).length === 0;
}

function isTokenFresh(profile, maxAgeMs = DEFAULT_TOKEN_MAX_AGE_MS, nowMs = Date.now()) {
  const cached = profile && profile.cachedLegislators;
  if (!cached || !cached.address_token || !cached.tokenFetchedAt) return false;
  const fetchedMs = Date.parse(cached.tokenFetchedAt);
  if (!Number.isFinite(fetchedMs)) return false;
  return nowMs - fetchedMs < maxAgeMs;
}

function maskEmail(email) {
  const clean = normalizeStr(email);
  const at = clean.indexOf("@");
  if (at <= 0) return clean ? "***" : "";
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  const shown = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${shown}***@${domain}`;
}

function maskStreet(street) {
  const clean = normalizeStr(street);
  if (!clean) return "";
  const tokens = clean.split(/\s+/);
  if (tokens.length <= 1) return "***";
  return `*** ${tokens.slice(1).join(" ")}`;
}

function maskPhone(phone) {
  const clean = normalizeStr(phone);
  if (!clean) return "";
  const digits = clean.replace(/\D/g, "");
  if (digits.length < 4) return "***";
  return `***-***-${digits.slice(-4)}`;
}

function redactProfile(profile) {
  const p = profile && typeof profile === "object" ? profile : {};
  const cached = p.cachedLegislators || null;
  const legislators = Array.isArray(cached && cached.legislators)
    ? cached.legislators.map((leg) => ({
        bioguide_id: leg.bioguide_id,
        name: leg.name,
        chamber: leg.chamber,
        party: leg.party,
        seat: leg.seat,
        phone: leg.phone,
        page: leg.page,
      }))
    : [];

  return {
    complete: isProfileComplete(p),
    missing_or_invalid: getProfileValidationIssues(p),
    first_name: normalizeStr(p.first_name) || null,
    last_name: normalizeStr(p.last_name) || null,
    email: p.email ? maskEmail(p.email) : null,
    street: p.street ? maskStreet(p.street) : null,
    city: normalizeStr(p.city) || null,
    state: normalizeStr(p.state) || null,
    zip: normalizeStr(p.zip) || null,
    phone: p.phone ? maskPhone(p.phone) : null,
    prefix: normalizeStr(p.prefix) || null,
    updatedAt: p.updatedAt || null,
    legislator_cache: {
      count: legislators.length,
      token_fresh: isTokenFresh(p),
      token_fetched_at: (cached && cached.tokenFetchedAt) || null,
      legislators,
    },
  };
}

function createStore({
  dataDir = process.env.CIVIC_VOICE_DIR || path.join(os.homedir(), ".civic-voice"),
  pocketCloudVoicePackPath = path.join(os.homedir(), ".cluster", "data", "voice-pack", "my-voice-pack.md"),
} = {}) {
  const profilePath = path.join(dataDir, "profile.json");
  const stancesPath = path.join(dataDir, "stances.json");
  const historyPath = path.join(dataDir, "history.json");
  const localVoicePath = path.join(dataDir, "voice.md");

  function ensureDir() {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dataDir, 0o700);
    } catch {
      // Ignore chmod issues on filesystems that do not support POSIX modes
    }
  }

  function readJson(filePath, fallback) {
    if (!fs.existsSync(filePath)) return fallback;
    try {
      const raw = fs.readFileSync(filePath, "utf8").trim();
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function writeJson(filePath, data) {
    ensureDir();
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Ignore chmod issues on filesystems that do not support POSIX modes
    }
  }

  function getProfile() {
    return readJson(profilePath, {});
  }

  function setProfile(patch = {}) {
    const prev = getProfile();
    const next = { ...prev };
    const allowedFields = ["first_name", "last_name", "email", "street", "city", "state", "zip", "phone", "prefix"];
    let addressChanged = false;

    for (const key of allowedFields) {
      if (patch[key] === undefined) continue;
      const val = key === "state" ? normalizeStr(patch[key]).toUpperCase() : normalizeStr(patch[key]);
      if (["street", "city", "state", "zip"].includes(key) && val !== normalizeStr(prev[key])) {
        addressChanged = true;
      }
      next[key] = val;
    }

    if (addressChanged) {
      delete next.cachedLegislators;
    }
    next.updatedAt = new Date().toISOString();
    writeJson(profilePath, next);
    return next;
  }

  function saveCachedLegislators(result) {
    const primary =
      result && Array.isArray(result.matches) && result.matches.length > 0
        ? result.matches[0]
        : result;
    const legislators = Array.isArray(primary && primary.legislators) ? primary.legislators : [];
    const addressToken = (primary && primary.address_token) || null;
    if (!addressToken || legislators.length === 0) {
      throw new Error(
        "Democracy.io did not return a valid address_token and legislators for that address. Please verify the street address and ZIP code."
      );
    }
    const normalizedAddress = (primary && (primary.address || primary.normalized_address)) || null;
    const district = (primary && primary.district) || null;
    const current = getProfile();
    const next = {
      ...current,
      cachedLegislators: {
        legislators,
        address_token: addressToken,
        tokenFetchedAt: new Date().toISOString(),
        normalizedAddress,
        district,
      },
      updatedAt: current.updatedAt || new Date().toISOString(),
    };
    writeJson(profilePath, next);
    return next.cachedLegislators;
  }

  async function ensureFreshLegislators(client, { force = false, maxAgeMs = DEFAULT_TOKEN_MAX_AGE_MS } = {}) {
    const profile = getProfile();
    if (!force && isTokenFresh(profile, maxAgeMs)) {
      return profile.cachedLegislators;
    }
    const street = normalizeStr(profile.street);
    const zip = normalizeStr(profile.zip);
    if (!street || !/^\d{5}(?:-\d{4})?$/.test(zip) || isPlaceholderAddress(street)) {
      throw new Error("Profile needs a valid home street address and 5-digit ZIP before looking up your legislators.");
    }
    const zip5 = zip.slice(0, 5);
    const res = await client.findLegislators({
      street,
      city: normalizeStr(profile.city) || undefined,
      zip: zip5,
    });
    return saveCachedLegislators(res);
  }

  function listStances() {
    const data = readJson(stancesPath, { stances: [] });
    return Array.isArray(data && data.stances) ? data.stances : [];
  }

  function addStance({ id, title, position, topic, why, keywords, intensity } = {}) {
    const cleanTitle = normalizeStr(title);
    const cleanPosition = normalizeStr(position);
    if (!cleanTitle) throw new Error("Stance title is required.");
    if (!cleanPosition) throw new Error("Stance position is required.");

    const stances = listStances();
    const targetId = id ? slugify(id) : slugify(cleanTitle);
    const existingIdx = stances.findIndex(
      (s) => s.id === targetId || normalizeStr(s.title).toLowerCase() === cleanTitle.toLowerCase()
    );
    const now = new Date().toISOString();
    const cleanKeywords = Array.isArray(keywords)
      ? keywords.map((k) => normalizeStr(k).toLowerCase()).filter(Boolean)
      : typeof keywords === "string"
        ? keywords
            .split(",")
            .map((k) => k.trim().toLowerCase())
            .filter(Boolean)
        : [];
    const allowedIntensity = new Set(["low", "medium", "high"]);
    const cleanIntensity = allowedIntensity.has(normalizeStr(intensity).toLowerCase())
      ? normalizeStr(intensity).toLowerCase()
      : "medium";

    const record = {
      id: existingIdx >= 0 ? stances[existingIdx].id : targetId,
      topic: normalizeStr(topic) || null,
      title: cleanTitle,
      position: cleanPosition,
      why: normalizeStr(why) || null,
      keywords: Array.from(new Set(cleanKeywords)),
      intensity: cleanIntensity,
      createdAt: existingIdx >= 0 ? stances[existingIdx].createdAt : now,
      updatedAt: now,
    };

    if (existingIdx >= 0) {
      stances[existingIdx] = record;
    } else {
      stances.push(record);
    }
    writeJson(stancesPath, { stances });
    return record;
  }

  function removeStance(id) {
    const needle = normalizeStr(id).toLowerCase();
    if (!needle) throw new Error("Stance id is required.");
    const stances = listStances();
    const next = stances.filter((s) => s.id.toLowerCase() !== needle && s.title.toLowerCase() !== needle);
    if (next.length === stances.length) {
      return { removed: false, id };
    }
    writeJson(stancesPath, { stances: next });
    return { removed: true, id };
  }

  function listHistory({ limit } = {}) {
    const data = readJson(historyPath, { entries: [] });
    const entries = Array.isArray(data && data.entries) ? data.entries : [];
    const ordered = [...entries].sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
    if (limit && Number.isFinite(limit) && limit > 0) {
      return ordered.slice(0, limit);
    }
    return ordered;
  }

  function recordHistory(entry = {}) {
    const data = readJson(historyPath, { entries: [] });
    const entries = Array.isArray(data && data.entries) ? data.entries : [];
    const allowedStatus = new Set(["prepared", "sent", "skipped"]);
    const status = allowedStatus.has(entry.status) ? entry.status : "prepared";
    const record = {
      id: entry.id || `cv-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
      createdAt: entry.createdAt || new Date().toISOString(),
      status,
      campaign_slug: normalizeStr(entry.campaign_slug) || null,
      subject: normalizeStr(entry.subject) || null,
      recipients: Array.isArray(entry.recipients) ? entry.recipients : [],
      messagePreview: normalizeStr(entry.messagePreview).slice(0, 240) || null,
      deliveryNote: normalizeStr(entry.deliveryNote) || null,
    };
    entries.push(record);
    writeJson(historyPath, { entries });
    return record;
  }

  function updateHistoryStatus(id, status) {
    const allowedStatus = new Set(["prepared", "sent", "skipped"]);
    if (!allowedStatus.has(status)) {
      throw new Error(`Invalid status '${status}' (expected prepared, sent, or skipped).`);
    }
    const data = readJson(historyPath, { entries: [] });
    const entries = Array.isArray(data && data.entries) ? data.entries : [];
    const target = entries.find((e) => e.id === id);
    if (!target) {
      return null;
    }
    target.status = status;
    target.updatedAt = new Date().toISOString();
    writeJson(historyPath, { entries });
    return target;
  }

  function readVoiceGuide() {
    if (fs.existsSync(localVoicePath)) {
      const full = fs.readFileSync(localVoicePath, "utf8");
      const truncated = full.length > MAX_VOICE_GUIDE_CHARS;
      return {
        source: localVoicePath,
        kind: "local-voice-md",
        truncated,
        text: truncated ? `${full.slice(0, MAX_VOICE_GUIDE_CHARS)}\n\n[Truncated — full file at ${localVoicePath}]` : full,
      };
    }
    if (pocketCloudVoicePackPath && fs.existsSync(pocketCloudVoicePackPath)) {
      const full = fs.readFileSync(pocketCloudVoicePackPath, "utf8");
      const truncated = full.length > MAX_VOICE_GUIDE_CHARS;
      return {
        source: pocketCloudVoicePackPath,
        kind: "pocket-cloud-voice-pack",
        truncated,
        text: truncated
          ? `${full.slice(0, MAX_VOICE_GUIDE_CHARS)}\n\n[Truncated — full file at ${pocketCloudVoicePackPath}]`
          : full,
      };
    }
    return { source: null, kind: "none", truncated: false, text: "" };
  }

  return {
    dataDir,
    profilePath,
    stancesPath,
    historyPath,
    localVoicePath,
    getProfile,
    setProfile,
    saveCachedLegislators,
    ensureFreshLegislators,
    listStances,
    addStance,
    removeStance,
    listHistory,
    recordHistory,
    updateHistoryStatus,
    readVoiceGuide,
  };
}

module.exports = {
  DEFAULT_TOKEN_MAX_AGE_MS,
  MAX_VOICE_GUIDE_CHARS,
  getProfileValidationIssues,
  isProfileComplete,
  isTokenFresh,
  redactProfile,
  slugify,
  createStore,
};
