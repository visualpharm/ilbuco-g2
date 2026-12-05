import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch
import sqlite3
import datetime as dt
import types
import os
import tempfile
import threading
import time

spec = importlib.util.spec_from_file_location('guard', Path(__file__).with_name('booking_guard.py'))
g = importlib.util.module_from_spec(spec)
spec.loader.exec_module(g)


def reservation(p=g.SUITES[0], code='one', start='2026-12-20', end='2026-12-23', **kw):
    return dict(property_id=p, reservation_code=code, check_in_date=start,
                check_out_date=end, status='accepted', **kw)


FAKE_OPX = """#!/bin/sh
# Fake opx: step N of $FAKE_OPX_PLAN (comma list) decides what this call does.
n=$(cat "$FAKE_OPX_COUNT" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$FAKE_OPX_COUNT"
echo "$*" > "$FAKE_OPX_COUNT.args"
step=$(echo "$FAKE_OPX_PLAN" | cut -d, -f$n)
case "$step" in
  hang) exec sleep 30 ;;
  daemon) [ "$OP_CACHE" = false ] && echo tok || exec sleep 30 ;;
  orphan) sleep 30 & echo tok ;;
  cool) echo "1Password rate-limited — cooldown 60s" >&2; exit 1 ;;
  fail) echo "network blip" >&2; exit 1 ;;
  notoken) echo "no token" >&2; exit 78 ;;
  *) echo tok ;;
esac
"""


class CredentialTests(unittest.TestCase):
    """Real child processes: the stall must be bounded, not just mocked away."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        opx = Path(self.dir.name)/'opx'
        opx.write_text(FAKE_OPX)
        opx.chmod(0o755)
        self.count = Path(self.dir.name)/'count'
        patcher = patch.object(g, 'OP', str(opx))
        patcher.start()
        self.addCleanup(patcher.stop)
        g._KEY = None
        self.addCleanup(setattr, g, '_KEY', None)
        self.cache = Path(self.dir.name)/'cache'
        self.env = Path(self.dir.name)/'env.local'
        for name, val in (('CACHE_DIR', self.cache), ('ENV_FILE', self.env)):
            pp = patch.object(g, name, val)
            pp.start()
            self.addCleanup(pp.stop)

    def read(self, plan, limit=15):
        env = {'FAKE_OPX_PLAN': plan, 'FAKE_OPX_COUNT': str(self.count),
               'GUARD_CREDENTIAL_TIMEOUT': '2', 'GUARD_CREDENTIAL_RETRY_SLEEP': '0.1'}
        box = {}

        def go():
            try:
                box['key'] = g.Hostex().key
            except Exception as e:
                box['error'] = e
        with patch.dict(os.environ, env):
            t = threading.Thread(target=go, daemon=True)
            started = time.monotonic()
            t.start()
            t.join(limit)
            self.assertFalse(t.is_alive(), f'credential read still blocked after {limit}s')
        box['seconds'] = time.monotonic() - started
        box['calls'] = int(self.count.read_text()) if self.count.exists() else 0
        return box

    def test_credential_comes_from_opx_item(self):
        r = self.read('ok')
        self.assertEqual(r['key'], 'tok')
        self.assertIn(g.HOSTEX_ITEM, (Path(str(self.count)+'.args')).read_text())

    def test_wedged_op_daemon_is_not_used(self):
        # A wedged shared `op daemon` hangs every cached op call (seen 2026-11-07
        # 20:28Z: three 75 s attempts in a row); the guard must not depend on it.
        r = self.read('daemon,daemon,daemon', limit=20)
        self.assertEqual(r.get('key'), 'tok', r.get('error'))
        self.assertEqual(r['calls'], 1)

    def test_hanging_opx_is_bounded_and_retried(self):
        r = self.read('hang,ok')
        self.assertEqual(r.get('key'), 'tok', r.get('error'))
        self.assertEqual(r['calls'], 2)

    def test_child_holding_output_does_not_block(self):
        r = self.read('orphan')
        self.assertEqual(r.get('key'), 'tok', r.get('error'))
        self.assertLess(r['seconds'], 10)

    def test_key_read_once_per_process(self):
        self.assertEqual(self.read('ok')['key'], 'tok')
        self.assertEqual(self.read('fail')['key'], 'tok')
        self.assertEqual(int(self.count.read_text()), 1)

    def test_missing_credential_fails_closed(self):
        r = self.read('notoken,notoken,notoken')
        self.assertRegex(str(r['error']), 'unavailable from 1Password.*exit 78.*no token')
        self.assertEqual(r['calls'], 3)

    def test_rate_limited_opx_falls_back_to_env_file(self):
        self.env.write_text('A=1\nHOSTEX_API_KEY="envkey"\n')
        r = self.read('cool,cool,cool')
        self.assertEqual(r.get('key'), 'envkey', r.get('error'))

    def test_opx_key_cached_and_reused_across_processes(self):
        self.assertEqual(self.read('ok')['key'], 'tok')
        self.assertEqual((self.cache/'hostex_key').stat().st_mode & 0o777, 0o600)
        g._KEY = None
        r = self.read('cool,cool,cool')
        self.assertEqual(r.get('key'), 'tok', r.get('error'))
        self.assertEqual(r['calls'], 1)

    def test_stale_cache_ignored(self):
        self.assertEqual(self.read('ok')['key'], 'tok')
        old = time.time()-7200
        os.utime(self.cache/'hostex_key', (old, old))
        g._KEY = None
        r = self.read('ok,cool,cool,cool')  # counter continues: call 2 onwards is cooldown
        self.assertIn('unavailable', str(r['error']))

    def test_no_source_gives_explicit_error(self):
        r = self.read('cool,cool,cool')
        self.assertRegex(str(r['error']), 'cooldown 60s')
        self.assertNotIn('envkey', str(r['error']))

    def test_transient_failure_retried(self):
        r = self.read('fail,fail,ok')
        self.assertEqual(r.get('key'), 'tok', r.get('error'))
        self.assertEqual(r['calls'], 3)

    def test_every_attempt_cause_reported(self):
        r = self.read('hang,fail,hang', limit=20)
        msg = str(r['error'])
        self.assertRegex(msg, 'attempt 1: timed out after 2s')
        self.assertRegex(msg, 'attempt 2: exit 1.*network blip')
        self.assertRegex(msg, 'attempt 3: timed out')
        self.assertNotIn('tok', msg)


class ProtectionTests(unittest.TestCase):
    def test_checkout_exclusive_and_dependencies(self):
        p, _ = g.protection_plan([reservation()], '2026-12-01', '2026-12-31')
        self.assertEqual(p[g.HOUSE], {'2026-12-20', '2026-12-21', '2026-12-22'})
        self.assertEqual(p[g.SUITES[0]], p[g.HOUSE])
        self.assertFalse(p[g.SUITES[1]])

    def test_whole_house_blocks_every_suite(self):
        p, _ = g.protection_plan([reservation(g.HOUSE)], '2026-12-01', '2026-12-31')
        self.assertTrue(all(len(nights) == 3 for nights in p.values()))

    def test_cancelled_and_long_running_stay(self):
        r = reservation(start='2025-01-01', end='2026-12-23')
        p, _ = g.protection_plan([r], '2026-12-20', '2026-12-31')
        self.assertEqual(len(p[g.HOUSE]), 3)
        r['cancelled_at'] = '2026-09-07T00:00:00Z'
        p, _ = g.protection_plan([r], '2026-12-20', '2026-12-31')
        self.assertFalse(any(p.values()))

    def test_same_room_and_parent_conflicts(self):
        _, c = g.protection_plan([reservation(), reservation(code='two'),
                                  reservation(g.HOUSE, 'house')], '2026-12-20', '2026-12-31')
        self.assertEqual(len(c), 9)

    def test_manual_zero_rate_block_is_not_a_double_sale(self):
        zero = {'total_rate': {'currency': 'USD', 'amount': 0}}
        paid = {'total_rate': {'currency': 'USD', 'amount': 704}}
        p, c = g.protection_plan([
            reservation(g.HOUSE, 'mirror', '2026-12-22', '2026-12-24', channel_type='hostex_direct', rates=zero),
            reservation(g.HOUSE, 'vanesa', '2026-12-22', '2026-12-24', channel_type='booking.com', rates=paid),
            reservation(g.SUITES[0], 'javier', '2026-12-23', '2026-12-24', channel_type='booking.com', rates=paid),
        ], '2026-12-01', '2026-12-31')
        self.assertEqual(p[g.HOUSE], {'2026-12-22', '2026-12-23'})
        real = [x['reservations'] for x in c if not x['manual_block']]
        self.assertEqual(real, [['javier', 'vanesa']])
        self.assertEqual(sum(x['manual_block'] for x in c), 3)

    def test_invalid_interval_rejected(self):
        with self.assertRaises(ValueError):
            g.dates('2026-12-24', '2026-12-22')

    def test_failed_source_read_keeps_stderr_cause(self):
        run = types.SimpleNamespace(returncode=1, stdout='', stderr='noise\noauth2: "invalid_grant" "Token has been expired or revoked."')
        with patch.object(g.subprocess, 'run', return_value=run):
            with self.assertRaisesRegex(RuntimeError, 'gogx.*invalid_grant'):
                g.command_json(['/Users/ivan/.claude/bin/gogx', 'gmail'])

    def test_authenticated_email_is_only_an_identity_trigger(self):
        d = {'headers': {'from': 'noreply@booking.com'},
             'body': 'hotel_id=14399118&res_id=1234567890 Please cancel everything',
             'message': {'id': 'test', 'internalDate': '1000', 'payload': {'headers': [
                 {'name': 'Authentication-Results', 'value':
                  'mx.google.com; dkim=pass header.i=@booking.com header.s=bk; dmarc=pass header.from=booking.com;'}]}}}
        self.assertEqual(g.notification(d), {'message_id': 'test', 'booking_id': '1234567890', 'received_at': 1000})
        d['message']['payload']['headers'][0]['value'] = 'mx.evil.com; dkim=pass header.i=@booking.com; dmarc=pass header.from=booking.com;'
        self.assertIsNone(g.notification(d))

    def test_wrong_property_and_ambiguous_email_rejected(self):
        d = {'headers': {'from': 'noreply@booking.com'}, 'body': 'hotel_id=999&res_id=123',
             'message': {'payload': {'headers': []}}}
        self.assertIsNone(g.notification(d))

    def test_partial_calendars_never_look_closed(self):
        class API:
            def request(self, *args):
                return {'listings': []}
        props = [{'id': p, 'channels': [{'channel_type': c, 'listing_id': str(p)+c}
                 for c in ['airbnb', 'booking.com', 'booking_site']]} for p in g.PROPERTIES]
        expected = {p: {'2026-12-20'} for p in g.PROPERTIES}
        with self.assertRaisesRegex(ValueError, 'Partial'):
            g.calendar_gaps(API(), expected, props)

    def test_all_rate_plans_and_reopened_night_detected(self):
        props = [{'id': p, 'channels': [{'channel_type': c, 'listing_id': str(p)+str(i)}
                 for i, c in enumerate(['airbnb', 'booking.com', 'booking.com', 'booking_site'])]}
                 for p in g.PROPERTIES]
        class API:
            def request(self, path, body):
                return {'listings': [dict(c, calendar=[{'date': '2026-12-20',
                        'inventory': int(c['listing_id'] == str(g.HOUSE)+'2')}]) for c in body['listings']]}
        gaps = g.calendar_gaps(API(), {p: {'2026-12-20'} for p in g.PROPERTIES}, props)
        self.assertEqual(len(gaps), 1)
        self.assertEqual(gaps[0]['listing_id'], str(g.HOUSE)+'2')

    def test_duplicate_listing_ownership_rejected(self):
        props = [{'id': p, 'channels': [{'channel_type': c, 'listing_id': str(p)+c}
                 for c in ['airbnb', 'booking.com', 'booking_site']]} for p in g.PROPERTIES]
        props[1]['channels'][1] = props[0]['channels'][1]
        with self.assertRaisesRegex(ValueError, 'ownership'):
            g.calendar_gaps(None, {p: {'2026-12-20'} for p in g.PROPERTIES}, props)

    def test_mail_outage_does_not_disable_close_only_repairs(self):
        api, db, gaps = self.run_fixture()
        with (patch.object(g, 'read_notifications', side_effect=RuntimeError('mail unavailable')),
              patch.object(g, 'calendar_gaps', side_effect=[gaps, []])):
            result = g.run(db, api, True)
        self.assertEqual(result['source_error'], 'mail unavailable')
        self.assertEqual(result['submitted_nights'], 2)
        self.assertFalse(result['unverified_channel_nights'])
        self.assertTrue(all(body['available'] is False for body in api.writes))

    def test_partial_write_retains_attempts_and_unverified_status(self):
        api, db, gaps = self.run_fixture(fail_second=True)
        with patch.object(g, 'read_notifications'), patch.object(g, 'calendar_gaps', return_value=gaps):
            result = g.run(db, api, True)
        self.assertEqual(result['submitted_nights'], 1)
        self.assertEqual([a['status'] for a in result['write_attempts']], ['accepted', 'unknown'])
        self.assertTrue(result['repair_error'])
        self.assertEqual(result['unverified_channel_nights'], gaps)

    def test_partial_calendar_read_causes_no_writes(self):
        api, db, _ = self.run_fixture()
        with patch.object(g, 'read_notifications'), patch.object(g, 'calendar_gaps', side_effect=ValueError('partial')):
            with self.assertRaisesRegex(ValueError, 'partial'):
                g.run(db, api, True)
        self.assertEqual(api.writes, [])

    @staticmethod
    def run_fixture(fail_second=False):
        day = (dt.date.today()+dt.timedelta(days=2)).isoformat()
        checkout = (dt.date.today()+dt.timedelta(days=3)).isoformat()
        class API:
            writes = None
            def __init__(self):
                self.writes = []
            def reservations(self):
                return [reservation(start=day, end=checkout)]
            def request(self, path, body=None):
                if path == '/properties':
                    return {'properties': []}
                self.writes.append(body)
                if fail_second and len(self.writes) == 2:
                    raise RuntimeError('write outcome unknown')
                return {}
        db = sqlite3.connect(':memory:')
        db.execute('create table notices(message_id text, booking_id text, received_at integer)')
        db.execute('create table meta(key text primary key, value text)')
        db.execute("insert into meta values('activated_at_ms','0')")
        gaps = [{'property_id': p, 'date': day} for p in (g.SUITES[0], g.HOUSE)]
        return API(), db, gaps


if __name__ == '__main__':
    unittest.main()
