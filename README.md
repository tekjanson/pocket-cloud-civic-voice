# pocket-cloud-civic-voice

**Your opinions matter — even when you're too lazy to fill out three congressional web forms.**

Talk to your AI in plain English (a rant, a voice note, or a 5-second opinion), and `civic-voice` turns it into a personalized, constituent-ready letter queued on [Democracy.io](https://democracy.io/).

- **Zero npm dependencies** (pure Node.js >= 18)
- **Built directly on Democracy.io's official MCP endpoint** (`https://democracy.io/mcp`)
- **Local stance bank + "Too Lazy to Care" weekly digest** to spot matching Congress campaigns automatically
- **MCP server + CLI + ready-to-use agent skills** (`civic-voice` and `civic-voice-digest`)
- **100% private & Terms-compliant**: all personal info stays in `~/.civic-voice/` (`0600`), never in git, and **nothing is ever sent automatically**

---

## How It Works

```text
You: "Tell my reps junk fees on concert tickets are ridiculous"
  │
  ▼
AI + civic-voice MCP (reads local stance bank + optional voice guide)
  │  drafts a crisp personal letter (no greeting/signature duplication)
  ▼
Democracy.io official MCP (prepare_message)
  │  NEVER auto-sends — emails you a single-use 24h review link
  ▼
You tap the link in your email → review once → press Send
```

---

## 2-Minute Quickstart

```bash
git clone https://github.com/tekjanson/pocket-cloud-civic-voice.git
cd pocket-cloud-civic-voice

# Register the MCP server + skills in Antigravity (AGY)
node bin/civic-voice.js install --harness agy

# Also supports Claude Code, Codex, or all:
# node bin/civic-voice.js install --harness all

# Optional: configure your local profile in the terminal
# (or just ask your AI: "Set up civic voice for me")
node bin/civic-voice.js init
```

Restart your AI assistant after installing, then try:

- *"Set up Civic Voice for me in 60 seconds."*
- *"Tell my reps I'm tired of companies making subscriptions impossible to cancel."*
- *"Run my weekly civic digest — what should I care about this week?"*

---

## Privacy & Democracy.io Terms of Use

| Rule | How `civic-voice` enforces it |
|---|---|
| **Human-confirmed only** | Calls Democracy.io's official `prepare_message`, which emails a single-use 24h confirmation link. Never automates clicking Send, CAPTCHAs, or form bots. |
| **Real constituent info only** | Rejects missing or placeholder values (`John Doe`, `123 Main St`, `example.com`). |
| **Local-only PII** | Profile, stances, and history live strictly in `~/.civic-voice/` (`0700` dir, `0600` files). Override with `CIVIC_VOICE_DIR`. |
| **No double greetings/signatures** | Auto-strips accidental `Dear Senator...` / `Sincerely...` because Democracy.io formats each office's letter automatically. |
| **Preserves campaign fields** | Blocks customized campaign letters that accidentally drop `[bracketed]` office placeholders. |
| **14-day duplicate guard** | Prevents accidentally queueing the same campaign or subject twice within 14 days (override with `force: true`). |

---

## MCP Tools, Resources & Prompts

**Tools (12):**
`civic_status`, `civic_profile_set`, `civic_legislators`, `civic_stance_add`, `civic_stance_list`, `civic_stance_remove`, `civic_topics`, `civic_campaigns`, `civic_campaign_get`, `civic_digest`, `civic_prepare_message`, `civic_history`

**Resources (4):**
`civic://status`, `civic://stances`, `civic://voice-guide`, `civic://history`

**Prompts (3):**
`lazy-rant-to-congress`, `weekly-civic-digest`, `civic-onboarding`

### Voice Guide Support (Pocket Cloud compatible)

If `~/.civic-voice/voice.md` exists, `civic://voice-guide` serves it automatically so drafts sound like you. If not, it automatically checks for Pocket Cloud's `~/.cluster/data/voice-pack/my-voice-pack.md`.

---

## CLI Reference

```bash
civic-voice status [--json]
civic-voice init [--first-name ... --last-name ... --email ... --street ... --city ... --state ... --zip ...]
civic-voice reps [--state XX] [--refresh] [--json]
civic-voice topics [--json]
civic-voice campaigns [--topic SLUG] [--limit N] [--json]
civic-voice campaign <slug> [--json]
civic-voice stance list|add|remove ...
civic-voice digest [--topic SLUG] [--limit N] [--json]
civic-voice prepare [--subject "..." --message "..." | --campaign SLUG] [--dry-run] [--force] [--json]
civic-voice history [--limit N] [--mark ID --status prepared|sent|skipped] [--json]
civic-voice install [--harness agy|claude|codex|all] [--mcp-only] [--dry-run]
```

## License

MIT — see [LICENSE](./LICENSE).
Not affiliated with Democracy.io; built with gratitude on top of Democracy.io's open MCP endpoint.
