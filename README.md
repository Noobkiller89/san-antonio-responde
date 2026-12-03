# San Antonio Responde

**A citizen-reporting platform that turns WhatsApp community chatter into structured, geolocated, de-duplicated incident reports for a local government (parish).**

Residents already report problems — broken streetlights, potholes, water outages, security incidents — in WhatsApp groups and direct messages. Those reports are lost in thousands of messages. *San Antonio Responde* listens to those channels, uses an LLM to extract the facts (what, where, when, who), groups duplicates, and gives the local authority a dashboard to triage, assign and close each case — while keeping personal data protected.

> Built and operated by a single developer for a real parish. This repository is a **sanitized public copy**: all credentials, group IDs, URLs and personal data have been replaced with placeholders (see `.env.example`).

## What it does

| Capability | Details |
|---|---|
| **WhatsApp ingestion** | Node.js bot (Baileys) that reads authorized community groups and DMs and forwards messages to the backend. Multiple extractor strategies included (Baileys, DOM, progressive, album/media). |
| **LLM understanding** | Python backend uses Gemini to classify a message as an incident, extract category, location, urgency and a clean summary (`gemini_parser.py`, `ia_kernel.py`). |
| **Location extraction** | Rule-based + LLM location extractor tuned to local landmarks and neighbourhood names (`location_extractor.py`). |
| **De-duplication** | Fuzzy matching groups multiple reports of the same incident into one case (`deduplication.py`). |
| **Privacy by design** | Phone numbers masked for display (`***654321`), encryption helpers for stored identifiers (`crypto_utils.py`). |
| **Authority dashboard** | Next.js app: incident list, status workflow (new → in progress → resolved), audit trail, bot control panel, competency map (which institution is responsible for which problem type). |
| **Emergency services module** | Dedicated flow for fire-brigade (bomberos) reports. |
| **Cloud deployment** | Dockerfiles + `gcloud run deploy` scripts for backend and bot; Firebase for hosting/auth. |

## Architecture

```
 WhatsApp groups / DMs
        │
        ▼
  Bot (Node.js, Baileys)  ──►  Backend API (Python / Flask)
                                   │   ├─ gemini_parser / ia_kernel  (LLM extraction)
                                   │   ├─ location_extractor
                                   │   ├─ deduplication
                                   │   └─ models (SQL) + crypto_utils
                                   ▼
                       Next.js dashboard (app/, components/)
                       incidents · audit · bot control · competency map
```

## Tech stack

Next.js · TypeScript · React · Python (Flask) · Node.js (Baileys) · Google Gemini API · SQL · Firebase · Docker · Google Cloud Run

## Run locally

```bash
cp .env.example .env        # fill in your own values
npm install
npm run dev                 # dashboard + local services (see package.json)
# backend
cd sanantonio-app/backend && pip install -r requirements.txt && python app.py
# bot
cd sanantonio-app/bot && npm install && node baileys_extractor.js
```

You need your own Gemini API key, your own Firebase/GCP project and a WhatsApp account you are authorized to use. Respect WhatsApp's terms and local privacy law; only ingest groups where members know the bot is present.

## Security notes

- No secrets are committed. Admin password is read from `BOT_ADMIN_PASSWORD`; there is **no default** in production.
- WhatsApp session folders, databases, media and logs are git-ignored.
- Placeholders such as `YOUR_GROUP_ID@g.us` and `YOUR-SAR-API.example.run.app` must be replaced in your own deployment.

## Why this project

It shows end-to-end ownership: a real problem, data ingestion from an unofficial channel, LLM-based extraction with guardrails, a privacy-aware data model, an operations dashboard and cloud deployment — shipped for actual users.

## License

MIT — see [LICENSE](LICENSE).
