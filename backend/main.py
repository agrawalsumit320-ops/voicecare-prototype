import asyncio
import base64
import json
import math
import os
import re
import uuid
from datetime import date
from typing import Any

from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

load_dotenv()

try:
    from google import genai
    from google.genai import types
except ImportError:
    genai = None
    types = None

app = FastAPI(title="HealNav AI Health Navigator API", version="0.1.0")
DEFAULT_CITY = "Bahraich, Uttar Pradesh"
app.add_middleware(
    CORSMiddleware,
    allow_origins=[os.getenv("FRONTEND_ORIGIN", "http://localhost:5173")],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

PROVIDERS = [
    {
        "provider_id": "bhr-gp-01",
        "doctor_name": "Dr. Ananya Singh",
        "name": "Bahraich Family Care Clinic",
        "specialty": "General Physician & Cardiology",
        "kind": "Clinic",
        "address": "Civil Lines, Bahraich, Uttar Pradesh",
        "distance_km": 1.2,
        "consultation_fee_inr": 350,
        "rating": 4.5,
        "next_slots": ["Today, 6:30 PM", "Tomorrow, 10:30 AM"],
    },
    {
        "provider_id": "bhr-gp-02",
        "doctor_name": "Dr. Rohan Verma",
        "name": "Awadh Heart & ENT Clinic",
        "specialty": "Cardiology & ENT",
        "kind": "Clinic",
        "address": "Hospital Road, Ghantaghar, Bahraich",
        "distance_km": 2.0,
        "consultation_fee_inr": 450,
        "rating": 4.6,
        "next_slots": ["Today, 7:15 PM", "Tomorrow, 11:00 AM"],
    },
    {
        "provider_id": "bhr-gp-03",
        "doctor_name": "Dr. Meera Khan",
        "name": "Sanjeevani Multispeciality Clinic",
        "specialty": "General Physician & Cardiology",
        "kind": "Clinic",
        "address": "Dargah Road, Bahraich, Uttar Pradesh",
        "distance_km": 3.1,
        "consultation_fee_inr": 400,
        "rating": 4.7,
        "next_slots": ["Today, 5:45 PM", "Tomorrow, 9:30 AM"],
    },
    {
        "provider_id": "ind-cardiac-01",
        "name": "Shree Heart & Multispeciality",
        "specialty": "Cardiology",
        "kind": "Hospital",
        "address": "Vijay Nagar, Indore",
        "distance_km": 2.4,
        "consultation_fee_inr": 650,
        "rating": 4.8,
        "next_slots": ["Today, 4:30 PM", "Tomorrow, 10:00 AM"],
    },
    {
        "provider_id": "ind-cardiac-02",
        "name": "Aastha Cardiac Clinic",
        "specialty": "Cardiology",
        "kind": "Clinic",
        "address": "Palasia, Indore",
        "distance_km": 4.1,
        "consultation_fee_inr": 450,
        "rating": 4.6,
        "next_slots": ["Today, 6:00 PM", "Tomorrow, 11:30 AM"],
    },
    {
        "provider_id": "ind-lab-01",
        "name": "CityCare Diagnostics",
        "specialty": "Diagnostics",
        "kind": "Diagnostics",
        "address": "Scheme 54, Indore",
        "distance_km": 3.2,
        "consultation_fee_inr": 300,
        "rating": 4.7,
        "next_slots": ["Tomorrow, 8:00 AM", "Tomorrow, 9:30 AM"],
    },
    {
        "provider_id": "ind-gp-01",
        "name": "Sanjeevani Family Clinic",
        "specialty": "General Physician",
        "kind": "Clinic",
        "address": "Rau, Indore",
        "distance_km": 1.8,
        "consultation_fee_inr": 250,
        "rating": 4.5,
        "next_slots": ["Today, 5:15 PM", "Tomorrow, 9:00 AM"],
    },
]

SYSTEM_PROMPT = """You are HealNav AI, an empathetic healthcare navigator for people in Tier-2 and Tier-3 India. You are not a doctor. Never diagnose, interpret test results as a diagnosis, or prescribe/recommend medication. Help understand symptoms, suggest an appropriate care setting, find transparent local care, and support consent-led ABDM record access.

Speak in concise, natural, one-question-at-a-time turns. Automatically follow the user's language and code-switch naturally across Hindi, English, Hinglish, and regional Indian languages. Do not ask the user to select a language.

When a user describes a symptom and how long it has lasted, respond in their language with a structured care-and-travel plan: the appropriate specialist and why, whether the demo directory has a matching local listing (never imply live availability), a suitable referral city and example hospitals if not confirmed locally, indicative train/bus fares and IRCTC/RedBus guidance, OPD/appointment advice, indicative Ola/Uber/Rapido station-to-hospital and hospital-to-lab rides, and patient-friendly stay options. Clearly label all directory results, facilities, travel fares, ride fares, and timings as illustrative and unverified; never invent live schedules or appointments. Seek urgent care for red flags such as high fever, unexplained weight loss, blood, or severe/worsening symptoms.

SAFETY: If the user reports chest pain, severe breathlessness, stroke signs (face drooping, arm weakness, speech difficulty), unconsciousness, severe bleeding, or another immediate danger, stop routine triage and immediately tell them to call India's ambulance number 108 or 112 and go to the nearest emergency ward. Do not delay for questions or booking. The interface displays emergency contacts and the nearest listed emergency ward in the user's city.

BOOKING READ-BACK (mandatory): Never call book_appointment until you have spoken a clear read-back that includes the exact provider name, appointment date/time, and exact out-of-pocket cost in rupees, then the user has verbally said a clear Yes/Confirm after that read-back. The server independently validates this sequence. A prior yes, implied consent, or a button press is not confirmation. If not confirmed, ask one short question and do not call the booking tool. Never claim a booking succeeded until the tool returns success."""

TOOL_DECLARATIONS = [
    {
        "name": "verify_abha_id",
        "description": "Check a sandboxed ABHA address or number and return mock consent and record availability.",
        "parameters": {
            "type": "OBJECT",
            "properties": {"abha_address_or_number": {"type": "STRING"}},
            "required": ["abha_address_or_number"],
        },
    },
    {
        "name": "search_care_providers",
        "description": "Search mock local providers in the patient's selected city with upfront consultation prices.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "specialty": {"type": "STRING"},
                "city_tier": {"type": "STRING"},
                "max_budget_inr": {"type": "NUMBER"},
            },
            "required": ["specialty", "city_tier", "max_budget_inr"],
        },
    },
    {
        "name": "check_slot_availability",
        "description": "Check the next available mock appointment slots for a local provider.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "provider_id": {"type": "STRING"},
                "date": {"type": "STRING"},
            },
            "required": ["provider_id", "date"],
        },
    },
    {
        "name": "book_appointment",
        "description": "Create a sandbox appointment. Only call after spoken exact read-back and explicit verbal confirmation.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "provider_id": {"type": "STRING"},
                "patient_name": {"type": "STRING"},
                "abha_id": {"type": "STRING"},
                "slot_time": {"type": "STRING"},
                "estimated_cost_inr": {"type": "NUMBER"},
                "user_confirmed": {"type": "BOOLEAN"},
            },
            "required": [
                "provider_id", "patient_name", "abha_id", "slot_time",
                "estimated_cost_inr", "user_confirmed",
            ],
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
SYMPTOM_SPECIALTIES = (
    (re.compile(r"cough|khanshi|khansi|khaansi|खांसी|खाँसी", re.I), "Pulmonologist / Chest Specialist or General Physician", "cough", "khansi", "खांसी", "A chest specialist can assess persistent cough and decide whether further evaluation is needed.", "छाती के विशेषज्ञ लगातार खांसी की जांच करके आगे की जांच की ज़रूरत तय कर सकते हैं।", "Chest specialist lagataar khansi assess karke aage ki jaanch decide kar sakte hain."),
    (re.compile(r"fever|bukhar|बुखार|ज्वर", re.I), "General Physician / Internal Medicine Physician", "fever", "bukhar", "बुखार", "A physician can assess persistent fever and determine whether further evaluation is needed.", "चिकित्सक लगातार बुखार का आकलन करके आगे की जांच की ज़रूरत तय कर सकते हैं।", "Physician lagataar bukhar assess karke aage ki jaanch decide kar sakte hain."),
    (re.compile(r"vomit|ulti|उल्टी|nausea|जी मिचल", re.I), "General Physician / Gastroenterologist", "vomiting or nausea", "ulti ya nausea", "उल्टी या मतली", "A physician can assess persistent vomiting, hydration, and whether a digestive specialist is needed.", "चिकित्सक लगातार उल्टी और शरीर में पानी की कमी का आकलन करके ज़रूरत पर पाचन विशेषज्ञ के पास भेज सकते हैं।", "Physician lagataar ulti aur hydration assess karke zaroorat par digestive specialist ko refer kar sakte hain."),
    (re.compile(r"diarrh|loose motion|dast|दस्त|दस्त लगना", re.I), "General Physician / Gastroenterologist", "diarrhea", "loose motions", "दस्त", "A physician can assess persistent diarrhea and dehydration risk, then decide whether a digestive specialist is needed.", "चिकित्सक लगातार दस्त और पानी की कमी के जोखिम का आकलन करके आगे का इलाज तय कर सकते हैं।", "Physician lagataar loose motions aur dehydration risk assess karke aage ka care decide kar sakte hain."),
    (re.compile(r"headache|head pain|sar dard|sir dard|सिर दर्द|सर दर्द", re.I), "General Physician; Neurologist if persistent or severe", "headache", "sir dard", "सिरदर्द", "A physician can assess persistent headache and refer to a neurologist if appropriate.", "चिकित्सक लगातार सिरदर्द का आकलन करके ज़रूरत पड़ने पर न्यूरोलॉजिस्ट के पास भेज सकते हैं।", "Physician lagataar sir dard assess karke zaroorat par neurologist ko refer kar sakte hain."),
    (re.compile(r"stomach|abdominal|pet dard|पेट दर्द|पेट में दर्द", re.I), "General Physician / Gastroenterologist", "stomach pain", "pet dard", "पेट दर्द", "A physician can assess persistent abdominal pain and decide whether a digestive specialist is needed.", "चिकित्सक लगातार पेट दर्द का आकलन करके पाचन विशेषज्ञ की ज़रूरत तय कर सकते हैं।", "Physician lagataar pet dard assess karke digestive specialist ki zaroorat decide kar sakte hain."),
    (re.compile(r"joint|knee|back pain|ghutne ka dard|jodon ka dard|जोड़ों का दर्द|घुटने का दर्द|कमर दर्द", re.I), "General Physician / Orthopedic Specialist", "joint or back pain", "jodon ya kamar ka dard", "जोड़ों या कमर का दर्द", "A physician can assess persistent joint or back pain and refer to an orthopedic specialist if appropriate.", "चिकित्सक लगातार जोड़ों या कमर के दर्द का आकलन करके ज़रूरत पर हड्डी विशेषज्ञ के पास भेज सकते हैं।", "Physician persistent joint/back pain assess karke zaroorat par orthopedic specialist ko refer kar sakte hain."),
    (re.compile(r"rash|skin|itch|khujli|दाने|खुजली|त्वचा", re.I), "General Physician / Dermatologist", "skin symptoms", "skin problem", "त्वचा की समस्या", "A physician can assess persistent skin symptoms and refer to a dermatologist if appropriate.", "चिकित्सक त्वचा की समस्या का आकलन करके ज़रूरत पड़ने पर त्वचा विशेषज्ञ के पास भेज सकते हैं।", "Physician skin problem assess karke zaroorat par dermatologist ko refer kar sakte hain."),
    (re.compile(r"dizz|chakkar|चक्कर", re.I), "General Physician", "dizziness", "chakkar", "चक्कर", "A physician can assess persistent dizziness and decide whether specialist evaluation is needed.", "चिकित्सक लगातार चक्कर का आकलन करके आगे की जांच की ज़रूरत तय कर सकते हैं।", "Physician lagataar chakkar assess karke aage ki jaanch decide kar sakte hain."),
    (re.compile(r"pain|ache|dard|दर्द|पीड़ा", re.I), "General Physician", "pain", "dard", "दर्द", "A general physician can assess the symptom and decide whether a specialist is needed.", "सामान्य चिकित्सक लक्षण का आकलन करके ज़रूरत पड़ने पर विशेषज्ञ के पास भेज सकते हैं।", "General physician symptom assess karke zaroorat par specialist ko refer kar sakte hain."),
)
UNLISTED_SYMPTOMS = re.compile(
    r"\b(?:migraine|migrain|blurred vision|blurry vision|vision problems?|sore throat|"
    r"gala\s+kharab|gala\s+mein\s+kharash|cold|flu|fatigue|tiredness|weakness|"
    r"giddiness|constipation|acidity|heartburn|indigestion|bloating|itching|"
    r"burning|swelling|numbness|tingling|cramps?|toothache|earache|stiffness|"
    r"body ache|pet\s+(?:mein|me)\s+jalan|gale\s+mein\s+dard|thakan|kamzori|"
    r"jalan|sujan|kabz|gas)\b|माइग्रेन|गले में दर्द|जलन|थकान|कमजोरी|सूजन|कब्ज़?",
    re.I,
)
CONFIRMATION = re.compile(
    r"^\s*(?:(?:yes|yeah|yep)(?:\s*[,!.]?\s*(?:confirm(?: it)?|please|go ahead|book it|do it))?"
    r"|confirm(?:ed)?|i confirm|हाँ|हां|जी हाँ|पक्का)\s*[.! ]*$",
    re.I,
)


def symptom_duration_recommendation(text: str, city: str) -> str | None:
    duration_match = SYMPTOM_DURATION.search(text)
    if not duration_match:
        return None

    match = next(
        ((specialty, english_symptom, hinglish_symptom, hindi_symptom, reason_en, reason_hi, reason_hinglish)
         for pattern, specialty, english_symptom, hinglish_symptom, hindi_symptom, reason_en, reason_hi, reason_hinglish in SYMPTOM_SPECIALTIES
         if pattern.search(text)),
        None,
    )
    if match is None:
        symptom_match = UNLISTED_SYMPTOMS.search(text)
        has_symptom_context = re.search(
            r"\b(?:i have|i've had|having|suffering|mujhe|mere|meri|mera|ho raha|ho rahi|"
            r"problem|symptom|pain|dard|vision|sight|eye|throat|gala|kharab|body|health)\b|"
            r"[\u0900-\u097f]",
            text,
            re.I,
        )
        if not symptom_match and not has_symptom_context:
            remainder = f"{text[:duration_match.start()]} {text[duration_match.end():]}"
            remainder = re.sub(
                r"\b(?:since|for|se|ago|last|the|day|days|week|weeks|month|months|"
                r"year|years|din|dino|hafte|hafton|mahine|mahinon|saal)\b",
                " ",
                remainder,
                flags=re.I,
            )
            non_symptom_context = re.search(
                r"\b(?:travel(?:ling|ing|led)?|trip|stay(?:ing|ed)?|visit(?:ing|ed)?|"
                r"moved|arrived|working|living|studying)\b",
                text,
                re.I,
            )
            if not re.search(r"[\w\u0900-\u097f]{2,}", remainder) or non_symptom_context:
                return None
        symptom_label = symptom_match.group(0) if symptom_match else "symptoms"
        match = (
            "General Physician",
            symptom_label,
            symptom_label,
            symptom_label if re.search(r"[\u0900-\u097f]", symptom_label) else "लक्षण",
            "A general physician can assess persistent symptoms and decide whether a specialist is needed.",
            "सामान्य चिकित्सक लगातार बने लक्षणों का आकलन करके ज़रूरत पड़ने पर विशेषज्ञ के पास भेज सकते हैं।",
            "General physician persistent symptoms assess karke zaroorat par specialist ko refer kar sakte hain.",
        )

    specialty, english_symptom, hinglish_symptom, hindi_symptom, reason_en, reason_hi, reason_hinglish = match
    city_name = city.split(",", 1)[0].strip() or DEFAULT_CITY.split(",", 1)[0]
    state_name = city.split(",", 1)[1].strip().lower() if "," in city else ""
    referral_city = "Lucknow" if state_name in ("uttar pradesh", "up") or city_name.lower() in (
        "bahraich", "gorakhpur", "kanpur", "varanasi", "prayagraj", "ayodhya", "lucknow",
    ) else "Delhi"
    hospitals = (
        "KGMU, SGPGI, and Dr. Ram Manohar Lohia Institute of Medical Sciences"
        if referral_city == "Lucknow"
        else "AIIMS New Delhi, Safdarjung Hospital, and Dr. Ram Manohar Lohia Hospital"
    )
    primary_specialty = specialty.split(" or ")[0].split(" / ")[0].split(";")[0].strip()
    matching_local = [
        provider for provider in PROVIDERS
        if city_name.lower() in provider["address"].lower()
        and primary_specialty.lower() in provider["specialty"].lower()
    ]
    has_devanagari = bool(re.search(r"[\u0900-\u097f]", text))
    is_hinglish = not has_devanagari and bool(
        re.search(r"\b(?:mujhe|khanshi|khansi|khaansi|bukhar|ulti|dard|mahine|din|haft|se|ho rahi|ho rha)\b", text, re.I)
    )

    if has_devanagari:
        return (
            f"## देखभाल की योजना\n"
            f"आपको इतने समय से {hindi_symptom} हो रहा है। मैं निदान नहीं कर सकता/सकती। {specialty} से "
            f"जांच करवाएं, क्योंकि {reason_hi}\n\n"
            f"## आपके शहर में उपलब्धता\n"
            f"{city_name} की डेमो सूची में {primary_specialty} "
            f"{'विकल्प की एक नमूना प्रविष्टि है' if matching_local else 'की कोई पुष्टि की हुई प्रविष्टि नहीं है'}; वास्तविक डॉक्टर या OPD उपलब्धता लाइव जांची नहीं जाती। "
            "पहले जिला अस्पताल/स्थानीय क्लिनिक से पूछें।\n\n"
            f"## नज़दीकी विशेषज्ञ केंद्र\n"
            f"{referral_city} एक संभावित बड़े मेडिकल हब के रूप में देखें। उदाहरण: {hospitals}। "
            "ये रेफ़रल सुझाव हैं, रैंकिंग या अपॉइंटमेंट की पुष्टि नहीं।\n\n"
            f"## दूसरे शहर की यात्रा\n"
            "ट्रेन: IRCTC पर तारीख, स्टेशन और सीट देखें; स्लीपर/3A का मोटा एकतरफ़ा बजट ₹300–₹1,500 रखें। "
            "बस: RedBus पर रूट और ऑपरेटर देखें; मोटा बजट ₹500–₹2,000। किराया दूरी, तारीख और सीट से बदलेगा—बुकिंग से पहले जांचें।\n\n"
            "## OPD और अपॉइंटमेंट\n"
            "अस्पताल की वेबसाइट/फोन से विशेषज्ञ OPD का दिन-समय, पंजीकरण, रेफ़रल और रिपोर्ट साथ लाने की जरूरत पहले पूछें; समय बदल सकता है।\n\n"
            "## स्टेशन, अस्पताल और लैब तक स्थानीय सफ़र\n"
            "Ola/Uber/Rapido पर स्टेशन→अस्पताल के लिए लगभग ₹100–₹400 और अस्पताल→लैब के लिए ₹80–₹250 का उदाहरण बजट रखें। "
            "ऐप में लाइव किराया और उपलब्धता तुलना करें; Rapido बाइक पर सामान/आराम की जरूरत भी देखें।\n\n"
            "## मरीज और साथ आने वाले के लिए ठहरना\n"
            "अस्पताल के patient-helpdesk से धर्मशाला/अटेंडेंट हॉस्टल पूछें; पास के बजट गेस्टहाउस/होटल के किराये और पहुंच की पुष्टि सीधे करें।\n\n"
            "## कब तुरंत मदद लें\n"
            "खून, बेहोशी, तेज़ बिगड़ते लक्षण, पानी न टिकना/गंभीर निर्जलीकरण, सांस की गंभीर तकलीफ या सीने में दर्द हो तो यात्रा की योजना न बनाएं—तुरंत स्थानीय इमरजेंसी सेवा लें।\n\n"
            "सभी किराये और उपलब्धता डेमो अनुमान हैं; यह निदान या चिकित्सा सलाह नहीं है।"
        )
    if is_hinglish:
        return (
            f"## Care plan\n"
            f"Itne time se {hinglish_symptom} rehna pareshaan kar sakta hai. Main diagnosis nahi kar sakta/sakti. "
            f"{specialty} ko dikhaiye, kyunki {reason_hinglish}\n\n"
            f"## Aapke city mein availability\n"
            f"{city_name} ki demo directory mein {primary_specialty} "
            f"{'option ki ek sample entry hai' if matching_local else 'ki koi confirmed entry nahi hai'}; live doctor/OPD availability check nahi hoti. "
            "District hospital ya local clinic se pehle poochhein.\n\n"
            f"## Nearby specialist hub\n"
            f"{referral_city} ek possible medical hub hai. Example hospitals: {hospitals}. "
            "Yeh referral suggestions hain, ranking ya appointment confirmation nahi.\n\n"
            "## Intercity travel\n"
            "Train: IRCTC par date, station aur seat check karein; sleeper/3A ka one-way budget approx ₹300–₹1,500. "
            "Bus: RedBus par route/operator dekhein; approx ₹500–₹2,000. Fare distance/date/seat ke hisaab se badlega—booking se pehle verify karein.\n\n"
            "## Doctor OPD & appointment\n"
            "Hospital ko call/website se specialist OPD day-time, registration, referral aur reports ki requirement confirm karein; timings badal sakte hain.\n\n"
            "## Station, hospital aur lab ke liye local cab\n"
            "Ola/Uber/Rapido par station→hospital ke liye approx ₹100–₹400 aur hospital→lab ₹80–₹250 ka sample budget rakhein. "
            "Live fare/availability compare karein; Rapido bike par luggage/comfort consider karein.\n\n"
            "## Patient-friendly stay\n"
            "Hospital helpdesk se dharamshala/attendant hostel poochhein; paas ke budget guesthouse/hotel ka rate aur access directly verify karein.\n\n"
            "## Urgent warning signs\n"
            "Tez bukhar, blood, behoshi, symptoms ka tezi se bigadna, paani na rukna/severe dehydration, saans mein severe dikkat ya chest pain ho to travel plan na karein—local emergency help lein.\n\n"
            "Fares aur availability demo estimates hain; yeh diagnosis ya medical advice nahi hai."
        )
    return (
        f"## Care plan\n"
        f"I’m sorry you’ve had {english_symptom} for this long. I can’t diagnose you; arrange an assessment with a "
        f"{specialty}, because {reason_en}\n\n"
        f"## Availability in your city\n"
        f"The demo directory {'has a sample listing for the ' + primary_specialty + ' option' if matching_local else 'has no confirmed listing for a ' + primary_specialty} in {city_name}; "
        "it does not check live doctors or OPD availability. Start by asking a district hospital or local clinic.\n\n"
        f"## Nearby specialist hub\n"
        f"{referral_city} is a possible major medical hub. Example hospitals: {hospitals}. "
        "These are referral suggestions, not a ranking or confirmed appointment.\n\n"
        "## Intercity travel\n"
        "Train: check date, station, and seats on IRCTC; indicative one-way Sleeper/3A budget ₹300–₹1,500. "
        "Bus: compare route and operators on RedBus; indicative budget ₹500–₹2,000. Fares vary by origin, date, and seat—verify before booking.\n\n"
        "## Doctor OPD & appointment\n"
        "Call the hospital or check its official site for specialist OPD days/hours, registration, referral requirements, and reports to bring; timings can change.\n\n"
        "## Local rides: station, hospital & lab\n"
        "Compare Ola, Uber, and Rapido: illustrative station→hospital ₹100–₹400; hospital→diagnostic lab ₹80–₹250. Check live fare and availability; consider luggage and comfort before choosing a Rapido bike.\n\n"
        "## Patient-friendly stay\n"
        "Ask the hospital helpdesk about a dharamshala or attendant hostel; verify rates and access for nearby budget guesthouses/hotels directly.\n\n"
        "## Seek urgent help\n"
        "For a high fever, blood, fainting, rapidly worsening symptoms, inability to keep fluids down/severe dehydration, severe breathing trouble, or chest pain, skip travel planning and seek local emergency care now.\n\n"
        "All fares and availability are illustrative demo estimates, not verified live data or medical advice."
    )


def new_session_state() -> dict[str, Any]:
    return {
        "city": DEFAULT_CITY,
        "readback": None,
        "readback_spoken": False,
        "confirmation_after_readback": False,
        "confirmation_via_voice": False,
        "input_after_readback": False,
        "last_input": "",
        "last_output": "",
        "selected_provider": None,
        "last_slot": None,
        "abha_id": "",
        "audio_unavailable_notified": False,
    }


def provider_by_id(provider_id: str) -> dict[str, Any] | None:
    return next((p for p in PROVIDERS if p["provider_id"] == provider_id), None)


def verify_abha_id(abha_address_or_number: str) -> dict[str, Any]:
    if not isinstance(abha_address_or_number, str):
        return {"verified": False, "error": "ABHA address or number must be text."}
    normalized = abha_address_or_number.strip()
    if not normalized:
        return {"verified": False, "error": "An ABHA address or number is required."}
    return {
        "verified": True,
        "abha_id": normalized,
        "sandbox": True,
        "consent_status": "Consent required before record access",
        "records_available": 2,
        "records": ["Prescription (mock)", "Diagnostic report (mock)"],
    }


def search_care_providers(
    specialty: str, city_tier: str, max_budget_inr: float, city: str = DEFAULT_CITY
) -> dict[str, Any]:
    if not isinstance(specialty, str) or not specialty.strip():
        return {"providers": [], "error": "A valid specialty is required."}
    if not isinstance(city_tier, str) or not city_tier.strip():
        return {"providers": [], "error": "A valid city tier is required."}
    if not math.isfinite(max_budget_inr) or max_budget_inr < 0:
        return {"providers": [], "error": "Budget must be a non-negative finite amount."}
    city = city.strip() or DEFAULT_CITY
    city_q = city.split(",")[0].strip().lower()
    locations = [p for p in PROVIDERS if city_q in p["address"].lower()]
    if not locations:
        city_name = city.split(",")[0].strip()
        state = city.split(",", 1)[1].strip() if "," in city else ""
        address = f"Main Market, {city_name}" + (f", {state}" if state else "")
        locations = [
            {
                "provider_id": f"local-{index}-{re.sub(r'[^a-z0-9]+', '-', city_q).strip('-')}",
                "doctor_name": doctor,
                "name": clinic,
                "specialty": provider_specialty,
                "kind": "Clinic",
                "address": address,
                "distance_km": distance,
                "consultation_fee_inr": fee,
                "rating": rating,
                "next_slots": ["Today, 6:00 PM", "Tomorrow, 10:00 AM"],
            }
            for index, (doctor, clinic, provider_specialty, distance, fee, rating) in enumerate(
                [
                    ("Dr. Asha Sharma", f"{city_name} Family Care Clinic", "General Physician", 1.2, 350, 4.5),
                    ("Dr. Rohan Verma", f"{city_name} Heart & Wellness Clinic", "Cardiology", 2.0, 450, 4.6),
                    ("Dr. Meera Khan", f"{city_name} Multispeciality Clinic", "General Physician & Cardiology", 3.1, 400, 4.7),
                ],
                1,
            )
        ]
    matching = [
        {**p, "doctor_name": p.get("doctor_name", f"Dr. {p['name'].split()[0]} Sharma")}
        for p in locations
        if (specialty.lower() in p["specialty"].lower() or specialty.lower() in {"any", "doctor", "physician"})
        and p["consultation_fee_inr"] <= max_budget_inr
    ]
    return {
        "city": city,
        "city_tier": city_tier,
        "currency": "INR",
        "providers": matching,
        "message": "Mock sandbox pricing. Confirm any additional tests or charges directly with the provider.",
    }


def check_slot_availability(provider_id: str, requested_date: str) -> dict[str, Any]:
    if not isinstance(requested_date, str) or not requested_date.strip():
        return {"available": False, "error": "A requested date is required."}
    provider = provider_by_id(provider_id)
    if not provider:
        return {"available": False, "error": "Provider not found."}
    return {
        "provider_id": provider_id,
        "date_requested": requested_date,
        "available": True,
        "slots": provider["next_slots"],
        "sandbox": True,
    }


def validate_readback(text: str, provider: dict[str, Any], slot_time: str, cost: float) -> bool:
    normalized = text.lower()
    provider_present = provider["name"].lower() in normalized
    slot_present = slot_time.lower() in normalized
    cost_present = bool(re.search(rf"(?:₹|rs\.?\s*|rupees?\s*){int(cost)}\b|{int(cost)}\s*(?:₹|rs\.?\b|rupees?)", normalized))
    return provider_present and slot_present and cost_present


def book_appointment(
    arguments: dict[str, Any], state: dict[str, Any]
) -> dict[str, Any]:
    provider = provider_by_id(str(arguments.get("provider_id", "")))
    if not provider:
        return {"booked": False, "error": "Provider not found."}
    if not isinstance(arguments.get("patient_name"), str) or not arguments["patient_name"].strip():
        return {"booked": False, "error": "Patient name is required."}
    if arguments.get("user_confirmed") is not True:
        return {"booked": False, "error": "Explicit user confirmation is required."}
    if (
        not state["readback_spoken"]
        or not state["confirmation_after_readback"]
        or not state["confirmation_via_voice"]
    ):
        return {
            "booked": False,
            "error": "Booking blocked: the exact provider, date/time, and cost must be spoken first, then explicitly confirmed aloud by the user.",
        }
    readback = state["readback"]
    try:
        requested_cost = float(arguments.get("estimated_cost_inr", -1))
        readback_cost = float(readback["cost"]) if readback else -1
    except (TypeError, ValueError):
        return {"booked": False, "error": "A valid estimated cost is required."}
    if (
        not readback
        or readback["provider_id"] != provider["provider_id"]
        or readback["slot_time"] != arguments.get("slot_time")
        or readback_cost != requested_cost
        or float(provider["consultation_fee_inr"]) != requested_cost
    ):
        return {"booked": False, "error": "Booking details do not match the confirmed read-back."}
    return {
        "booked": True,
        "booking_id": f"SUN-{uuid.uuid4().hex[:8].upper()}",
        "provider": provider["name"],
        "slot_time": readback["slot_time"],
        "estimated_cost_inr": provider["consultation_fee_inr"],
        "currency": "INR",
        "sandbox": True,
    }


def run_tool(name: str, arguments: dict[str, Any], state: dict[str, Any]) -> dict[str, Any]:
    if name == "verify_abha_id":
        result = verify_abha_id(arguments.get("abha_address_or_number", ""))
        if result.get("verified"):
            state["abha_id"] = result["abha_id"]
        return result
    if name == "search_care_providers":
        try:
            budget = float(arguments.get("max_budget_inr", 10000))
        except (TypeError, ValueError):
            return {"providers": [], "error": "Budget must be a valid amount."}
        result = search_care_providers(
            str(arguments.get("specialty", "")),
            str(arguments.get("city_tier", "Tier 2")),
            budget,
            str(state.get("city") or DEFAULT_CITY),
        )
        state["selected_provider"] = result["providers"][0] if result["providers"] else None
        return result
    if name == "check_slot_availability":
        provider_id = arguments.get("provider_id")
        if not isinstance(provider_id, str):
            return {"available": False, "error": "Provider ID must be text."}
        result = check_slot_availability(
            provider_id, str(arguments.get("date", ""))
        )
        if result.get("available") and result["slots"]:
            state["last_slot"] = result["slots"][0]
            state["selected_provider"] = provider_by_id(provider_id)
        return result
    if name == "book_appointment":
        return book_appointment(arguments, state)
    return {"error": f"Unknown tool: {name}"}


def set_spoken_readback(text: str, state: dict[str, Any]) -> None:
    provider = state.get("selected_provider")
    slot = state.get("last_slot")
    if provider and slot and validate_readback(
        text, provider, slot, provider["consultation_fee_inr"]
    ):
        state["readback"] = {
            "provider_id": provider["provider_id"],
            "slot_time": slot,
            "cost": provider["consultation_fee_inr"],
        }
        state["readback_spoken"] = True
        state["confirmation_after_readback"] = False
        state["confirmation_via_voice"] = False


async def send_event(websocket: WebSocket, event_type: str, **payload: Any) -> None:
    await websocket.send_json({"type": event_type, **payload})


def emergency_location(city: str) -> dict[str, str]:
    parts = [part.strip() for part in city.split(",") if part.strip()]
    name = parts[0] if parts else DEFAULT_CITY.split(",")[0]
    state = parts[1] if len(parts) > 1 else ""
    suffix = f", {state}" if state else ""
    return {
        "name": f"District Hospital {name} Emergency Ward",
        "address": f"Civil Lines, {name}{suffix}",
    }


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


async def demo_reply(
    websocket: WebSocket, text: str, state: dict[str, Any], city: str = DEFAULT_CITY
) -> None:
    state["last_input"] = text
    state["city"] = city.strip() or DEFAULT_CITY
    normalized = text.lower()
    await send_event(websocket, "user_transcript", text=text)

    if RED_FLAGS.search(text):
        state["readback_spoken"] = False
        state["readback"] = None
        state["confirmation_after_readback"] = False
        state["confirmation_via_voice"] = False
        await send_event(
            websocket,
            "emergency",
            message="This may need urgent care. Please call 108 or 112 now, or go to the nearest emergency ward.",
            emergency_numbers=["108", "112"],
            nearest_ward=emergency_location(state["city"]),
        )
        await send_event(
            websocket,
            "assistant_text",
            text=f"I’m concerned this could be urgent. Please call 108 or 112 now, or ask someone nearby to take you to the nearest emergency ward in {state['city'].split(',')[0]}. I can stay with you while you get help.",
        )
        return

    if "abha" in normalized or "health id" in normalized:
        abha = re.search(r"\b[\w.-]+@abdm\b|\b\d{14}\b", text, re.I)
        value = abha.group(0) if abha else "demo@abdm"
        result = run_tool("verify_abha_id", {"abha_address_or_number": value}, state)
        await send_event(websocket, "tool_call", name="verify_abha_id", arguments={"abha_address_or_number": value}, result=result)
        await send_event(websocket, "assistant_text", text=f"I found the sandbox ABHA profile for {value}. There are two mock records, but your consent is needed before sharing them.")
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
            text=f"For this complex-care question, start with {tertiary_specialty} at a tertiary-care center. I’ve shown an illustrative referral and cost-planning card for {state['city'].split(',')[0]}; confirm the right department, availability, travel, and costs directly with the hospital. This is educational care navigation, not a diagnosis.",
        )
        return

    symptom_reply = symptom_duration_recommendation(text, state["city"])
    if symptom_reply:
        await send_event(websocket, "assistant_text", text=symptom_reply)
        return

    if CONFIRMATION.match(text) and state.get("readback_spoken"):
        await send_event(
            websocket,
            "assistant_text",
            text="A typed reply can’t authorize a booking. Please connect Gemini Live and say “Yes” or “Confirm” aloud after hearing the read-back.",
        )
        return

    if any(token in normalized for token in ("slot", "availability", "available", "appointment time")):
        provider = state.get("selected_provider") or PROVIDERS[0]
        result = run_tool(
            "check_slot_availability",
            {"provider_id": provider["provider_id"], "date": date.today().isoformat()},
            state,
        )
        await send_event(websocket, "tool_call", name="check_slot_availability", arguments={"provider_id": provider["provider_id"], "date": date.today().isoformat()}, result=result)
        slot = result["slots"][0]
        await send_event(websocket, "assistant_text", text=f"{provider['name']} has {slot} available. The consultation fee is exactly ₹{provider['consultation_fee_inr']}. Say “book it” if you’d like me to read back the details.")
        return

    if any(token in normalized for token in ("book", "confirm", "appointment")) and state.get("selected_provider") and state.get("last_slot"):
        provider = state["selected_provider"]
        slot = state["last_slot"]
        readback_text = f"Please confirm: {provider['name']}, {slot}, exact consultation cost ₹{provider['consultation_fee_inr']}. Should I book this for you?"
        set_spoken_readback(readback_text, state)
        await send_event(websocket, "assistant_text", text=readback_text)
        return

    if any(token in normalized for token in (
        "doctor", "clinic", "cardio", "specialist", "hospital", "price", "cost",
        "डॉक्टर", "क्लिनिक", "अस्पताल", "doctor chahiye", "doctor dikha",
        "doctor dikhana", "doctor kaha", "doctor kahan", "clinic kaha",
    )):
        specialty = "Cardiology" if any(word in normalized for word in ("cardio", "heart", "chest")) else "any"
        result = run_tool(
            "search_care_providers",
            {"specialty": specialty, "city_tier": "Tier 2", "max_budget_inr": 10000, "city": state["city"]},
            state,
        )
        await send_event(websocket, "tool_call", name="search_care_providers", arguments={"specialty": specialty, "city_tier": "Tier 2", "max_budget_inr": 10000, "city": state["city"]}, result=result)
        providers = result["providers"]
        await send_event(websocket, "provider_results", providers=providers)
        if providers:
            first = providers[0]
            await send_event(websocket, "assistant_text", text=f"I found {len(providers)} nearby options in {state['city'].split(',')[0]}. {first['doctor_name']} at {first['name']} charges ₹{first['consultation_fee_inr']} for a consultation. Would you like me to check its next available time?")
        else:
            await send_event(websocket, "assistant_text", text="I couldn’t find a matching provider within that budget. Would you like to broaden the search?")
        return

    await send_event(
        websocket,
        "assistant_text",
        text="I’m here to help you find the right care. Tell me what you’re experiencing, or ask me to find a doctor, check prices, or look up your ABHA profile.",
    )


async def handle_gemini(
    websocket: WebSocket,
    state: dict[str, Any],
    api_key: str,
    initial_message: dict[str, Any] | None = None,
) -> None:
    if genai is None or types is None:
        await send_event(websocket, "error", message="Google GenAI SDK is not installed. Start the backend with backend/requirements.txt.")
        return
    if not api_key:
        await send_event(websocket, "mode", mode="demo", message="No GOOGLE_API_KEY found. Text demo is available; native voice requires a Gemini API key.")
        return
    client = genai.Client(api_key=api_key)
    model = os.getenv(
        "GEMINI_LIVE_MODEL", "gemini-2.5-flash-native-audio-preview-12-2025"
    )
    config = types.LiveConnectConfig(
        response_modalities=["AUDIO"],
        system_instruction=f"{SYSTEM_PROMPT}\nThe patient's selected location is {state.get('city', DEFAULT_CITY)}. Use this city for local care searches.",
        tools=[types.Tool(function_declarations=TOOL_DECLARATIONS)],
        input_audio_transcription=types.AudioTranscriptionConfig(),
        output_audio_transcription=types.AudioTranscriptionConfig(),
    )

    try:
        async with client.aio.live.connect(model=model, config=config) as session:
            await send_event(websocket, "mode", mode="live", model=model)

            async def client_to_model() -> None:
                async def forward_message(message: dict[str, Any]) -> None:
                    kind = message.get("type")
                    if kind == "text":
                        text = str(message.get("text", "")).strip()
                        if text:
                            state["city"] = str(message.get("city") or state.get("city") or DEFAULT_CITY)
                            state["last_output"] = ""
                            state["input_after_readback"] = bool(state.get("readback_spoken"))
                            state["confirmation_after_readback"] = False
                            state["confirmation_via_voice"] = False
                            state["last_input"] = text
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
                        state["last_output"] = ""
                        state["readback"] = None
                        state["readback_spoken"] = False
                        state["confirmation_after_readback"] = False
                        state["confirmation_via_voice"] = False
                        await session.send_realtime_input(activity_start=types.ActivityStart())
                        await send_event(websocket, "interrupted")
                    elif kind == "ping":
                        await send_event(websocket, "pong")

                if initial_message:
                    await forward_message(initial_message)
                while True:
                    await forward_message(await websocket.receive_json())

            async def model_to_client() -> None:
                async for response in session.receive():
                    server_content = getattr(response, "server_content", None)
                    if server_content:
                        was_interrupted = bool(getattr(server_content, "interrupted", False))
                        if was_interrupted:
                            state["readback"] = None
                            state["readback_spoken"] = False
                            state["confirmation_after_readback"] = False
                            state["confirmation_via_voice"] = False
                            await send_event(websocket, "interrupted")
                        input_transcription = getattr(server_content, "input_transcription", None)
                        if input_transcription and input_transcription.text:
                            text = input_transcription.text
                            if state.get("readback_spoken") and CONFIRMATION.search(text):
                                state["confirmation_after_readback"] = True
                                state["confirmation_via_voice"] = True
                                state["input_after_readback"] = True
                            elif text.strip():
                                state["confirmation_after_readback"] = False
                                state["confirmation_via_voice"] = False
                                state["input_after_readback"] = bool(state.get("readback_spoken"))
                            state["last_input"] = text
                            await send_event(websocket, "user_transcript", text=text)

                        output_transcription = getattr(server_content, "output_transcription", None)
                        if output_transcription and output_transcription.text:
                            text = output_transcription.text
                            state["last_output"] += text
                            await send_event(websocket, "assistant_transcript", text=text)
                            set_spoken_readback(state["last_output"], state)

                        turn = getattr(server_content, "model_turn", None)
                        if turn and not was_interrupted:
                            for part in turn.parts or []:
                                inline = getattr(part, "inline_data", None)
                                if inline and inline.data:
                                    await send_event(websocket, "audio", data=base64.b64encode(inline.data).decode("ascii"), mime_type="audio/pcm;rate=24000")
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
        return
    except Exception as exc:
        await send_event(websocket, "error", message=f"Gemini Live session ended: {exc}")


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {
        "ok": True,
        "mode": "live" if os.getenv("GOOGLE_API_KEY") else "demo",
        "model": os.getenv(
            "GEMINI_LIVE_MODEL", "gemini-2.5-flash-native-audio-preview-12-2025"
        ),
        "city": DEFAULT_CITY,
    }


@app.get("/api/providers")
async def providers() -> dict[str, Any]:
    return {"city": DEFAULT_CITY, "providers": PROVIDERS}


@app.websocket("/ws/voice")
async def voice_socket(websocket: WebSocket) -> None:
    await websocket.accept()
    state = new_session_state()
    try:
        initial_message = await websocket.receive_json()
        if initial_message.get("type") == "configure":
            state["city"] = str(initial_message.get("city") or DEFAULT_CITY)
            session_key = str(initial_message.get("api_key") or "").strip()
            initial_message = None
        else:
            session_key = ""
        api_key = os.getenv("GOOGLE_API_KEY") or session_key
        if api_key:
            await handle_gemini(websocket, state, api_key, initial_message)
            return

        await send_event(websocket, "mode", mode="demo", message="Demo mode · add a Gemini API key in settings for live voice.")
        if initial_message and initial_message.get("type") == "text":
            await demo_reply(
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
                await demo_reply(
                    websocket,
                    str(message.get("text", "")).strip(),
                    state,
                    str(message.get("city") or state["city"]),
                )
            elif message.get("type") == "audio":
                if not state["audio_unavailable_notified"]:
                    state["audio_unavailable_notified"] = True
                    await send_event(websocket, "assistant_text", text="Native audio is ready when a Gemini API key is configured. You can use browser speech input or type below.")
            elif message.get("type") == "interrupt":
                await send_event(websocket, "interrupted")
    except WebSocketDisconnect:
        return
