---
name: civic-voice
description: >-
  Turn casual opinions, rants, or voice notes into real letters to your U.S.
  representative and senators via Democracy.io. Checks your local profile and
  voice guide, validates drafts, queues a human-confirmed email link via
  civic_prepare_message, and never sends anything without your click.
---

# Civic Voice (Talk to Your AI → Real Letters via Democracy.io)

Use this skill whenever the user wants to tell Congress something, rant about a policy issue, join a Democracy.io campaign, or turn a casual spoken opinion into a real constituent message.

## Hard Rules (Privacy & Democracy.io Terms of Use)

1. **Never invent or guess personal info.** Always ask the user for their real `first_name`, `last_name`, `email`, `street`, and `zip` (optional: `city`, `state`, `phone`, `prefix`).
2. **Never automate clicking Send or bypassing verification.** Democracy.io strictly requires human confirmation: `civic_prepare_message` emails a single-use 24-hour review link, and the message is only delivered after the user opens it and presses **Send**.
3. **Never put PII into git.** All personal info, stances, and history live strictly in `~/.civic-voice/` (mode `0600`).
4. **No duplicate greetings or signatures.** Democracy.io adds each office's greeting (`"Dear Senator ..."`) and signs with the constituent's name, city, and state automatically.
5. **Preserve `[bracketed]` office fields verbatim** when customizing a campaign letter.

## Standard Workflow

1. **Check setup (`civic_status`).**
   - If the profile is incomplete, run a quick onboarding prompt asking for their real name, email, and US home address, then save via `civic_profile_set` and verify reps with `civic_legislators`.
2. **Read voice guide (`civic://voice-guide`).**
   - Automatically picks up `~/.civic-voice/voice.md` (or Pocket Cloud's `~/.cluster/data/voice-pack/my-voice-pack.md` if present) so drafts sound like a real human constituent — never generic form-letter fluff.
3. **Draft in the user's own voice.**
   - Turn even a one-sentence rant ("I'm annoyed about junk fees") into a tight, specific, respectful 2–4 paragraph letter centered on the user's real stake.
   - Do **not** include `"Dear Senator..."` or `"Sincerely, ..."` (if accidentally present, `civic_prepare_message` strips them with a warning).
   - If joining a campaign (`civic_campaign_get`), either pass an empty `message` to send the letter as written, or weave in the user's personal story while preserving every `[bracketed]` field.
4. **Quick human review before queuing.**
   - Show the user the exact subject, body, and recipient offices (2 senators + 1 rep, or chosen subset).
   - Wait for a quick confirmation ("looks good", "queue it", "send link").
5. **Prepare via `civic_prepare_message`.**
   - Optionally check `dry_run: true` first if unsure about validation or bracketed placeholders.
   - After `civic_prepare_message` returns `prepared: true`, tell the user clearly:
     - Nothing has been sent yet.
     - Check their email for the **single-use 24-hour Democracy.io link**.
     - Open it, skim once, and press **Send**.
6. **Optional follow-up.**
   - Offer to save their opinion as a stance (`civic_stance_add`) so `civic-voice-digest` can watch for matching campaigns automatically.
