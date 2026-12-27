"use strict";

const { getProfileValidationIssues } = require("./store");

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const LEADING_GREETING_RE = /^\s*dear\s+(senator|representative|rep\.?|sen\.?|congress|member|elected)[^\n]*\n+/i;
const TRAILING_SIGNOFF_RE =
  /\n+\s*(sincerely|best regards|regards|respectfully|yours truly|thank you|thanks),?\s*(\n[^\n]{0,80}){0,3}\s*$/i;
const BRACKET_PLACEHOLDER_RE = /\[[^\]\n]{2,60}\]/g;

function normalizeSubject(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function extractPlaceholders(text) {
  if (!text) return [];
  const matches = String(text).match(BRACKET_PLACEHOLDER_RE) || [];
  return Array.from(new Set(matches.map((m) => m.trim())));
}

function validateDraft({
  profile,
  subject,
  message,
  campaign = null,
  campaign_slug = null,
  recipients = null,
  history = [],
  force = false,
  autoClean = true,
  nowMs = Date.now(),
} = {}) {
  const errors = [];
  const warnings = [];

  const profileIssues = getProfileValidationIssues(profile);
  for (const issue of profileIssues) {
    errors.push(`Profile incomplete: ${issue}`);
  }

  const cleanSlug = String(campaign_slug || "").trim();
  const cleanSubject = String(subject || "").trim();
  const rawMessage = String(message || "");
  let cleanedMessage = rawMessage.trim();

  if (!cleanSlug && (!cleanSubject || !cleanedMessage)) {
    errors.push("Provide either campaign_slug, or both subject and message.");
  }

  if (cleanSubject.length > 200) {
    errors.push(`Subject exceeds 200 characters (${cleanSubject.length}).`);
  }
  if (rawMessage.length > 10000) {
    errors.push(`Message exceeds 10,000 characters (${rawMessage.length}).`);
  }

  if (recipients !== null && recipients !== undefined) {
    if (!Array.isArray(recipients) || recipients.length > 3) {
      errors.push("recipients must be an array of at most 3 bioguide IDs.");
    } else if (recipients.some((r) => typeof r !== "string" || !r.trim() || r.trim().length > 10)) {
      errors.push("Each recipient bioguide ID must be a non-empty string up to 10 characters.");
    }
  }

  if (cleanedMessage) {
    if (LEADING_GREETING_RE.test(cleanedMessage)) {
      if (autoClean) {
        cleanedMessage = cleanedMessage.replace(LEADING_GREETING_RE, "").trim();
        warnings.push(
          "Removed leading greeting ('Dear ...') because Democracy.io adds each office's own greeting automatically."
        );
      } else {
        warnings.push(
          "Message starts with a greeting ('Dear ...'); Democracy.io adds each office's own greeting automatically."
        );
      }
    }

    if (TRAILING_SIGNOFF_RE.test(cleanedMessage)) {
      if (autoClean) {
        cleanedMessage = cleanedMessage.replace(TRAILING_SIGNOFF_RE, "").trim();
        warnings.push(
          "Removed trailing sign-off because Democracy.io signs each letter with your name, city, and state automatically."
        );
      } else {
        warnings.push(
          "Message ends with a sign-off; Democracy.io signs each letter with your name, city, and state automatically."
        );
      }
    }

    if (cleanSlug && !cleanedMessage) {
      errors.push("Message body became empty after removing greeting/sign-off. Pass empty message to use the campaign letter as-is.");
    }
  }

  if (campaign && campaign.letter && typeof campaign.letter.text === "string" && cleanedMessage) {
    const requiredFields = extractPlaceholders(campaign.letter.text);
    const missing = requiredFields.filter((token) => !cleanedMessage.includes(token));
    if (missing.length > 0) {
      errors.push(
        `Campaign letter requires preserving these bracketed office fields verbatim: ${missing.join(", ")}`
      );
    }
  }

  const recentEntries = (Array.isArray(history) ? history : []).filter((entry) => {
    if (!entry || entry.status === "skipped") return false;
    const ts = Date.parse(entry.createdAt || 0);
    if (!Number.isFinite(ts)) return false;
    return nowMs - ts <= FOURTEEN_DAYS_MS;
  });

  if (cleanSlug) {
    const dupCampaign = recentEntries.find((e) => e.campaign_slug === cleanSlug);
    if (dupCampaign) {
      const msg = `Duplicate send guard: campaign '${cleanSlug}' was already ${dupCampaign.status} on ${dupCampaign.createdAt}.`;
      if (force) {
        warnings.push(`${msg} Proceeding because force=true.`);
      } else {
        errors.push(`${msg} Pass force=true to prepare it again.`);
      }
    }
  } else if (cleanSubject) {
    const normSub = normalizeSubject(cleanSubject);
    const dupSubject = recentEntries.find((e) => e.subject && normalizeSubject(e.subject) === normSub);
    if (dupSubject) {
      const msg = `Duplicate send guard: a message with subject '${cleanSubject}' was already ${dupSubject.status} on ${dupSubject.createdAt}.`;
      if (force) {
        warnings.push(`${msg} Proceeding because force=true.`);
      } else {
        errors.push(`${msg} Pass force=true to prepare it again.`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    cleanedMessage,
  };
}

module.exports = {
  FOURTEEN_DAYS_MS,
  extractPlaceholders,
  validateDraft,
};
