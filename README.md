# HealNav AI — voice-first care navigation

HealNav AI provides conversational care navigation, configured provider-directory search, and optional Gemini Live voice. It is not a medical device or clinical service: it does not diagnose, prescribe, verify provider availability, schedule appointments, or access ABDM records.

## Run locally

Requires Node.js 20+ and Python 3.10+.

```bash
# Terminal 1 — backend
cd backend
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
# Set server-side credentials and approved directory configuration in backend/.env
uvicorn main:app --reload --port 8000

# Terminal 2 — frontend
cd ..
cp .env.example .env
npm install
npm run dev
```

Open http://localhost:5173. Typed messages and browser speech recognition work without Gemini. Native voice requires `GOOGLE_API_KEY` in the backend environment. API keys are not entered or stored in the browser. `GEMINI_LIVE_MODEL` can override the default model. Frontend settings are build-time Vite variables; set `VITE_API_URL` and optionally `VITE_DEFAULT_CITY` before starting Vite or building.

## Provider directory configuration

No providers are preloaded. Populate `CARE_PROVIDERS_JSON` in the backend environment only with verified, authorized directory data. The value is a JSON array with these fields:

```json
[
  {
    "provider_id": "operator-assigned-id",
    "doctor_name": "verified clinician name",
    "name": "verified facility name",
    "specialty": "verified services",
    "kind": "Clinic",
    "address": "verified street, city, state",
    "consultation_fee_inr": 0,
    "distance_km": 0,
    "rating": 0,
    "contact_phone": "+91...",
    "website": "https://...",
    "booking_url": "https://..."
  }
]
```

The first six fields are required. Fee, distance, rating, phone, website, and booking URL are optional and must be maintained by the operator. Values are displayed as configured; the service does not independently verify them. Appointment availability and booking are not integrated, so users are directed to contact providers through their official channels. Keep this directory current and ensure you have permission to publish its contents.

`DEFAULT_CITY` sets the backend's optional initial city. Set `VITE_DEFAULT_CITY` to the same location if the UI should start with it; otherwise users can enter a city. `EMERGENCY_NUMBERS` is a comma-separated list of local emergency numbers; the default is `112,108` for India. Verify the correct numbers for each deployment region.

## Safety and integrations

- Emergency red-flag phrases are routed to configured emergency contacts. The service does not invent a nearby hospital or claim that a facility is open.
- Symptom-duration text receives non-diagnostic guidance to seek clinician assessment. It does not infer a specialist, treatment, referral destination, fare, or cost.
- Provider results come only from `CARE_PROVIDERS_JSON`; no results are returned for a city without configured matching entries.
- ABHA verification, ABDM record access, appointment availability, and appointment booking require separately approved integrations and are not connected.
- Uploaded files remain in the browser; this interface does not analyze or upload them.
- `FRONTEND_ORIGIN` restricts the backend's allowed browser origin. Add authentication, rate limiting, consent records, secure data handling, and retention controls before deployment.
- Use HTTPS/WSS in deployed environments. Keep `GOOGLE_API_KEY` and other service credentials server-side; never place secrets in `VITE_*` variables.

## Project map

- `src/App.tsx` — voice-first patient UI, provider listings, emergency actions, and session telemetry.
- `public/pcm-worklet.js` — microphone PCM framing and 16 kHz resampling.
- `backend/main.py` — FastAPI WebSocket proxy, Gemini Live tools, environment-configured provider directory, and emergency routing.
- `backend/.env.example` — server-only model, directory, city, and emergency configuration.
- `.env.example` — frontend API URL and optional initial city.
