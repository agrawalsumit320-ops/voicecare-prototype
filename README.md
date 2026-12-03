# HealNav AI — voice-first care navigation

A full-stack prototype for conversational healthcare navigation with a user-selected city. The patient experience is centered on microphone-first interaction; the secondary panel exposes tool payloads, audio/token telemetry, and editable unit-economics assumptions.

> **Prototype safety:** This is not a medical device or clinical service. The included providers, ABHA records, prices, availability, bookings, and emergency ward listing are mock data. Emergency contact buttons call 108 and 112. In a real deployment, verify local emergency information and integrate only through approved ABDM and provider systems.

## Run locally

Requires Node.js 20+ and Python 3.10+.

```bash
# Terminal 1 — backend
cd backend
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
# Add GOOGLE_API_KEY to backend/.env to enable Gemini Live
uvicorn main:app --reload --port 8000

# Terminal 2 — frontend
npm install
npm run dev
```

Open http://localhost:5173. Without a Google API key, the text and browser speech-input demos remain usable. Add a key with the settings button to enable Gemini Live; alternatively, set `GOOGLE_API_KEY` in the backend environment. A key entered in browser settings is stored in that browser's local storage and sent to the configured backend over its WebSocket. Treat it as a user-supplied prototype key; production deployments should use a server-side key and HTTPS/WSS. `VITE_GEMINI_API_KEY` can prefill the settings field, but Vite variables are included in the client bundle and must not contain a production secret. The default model can be overridden with `GEMINI_LIVE_MODEL`.

## Demo flow (no API key)

1. Set the location in the care panel (default: Bahraich, Uttar Pradesh), then choose “Find a doctor” to see local mock providers and estimated prices.
2. Ask “check slots” to show the first provider’s next available appointment.
3. Type “book it” to see the exact provider, slot, and fee confirmation prompt.
4. To finalize a sandbox booking, connect Gemini Live, hear that read-back, then verbally say “Yes” or “Confirm.” A typed confirmation is deliberately rejected.
5. Try “Can you check my ABHA profile?” or “I have chest pain” to view the consent and emergency cards.
6. Ask “Mujhe stage 4 ka leukemia hai, ilaj kaha se karana chahiye aur kitna kharcha aayega” to view the illustrative tertiary-care referral, travel, and cost-planning card. Verify all centers, availability, routes, and costs directly; this is not a diagnosis or treatment estimate.
7. Try “5 din se ulti” or “I have had a cough for five days” with a selected city to see a structured specialist, referral-city, train/bus, OPD, local-ride, and patient-stay plan. All facilities, fares, and availability are illustrative demo guidance, not live results.

Browser speech input supports Hindi (India) and English (India), including in demo mode. With Gemini Live connected, the central microphone streams 16 kHz PCM over a WebSocket and plays returned 24 kHz PCM chunks immediately. Speaking over playback flushes active audio and sends an interruption event; Gemini’s native voice-activity handling processes the new input.

## Safety and integrations

- The system instruction prohibits diagnosis and medication recommendations and prioritizes emergency escalation for red-flag symptoms.
- Booking is independently checked by the backend: a matching provider, slot, and exact fee must have appeared in the assistant's spoken output transcription, followed by a clear affirmative from Gemini's user-audio transcription. Text input and the booking tool's `user_confirmed` value alone are not sufficient.
- `verify_abha_id`, `search_care_providers`, `check_slot_availability`, and `book_appointment` use local mock fixtures. No ABDM, hospital, or lab production endpoint is contacted.
- The websocket proxy accepts a single configured frontend origin; adjust `FRONTEND_ORIGIN` for deployment and add authentication, rate limiting, consent records, and data-retention controls before production use.

## Project map

- `src/App.tsx` — voice-first patient UI, live action cards, and demo telemetry drawer.
- `public/pcm-worklet.js` — microphone PCM framing and 16 kHz resampling.
- `backend/main.py` — FastAPI WebSocket proxy, Gemini Live tools, sandbox endpoints, emergency routing, and booking validation.
- `backend/.env.example` — server-only model/API configuration.
