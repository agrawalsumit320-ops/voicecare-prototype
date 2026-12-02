import unittest

from main import (
    book_appointment,
    check_slot_availability,
    emergency_location,
    new_session_state,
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


if __name__ == "__main__":
    unittest.main()
