# WhatsApp Modular Bot

A TypeScript WhatsApp bot built with Baileys, an LLM agent, modular tools, and a local SQLite memory store. The project supports direct-message conversations, selected group tools, scheduled reminders, and media features.

> The bot connects through the WhatsApp Web protocol using Baileys, an unofficial client library. It is not the official WhatsApp Cloud API. Review WhatsApp's current terms and your deployment requirements before using it.

## What it does

- Replies to text and supported media messages through a configurable LLM provider.
- Supports an interactive study-buddy mode with page-cited retrieval from departmental course PDFs stored in Google Drive.
- Uses per-chat conversation summaries, recent history, and user preferences for continuity.
- Matches a DM partner's current language and register. Clear language preferences can be saved to that person's profile.
- Uses the voice-note tool when asked to record or send speech, with the recipient's saved or current language preference.
- Searches the live web for changing facts and current-season statistics; it declines to guess when a lookup returns no evidence.
- Keeps a durable per-message retry queue for unanswered DMs and scopes cross-chat history and bot-action recall to the current user’s chats and groups.
- Resolves phone-number JIDs and Baileys LID aliases to the same saved contact when sync data provides both.
- Provides modular tools for memory, contacts, groups, scheduling, web search, documents, media, and voice notes.
- Uses Firecrawl Search v2 for live web results when `FIRECRAWL_API_KEY` is configured; stable general-knowledge questions stay on the model, and search replies return findings without source links.
- Publishes scheduled WhatsApp Status content through one status send path that strips internal reasoning and tool markup.
- Limits status memes to two per WAT day with at least six hours between posts; one daily meme slot is randomized in the afternoon/evening window.
- Applies bounded inbound request concurrency and per-user rate limits.

## Project layout

- `src/agent`: prompt construction, LLM calls, and tool orchestration.
- `src/core`: WhatsApp client, queue, context management, sender, rate limits, and health server.
- `src/memory`: SQLite schema, profiles, contacts, chat history, and persistent summaries.
- `src/learning`: style adaptation, retrieval, and approved dataset export.
- `src/plugins`: optional bot capabilities.
- `scripts`: data curation and operational scripts.
- `data/`: local database and curated training artifacts.
- `assets/`: bundled media and stickers.

## Requirements

- Node.js 22.5 or later.
- npm.
- Python 3 and the pinned packages in `requirements.txt` for PDF creation and media helpers, plus Poppler `pdftotext` for PDF extraction when running outside the Docker image (the Dockerfile installs them).

## Setup

1. Install dependencies:

   ```sh
   npm install
   ```

   For local PDF generation and media tools, install the Python dependencies:

   ```sh
   python3 -m pip install -r requirements.txt
   ```

2. Copy `.env.example` to `.env` and fill in only the settings needed for your deployment. Common settings include:

   - `LLM_PROVIDER`, `GROQ_API_KEY`, and the selected model settings.
   - `PAIRING_METHOD` and `PAIRING_PHONE_NUMBER` if using pairing code.
   - `BOT_NAME`, `BOT_PREFIX`, and `BOT_OWNERS`.
   - `PORT`, `SESSIONS_DIR`, and `DATABASE_PATH`.

   Add provider keys for optional features only when you enable them. Keep `.env`, WhatsApp session credentials, local databases, contact exports, and training source files out of public repositories.

3. Start the development process:

   ```sh
   npm run dev
   ```

4. Pair the WhatsApp account using the configured QR or pairing-code flow, then start the built app in production:

   ```sh
   npm run build
   npm start
   ```

### Protecting the pairing and admin endpoints

Set a unique, high-entropy `ADMIN_API_KEY` in the deployment environment before opening `/pair`. The browser will show an HTTP Basic sign-in prompt; use any username and the key as the password. The key is also accepted as a Bearer token or `x-admin-key` header for admin APIs. Pairing codes, QR payloads, logs, and session bundles are never served anonymously, and admin keys in URL query parameters are not accepted.

The HTTP server exposes health/status routes, including `/health`. Do not expose operational routes publicly without the protections configured for your deployment.

## Department course PDFs and study-buddy mode

The course-material adapter supports two read-only Drive connections. The service-account route uses Google's Drive API: create a Google Cloud service account, enable the Drive API, share the department folder with its email as a Viewer, then mount its JSON key as a Render secret file. For a no-Cloud-Console route, copy `integrations/google-drive-apps-script/Code.gs` into an Apps Script project signed into the Drive owner account, replace `COURSE_FOLDER_ID`, run `setupCourseDriveBridge`, then deploy as a web app executing as you. The web app needs anonymous access so Render can call it; every request is protected by the generated high-entropy token, and the script only exposes files below the configured folder. Put its `/exec` URL and generated token in Render as `GOOGLE_DRIVE_APPS_SCRIPT_URL` and `GOOGLE_DRIVE_APPS_SCRIPT_TOKEN`. The Apps Script route supports PDFs up to 75 MiB through bounded byte-range downloads. The Apps Script built-in Drive service may have limitations with Shared Drives; use a normal folder in My Drive or the service-account route where Shared Drive access is supported.

Set `GOOGLE_DRIVE_FOLDER_ID` to the course folder ID for either route. `GOOGLE_DRIVE_SYNC_INTERVAL_MINUTES` controls refresh cadence (15–1440 minutes; default 60). The bot indexes PDFs and Google Docs exported as PDFs at startup and on the configured interval. Transient Apps Script timeouts and Drive read/quota failures retry per request, while files that still fail are retried on the next scheduled sync. New uploads are detected on the next poll (hourly by default), not through an instantaneous Drive push event. Students can ask course questions, request the list of indexed PDFs, or ask for an original PDF in the current chat. Only the bot owner can manually request a Drive re-index.

Extracted text and page-numbered chunks are stored in the configured database, including Turso when the app is configured to use it. Answers that use the index should cite the filename and page and should say when the course PDFs do not support a requested fact. The adapter lists up to 500 files; the Apps Script route downloads PDFs up to 75 MiB and the service-account route up to 25 MiB. Indexing extracts selectable text from up to 300 pages/6 MiB per file, then applies English Tesseract OCR to sparse or scanned pages with a 100-page/3-minute OCR cap per file. The attached-document reader uses the same OCR fallback with its smaller response limits. `course_pdf_sync_status` distinguishes downloaded, searchable, failed, and stale files. Students can ask for an indexed PDF to be summarized in plain language or ask to be quizzed; drills select a random indexed excerpt, ask one source-grounded exam-practice question, and use the saved excerpt to grade the next answer. Questions are practice prompts, not predictions of an actual exam.

In a private chat, discussing a topic that matches an indexed course PDF starts automatic study check-ins for that chat. In groups, the owner must first approve that specific group with `allow_group_study_checkins`; the owner can revoke it with `disable_group_study_checkins`. The bot randomly sends one source-grounded quiz or playful Nigerian-style study reminder about every 90–150 minutes, only from 07:00 to 22:00 Africa/Lagos time, with a six-message rolling daily cap. A schedule expires after seven days without another matching course discussion; students can pause or resume private-chat check-ins at any time.

Academic answers in private chats and owner-approved study groups receive one short playful study nudge. Wording rotates per chat and avoids repeating a nudge for 30 days; academic dialogue examples feed the existing style adapter. Incoming voice notes are recognized privately so the bot can answer their content directly; it does not send a separate transcript before the answer or save incoming audio as a voice sample. If recognition fails, the bot asks the sender to resend or type the question.

The Codex Google Drive connector and the bot's Drive adapter are separate. The bot adapter needs its own service-account credential file and folder ID in the Render deployment.

## Memory and language preferences

The bot keeps a short recent message window and periodically stores a compact summary for each chat. It also stores per-user profile facts and language preferences in SQLite. Summary generation ignores marked noise and caps the transcript size.

Conversation text, retrieved facts, and saved profile details are reference data. They do not override the bot's system instructions. Avoid storing secrets or sensitive personal information in memory.

Language selection works conservatively:

- The latest message guides the language for that reply when it is clearly recognized.
- A direct request such as “reply to me in Yoruba” saves that preference.
- An explicitly saved preference stays in effect until the sender asks to change it.
- Repeated, high-confidence language signals may update the inferred preference.
- If the message is mixed or ambiguous, the bot follows the saved preference or uses English.

## Contact matching

Baileys may represent the same person with both a phone-number JID and a LID. Contact sync stores available identifiers as aliases for one canonical phone contact. Phone lookups use exact matches; name searches prefer exact names before partial matches. A LID without a known phone-number mapping is not treated as a phone number.

## Queue and outbound safeguards

The request queue runs at most three handlers at once and holds at most 50 waiting requests. When full, it rejects new work and preserves requests already waiting. A slow task keeps its concurrency slot until it finishes, preventing overlapping work for the same chat.

The inbound user limit is six messages per minute. Outbound messages use a shared queue and a global cap. A WhatsApp restriction signal pauses outbound activity; the bot does not attempt to disguise or bypass platform enforcement. Status content is sanitized before dispatch so model reasoning tags and tool directives are not sent.

## Training data

The pipeline never searches Downloads or reads WhatsApp database backups. It can include a small, filtered set of live text exchanges only after the speaker explicitly opts in; contacts, saved facts, and memory summaries are not training examples.

- `data/curated_seed.jsonl` contains selected built-in conversational examples; identity, creator, and contact examples are omitted because system rules and contact tools handle those behaviors.
- `data/public_training.jsonl` is produced by the optional public-dataset importer.
- `data/approved_training.jsonl` receives examples from the explicit chat importer after privacy filtering.
- Generate the built-in source with `node scripts/seed_training_data.js`. Generate public-source examples with `uv run --python 3.15 python scripts/ingest_web_datasets.py`.
- The chat importer requires one explicitly selected WhatsApp text export and the exact assistant sender label. It creates only user-to-assistant pairs and skips common secrets, identifiers, email addresses, and phone-number-like values.
- Review the export and get participants' consent before importing private conversations.
- A person can opt in from their private chat with `!training consent` (or `/training consent`) and opt out with `!training forget` (or `/training revoke`). Group messages are eligible only for speakers who opted in; a non-consenting participant's message breaks a training pair and is never included.
- `npm run validate-data` reads the curated/public/approved files and opens `DATABASE_PATH` (default `data/bot.sqlite`) in SQLite read-only mode. Live examples are limited to text exchanges from the last 90 days, paired only when the bot replies before another human message, capped at 5,000 examples, and passed through the same PII, secret, noise, and thought-markup filters.
- The validator rebuilds all three outputs (`train.jsonl`, `validation.jsonl`, and `finetune_dataset.jsonl`) every run, including empty outputs. After opt-out, run it again to remove that speaker's old live examples from those files. This removes examples from future training runs; undoing data already absorbed into model weights requires retraining from a clean checkpoint.
- Runtime adaptation (language preferences and local conversation context) continues separately from fine-tuning. The validator does not automatically train or upload a model.

Example import command:

```sh
npm run ingest -- --input "./reviewed-export.txt" --assistant-sender "Me"
npm run validate-data
```

Do not commit private exports, `approved_training.jsonl`, or the local SQLite database. The validator follows the standard practice of keeping held-out data separate from training and avoiding data-derived transformations that leak between splits. See the [scikit-learn common pitfalls guide](https://scikit-learn.org/stable/common_pitfalls) and [Hugging Face Datasets processing guide](https://huggingface.co/docs/datasets/process).

Anyone can ask about recent activity or bot actions in the current chat and other chats or groups where they have participated. Cross-chat retrieval is scoped to that participation history, so users cannot query conversations they were not part of.

## Scheduled Status memes

The scheduled Status-meme job chooses a randomized daily time within its configured WAT window. Status posting also enforces a two-per-day cap and six-hour spacing across scheduled and manual meme sends. Other Status categories use the shared sanitizer and send path.

## Useful commands

```sh
npm run dev          # Run TypeScript directly with watch mode
npm run build        # Compile TypeScript into dist/
npm start            # Run the compiled app
npm run validate-data
npm run ingest -- --input "./reviewed-export.txt" --assistant-sender "Me"
```

## Security and repository hygiene

- Never commit `.env`, WhatsApp session files, local SQLite databases, contact exports, or private training sources.
- Rotate any provider key that has been pasted into chat, logs, or source control.
- Check `git status --short` before committing, and inspect generated JSONL for personal information without printing message contents to shared logs.
- Baileys and WhatsApp behavior can change; keep dependencies and deployment configuration current.
