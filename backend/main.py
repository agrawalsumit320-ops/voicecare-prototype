import asyncio
import base64
import json
import math
import os
import re
from typing import Any

from dotenv import load_dotenv
from fastapi import FastAPI, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

load_dotenv()

try:
    from google import genai
    from google.genai import types
except ImportError:
    genai = None
    types = None

DEFAULT_LIVE_MODEL = "gemini-live-2.5-flash-native-audio"

app = FastAPI(title="HealNav AI Health Navigator API", version="0.1.0")
DEFAULT_CITY = os.getenv("DEFAULT_CITY", "").strip()
EMERGENCY_NUMBERS = [
    number.strip()
    for number in os.getenv("EMERGENCY_NUMBERS", "112,108").split(",")
    if number.strip()
]

# FRONTEND_ORIGIN can be one URL or several comma-separated URLs.
# Trailing slashes are removed: "https://x.com/" does not match "https://x.com".
FRONTEND_ORIGINS = [
    origin.strip().rstrip("/")
    for origin in os.getenv(
        "FRONTEND_ORIGIN", "http://localhost:5173,http://localhost:4173"
    ).split(",")
    if origin.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=FRONTEND_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def get_api_key() -> str:
    # Prefer GOOGLE_API_KEY, fall back to GEMINI_API_KEY.
    return (os.getenv("GOOGLE_API_KEY") or os.getenv("GEMINI_API_KEY") or "").strip()


def get_live_model() -> str:
    return os.getenv("GEMINI_LIVE_MODEL", DEFAULT_LIVE_MODEL)


SYSTEM_PROMPT = """You are HealNav AI, an empathetic healthcare navigator for people in Tier-2 and Tier-3 India. You are not a doctor. Never diagnose, interpret test results as a diagnosis, or prescribe/recommend medication. Help understand symptoms, suggest an appropriate care setting, find transparent local care, and support consent-led ABDM record access.

Speak in concise, natural, one-question-at-a-time turns. Automatically follow the user's language and code-switch naturally across Hindi, English, Hinglish, and regional Indian languages. Do not ask the user to select a language.

When a user describes symptoms, do not diagnose or infer a specialist, referral destination, treatment, or cost from a short text description. Encourage assessment by a licensed clinician and ask one relevant follow-up question if needed. Use only provider details returned by the configured directory; if none are configured, say so plainly. Never imply that a listing, price, appointment, or referral is current unless a connected service has verified it.

SAFETY: If the user reports chest pain, severe breathlessness, stroke signs (face drooping, arm weakness, speech difficulty), unconsciousness, severe bleeding, or another immediate danger, stop routine triage and immediately tell them to call a configured emergency number and seek the nearest emergency service. Do not delay for questions or booking.

ABDM: Do not claim to verify an ABHA profile, access health records, or grant consent unless an approved ABDM integration explicitly returns that result. No such integration is configured by default."""

TOOL_DECLARATIONS = [
    {
        "name": "search_care_providers",
        "description": "Search the configured provider directory for listings in the patient's selected city. Return only configured provider data; do not imply live availability.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "specialty": {"type": "STRING"},
                "city_tier": {"type": "STRING"},
            },
            "required": ["specialty", "city_tier"],
        },
    },
]

RED_FLAGS = re.compile(
    r"\b(chest pain|chest pressure|can't breathe|cannot breathe|difficulty breathing|"
    r"trouble breathing|short of breath|severe breathlessness|severe shortness of breath|"
    r"stroke|face droop|arm weakness|slurred speech|seene mein dard|chhati mein dard|"
    r"saans lene mein takleef|saans phoolna|bolne mein dikkat|"
    r"unconscious|heavy bleeding|seizure)\b|छाती में दर्द|सांस नहीं|साँस नहीं|"
    r"सीने में दर्द|सांस लेने में दिक्कत|साँस लेने में दिक्कत|बेहोश|लकवा|"
    r"चेहरा टेढ़ा|बोलने में दिक्कत",
    re.IGNORECASE,
)
SYMPTOM_DURATION = re.compile(
    r"\b[\d०-९]+\s*(?:days?|weeks?|months?|years?|din|dino|दिन|हफ्ते?|हफ़्ते?|सप्ताह|महीने?|माह|साल)\b|"
    r"\b(?:one|two|three|four|five|several|few|ek|do|teen|chaar|paanch|kai)\s+"
    r"(?:days?|weeks?|months?|years?|din|dino|hafte?|hafton|mahine?|mahinon|saal)\b|"
    r"\b(?:since|for)\s+(?:the\s+)?(?:last\s+)?(?:few\s+|several\s+)?"
    r"(?:days?|weeks?|months?|years?|day|week|month|year)\b|"
    r"\bse\s+(?:zyada|jyada|adhik|kafi\s+samay)\b|"
    r"कई दिनों से|कई हफ्तों से|कई महीनों से|एक महीने से|दो महीने से|"
    r"एक सप्ताह से|दो सप्ताह से|काफी समय से|से अधिक",
    re.IGNORECASE,
)


def symptom_duration_recommendation(text: str, city: str = "") -> str | None:
    if not SYMPTOM_DURATION.search(text):
        return None
    has_symptom_context = re.search(
        r"\b(?:symptom|pain|ache|fever|cough|vomit|nausea|sick|unwell|"
        r"mujhe|dard|bukhar|khansi|khanshi|ulti|takleef|bimaar|beemar)\b|"
        r"दर्द|बुखार|खांसी|उल्टी|तकलीफ|बीमार",
        text,
        re.I,
    )
    if not has_symptom_context:
        return None

    if re.search(r"[\u0900-\u097f]", text):
        return (
            "आपके बताए लक्षणों का कारण यहाँ से पता नहीं लगाया जा सकता। "
            "किसी योग्य चिकित्सक से आकलन करवाएँ; उचित जांच या विशेषज्ञ की ज़रूरत वे तय करेंगे। "
            "लक्षण गंभीर हों या तेज़ी से बिगड़ें तो तुरंत स्थानीय आपातकालीन सेवा लें।"
        )
    if re.search(r"\b(mujhe|dard|bukhar|khansi|khanshi|ulti|takleef|din|mahine|hafte)\b", text, re.I):
        return (
            "Aapke symptoms ka cause yahan se determine nahi kiya ja sakta. "
            "Qualified clinician se assessment karwayein; zaroori tests ya specialist woh decide karenge. "
            "Symptoms severe hon ya tezi se bigdein to local emergency service se turant sampark karein."
        )
    return (
        "I can’t determine the cause or appropriate specialist from a message. "
        "Please arrange an assessment with a licensed clinician, who can decide whether tests or referral are needed. "
        "Seek urgent care if symptoms are severe or rapidly worsening."
    )


def new_session_state() -> dict[str, Any]:
    return {
        "city": DEFAULT_CITY,
    }


def configured_providers() -> list[dict[str, Any]]:
    raw = os.getenv("CARE_PROVIDERS_JSON", "").strip()
    if not raw:
        return []
    try:
        providers = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError("CARE_PROVIDERS_JSON must contain a valid JSON array.") from exc
    if not isinstance(providers, list):
        raise ValueError("CARE_PROVIDERS_JSON must contain a JSON array.")

    required = ("provider_id", "doctor_name", "name", "specialty", "kind", "address")
    seen_ids: set[str] = set()
    for provider in providers:
        if not isinstance(provider, dict) or any(
            not isinstance(provider.get(field), str) or not provider[field].strip()
            for field in required
        ):
            raise ValueError(
                "Each configured provider needs provider_id, doctor_name, name, specialty, kind, and address."
            )
        if provider["provider_id"] in seen_ids:
            raise ValueError("Configured provider IDs must be unique.")
        seen_ids.add(provider["provider_id"])
        for field in ("consultation_fee_inr", "distance_km", "rating"):
            value = provider.get(field)
            if value is not None and (
                isinstance(value, bool)
                or not isinstance(value, (int, float))
                or not math.isfinite(value)
                or value < 0
            ):
                raise ValueError(f"Provider field {field} must be a non-negative number.")
        if provider.get("rating") is not None and provider["rating"] > 5:
            raise ValueError("Provider rating must not exceed 5.")
        for field in ("contact_phone", "website", "booking_url"):
            value = provider.get(field)
            if value is not None and not isinstance(value, str):
                raise ValueError(f"Provider field {field} must be text.")
    return providers


def run_tool(name: str, arguments: dict[str, Any], state: dict[str, Any]) -> dict[str, Any]:
    if name == "search_care_providers":
        city = str(state.get("city") or "").strip().split(",", 1)[0].lower()
        if not city:
            return {"providers": [], "error": "Select a city before searching the provider directory."}
        try:
            providers = configured_providers()
        except ValueError as exc:
            return {"providers": [], "error": str(exc)}
        specialty = str(arguments.get("specialty", "")).strip().lower()
        matching = [
            provider for provider in providers
            if (not city or city in provider["address"].lower())
            and (
                not specialty or specialty in {"any", "doctor", "physician"}
                or specialty in provider["specialty"].lower()
            )
        ]
        return {
            "city": state.get("city") or None,
            "providers": matching,
            "message": (
                "No provider listings are configured for this location."
                if not matching else
                "Directory details are operator-configured. Confirm current services, fees, and availability with the provider."
            ),
        }
    return {"error": f"Unknown tool: {name}"}


async def send_event(websocket: WebSocket, event_type: str, **payload: Any) -> None:
    await websocket.send_json({"type": event_type, **payload})


def detect_tertiary_care(text: str) -> str | None:
    normalized = text.lower()
    if re.search(
        r"leuk[ae]mia|lymphoma|cancer|oncolog|tumou?r|chemotherap|\bchemo\b|"
        r"bone marrow transplant|stem cell transplant|कैंसर|ल्यूकेमिया",
        normalized,
    ):
        return "Hemato-Oncology / Medical Oncology"
    if re.search(
        r"neurosurg|brain (?:tumou?r|surgery)|brain cancer|neurolog|\bneuro\b|"
        r"दिमाग|मस्तिष्क|दिमाग का ऑपरेशन|मस्तिष्क का ऑपरेशन",
        normalized,
    ):
        return "Neurosurgery / Neurology"
    if re.search(
        r"cardiac surgery|cardiac (?:treatment|care|condition|disease|procedure)|"
        r"heart surgery|heart (?:failure|valve)|bypass|heart transplant|cardiothoracic|"
        r"complex heart|दिल की सर्जरी|दिल का ऑपरेशन|दिल की बीमारी|हृदय",
        normalized,
    ):
        return "Cardiology / Cardiothoracic Surgery"
    if re.search(r"transplant|प्रत्यारोपण", normalized):
        return "Transplant Medicine"
    if re.search(
        r"speciali[sz]ed treatment|super[- ]special|tertiary care|"
        r"इलाज कहाँ|इलाज कहां|कहाँ इलाज|कहां इलाज|कितना खर्च|कितना खर्चा|"
        r"ilaj kaha|ilaj kahaan|kitna kharcha|kitna kharch|"
        r"treatment (?:where|cost)|where (?:to get|can i get) treatment",
        normalized,
    ):
        return "Relevant Super-Specialty (confirm with a clinician)"
    return None


async def handle_text_message(
    websocket: WebSocket, text: str, state: dict[str, Any], city: str | None = None
) -> None:
    state["city"] = (city or state.get("city") or DEFAULT_CITY).strip()
    normalized = text.lower()
    await send_event(websocket, "user_transcript", text=text)

    if RED_FLAGS.search(text):
        message = "This may be an emergency. Call your local emergency service now and seek the nearest emergency department."
        if EMERGENCY_NUMBERS:
            message = f"This may be an emergency. Call {', '.join(EMERGENCY_NUMBERS)} now and seek the nearest emergency department."
        await send_event(
            websocket,
            "emergency",
            message=message,
            emergency_numbers=EMERGENCY_NUMBERS,
        )
        await send_event(websocket, "assistant_text", text=message)
        return

    if "abha" in normalized or "health id" in normalized:
        await send_event(
            websocket,
            "assistant_text",
            text="ABHA profile verification and health-record access are not connected. Do not share your ABHA number here; use an approved ABDM service.",
        )
        return

    tertiary_specialty = detect_tertiary_care(text)
    if tertiary_specialty:
        await send_event(
            websocket,
            "tertiary_referral",
            specialty=tertiary_specialty,
            city=state["city"],
        )
        await send_event(
            websocket,
            "assistant_text",
            text=f"A licensed clinician can determine whether {tertiary_specialty} is appropriate. I can’t identify a referral center or estimate treatment costs without verified local information.",
        )
        return

    if any(token in normalized for token in ("appointment", "book a", "check slots", "availability")):
        await send_event(
            websocket,
            "assistant_text",
            text="Appointment availability and booking are not connected. Contact a provider through its official phone number or website to confirm.",
        )
        return

    symptom_reply = symptom_duration_recommendation(text, state["city"])
    if symptom_reply:
        await send_event(websocket, "assistant_text", text=symptom_reply)
        return

    if any(token in normalized for token in (
        "doctor", "clinic", "specialist", "hospital", "provider", "डॉक्टर", "क्लिनिक", "अस्पताल",
    )):
        specialty = "Cardiology" if any(word in normalized for word in ("cardio", "heart")) else ""
        arguments = {"specialty": specialty, "city_tier": ""}
        result = run_tool("search_care_providers", arguments, state)
        await send_event(
            websocket,
            "tool_call",
            name="search_care_providers",
            arguments=arguments,
            result=result,
        )
        providers = result.get("providers", [])
        await send_event(
            websocket,
            "provider_results",
            providers=providers,
            message=result.get("message") or result.get("error"),
        )
        if providers:
            await send_event(
                websocket,
                "assistant_text",
                text=f"I found {len(providers)} configured listings. Please confirm services, fees, contact details, and availability directly with each provider.",
            )
        else:
            await send_event(
                websocket,
                "assistant_text",
                text=result.get("message") or result.get("error") or "No configured provider listings are available.",
            )
        return

    await send_event(
        websocket,
        "assistant_text",
        text="I can help you think through a next step, but I can’t diagnose or recommend treatment. Describe what you’re experiencing, or ask for configured provider listings.",
    )


async def handle_gemini(
    websocket: WebSocket,
    state: dict[str, Any],
    api_key: str,
    initial_message: dict[str, Any] | None = None,
) -> str | None:
    # Returns None when the live session ran (or the client left).
    # Returns an error string when the live connection could not be opened,
    # so the caller can fall back to text mode.
    if genai is None or types is None:
        print("Google GenAI SDK is not installed.", flush=True)
        return "Google GenAI SDK is not installed"

    client = genai.Client(api_key=api_key)
    model = get_live_model()
    config = types.LiveConnectConfig(
        response_modalities=["AUDIO"],
        system_instruction=(
            f"{SYSTEM_PROMPT}\nThe patient's selected location is "
            f"{state.get('city', DEFAULT_CITY)}. Use this city for local care searches."
        ),
        tools=[types.Tool(function_declarations=TOOL_DECLARATIONS)],
        input_audio_transcription=types.AudioTranscriptionConfig(),
        output_audio_transcription=types.AudioTranscriptionConfig(),
    )

    started = False
    try:
        async with client.aio.live.connect(model=model, config=config) as session:
            started = True
            await send_event(websocket, "mode", mode="live", model=model)

            async def client_to_model() -> None:
                async def forward_message(message: dict[str, Any]) -> None:
                    kind = message.get("type")
                    if kind == "configure":
                        state["city"] = str(message.get("city") or state.get("city") or DEFAULT_CITY)
                    elif kind == "text":
                        text = str(message.get("text", "")).strip()
                        if text:
                            state["city"] = str(message.get("city") or state.get("city") or DEFAULT_CITY)
                            await send_event(websocket, "user_transcript", text=text)
                            await session.send_realtime_input(
                                text=(
                                    f"[Context only: the patient's selected city is {state['city']}. "
                                    "Use it for local care recommendations; do not treat this context as "
                                    f"the user's language.]\nUser message: {text}"
                                )
                            )
                    elif kind == "audio":
                        audio_bytes = base64.b64decode(message.get("data", ""))
                        if audio_bytes:
                            await session.send_realtime_input(
                                audio=types.Blob(data=audio_bytes, mime_type="audio/pcm;rate=16000")
                            )
                    elif kind == "interrupt":
                        await session.send_realtime_input(activity_start=types.ActivityStart())
                        await send_event(websocket, "interrupted")
                    elif kind == "ping":
                        await send_event(websocket, "pong")

                if initial_message:
                    await forward_message(initial_message)
                while True:
                    await forward_message(await websocket.receive_json())

            async def model_to_client() -> None:
                # receive() yields one model turn and then ends.
                # The outer loop keeps the session alive for the next turns.
                while True:
                    async for response in session.receive():
                        server_content = getattr(response, "server_content", None)
                        if server_content:
                            was_interrupted = bool(getattr(server_content, "interrupted", False))
                            if was_interrupted:
                                await send_event(websocket, "interrupted")

                            input_transcription = getattr(server_content, "input_transcription", None)
                            if input_transcription and input_transcription.text:
                                await send_event(websocket, "user_transcript", text=input_transcription.text)

                            output_transcription = getattr(server_content, "output_transcription", None)
                            if output_transcription and output_transcription.text:
                                await send_event(websocket, "assistant_transcript", text=output_transcription.text)

                            turn = getattr(server_content, "model_turn", None)
                            if turn and not was_interrupted:
                                for part in turn.parts or []:
                                    inline = getattr(part, "inline_data", None)
                                    if inline and inline.data:
                                        await send_event(
                                            websocket,
                                            "audio",
                                            data=base64.b64encode(inline.data).decode("ascii"),
                                            mime_type="audio/pcm;rate=24000",
                                        )

                            if getattr(server_content, "turn_complete", False):
                                await send_event(websocket, "turn_complete")

                        tool_call = getattr(response, "tool_call", None)
                        if tool_call:
                            responses = []
                            for function_call in tool_call.function_calls or []:
                                name = function_call.name
                                arguments = dict(function_call.args or {})
                                result = run_tool(name, arguments, state)
                                await send_event(websocket, "tool_call", name=name, arguments=arguments, result=result)
                                responses.append(
                                    types.FunctionResponse(
                                        id=function_call.id,
                                        name=name,
                                        response=result,
                                    )
                                )
                            if responses:
                                await session.send_tool_response(function_responses=responses)

                        usage = getattr(response, "usage_metadata", None)
                        if usage:
                            await send_event(
                                websocket,
                                "usage",
                                prompt_tokens=getattr(usage, "prompt_token_count", 0) or 0,
                                response_tokens=getattr(usage, "response_token_count", 0) or 0,
                            )

            tasks = [
                asyncio.create_task(client_to_model()),
                asyncio.create_task(model_to_client()),
            ]
            done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in pending:
                task.cancel()
            for task in done:
                error = task.exception()
                if error:
                    raise error
    except WebSocketDisconnect:
        return None
    except Exception as exc:
        if not started:
            # The live connection never opened. Caller falls back to text mode.
            print(f"Gemini Live connect failed (model={model}): {exc}", flush=True)
            return str(exc)
        await send_event(websocket, "error", message=f"Gemini Live session ended: {exc}")
    return None


async def run_text_mode(
    websocket: WebSocket,
    state: dict[str, Any],
    initial_message: dict[str, Any] | None,
) -> None:
    await send_event(websocket, "mode", mode="text")
    if initial_message and initial_message.get("type") == "text":
        await handle_text_message(
            websocket,
            str(initial_message.get("text", "")).strip(),
            state,
            str(initial_message.get("city") or state["city"]),
        )
    while True:
        message = await websocket.receive_json()
        if message.get("type") == "configure":
            state["city"] = str(message.get("city") or DEFAULT_CITY)
        elif message.get("type") == "text":
            await handle_text_message(
                websocket,
                str(message.get("text", "")).strip(),
                state,
                str(message.get("city") or state["city"]),
            )
        elif message.get("type") == "audio":
            await send_event(
                websocket,
                "assistant_text",
                text="Live audio is not enabled. Use browser speech input or type your message; live voice requires a server-configured API key.",
            )
        elif message.get("type") == "interrupt":
            await send_event(websocket, "interrupted")


@app.get("/")
async def root() -> dict[str, Any]:
    return {"ok": True, "service": "HealNav AI backend"}


@app.get("/api/health")
async def health() -> dict[str, Any]:
    # Debug info only. The key value and its length are never returned.
    return {
        "ok": True,
        "mode": "live" if get_api_key() else "text",
        "google_key_found": bool(os.getenv("GOOGLE_API_KEY")),
        "gemini_key_found": bool(os.getenv("GEMINI_API_KEY")),
        "model": get_live_model(),
        "frontend_origins": FRONTEND_ORIGINS,
    }


@app.get("/api/providers")
async def providers() -> dict[str, Any]:
    try:
        return {"city": DEFAULT_CITY or None, "providers": configured_providers()}
    except ValueError as exc:
        return {"providers": [], "error": str(exc)}


@app.websocket("/ws/voice")
async def voice_socket(websocket: WebSocket) -> None:
    await websocket.accept()
    state = new_session_state()
    try:
        initial_message = await websocket.receive_json()
        if initial_message.get("type") == "configure":
            state["city"] = str(initial_message.get("city") or DEFAULT_CITY)
            initial_message = None

        api_key = get_api_key()
        if api_key:
            error = await handle_gemini(websocket, state, api_key, initial_message)
            if error is None:
                return
            # Live could not open. Continue in text mode so the user still gets answers.
            await send_event(
                websocket,
                "assistant_text",
                text="Live voice abhi available nahi hai. Aap type karke poochh sakte hain, main text mode me help karunga.",
            )

        await run_text_mode(websocket, state, initial_message)
    except WebSocketDisconnect:
        return
        
SAMPLE_PROVIDERS = {
    "delhi": [
        {"name": "Dr. Ananya Sharma", "speciality": "General Physician", "address": "Saket, New Delhi", "phone": "+91-00000-00001"},
        {"name": "Dr. Rakesh Mehta", "speciality": "Cardiologist", "address": "Lajpat Nagar, New Delhi", "phone": "+91-00000-00002"},
    ],
    "mumbai": [
        {"name": "Dr. Priya Iyer", "speciality": "Pediatrician", "address": "Andheri West, Mumbai", "phone": "+91-00000-00003"},
        {"name": "Dr. Sameer Khan", "speciality": "Diabetologist", "address": "Bandra, Mumbai", "phone": "+91-00000-00004"},
    ],
    "lucknow": [
        {"name": "Dr. Neha Verma", "speciality": "Gynecologist", "address": "Hazratganj, Lucknow", "phone": "+91-00000-00005"},
        {"name": "Dr. Arvind Singh", "speciality": "Orthopedic", "address": "Gomti Nagar, Lucknow", "phone": "+91-00000-00006"},
    ],
}

@app.get("/api/providers")
def list_providers(city: str = Query(..., min_length=2)):
    results = SAMPLE_PROVIDERS.get(city.strip().lower(), [])
    return {
        "city": city,
        "count": len(results),
        "providers": results,
        "note": "Sample demo data. Details ko provider se directly verify karein.",
    }
