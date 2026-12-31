# WhatsApp group agent

An assistant in each firm's WhatsApp group. Staff post orders and dispatches
as they do today: Hinglish/Hindi text, voice notes, photos of paper slips. The
agent reads them into **drafts in the app's Inbox**. Nothing is saved until a
person approves. On approval it posts **one** short confirmation with the new
pending balance. It also answers "kitna pending hai Sharma ka?" from the
ledger, and stays quiet otherwise.

One WhatsApp Business number serves every firm. Each firm has its own group,
created through Meta's Groups API, and the group id is the only way a message
finds its firm.

## How a message flows

```
Meta ──POST /api/whatsapp/webhook──► signature check (X-Hub-Signature-256) ─✗─► 401, not stored
                                     │
                                     ▼
                           whatsapp_webhooks (body as received, append-only)
                           whatsapp_events  (one per message/status/group change;
                                             unique message id = duplicates dropped)
                                     │  200 to Meta now; the rest runs after (next/server after())
                                     ▼
process.ts   group id → firm (unknown group: kept, "unrouted", nothing else)
             in a group: not tagged, and not a reply to the agent or to a message it read
                                                                       → kept (chat context), nothing else, no AI call
             sender phone → member (users table) (stranger: "unknown sender" draft, never read)
             reply quoting a draft or its read-back, whole reply "ok/👍" → approve (owner/supervisor):
                                                                         new parties/items created, then saved
             bare "no" ("nahi", "galat hai", "rehne do", ❌)            → reject, silently
             any other reply to a pending reading ("nahi, 6 pcs")      → correction: read again, new read-back
             reply to "which party?"                                   → answer for the pick
             tagged "@Godown …" / its number, a reply to the agent, or a 1:1 chat
                                                                       → spoken to (below)
             obvious chatter ("gm", "🙏", "ok")                         → nothing, no AI call
             photo / voice → downloaded via Meta, kept as attachments, voice transcribed (Sarvam)
             classify.ts (Claude: Haiku for text, Sonnet for photos)
                order / dispatch  → extraction pipeline (same as the app) → whatsapp_drafts
                                    → one read-back ("📝 what I read … reply ok"), or, with the
                                      group's auto-approve on, an owner's/supervisor's order with
                                      every name known is saved at once and confirmed
                pending question  → answer.ts (read-only ledger) → one reply
                unclear           → "needs review" draft, and one line saying it wasn't read
                chatter           → nothing; if spoken to: assistant.ts answers from the
                                    firm's books (pending, stock, last 7 days) and the chat's
                                    last 30 messages, read-only, one reply
             failure → retry 1 min, 5 min, 30 min, 2 h, 12 h → "needs manual entry" draft with the original
                                     │
                                     ▼
Inbox  "From the WhatsApp group": Review opens the existing review screen (?wa=<draft>)
       → Save goes through /api/orders or /api/dispatches → saveEntryWith(channel "whatsapp")
       → draft approved / edited, audit_log "whatsapp.approve" → outbound.ts → one group message
```

Approval in the group and in the app run the **same save** (`src/entries/save-core.ts`
`saveEntryWith`) under the same entry id (`wa-<draft id>-0`). An entry approved
in both places is saved once.

| File | What |
|---|---|
| `signature.ts` | HMAC-SHA256 check of the raw body |
| `webhook.ts` | Meta's webhook JSON → events; group message fields |
| `ingest.ts` | Store body, one event per item, dedupe |
| `process.ts` | The agent: routing, replies, media, classify, read, retry/backoff |
| `classify.ts` | Order / dispatch / goods in / pending question / chatter / unclear |
| `decide.ts` | What counts as an approval or rejection reply; the free chatter filter |
| `drafts.ts` | Drafts, per-field confidence, approve / reject / expire, billing hook |
| `readback.ts` | What a draft would save (plan), creating new names on "ok", the read-back message |
| `answer.ts` | Pending answers and the "which party?" question |
| `members.ts` | New people in the group: the owners' "what role?" question and its answer |
| `cancel.ts` | Cancelling a saved entry from the chat |
| `history.ts` | A linked group's last week, as context |
| `ids.ts` | Matching message ids across Periskope's formats |
| `assistant.ts` | "@Godown": when it's spoken to, the firm's books and the chat it reads, the answer |
| `outbound.ts` | One message per cause, bursts sent as one, delivery status |
| `texts.ts` | Everything the agent says (Hindi / English) |
| `meta.ts` | `MetaApi`: `LiveMeta` (Graph API) and `SimulatorMeta` |
| `simulator.ts` | Meta-shaped webhook bodies; fixture loading |
| `fake-ai.ts` | Fixture reader standing in for Claude/Sarvam (tests, simulator) |
| `admin.ts` | Cross-firm admin view, linking a group to a firm |
| `runtime.ts` | Wiring to the app's database, storage, AI and cost book (server only) |

## Rules it keeps

- **Nothing written without a person.** Only an owner, or staff marked
  supervisor, can approve by reply. The whole reply must be an approval, and
  it must quote the message that has the draft, or the agent's read-back of
  it. A stray "ok" approves nothing. On "ok", a party or item the firm doesn't
  have yet is created (a close name is taken, as the read-back showed). A
  reading with something missing (no quantity, no party) is not saved: the
  agent says what is missing, and a reply fills it in. The one exception is
  **auto-approve**, a per-firm switch in the Inbox (owners only, off by
  default): an owner's or supervisor's order with every name already known
  and nothing unclear is saved at once.
- **Approve in the chat, never the app.** After each reading the agent replies
  once with what it read (party, items, quantities, which names are new).
  "ok" saves it; anything else in reply is a correction, read together with the
  message, and shown again. The sender or an approver may correct.
- **Quiet.** One read-back per reading, one confirmation per approved entry
  (sent together when several are approved at once), one answer per question.
  Nothing when a draft is rejected or expires. Plain words, never ids or error codes.
- **Never lose a message.** Every signed body is kept unchanged (a trigger
  stops updates and deletes). Every message ends as a draft, an answer, or
  "chatter" in the events table, with its outcome. Failures retry and then
  wait in the Inbox to be typed in, with the photo or voice note attached.
- **Firms never mix.** Group → firm decides everything. A member of firm A
  posting in firm B's group is a stranger there. Drafts, answers and
  approvals are all scoped to the group's firm.
- **Learns names the app's way.** Exact names and extra names match; anything
  else is a suggestion or a "new party / item?" for a person to confirm in the
  review screen. Picks are learned as extra names, as in the app.

## Doing things from the chat

In a group the agent only acts on what **tags it** (`@Godown …`, or tagging
its number), and on replies to its own messages or to a message it already
read (so "ok", 👍, corrections and "cancel karo" need no tag). Everything else
is kept as chat context and not read: no AI call, no draft, nothing said. A
photo is tagged in its caption. A voice note can't carry a tag, so someone
replies to it (or to any message the agent passed over) with just
**"@Godown"**, and that message is read as if it had been tagged. In a
one-to-one chat every message is to it.

Everything a firm does day to day works in the group, with no app:

| Someone… | The agent… |
|---|---|
| posts an order or dispatch tagging it (text, slip photo with "@Godown" caption, voice note then "@Godown" in reply) | replies once with what it read (📝) |
| posts goods in: "maal aaya D-4012 50 pcs", a supplier's challan | the same read-back, with no party (`stock_in` → draft kind `stock`) |
| an owner/supervisor replies **ok** to it, or reacts **👍** / ✅ / 👌 | saves it the app's way, one ✅ confirmation (stock: the new stock) |
| replies a correction ("nahi, 6 pcs") | reads it again, shows it again |
| replies **"cancel karo"** / "galat tha" to a ✅ confirmation | asks once "❌ cancel karein?"; an **ok** to that cancels it through the ledger (owner always; staff their own, same day) |
| new to the group tags it | is not read; the owners are asked once "👋 kya role dein?"; an owner's reply "staff Ramesh" / "supervisor" adds them (`members.ts`) and their last day's messages are read |
| asks "@Godown …" | answers from the books and the chat (below) |

A 👎 or ❌ reaction counts as "nahi". Reactions need `reaction.created` and
`reaction.updated` on the Periskope webhook.

When a group is linked on `/admin/whatsapp` (Periskope), its messages from the
last 7 days (up to 200) are brought in as history (`history.ts`): never read for
orders or answered, only chat context for "@Godown".

The agent also keeps its own health: the `/api/cron/whatsapp` sweep (every 10
minutes from GitHub Actions, `.github/workflows/whatsapp-retries.yml`, once
the `CRON_SECRET` repository secret is set) runs due retries and reports
replies stuck over 10 minutes or 3 failed sends in an hour; the job then
opens one GitHub issue, closed when replies flow again. Private one-to-one
chats Godown won't read are stored without their words.

## Talking to it ("@Godown")

In a group the agent answers only when spoken to: a message that tags it
(`@Godown`, `@गोदाम`, or its number as WhatsApp writes a tag, set in
`WHATSAPP_AGENT_PHONE`), or a reply to something it said (not a read-back:
replies to those are "ok" or a correction). In a one-to-one chat every
message is to it. Orders said to it are read as orders (draft, read-back,
"ok"); pending questions are answered straight from the ledger; anything else
is answered by Claude from the firm's own books and the chat's recent
messages only. An unclear message with numbers in it ("Sharma 20") becomes a
needs-review draft instead of a chat answer. It can't save or change anything,
strangers are never answered, and the daily AI limit applies. Meta's docs
don't say how a tag arrives in a group message's webhook, so the text is
matched; check it once groups are live.

## Settings

See `.env.example`: `WHATSAPP_MODE`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`,
`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_API_VERSION`,
`WHATSAPP_FAKE_AI`, `PLATFORM_ADMIN_PHONES`, `WHATSAPP_AGENT_PHONE` (the agent's number, e.g. `+14314462716`, so a tag of it is recognised), and for the test number `WHATSAPP_DIRECT_TEST`, `WHATSAPP_AGENT_ACCESS_TOKEN`, `WHATSAPP_AGENT_PHONE_NUMBER_ID`. Real reading also uses
`ANTHROPIC_API_KEY` and `SARVAM_API_KEY`, like the app.

## Simulator (no Meta, no keys)

1. Set `PLATFORM_ADMIN_PHONES` to your login phone and leave `WHATSAPP_MODE` unset.
   `WHATSAPP_FAKE_AI=1` keeps it free even with an Anthropic key.
2. `npm run dev`, log in as that owner, open **/admin/whatsapp**.
3. Pick the firm. The first message makes its simulated group. Tap a fixture:
   text order, voice order, photo order, dispatch, pending question,
   chatter, duplicate delivery, bad signature, unknown group, unauthorized
   approver, approve by reply, new party, partial dispatch. Or type your own
   message, as any member, optionally replying to one.
4. The chat shows what the agent saw and said. Drafts appear in that firm's
   **Inbox**, and Review → Confirm saves them like any entry.

Fixtures live in `fixtures/whatsapp/*.json`; media in `fixtures/whatsapp/media`,
each with a `.txt` of its words for the fake reader. The simulator signs every
body with the app secret and posts it through the same webhook code as Meta.

Tests: `tests/whatsapp.test.ts` (unit, PGlite) and `e2e/whatsapp.spec.ts` (browser).

## Trying it with Meta's free test number (one-to-one)

Meta's test number can't use groups, so with `WHATSAPP_DIRECT_TEST=1` a
message sent **one-to-one** to the business number by a firm member is
handled as if posted in their firm's group. Each tester uses their own chat:
send an order, then **reply "ok" to your own message** to approve (owners and
supervisors only, as in groups). The confirmation and answers come back in
that chat. Phones that aren't members of any firm are still ignored.

1. developers.facebook.com → **Create app** (Business) → add **WhatsApp** →
   **API Setup**. Note the test number's **Phone number ID**; add your phone
   under **To** (up to 5 phones) and confirm the code.
2. **App settings → Basic**: copy the **App secret**.
3. In Vercel → Settings → Environment Variables (the deployment you will
   test on), set:
   - `WHATSAPP_MODE=live`, `WHATSAPP_DIRECT_TEST=1`
   - `WHATSAPP_AGENT_ACCESS_TOKEN` (the token on API Setup; it lasts 24 h, a
     system-user token doesn't expire) and `WHATSAPP_AGENT_PHONE_NUMBER_ID`.
     These are separate from the login-code settings, so login is not affected.
   - `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` (any long random string
     you make up), `PLATFORM_ADMIN_PHONES` (your phone), and redeploy.
4. Meta app → **WhatsApp → Configuration → Webhook**: callback URL
   `https://<your app>/api/whatsapp/webhook`, verify token = the one you made
   up → **Verify and save** → subscribe to **messages**.
5. From your phone, message the test number. If your phone belongs to one firm,
   the chat starts there. If it belongs to **several**, nothing is read until, on
   /admin/whatsapp, you **Link** one of them to group id `direct:+91XXXXXXXXXX`
   (your phone); the waiting message is then read. To use a **test firm** (so
   test orders don't land in a real firm): add your phone to it and link it the
   same way.
6. Open the Inbox of that firm: the draft is there. Approve it there, or
   reply "ok" to your message in WhatsApp.

Approved test entries are real entries of that firm. Turn `WHATSAPP_DIRECT_TEST`
off again when done.

## Existing groups through Periskope

Meta's official route can't join a group that already exists. Periskope can:
it links a normal WhatsApp number as a device, so the agent sits in the firm's
own group like a member. This is not an official Meta route, so the number
could be banned. Use a spare SIM, never someone's main number, and keep the
agent quiet, as it already is.

**How it plugs in.** Periskope only carries messages. Godown does the rest,
in the same steps as above:

- `POST /api/whatsapp/periskope` takes Periskope's webhook. It checks
  `x-periskope-signature` (HMAC-SHA256 with the signing key), keeps the body,
  answers 200 and reads afterwards. `message.created` becomes the same event a
  Meta message does, so drafts, read-backs, "ok", corrections and @Godown work
  unchanged. `message.ack.updated` becomes delivery statuses. Anything else is
  kept but does nothing.
- Replies go out through `POST /v1/message/send-sync` with `reply_to`, so a
  reply quotes the message it answers. If Periskope only queues the message,
  the bot's own copy comes back through the webhook, and its real id is filled
  in (`own_message:linked`), so "ok" quoting it still works. The bot's own
  messages are never read.
- Photos and voice notes are downloaded from Periskope's link straight away,
  because the links can expire.
- A real @mention of the bot's number (`mentioned_ids`) counts as talking to
  it, as "@Godown" in the text does.
- Groups aren't created by Godown here. Add the bot's number to the firm's
  group from a phone, then link the group on `/admin/whatsapp`.

**Settings (Vercel, Production):**

| Setting | Value |
|---|---|
| `WHATSAPP_MODE` | `live` |
| `WHATSAPP_PROVIDER` | `periskope` (unset = Meta) |
| `PERISKOPE_API_KEY` | Periskope → Settings → API (secret) |
| `PERISKOPE_PHONE` | the bot's number, e.g. `919811111111` |
| `PERISKOPE_SIGNING_KEY` | Periskope → Settings → Webhooks (secret) |
| `WHATSAPP_AGENT_PHONE` | the bot's number, so tags by number are known |

**Manual steps (not code):**

1. Put the spare SIM in a phone, install WhatsApp and use it normally for a
   few days.
2. Start Periskope's trial on the Pro plan (the API needs it), and scan the QR
   code with that phone. Turn off Periskope's own AI features.
3. Add the number to the firm's group, and tell the members it reads the group.
4. Add the settings above in Vercel and redeploy.
5. Create the webhook in Periskope for `message.created` and
   `message.ack.updated`, pointed at `https://<app>/api/whatsapp/periskope`.
6. Post in the group. It shows under Unknown groups on `/admin/whatsapp`
   (the id ends in `@g.us`). Link it to the firm.

**To check on the first day of the trial**, since the docs don't settle it:
whether members arrive as phone numbers or as hidden ids (`…@lid`, kept and
shown for review, not read), the signature's encoding (hex and base64 are both
accepted), and the voice-note format.

## Going live: manual steps (Meta), not code

None of this can be done from the code. Each step is done by a person in
Meta's Business tools.

- [ ] **Meta Business portfolio** for the business (business.facebook.com).
- [ ] **Business verification**: legal name, address, documents. It takes days.
- [ ] **A dedicated phone number** for the Cloud API, not used in the WhatsApp
      app and not a Coexistence number. It must not be any owner's personal
      number. It will be the number in every group.
- [ ] **Display name** approved by Meta (shown in the groups).
- [ ] **Two-step verification PIN** set on the number.
- [ ] **System user + permanent access token** with `whatsapp_business_messaging`
      and `whatsapp_business_management` → `WHATSAPP_ACCESS_TOKEN`; the number's id →
      `WHATSAPP_PHONE_NUMBER_ID`; the app secret → `WHATSAPP_APP_SECRET`.
- [ ] **Webhook**: callback `https://<app>/api/whatsapp/webhook`, verify token =
      `WHATSAPP_VERIFY_TOKEN`. Subscribe to the fields `messages`,
      `group_lifecycle_update`, `group_participants_update`,
      `group_settings_update`, `group_status_update`.
- [ ] **Official Business Account (OBA)**: Groups API needs it. Meta requires
      the number to be on the platform with a good record first (about **30
      days**). Start the clock as early as possible.
- [ ] **Create each firm's group**: /admin/whatsapp → firm → *Create group*.
      Meta confirms by webhook (`group_create`), which fills in the group id and
      invite link. Groups hold at most **8 participants including the business
      number**.
- [ ] **Invite the firm**: send the invite link to the owner. Members join by
      the link. Each member's phone must be a member of that firm in the app
      (Settings → people) for the agent to read their messages.
- [ ] Set `WHATSAPP_MODE=live` and deploy.

Group messages are billed per delivered member (see Meta's group pricing). The
agent's quiet rules and merged bursts exist for that reason.

## Not built here

Billing (a dispatch approval calls the empty `onDispatchApproved` hook in
`drafts.ts`), payments, 1:1 chats (stored, marked "not a group"), proactive
reminders (the outbound queue is the seam), and any change to entry screens
beyond opening a draft.
