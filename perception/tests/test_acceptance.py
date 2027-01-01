import json
from perception import acceptance, ledger
from perception.analysis import item
from perception.sources import MAP
from perception.tests.test_incidents import LedgerFixture, NOW


class AcceptanceTests(LedgerFixture):
    def setUp(self):
        super().setUp()
        self.manifest = dict(signal="literary.creation", since=NOW-100, until=NOW+200, sha256="a"*64,
                             incidents=[], receipts={})
        with self.db:
            ledger.transition(self.db,item(MAP,"literary.creation","warn","核验","版本","对照",NOW),NOW)
            self.cid = self.db.execute("SELECT id FROM cases WHERE signal='literary.creation'").fetchone()[0]
        self.case = dict(case=self.cid,eligibleAt=NOW,deadlineAt=NOW+40,customerAt=NOW+50)

    def read(self):
        file = self.path/"manifest"
        file.write_text(json.dumps(self.manifest))
        return acceptance.evaluate(self.db,file,NOW+210)

    def received(self, n, time, kind="alert"):
        with self.db:
            self.db.execute("""INSERT INTO duty_deliveries(delivery,incident,role,kind,route,standby,decided,
                         created,status,reason,next_at,accepted,received,proof)
                         VALUES (?,?,'primary',?,'a','b',?,?,'received','',?,?,?,?)""",
                         (n,self.cid,kind,NOW,NOW,NOW,NOW+1,NOW+time,n*64))

    def test_early_detection_is_not_a_timely_receipt_or_handoff(self):
        self.manifest["incidents"] = [self.case, dict(self.case,case=None)]
        self.received("a",55)
        self.received("b",25,"recovery")
        self.manifest["receipts"] = {"b":"valid"}
        ledger.take(self.db,self.cid,"operator","verify",NOW+70)
        first, missing = self.read()["milestones"]
        self.assertEqual(first, dict(case=self.cid,detectionLeadMs=50,receiptLeadMs=None,takeLeadMs=-20))
        self.assertEqual(missing, dict(case=None,detectionLeadMs=None,receiptLeadMs=None,takeLeadMs=None))
        self.manifest["receipts"]["a"] = "valid"
        self.assertEqual(self.read()["milestones"][0]["receiptLeadMs"],-5)
        self.case["customerAt"] = None
        self.assertEqual(self.read()["milestones"][0], dict(case=self.cid,detectionLeadMs=None,receiptLeadMs=None,takeLeadMs=None))

    def test_counts_unknown_customer_and_even_the_unreported_incident(self):
        self.manifest["incidents"] = [self.case,dict(self.case,case=None,customerAt=None)]
        self.received("a",5)
        self.received("b",110,"recovery")
        self.manifest["receipts"] = {"a":"valid","b":"invalid"}
        score = self.read()
        self.assertEqual((score["medianLeadMs"],score["missingLead"],score["undetected"]),(50,1,1))
        self.assertEqual((score["missRate"],score["invalidRate"],score["notTaken"]),(.5,.5,2))

    def test_probe_or_isolated_refresh_never_supplies_a_customer_timestamp(self):
        for isolated, signal in [(False, "literary.probe"), (True, "literary.creation")]:
            projects = (MAP, "literary-only") + (("isolated",) if isolated else ())
            db = ledger.open_db(self.path / signal, projects)
            self.addCleanup(db.close)
            example = dict(self.case, case=None)
            truth = dict(self.manifest, signal=signal, incidents=[example])
            with self.assertRaises(ValueError):
                acceptance.score(db, truth, NOW+210)
            example["customerAt"] = None
            result = acceptance.score(db, truth, NOW+210)
            self.assertEqual(result["isolated"], isolated)
            self.assertIsNone(result["medianLeadMs"])

    def test_never_infers_a_customer_time_or_zero_rate_from_missing_data(self):
        score = self.read()
        self.assertIsNone(score["medianLeadMs"])
        self.assertIsNone(score["missRate"])
        self.assertIsNone(score["invalidRate"])
        self.manifest["incidents"] = [dict(self.case,customerAt=None)]
        self.received("a",51)
        score = self.read()
        self.assertIsNone(score["missRate"])
        self.assertIsNone(score["invalidRate"])
        self.assertIsNone(score["medianLeadMs"])
        self.manifest["receipts"] = {"a":"valid"}
        self.manifest["incidents"][0]["customerAt"]=NOW-90
        score = self.read()
        self.assertEqual((score["medianLeadMs"],score["missed"],score["late"]),(-90,1,1))

    def test_an_older_receipt_cannot_cover_a_later_incident(self):
        self.manifest["incidents"] = [dict(self.case,eligibleAt=NOW+10)]
        self.received("a",5)
        self.manifest["receipts"] = {"a":"valid"}
        score = self.read()
        self.assertEqual(score["missed"],1)
        self.assertEqual((score["leadSamples"],score["positiveLeadRate"]),(1,1))

    def test_no_double_count_or_mixing_a_probe_and_customer(self):
        self.manifest["incidents"] = [self.case,self.case]
        self.assertRaises(ValueError,self.read)
        self.manifest.update(incidents=[self.case],signal="literary.probe")
        self.assertRaises(ValueError,self.read)
