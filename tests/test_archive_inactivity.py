"""通知設定を切り替えても、確認した活動日で長期更新なしを判定する。"""
import datetime
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import archive_metadata as metadata
import mixcha_watcher as watcher


NOW = datetime.datetime(2026, 10, 17, 12, 7, tzinfo=datetime.timezone.utc)
TODAY = NOW.astimezone(metadata.JST).date()
OLD_CREATED = int((NOW - datetime.timedelta(days=40)).timestamp())
OLD_DATE = metadata.ArchiveSnapshot("10", OLD_CREATED, 3600, 1).archive_date


class ArchiveInactivityTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.watchlist = self.root / "watchlist.json"
        self.state = self.root / "state.json"
        self.activity = self.root / "activity_state.json"
        for name, path in (("WATCHLIST_FILE", self.watchlist), ("STATE_FILE", self.state),
                           ("ACTIVITY_STATE_FILE", self.activity)):
            manager = patch.object(watcher, name, str(path))
            manager.start()
            self.addCleanup(manager.stop)

    def reset_history(self, observed_date=None):
        self.watchlist.write_text('[{"id":"1","name":"streamer"}]')
        self.state.write_text('{"1":"60:00"}')
        history = {"archive_identity_version": 1, "latest_archive_id": "10",
                   "latest_archive_created": OLD_CREATED, "latest_archive_date": OLD_DATE,
                   "last_notified_date": OLD_DATE, "seen_archive_ids": ["10"]}
        if observed_date is not None:
            history["latest_observed_archive_date"] = observed_date
        self.activity.write_text(json.dumps({"1": history}))

    def run_monitor(self, current, public_only, now=NOW, delivery_error=None):
        # 実際の設定ファイルを読み、通知だけを模擬する。本番へは送信しない。
        (self.root / "monitor_settings.json").write_text(json.dumps({
            "enabled": True, "archive_public_only": public_only}))
        with (
            patch.object(watcher, "current_time_utc", return_value=now),
            patch.object(watcher, "log_metric"),
            patch.object(watcher, "get_discord_webhook_url", return_value="test-only"),
            patch.object(watcher, "is_last_daily_inactive_notification_run", return_value=True),
            patch.object(watcher.ArchiveClient, "fetch_latest", return_value=current,
                         side_effect=current if callable(current) or isinstance(current, Exception) else None) as fetch,
            patch.object(watcher, "send_embeds_to_discord", return_value=[], side_effect=delivery_error) as notify,
        ):
            if delivery_error:
                with self.assertRaises(watcher.DiscordDeliveryError):
                    watcher.main()
            else:
                watcher.main()
        self.fetch_count = fetch.call_count
        return notify

    def test_recent_archive_keeps_target_for_every_visibility_and_notification_mode(self):
        for public_only in (True, False):
            for visibility in (0, 1, 2, 3):
                with self.subTest(public_only=public_only, visibility=visibility):
                    self.reset_history()
                    current = metadata.ArchiveSnapshot("20", int(NOW.timestamp()), 3600, visibility)
                    notify = self.run_monitor(current, public_only)
                    self.assertEqual(len(json.loads(self.watchlist.read_text())), 1)
                    self.assertEqual(notify.call_count, int(not public_only or visibility == 1))
                    if notify.called:
                        self.assertIn("更新通知", notify.call_args.args[0])

    def test_restricted_activity_survives_setting_switch_and_archive_removal(self):
        for public_only in (True, False):
            for current in (metadata.ArchiveSnapshot(),
                            metadata.ArchiveSnapshot("10", OLD_CREATED, 3600, 1)):
                with self.subTest(public_only=public_only, current=current.archive_id):
                    self.reset_history()
                    recent = metadata.ArchiveSnapshot("20", int(NOW.timestamp()), 3600, 3)
                    self.run_monitor(recent, public_only=True).assert_not_called()
                    # 新しい限定公開が消えたあと、空一覧／古い公開動画へ戻る。
                    # 「すべて通知」へ切り替えても、確認済みの活動日は失わない。
                    self.run_monitor(current, public_only).assert_not_called()
                    self.assertEqual(len(json.loads(self.watchlist.read_text())), 1)
                    activity = json.loads(self.activity.read_text())["1"]
                    self.assertEqual(activity["latest_observed_archive_date"], TODAY.isoformat())
                    self.assertEqual(activity["last_notified_date"], OLD_DATE)

    def test_observed_archive_age_keeps_19_days_and_moves_at_20(self):
        for public_only in (True, False):
            for days in (19, 20):
                with self.subTest(public_only=public_only, days=days):
                    self.reset_history((TODAY - datetime.timedelta(days=days)).isoformat())
                    self.run_monitor(metadata.ArchiveSnapshot(), public_only).assert_not_called()
                    self.assertEqual(len(json.loads(self.watchlist.read_text())), 1)
                    row = json.loads(self.activity.read_text())["1"]
                    self.assertEqual("dormant_since" in row, days == 20)
                    self.assertEqual(row["seen_archive_ids"], ["10"])

    def start_dormant(self):
        self.reset_history()
        self.run_monitor(metadata.ArchiveSnapshot("10", OLD_CREATED, 3600, 1), True)
        return json.loads(self.activity.read_text())["1"]

    def test_skips_between_checks_and_recovers_from_restricted_activity_without_alert(self):
        record = self.start_dormant()
        due = datetime.datetime.fromisoformat(record["dormant_next_check_at"])
        self.run_monitor(metadata.ArchiveSnapshot(), True, now=due - datetime.timedelta(seconds=1))
        self.assertEqual(self.fetch_count, 0)
        recent = metadata.ArchiveSnapshot("20", int(due.timestamp()) - 60, 3600, 3)
        self.run_monitor(recent, True, now=due).assert_not_called()
        self.assertEqual(self.fetch_count, 1)
        row = json.loads(self.activity.read_text())["1"]
        self.assertNotIn("dormant_since", row)
        self.assertEqual(row["seen_archive_ids"], ["10"])
        self.run_monitor(recent, True, now=due + datetime.timedelta(hours=1))
        self.assertEqual(self.fetch_count, 1)

    def test_public_revival_delivery_failure_preserves_state_for_retry(self):
        record = self.start_dormant()
        due = datetime.datetime.fromisoformat(record["dormant_next_check_at"])
        recent = metadata.ArchiveSnapshot("20", int(due.timestamp()) - 60, 3600, 1)
        self.run_monitor(recent, True, now=due, delivery_error=watcher.DiscordDeliveryError("mock"))
        self.assertEqual(json.loads(self.activity.read_text())["1"], record)
        self.run_monitor(recent, True, now=due).assert_called_once()
        self.assertNotIn("dormant_since", json.loads(self.activity.read_text())["1"])
        self.run_monitor(recent, True, now=due).assert_not_called()

    def test_final_read_required_before_removal_and_failure_backoff(self):
        record = self.start_dormant()
        after_six_months = NOW + datetime.timedelta(days=184)
        self.run_monitor(metadata.ArchiveReadError("mock"), True, now=after_six_months).assert_not_called()
        self.assertEqual(len(json.loads(self.watchlist.read_text())), 1)
        row = json.loads(self.activity.read_text())["1"]
        self.assertEqual(row["dormant_since"], record["dormant_since"])
        self.run_monitor(metadata.ArchiveSnapshot(), True, now=after_six_months + datetime.timedelta(hours=2))
        self.assertEqual(self.fetch_count, 0)
        old = metadata.ArchiveSnapshot("10", OLD_CREATED, 3600, 1)
        self.run_monitor(old, True, now=after_six_months + datetime.timedelta(days=1)).assert_not_called()
        self.assertEqual(json.loads(self.watchlist.read_text()), [])
        self.assertEqual(json.loads(self.activity.read_text())["1"]["seen_archive_ids"], ["10"])

    def test_backoff_survives_when_the_whole_run_fails(self):
        record = self.start_dormant()
        due = datetime.datetime.fromisoformat(record["dormant_next_check_at"])
        self.watchlist.write_text('[{"id":"1","name":"old"},{"id":"2","name":"normal"}]')
        old_state = self.state.read_text()
        with self.assertRaises(watcher.ArchiveReadError):
            self.run_monitor(metadata.ArchiveReadError("offline"), True, now=due)
        self.assertEqual(self.state.read_text(), old_state)
        row = json.loads(self.activity.read_text())["1"]
        self.assertEqual(row["seen_archive_ids"], record["seen_archive_ids"])
        self.assertEqual(datetime.datetime.fromisoformat(row["dormant_last_attempt_at"]), due)

    def test_mass_empty_of_normal_cohort_is_not_hidden_by_dormant_successes(self):
        normal = [str(i) for i in range(1, 6)]
        dormant = [str(i) for i in range(6, 13)]
        self.reset_history()
        with self.activity.open() as handle:
            baseline = json.load(handle)["1"]
        history = {uid: dict(baseline) for uid in normal + dormant}
        for uid in dormant:
            history[uid].update(
                dormant_since=(NOW - datetime.timedelta(days=30)).isoformat(),
                dormant_next_check_at=NOW.isoformat())
        self.watchlist.write_text(json.dumps([{"id": uid, "name": "test"} for uid in normal + dormant]))
        self.state.write_text(json.dumps({uid: "60:00" for uid in history}))
        self.activity.write_text(json.dumps(history))
        def fetch(uid):
            if uid in normal:
                return metadata.ArchiveSnapshot()
            return metadata.ArchiveSnapshot("10", OLD_CREATED, 3600, 1)
        with self.assertRaises(watcher.ArchiveReadError):
            self.run_monitor(fetch, True)
        rows = json.loads(self.activity.read_text())
        self.assertTrue(all(rows[uid] == baseline for uid in normal))
        self.assertTrue(all(rows[uid]["dormant_next_check_at"] != NOW.isoformat() for uid in dormant))

    def test_failed_watchlist_save_preserves_expiry_clock(self):
        record = self.start_dormant()
        later = NOW + datetime.timedelta(days=184)
        old = metadata.ArchiveSnapshot("10", OLD_CREATED, 3600, 1)
        with patch.object(watcher, "save_watchlist", side_effect=OSError("disk")):
            with self.assertRaises(OSError):
                self.run_monitor(old, True, now=later)
        self.assertEqual(len(json.loads(self.watchlist.read_text())), 1)
        self.assertEqual(json.loads(self.activity.read_text())["1"]["dormant_since"], record["dormant_since"])

    def test_newly_public_archive_with_same_observed_date_wins_over_expiry(self):
        self.reset_history(OLD_DATE)
        restricted = metadata.ArchiveSnapshot("20", OLD_CREATED + 60, 3600, 3)
        self.assertEqual(restricted.archive_date, OLD_DATE)
        self.run_monitor(restricted, True).assert_not_called()
        prior = json.loads(self.activity.read_text())["1"]
        self.assertIn("dormant_since", prior)
        self.assertEqual(prior["latest_archive_id"], "10")

        later = NOW + datetime.timedelta(days=184)
        public = metadata.ArchiveSnapshot("20", OLD_CREATED + 60, 3600, 1)
        self.run_monitor(public, True, now=later, delivery_error=watcher.DiscordDeliveryError("mock"))
        self.assertEqual(json.loads(self.activity.read_text())["1"], prior)
        self.run_monitor(public, True, now=later).assert_called_once()
        self.assertEqual(len(json.loads(self.watchlist.read_text())), 1)
        row = json.loads(self.activity.read_text())["1"]
        self.assertNotIn("dormant_since", row)
        self.assertEqual(row["latest_archive_id"], "20")
        self.run_monitor(public, True, now=later).assert_not_called()

    def test_late_read_of_new_archive_interrupts_original_six_month_clock(self):
        self.start_dormant()
        later = NOW + datetime.timedelta(days=184)
        since_move = metadata.ArchiveSnapshot("20", int((NOW + datetime.timedelta(days=30)).timestamp()), 3600, 1)
        self.run_monitor(since_move, True, now=later).assert_called_once()
        self.assertNotIn("dormant_since", json.loads(self.activity.read_text())["1"])
        self.assertEqual(len(json.loads(self.watchlist.read_text())), 1)

    def test_month_end_calendar_clamp_and_japan_date(self):
        self.assertEqual(watcher.dormant_expiry_date(datetime.datetime(
            2026, 8, 30, 20, tzinfo=datetime.timezone.utc)), datetime.date(2027, 2, 28))

    def test_readded_id_drops_stale_dormancy_but_keeps_seen_ids(self):
        self.start_dormant()
        later = NOW + datetime.timedelta(days=200)
        self.watchlist.write_text(json.dumps([
            {"id": "1", "name": "renamed", "archive_registered_at": later.isoformat()}]))
        self.run_monitor(metadata.ArchiveSnapshot("10", OLD_CREATED, 3600, 1), True, now=later).assert_not_called()
        row = json.loads(self.activity.read_text())["1"]
        self.assertNotIn("dormant_since", row)
        self.assertEqual(row["seen_archive_ids"], ["10"])

    def test_stagger_covers_all_days_and_runs_and_backlog_is_capped(self):
        due_times = [watcher.dormant_first_check(str(i), NOW) for i in range(1, 801)]
        from collections import Counter
        counts = Counter(due_times)
        self.assertEqual(len(counts), 40)
        self.assertLess(max(counts.values()), 40)
        self.assertEqual(due_times[0], watcher.dormant_first_check("1", NOW))
        rows = [{"id": str(i)} for i in range(1, 40)]
        activity = {row["id"]: {"dormant_since": NOW.isoformat(),
                               "dormant_next_check_at": due_times[int(row["id"])].isoformat()}
                    for row in rows[1:]}
        run_at = NOW + datetime.timedelta(days=11)
        active, dormant = watcher.archive_monitor_selection(rows, activity, run_at)
        self.assertEqual(active, rows[:1])
        self.assertEqual(len(dormant), watcher.DORMANT_CHECK_LIMIT)
        last_due = activity[dormant[-1]["id"]]["dormant_next_check_at"]
        self.assertTrue(all(activity[row["id"]]["dormant_next_check_at"] >= last_due
                            for row in rows[1:] if row not in dormant))
        for row in dormant:
            activity[row["id"]]["dormant_last_attempt_at"] = run_at.isoformat()
        self.assertTrue(set(row["id"] for row in dormant).isdisjoint(
            row["id"] for row in watcher.archive_monitor_selection(rows, activity, run_at)[1]))


if __name__ == "__main__":
    unittest.main()
