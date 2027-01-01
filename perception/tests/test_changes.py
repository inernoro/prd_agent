from email.message import Message
from hashlib import sha256
from io import BytesIO
import json
from unittest.mock import patch
from perception import changes, duty, record_boot
from perception.sources import CDS, MAP
from perception.tests.test_incidents import LedgerFixture, NOW, PROJECTS
from perception.tests.test_duty import reply_for


class ChangeSubscription(LedgerFixture):
    def setUp(self):
        super().setUp()
        self.folder = self.path / 'changes'
        self.folder.mkdir(mode=0o750)
        self.config = duty.configure({
            'PERCEPTION_DUTY_URL':'https://map.invalid',
            'PERCEPTION_DUTY_TOKEN':'fixture',
            'PERCEPTION_DUTY_PRIMARY':'first',
            'PERCEPTION_DUTY_BACKUP':'second',
            'PERCEPTION_DUTY_SIGNALS':MAP+'/production.changes,'+CDS+'/production.changes',
        })

    def write(self, *kinds):
        with (self.folder/'cds-changes.jsonl').open('a') as out:
            for kind in kinds:
                print(json.dumps(dict(kind=kind,run='a'*64,at=NOW,project=CDS if kind=='process.start' else MAP)),file=out)

    def test_subscribe_once_per_run_and_phase_including_boot_and_rollback(self):
        self.write('release.start','release.start','release.success','rollback.start','rollback.success','process.start')
        with patch('perception.record_boot.clock',return_value=NOW):
            record_boot.append(self.folder,'a'*32)
            record_boot.append(self.folder,'a'*32)
        with patch('perception.duty._post',return_value='accepted') as send:
            for _ in range(9):
                changes.import_changes(self.db,{'map':self.folder,'cds':self.folder},PROJECTS,self.config,NOW)
                changes.send_one(self.db,self.config,NOW)
        rows = changes.status(self.db)
        self.assertEqual(rows['source']['state'],'ok')
        self.assertEqual(len(rows['changes']),6)
        self.assertEqual(send.call_count,6)
        self.assertTrue(all(r['status']=='accepted' for r in rows['changes']))
        self.assertEqual(len({a.args[0]['delivery'] for a in send.call_args_list}),6)
        body = duty._payload(send.call_args.args[0],'first','')
        self.assertEqual((body['source'],body['incidentState']),('system-alert','unknown'))
        self.assertEqual(self.db.execute('select count(*) from cases').fetchone()[0],0)

    def test_no_retroactive_send_no_redirect_and_no_stage(self):
        self.write('release.start')
        changes.import_changes(self.db,{'cds':self.folder},PROJECTS,None,NOW)
        self.write('release.fail')
        changes.import_changes(self.db,{'cds':self.folder},PROJECTS,self.config,NOW)
        with patch('perception.duty._post') as send:
            changes.send_one(self.db,self.config,NOW+3600_001)
            send.assert_not_called()
        self.assertEqual({r['status'] for r in changes.status(self.db)['changes']},{'recorded','cancelled'})
        self.write('staging.start')
        changes.import_changes(self.db,{'cds':self.folder},PROJECTS,self.config,NOW)
        self.assertEqual(changes.status(self.db)['source']['state'],'cds')
        self.assertRaises(ValueError,record_boot.append,self.folder,'bad')

    def test_cds_quarantine_keeps_gap_visible_while_new_releases_are_deliverable(self):
        notice = self.folder / "cds-changes.jsonl.incomplete"
        notice.touch(mode=0o600)
        self.write("release.start", "release.success")
        for _ in range(2):
            changes.import_changes(self.db, {"cds": self.folder}, PROJECTS, self.config, NOW)
        view = changes.status(self.db)
        self.assertEqual(view["source"]["state"], "cds")
        self.assertEqual([r["status"] for r in view["changes"]], ["pending", "pending"])
        notice.unlink()
        changes.import_changes(self.db, {"cds": self.folder}, PROJECTS, self.config, NOW)
        self.assertEqual(changes.status(self.db)["source"]["state"], "ok")
        self.assertEqual(len(changes.status(self.db)["changes"]), 2)

    def test_old_glued_record_cannot_mask_new_changes_or_authorize_partial_json(self):
        self.write("release.start")
        with (self.folder / "cds-changes.jsonl").open("a") as out:
            out.write('{"project":')
        self.write("release.fail")
        (self.folder / "cds-changes.jsonl").rename(self.folder / "cds-changes.jsonl.1")
        self.write("rollback.start", "rollback.success")
        changes.import_changes(self.db, {"cds": self.folder}, PROJECTS, self.config, NOW)
        view = changes.status(self.db)
        self.assertEqual(view["source"]["state"], "cds")
        self.assertCountEqual([c["kind"] for c in view["changes"]], ["release.start", "rollback.start", "rollback.success"])

    def test_map_restart_after_torn_record_does_not_consume_the_next_boot(self):
        file = self.folder / "map-changes.jsonl"
        with patch("perception.record_boot.clock", return_value=NOW):
            record_boot.append(self.folder, "a"*32)
            file.write_bytes(file.read_bytes().rstrip(b"\n"))
            record_boot.append(self.folder, "b"*32)
            self.assertEqual(len(changes.read(self.folder, "map", NOW)), 2)
            self.assertFalse((self.folder / "map-changes.jsonl.incomplete").exists())
            tail = b'{"project":"private'
            file.write_bytes(file.read_bytes() + tail)
            record_boot.append(self.folder, "c"*32)
        marker = self.folder / "map-changes.jsonl.incomplete"
        self.assertIn(sha256(tail).hexdigest(), marker.read_text())
        self.assertNotIn("private", marker.read_text())
        self.assertEqual(marker.stat().st_mode & 0o077, 0)
        self.assertEqual(len(changes.read(self.folder, "map", NOW)), 3)
        changes.import_changes(self.db, {"map": self.folder}, PROJECTS, self.config, NOW)
        self.assertEqual(changes.status(self.db)["source"]["state"], "map")
        self.assertEqual(len(changes.status(self.db)["changes"]), 3)

    def test_timeout_retries_same_identity_and_never_queues_a_recovery(self):
        self.write('rollback.fail')
        changes.import_changes(self.db,{'cds':self.folder},PROJECTS,self.config,NOW)
        with patch('perception.duty._post',side_effect=['unavailable','accepted']) as send:
            for offset in [0,1,30_000,99_000]:
                changes.send_one(self.db,self.config,NOW+offset)
        self.assertEqual(send.call_count,2)
        self.assertEqual(send.call_args_list[0].args[0],send.call_args_list[1].args[0])
        self.assertEqual(changes.status(self.db)['changes'][0]['attempts'],2)

    def test_change_audit_keeps_actual_response_of_every_attempt_and_no_secrets(self):
        self.write('release.fail')
        changes.import_changes(self.db, {'cds':self.folder}, PROJECTS, self.config, NOW)
        key = changes.status(self.db)['changes'][0]['id']
        codes = iter([503, 200])

        def respond(req, timeout):
            body = json.loads(req.data)
            code = next(codes)
            result = reply_for(body)
            result['data']['notification']['source'] = body['source']
            if code == 503:
                result = dict(success=False, error=dict(message='private upstream text', traceId='private-id'))
            response = BytesIO(json.dumps(result).encode())
            response.status, response.length, response.headers = code, 0, Message()
            response.headers['Content-Type'] = 'application/json'
            return response

        with patch('perception.duty.request.build_opener') as opener:
            opener.return_value.open.side_effect = respond
            for offset in (0, 100, 30000):
                changes.send_one(self.db, self.config, NOW+offset)
        attempts = changes.audit(self.db, key)
        self.assertEqual([a['attempt'] for a in attempts], [1, 2])
        a, b = [v['evidence'] for v in attempts]
        self.assertEqual((a['http'], a['result'], a['action']), (503, 'unavailable', 'retry'))
        self.assertEqual((b['http'], b['result'], b['action']), (200, 'accepted', 'accepted'))
        self.assertNotEqual(a['responseSha256'], b['responseSha256'])
        self.assertEqual(len(a['traceIdSha256']), 64)
        self.assertEqual(b['fields']['targetUserId'], 'match')
        self.assertTrue(all(i['finished'] >= i['started'] for i in attempts))
        for secret in ('private', 'map.invalid', 'first', 'fixture'):
            self.assertNotIn(secret, json.dumps(attempts))
        self.assertEqual(changes.audit(self.db, 'b'*24), [])
        changes.import_changes(self.db, {}, PROJECTS, self.config, NOW + 31*86400_000)
        self.assertEqual(changes.audit(self.db, key), [])

    def test_change_audit_survives_interrupted_attempt_and_does_not_replace_later_acceptance(self):
        self.write('process.start')
        changes.import_changes(self.db, {'cds':self.folder}, PROJECTS, self.config, NOW)
        key = changes.status(self.db)['changes'][0]['id']
        def interrupted(_, route, evidence, board, *, persist):
            evidence.update(http=503, receivedResponse=True)
            persist()
            raise KeyboardInterrupt

        with patch('perception.duty._post', side_effect=interrupted):
            self.assertRaises(KeyboardInterrupt, changes.send_one, self.db, self.config, NOW)
        self.assertIsNone(changes.audit(self.db, key)[0]['finished'])
        self.assertEqual(changes.audit(self.db, key)[0]['evidence']['http'], 503)
        with patch('perception.duty._post', return_value='accepted'):
            changes.send_one(self.db, self.config, NOW+30000)
        a, b = changes.audit(self.db, key)
        self.assertEqual(a['evidence']['result'], 'interrupted')
        self.assertEqual(a['evidence']['http'], 503)
        self.assertEqual(b['evidence']['result'], 'accepted')
        self.assertEqual(changes.status(self.db)['changes'][0]['status'], 'accepted')

    def test_change_audit_distinguishes_denial_mismatch_and_transport(self):
        for kind, expected in [('release.start','denied'), ('rollback.fail','mismatch'), ('rollback.success','unavailable')]:
            self.write(kind)
            changes.import_changes(self.db, {'cds':self.folder}, PROJECTS, self.config, NOW)
            key = next(x['id'] for x in changes.status(self.db)['changes'] if x['kind']==kind)
            response = BytesIO(b'{"success":true,"data":{"notification":{"targetUserId":"private-other"}}}')
            response.status = 403 if expected=='denied' else 200
            response.length, response.headers = 0, Message()
            with patch('perception.duty.request.build_opener') as opener:
                if expected=='unavailable':
                    opener.return_value.open.side_effect = TimeoutError('private exception')
                else:
                    opener.return_value.open.return_value = response
                changes.send_one(self.db, self.config, NOW)
            entry, = changes.audit(self.db, key)
            e = entry['evidence']
            self.assertNotIn('private', repr(entry))
            self.assertEqual(e['result'], expected)
            self.assertEqual(e['receivedResponse'], expected!='unavailable')
            if expected=='unavailable':
                self.assertEqual(e['transport'], 'TimeoutError')
                self.assertNotIn('http', e)
            else:
                self.assertTrue(e['fields']['targetUserId'].startswith('mismatch-'))
                self.assertEqual(e['http'], response.status)
