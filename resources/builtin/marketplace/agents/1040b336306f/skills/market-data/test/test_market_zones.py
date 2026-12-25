"""Exchange time zones without an IANA database. stdlib unittest.

Windows has no system time zone database and the bundled Python has no tzdata,
so ZoneInfo raises there; quotes must still carry the exchange's local time.
"""

import datetime as dt
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import market  # noqa: E402


def _no_database(name):
    raise market.ZoneInfoNotFoundError(name)


class MarketZonesWithoutDatabase(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(market, "ZoneInfo", _no_database)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_provider_times_keep_exchange_offsets(self):
        self.assertEqual(market._provider_time("20261214093000", "US").utcoffset(), dt.timedelta(hours=-5))
        self.assertEqual(market._provider_time("2026-07-01 09:30:00", "US").utcoffset(), dt.timedelta(hours=-4))
        self.assertEqual(market._provider_time("2026/07/01 10:00:00", "HK").utcoffset(), dt.timedelta(hours=8))
        self.assertEqual(market._provider_time("20261214100000", "A").utcoffset(), dt.timedelta(hours=8))

    def test_sessions_follow_new_york_daylight_saving(self):
        # 13:45 UTC is 09:45 EDT in July but 08:45 EST in December.
        self.assertEqual(market._session("US", dt.datetime(2026, 7, 1, 13, 45, tzinfo=dt.timezone.utc)), "regular")
        self.assertNotEqual(market._session("US", dt.datetime(2026, 12, 14, 13, 45, tzinfo=dt.timezone.utc)), "regular")
        self.assertEqual(market._session("A", dt.datetime(2026, 12, 14, 2, 0, tzinfo=dt.timezone.utc)), "regular")

    def test_new_york_transitions(self):
        eastern = market._FALLBACK_ZONES["America/New_York"]
        utc = dt.timezone.utc
        # 2026: daylight time from 03-08 07:00 UTC to 11-01 06:00 UTC.
        cases = [
            (dt.datetime(2026, 3, 8, 6, 59, tzinfo=utc), dt.datetime(2026, 3, 8, 1, 59), -5, 0),
            (dt.datetime(2026, 3, 8, 7, 0, tzinfo=utc), dt.datetime(2026, 3, 8, 3, 0), -4, 0),
            (dt.datetime(2026, 11, 1, 5, 30, tzinfo=utc), dt.datetime(2026, 11, 1, 1, 30), -4, 0),
            (dt.datetime(2026, 11, 1, 6, 30, tzinfo=utc), dt.datetime(2026, 11, 1, 1, 30), -5, 1),
            (dt.datetime(2026, 11, 1, 7, 0, tzinfo=utc), dt.datetime(2026, 11, 1, 2, 0), -5, 0),
        ]
        for instant, wall, hours, fold in cases:
            local = instant.astimezone(eastern)
            self.assertEqual(local.replace(tzinfo=None), wall)
            self.assertEqual(local.utcoffset(), dt.timedelta(hours=hours))
            self.assertEqual(local.fold, fold)
            self.assertEqual(local.astimezone(utc), instant)


@unittest.skipUnless(sys.platform != "win32", "compares with the system IANA database")
class FallbackMatchesDatabase(unittest.TestCase):
    def test_every_hour_2024_to_2030(self):
        from zoneinfo import ZoneInfo

        for name, fallback in market._FALLBACK_ZONES.items():
            real = ZoneInfo(name)
            instant = dt.datetime(2024, 1, 1, tzinfo=dt.timezone.utc)
            while instant < dt.datetime(2031, 1, 1, tzinfo=dt.timezone.utc):
                expected, actual = instant.astimezone(real), instant.astimezone(fallback)
                self.assertEqual((actual.replace(tzinfo=None), actual.utcoffset(), actual.fold),
                                 (expected.replace(tzinfo=None), expected.utcoffset(), expected.fold), (name, instant))
                instant += dt.timedelta(hours=1)


if __name__ == "__main__":
    unittest.main()
