import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from main import (
    app,
    book_appointment,
    check_slot_availability,
    emergency_location,
    new_session_state,
    detect_tertiary_care,
    symptom_duration_recommendation,
    provider_by_id,
    RED_FLAGS,
    search_care_providers,
    set_spoken_readback,
)


class BookingSafetyTests(unittest.TestCase):
    def setUp(self):
        self.state = new_session_state()
        self.provider = provider_by_id("ind-cardiac-01")
        self.slot = "Today, 4:30 PM"
        self.arguments = {
            "provider_id": self.provider["provider_id"],
            "patient_name": "Demo patient",
            "abha_id": "",
            "slot_time": self.slot,
            "estimated_cost_inr": self.provider["consultation_fee_inr"],
            "user_confirmed": True,
        }

    def test_booking_is_blocked_without_spoken_readback_and_verbal_yes(self):
        result = book_appointment(self.arguments, self.state)
        self.assertFalse(result["booked"])
        self.assertIn("spoken", result["error"])

    def test_booking_requires_exact_confirmed_details(self):
        check_slot_availability(self.provider["provider_id"], "today")
        self.state["selected_provider"] = self.provider
        self.state["last_slot"] = self.slot

        set_spoken_readback(
            f"Please confirm: {self.provider['name']}, {self.slot}, exact consultation cost ₹650.",
            self.state,
        )
        self.assertTrue(self.state["readback_spoken"])
        blocked = book_appointment(self.arguments, self.state)
        self.assertFalse(blocked["booked"])
        self.assertIn("explicitly confirmed", blocked["error"])

        self.state["confirmation_after_readback"] = True
        typed_confirmation = book_appointment(self.arguments, self.state)
        self.assertFalse(typed_confirmation["booked"])
        self.assertIn("aloud", typed_confirmation["error"])

        self.state["confirmation_via_voice"] = True
        result = book_appointment(self.arguments, self.state)
        self.assertTrue(result["booked"])
        self.assertEqual(result["estimated_cost_inr"], 650)

    def test_booking_rejects_mismatched_confirmed_price(self):
        self.state.update(
            readback={
                "provider_id": self.provider["provider_id"],
                "slot_time": self.slot,
                "cost": 650,
            },
            readback_spoken=True,
            confirmation_after_readback=True,
            confirmation_via_voice=True,
        )
        wrong_price = {**self.arguments, "estimated_cost_inr": 451}
        result = book_appointment(wrong_price, self.state)
        self.assertFalse(result["booked"])
        self.assertIn("do not match", result["error"])


class EmergencyDetectionTests(unittest.TestCase):
    def test_english_hindi_and_hinglish_red_flags_are_detected(self):
        for phrase in (
            "I have chest pain",
            "मुझे सीने में दर्द है",
            "Mujhe seene mein dard ho raha hai",
            "Saans lene mein takleef ho rahi hai",
        ):
            with self.subTest(phrase=phrase):
                self.assertRegex(phrase, RED_FLAGS)

    def test_non_emergency_text_does_not_match(self):
        self.assertNotRegex("I need a nearby clinic", RED_FLAGS)

    def test_emergency_ward_uses_selected_city(self):
        ward = emergency_location("Bahraich, Uttar Pradesh")
        self.assertIn("Bahraich", ward["name"])
        self.assertIn("Bahraich, Uttar Pradesh", ward["address"])


class TertiaryCareDetectionTests(unittest.TestCase):
    def test_complex_care_is_detected_in_english_hindi_and_hinglish(self):
        examples = {
            "I have stage 4 leukemia, where can I get treatment and what will it cost?": "Hemato-Oncology / Medical Oncology",
            "Mujhe stage 4 ka leukemia hai, ilaj kaha se karana chahiye aur kitna kharcha aayega": "Hemato-Oncology / Medical Oncology",
            "मुझे कैंसर का इलाज कहाँ मिलेगा और कितना खर्च होगा": "Hemato-Oncology / Medical Oncology",
            "I need complex heart surgery": "Cardiology / Cardiothoracic Surgery",
            "I need neurosurgery": "Neurosurgery / Neurology",
        }
        for phrase, expected in examples.items():
            with self.subTest(phrase=phrase):
                self.assertEqual(detect_tertiary_care(phrase), expected)

    def test_routine_doctor_query_is_not_tertiary(self):
        self.assertIsNone(detect_tertiary_care("Find a nearby doctor"))

    def test_demo_websocket_emits_a_tertiary_referral_event(self):
        with patch.dict("os.environ", {"GOOGLE_API_KEY": ""}):
            with TestClient(app) as client:
                with client.websocket_connect("/ws/voice") as websocket:
                    websocket.send_json({"type": "configure", "city": "Bahraich, Uttar Pradesh"})
                    websocket.receive_json()
                    websocket.send_json({
                        "type": "text",
                        "text": "Mujhe stage 4 ka leukemia hai, ilaj kaha se karana chiyee aur kitna kharcha aayega",
                        "city": "Bahraich, Uttar Pradesh",
                    })
                    events = []
                    while True:
                        event = websocket.receive_json()
                        events.append(event)
                        if event["type"] == "assistant_text":
                            break
                    referral = next(event for event in events if event["type"] == "tertiary_referral")
                    self.assertEqual(referral["specialty"], "Hemato-Oncology / Medical Oncology")
                    self.assertEqual(referral["city"], "Bahraich, Uttar Pradesh")


class SymptomDurationFallbackTests(unittest.TestCase):
    def test_hinglish_cough_with_duration_gets_local_specialist_advice(self):
        reply = symptom_duration_recommendation(
            "Mujhe 1 months se jyada ho gye khanshi aa rhi hai",
            "Bahraich, Uttar Pradesh",
        )
        self.assertIn("Pulmonologist / Chest Specialist", reply)
        self.assertIn("Bahraich", reply)
        self.assertIn("Tez bukhar", reply)
        self.assertNotIn("I’m here to help you find the right care", reply)

    def test_hindi_and_english_symptom_recommendations_follow_user_language(self):
        hindi = symptom_duration_recommendation(
            "मुझे दो महीने से खांसी है", "Bahraich, Uttar Pradesh"
        )
        english = symptom_duration_recommendation(
            "I have had a cough for two months", "Lucknow, Uttar Pradesh"
        )
        self.assertIn("जिला अस्पताल", hindi)
        self.assertIn("district hospital", english)
        self.assertIn("Lucknow", english)

    def test_short_hinglish_and_hindi_symptom_phrases_get_a_complete_plan(self):
        examples = (
            ("5 din se ulti", "General Physician / Gastroenterologist", "IRCTC", "RedBus"),
            ("5 din se khanshi", "Pulmonologist / Chest Specialist", "Ola", "Rapido"),
            ("मुझे ५ दिन से बुखार है", "General Physician / Internal Medicine Physician", "OPD", "दूसरे शहर की यात्रा"),
        )
        for phrase, specialist, travel_option, local_ride in examples:
            with self.subTest(phrase=phrase):
                reply = symptom_duration_recommendation(phrase, "Bahraich, Uttar Pradesh")
                self.assertIsNotNone(reply)
                self.assertIn(specialist, reply)
                self.assertIn("Bahraich", reply)
                self.assertIn("उपलब्धता" if "मुझे" in phrase else "availability", reply)
                self.assertIn(travel_option, reply)
                self.assertIn(local_ride, reply)

    def test_unlisted_english_and_hinglish_symptoms_get_structured_plans(self):
        examples = (
            ("migraine for 5 days", "migraine"),
            ("3 din se pet mein jalan", "pet mein jalan"),
            ("blurred vision for 5 days", "blurred vision"),
            ("5 din se gala kharab", "gala kharab"),
        )
        for phrase, symptom in examples:
            with self.subTest(phrase=phrase):
                reply = symptom_duration_recommendation(phrase, "Bahraich, Uttar Pradesh")
                self.assertIsNotNone(reply)
                self.assertIn(symptom, reply.lower())
                self.assertIn("General Physician", reply)
                self.assertIn("IRCTC", reply)
                self.assertIn("Patient-friendly stay", reply)

    def test_demo_websocket_returns_structured_plan_for_unlisted_symptoms(self):
        with patch.dict("os.environ", {"GOOGLE_API_KEY": ""}):
            with TestClient(app) as client:
                with client.websocket_connect("/ws/voice") as websocket:
                    websocket.send_json({"type": "configure", "city": "Bahraich, Uttar Pradesh"})
                    self.assertEqual(websocket.receive_json()["type"], "mode")
                    for phrase in (
                        "migraine for 5 days",
                        "3 din se pet mein jalan",
                        "blurred vision for 5 days",
                        "5 din se gala kharab",
                    ):
                        with self.subTest(phrase=phrase):
                            websocket.send_json({
                                "type": "text",
                                "text": phrase,
                                "city": "Bahraich, Uttar Pradesh",
                            })
                            self.assertEqual(websocket.receive_json()["type"], "user_transcript")
                            response = websocket.receive_json()
                            self.assertEqual(response["type"], "assistant_text")
                            self.assertIn("## Care plan", response["text"])
                            self.assertIn("IRCTC", response["text"])
                            self.assertIn("Patient-friendly stay", response["text"])

    def test_demo_websocket_uses_current_city_for_hinglish_symptom_reply(self):
        with patch.dict("os.environ", {"GOOGLE_API_KEY": ""}):
            with TestClient(app) as client:
                with client.websocket_connect("/ws/voice") as websocket:
                    websocket.send_json({"type": "configure", "city": "Lucknow, Uttar Pradesh"})
                    websocket.receive_json()
                    websocket.send_json({
                        "type": "text",
                        "text": "Mujhe 1 months se jyada ho gye khanshi aa rhi hai",
                        "city": "Lucknow, Uttar Pradesh",
                    })
                    self.assertEqual(websocket.receive_json()["type"], "user_transcript")
                    response = websocket.receive_json()
                    self.assertEqual(response["type"], "assistant_text")
                    self.assertIn("Pulmonologist / Chest Specialist", response["text"])
                    self.assertIn("IRCTC", response["text"])
                    self.assertIn("RedBus", response["text"])
                    self.assertIn("Patient-friendly stay", response["text"])
                    self.assertIn("Lucknow", response["text"])


class LocationAwareProviderTests(unittest.TestCase):
    def test_bahraich_search_returns_three_local_mock_options(self):
        result = search_care_providers("any", "Tier 2", 10000, "Bahraich, Uttar Pradesh")
        providers = result["providers"]
        self.assertEqual(len(providers), 3)
        self.assertTrue(all("Bahraich" in provider["address"] for provider in providers))
        self.assertTrue(all(300 <= provider["consultation_fee_inr"] <= 500 for provider in providers))
        self.assertTrue(all(provider["doctor_name"] for provider in providers))

    def test_unknown_city_gets_city_specific_demo_listings(self):
        providers = search_care_providers("any", "Tier 2", 10000, "Lucknow, Uttar Pradesh")["providers"]
        self.assertEqual(len(providers), 3)
        self.assertTrue(all("Lucknow" in provider["address"] for provider in providers))

    def test_demo_websocket_uses_configured_city_for_providers_and_emergency(self):
        with patch.dict("os.environ", {"GOOGLE_API_KEY": ""}):
            with TestClient(app) as client:
                with client.websocket_connect("/ws/voice") as websocket:
                    websocket.send_json({"type": "configure", "city": "Lucknow, Uttar Pradesh"})
                    self.assertEqual(websocket.receive_json()["type"], "mode")
                    websocket.send_json({"type": "text", "text": "Find a doctor", "city": "Lucknow, Uttar Pradesh"})
                    events = []
                    while True:
                        event = websocket.receive_json()
                        events.append(event)
                        if event["type"] == "assistant_text":
                            break
                    provider_event = next(event for event in events if event["type"] == "provider_results")
                    self.assertEqual(len(provider_event["providers"]), 3)
                    self.assertTrue(all("Lucknow" in provider["address"] for provider in provider_event["providers"]))

                with client.websocket_connect("/ws/voice") as websocket:
                    websocket.send_json({"type": "configure", "city": "Bahraich, Uttar Pradesh"})
                    websocket.receive_json()
                    websocket.send_json({"type": "text", "text": "I have chest pain", "city": "Bahraich, Uttar Pradesh"})
                    self.assertEqual(websocket.receive_json()["type"], "user_transcript")
                    emergency_event = websocket.receive_json()
                    self.assertEqual(emergency_event["type"], "emergency")
                    self.assertIn("Bahraich", emergency_event["nearest_ward"]["name"])
                    self.assertIn("Bahraich, Uttar Pradesh", emergency_event["nearest_ward"]["address"])


if __name__ == "__main__":
    unittest.main()
