# Indian Railways Workflow (Pipedream + Local Runner)

A complete implementation of the **Indian Railways Workflow** covering:
- **Live Train Status** (`/api/v1/liveTrainStatus`)
- **Train Schedule** (`/api/v1/getTrainSchedule`)
- **Seat Availability** (`/api/v1/checkSeatAvailability`)
- **Groq AI Summary** (`openai/gpt-oss-20b`)
- **Gmail Delivery** (SMTP over TLS in local mode, or Gmail action in Pipedream)

## What's Included

1. **Local Node.js 22 App (Zero External Dependencies)**
   - [src/server.mjs](src/server.mjs) — HTTP webhook server (`POST /webhook/train-status`, `GET /health`) + Web Console at `/`
   - [src/workflow.mjs](src/workflow.mjs) — 4-stage orchestrator
   - [src/railwayClient.mjs](src/railwayClient.mjs) — RapidAPI IRCTC client with parallel fetches & mock fallback
   - [src/groqClient.mjs](src/groqClient.mjs) — Groq Chat Completions client with safe `JSON.stringify` serialization
   - [src/gmailClient.mjs](src/gmailClient.mjs) — Pure TLS Gmail SMTP client + local `outbox/` preview fallback
   - [src/cli.mjs](src/cli.mjs) — One-shot CLI runner

2. **Corrected Pipedream Guide & Code Steps**
   - [PIPEDREAM_GUIDE.md](PIPEDREAM_GUIDE.md) — Fixed step-by-step Pipedream setup (adds schedule & seat availability, fixes Groq `JSON.stringify`, includes AI summary in Gmail body)
   - [pipedream/01_fetch_railway_data.mjs](pipedream/01_fetch_railway_data.mjs) — Drop-in Pipedream Node.js step for all 3 RapidAPI endpoints
   - [pipedream/02_groq_summary.mjs](pipedream/02_groq_summary.mjs) — Drop-in Pipedream Node.js step for Groq AI summary

## Quick Start

### 1. Run Offline Demo (No API Keys Needed)
```bash
npm run demo
```

### 2. Start the Webhook Server & Web UI
```bash
npm start
```
Open `http://127.0.0.1:3000` in your browser, or trigger the webhook directly:
```bash
curl -X POST http://127.0.0.1:3000/webhook/train-status ^
  -H "Content-Type: application/json" ^
  -d "{\"trainNo\":\"17230\",\"fromStationCode\":\"TVC\",\"toStationCode\":\"SC\",\"date\":\"2026-12-20\"}"
```

### 3. Enable Live APIs
Copy `.env.example` to `.env` and fill in:
- `RAPIDAPI_KEY` (from RapidAPI IRCTC API)
- `GROQ_API_KEY` (from Groq Console)
- `GMAIL_USER`, `GMAIL_APP_PASSWORD`, `EMAIL_TO` (Google App Password for Gmail SMTP)

### 4. Run Tests
```bash
npm test
```

### 5. Run Unslop UI Audit
Installed skill from [heydamir/unslop](https://github.com/heydamir/unslop) (CC BY 4.0, credit: Damir Sokolovsky `@heydamir`) at `.agents/skills/unslop`, plus a CLI audit tool:
```bash
npm run unslop
```
