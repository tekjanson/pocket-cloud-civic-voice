"use strict";

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "could", "do",
  "does", "for", "from", "get", "got", "has", "have", "he", "her", "here", "him",
  "his", "how", "i", "if", "in", "into", "is", "it", "its", "just", "keep", "like",
  "make", "may", "me", "more", "most", "my", "need", "no", "not", "now", "of", "on",
  "only", "or", "our", "out", "over", "people", "should", "so", "some", "stop",
  "than", "that", "the", "their", "them", "then", "there", "these", "they", "this",
  "those", "to", "too", "up", "us", "very", "want", "was", "we", "were", "what",
  "when", "where", "which", "who", "why", "will", "with", "would", "you", "your",
  "congress", "bill", "act", "law", "senate", "house", "letter", "write", "support",
  "oppose", "strongly",
]);

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((tok) => tok.length >= 3 && !STOPWORDS.has(tok));
}

function normalizeSlug(val) {
  return String(val || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function scoreItemAgainstStances(itemText, itemTopic, stances) {
  const haystack = String(itemText || "").toLowerCase();
  const itemTopicNorm = normalizeSlug(itemTopic);
  const itemTokens = new Set(tokenize(itemText));

  let totalScore = 0;
  const matchedStances = [];
  const reasons = [];

  for (const stance of stances) {
    let sScore = 0;
    const sReasons = [];
    const stanceTopicNorm = normalizeSlug(stance.topic);

    if (stanceTopicNorm && itemTopicNorm && (stanceTopicNorm === itemTopicNorm || itemTopicNorm.includes(stanceTopicNorm) || stanceTopicNorm.includes(itemTopicNorm))) {
      sScore += 4;
      sReasons.push(`topic:${stance.topic}`);
    }

    const keywords = Array.isArray(stance.keywords) ? stance.keywords : [];
    for (const kw of keywords) {
      const cleanKw = String(kw || "").trim().toLowerCase();
      if (!cleanKw) continue;
      if (haystack.includes(cleanKw)) {
        sScore += 3;
        sReasons.push(`keyword:${cleanKw}`);
      }
    }

    const stanceTokens = new Set(tokenize([stance.title, stance.position, stance.why].filter(Boolean).join(" ")));
    let overlaps = 0;
    const hitTokens = [];
    for (const tok of stanceTokens) {
      if (itemTokens.has(tok)) {
        overlaps++;
        if (hitTokens.length < 4) hitTokens.push(tok);
      }
    }
    if (overlaps > 0) {
      sScore += overlaps;
      sReasons.push(`terms:${hitTokens.join(",")}`);
    }

    if (sScore > 0) {
      const mult = stance.intensity === "high" ? 1.25 : stance.intensity === "low" ? 0.85 : 1;
      totalScore += sScore * mult;
      matchedStances.push({ id: stance.id, title: stance.title, position: stance.position });
      reasons.push(...sReasons);
    }
  }

  return {
    score: Math.round(totalScore * 100) / 100,
    matchedStances,
    reasons: Array.from(new Set(reasons)),
  };
}

function momentumBoost(lettersSent) {
  const n = Number(lettersSent) || 0;
  if (n <= 0) return 0;
  return Math.min(1, Math.log10(n + 1) / 3);
}

function buildCivicDigest({ topics = {}, campaigns = [], stances = [], history = [], limit = 5 } = {}) {
  const maxItems = Math.max(1, Math.min(30, Number(limit) || 5));
  const seenSlugs = new Set(
    (Array.isArray(history) ? history : [])
      .filter((e) => e && e.campaign_slug && ["prepared", "sent", "skipped"].includes(e.status))
      .map((e) => String(e.campaign_slug).trim())
  );

  let skippedCount = 0;
  const freshCampaigns = [];
  for (const c of Array.isArray(campaigns) ? campaigns : []) {
    if (!c || !c.slug) continue;
    if (seenSlugs.has(c.slug)) {
      skippedCount++;
      continue;
    }
    freshCampaigns.push(c);
  }

  const trendingRaw = Array.isArray(topics && topics.trending_this_week) ? topics.trending_this_week : [];
  const hasStances = Array.isArray(stances) && stances.length > 0;

  const rankedTopics = trendingRaw
    .map((t) => {
      const evalRes = hasStances ? scoreItemAgainstStances(`${t.name || ""} ${t.slug || ""}`, t.slug || t.name, stances) : { score: 0, matchedStances: [], reasons: [] };
      return {
        ...t,
        relevanceScore: evalRes.score,
        matchedStances: evalRes.matchedStances,
        reasons: evalRes.reasons,
      };
    })
    .sort((a, b) => b.relevanceScore - a.relevanceScore || (Number(b.people) || 0) - (Number(a.people) || 0));

  const fallbackTrendingCampaigns = [...freshCampaigns]
    .sort((a, b) => (Number(b.letters_sent) || 0) - (Number(a.letters_sent) || 0))
    .slice(0, maxItems);

  if (!hasStances) {
    return {
      hasStances: false,
      skippedCount,
      matchedCampaigns: [],
      fallbackTrendingCampaigns,
      trendingTopics: rankedTopics,
    };
  }

  const scoredCampaigns = freshCampaigns
    .map((c) => {
      const text = [c.title, c.summary, c.topic, c.slug].filter(Boolean).join(" ");
      const evalRes = scoreItemAgainstStances(text, c.topic, stances);
      const total = Math.round((evalRes.score + (evalRes.score > 0 ? momentumBoost(c.letters_sent) : 0)) * 100) / 100;
      return {
        ...c,
        score: total,
        baseScore: evalRes.score,
        matchedStances: evalRes.matchedStances,
        reasons: evalRes.reasons,
      };
    })
    .filter((c) => c.baseScore > 0)
    .sort((a, b) => b.score - a.score || (Number(b.letters_sent) || 0) - (Number(a.letters_sent) || 0))
    .slice(0, maxItems);

  return {
    hasStances: true,
    skippedCount,
    matchedCampaigns: scoredCampaigns,
    fallbackTrendingCampaigns,
    trendingTopics: rankedTopics,
  };
}

module.exports = {
  tokenize,
  buildCivicDigest,
};
