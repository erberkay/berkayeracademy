/* eslint-disable max-len */
// firebase emulators:exec --only firestore --project demo-plugin "node --test functions/student-tools.test.js"
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("./student-tools");
const L = require("./plugin-licence")._test;
const T = S._test;
const withDb = process.env.FIRESTORE_EMULATOR_HOST ? test : test.skip;

const ITEMS = [{id: "a", name: "Araç A", kind: "k", lead: "l", points: ["p"], files: [{os: "mac", label: "macOS", file: "A-mac.pkg"}]}];
const ticketOf = (r) => decodeURIComponent(r.tools[0].files[0].url.split("?t=")[1]);

withDb("öğrenci araçları: yalnız ödemesi onaylı öğrenci ve admin", async () => {
  const {initializeApp, getApps} = require("firebase-admin/app");
  const {getFirestore} = require("firebase-admin/firestore");
  if (!getApps().length) initializeApp({projectId: process.env.GCLOUD_PROJECT || "demo-plugin"});
  const db = getFirestore();
  const kp = L.newKeyPair();
  const pem = kp.private_key || kp.privateKey || kp.privatePem;
  assert.ok(pem, "test anahtarı");
  await db.collection("plugin_secrets").doc("phaseforge").set({private_key: pem});
  const res = db.collection("reservations");
  await res.doc("s-ok").set({payment_confirmed: true, lesson_type: "monthly"});
  await res.doc("s-odemedi").set({payment_confirmed: false, lesson_type: "monthly"});
  await res.doc("s-deneme").set({payment_confirmed: true, lesson_type: "trial"});
  await res.doc("s-sandbox").set({payment_confirmed: true, lesson_type: "subscription", subscription: {environment: "Sandbox"}});
  await res.doc("s-bitti").set({payment_confirmed: true, lesson_type: "monthly", lessons: [{status: "completed"}, {status: "cancelled"}]});
  await res.doc("s-sifir").set({payment_confirmed: true, lesson_type: "monthly", custom_total_price: 0, custom_lesson_price: 0, lessons: [{status: "scheduled"}]});
  // PHASEFORGE'u satın almış ama öğrenci olmayan biri
  await db.collection("plugin_licences").doc("PF-11111-11111-11111-11111").set({product: "phaseforge", owner_uid: "s-alici", revoked: false});
  for (const uid of ["s-yok", "s-odemedi", "s-deneme", "s-sandbox", "s-bitti", "s-sifir", "s-alici"]) {
    assert.deepEqual(await T.list(db, {uid, token: {}}, "https://x/d", ITEMS), {ok: false}, uid + " hiçbir şey görmez");
  }
  const ok = await T.list(db, {uid: "s-ok", token: {}}, "https://x/d", ITEMS);
  assert.ok(ok.ok && ok.tools[0].name === "Araç A" && ok.tools[0].files.length === 1);
  assert.ok(!JSON.stringify(ok).includes("A-mac.pkg\""), "dosya yolu ayrıca verilmez");
  S.setAdminCheck((a) => a.uid === "admin");
  assert.ok((await T.list(db, {uid: "admin", token: {}}, "https://x/d", ITEMS)).ok, "admin görür");

  // tanıtım videosu: araç kartı sayılmaz, kendi süreli bağlantısı olur
  const withVideo = [{id: "v", video: "F.mp4", poster: "data:x", alt: "a"}, ...ITEMS];
  const wv = await T.list(db, {uid: "s-ok", token: {}}, "https://x/d", withVideo);
  assert.equal(wv.tools.length, 1);
  assert.equal(await T.resolveTicket(db, decodeURIComponent(wv.video.url.split("?t=")[1]), withVideo), "F.mp4");
  assert.equal(await T.resolveTicket(db, decodeURIComponent(wv.video.url.split("?t=")[1]), ITEMS), null, "listeden kalkan video da açılmaz");
  assert.equal(ok.video, null);
  assert.deepEqual(await T.list(db, {uid: "s-yok", token: {}}, "https://x/d", withVideo), {ok: false});

  const t = ticketOf(ok);
  assert.equal(await T.resolveTicket(db, t, ITEMS), "A-mac.pkg");
  assert.equal(await T.resolveTicket(db, t, []), null, "listeden kaldırılan dosya eski biletle de inmez");
  assert.equal(await T.resolveTicket(db, t.slice(0, -2) + "xx", ITEMS), null, "bozuk bilet");
  assert.equal(await T.resolveTicket(db, "", ITEMS), null);
  const secret = await T.toolSecret(db);
  const now = Math.floor(Date.now() / 1000);
  assert.equal(await T.resolveTicket(db, L.makeTicket({u: "s-ok", p: "araclar", f: "A-mac.pkg", e: now - 5}, secret), ITEMS), null, "süresi dolmuş");
  assert.equal(await T.resolveTicket(db, L.makeTicket({u: "s-ok", p: "araclar", f: "../phaseforge/PHASEFORGE-mac.pkg", e: now + 60}, secret), ITEMS), null, "klasör dışı");
  assert.equal(await T.resolveTicket(db, L.makeTicket({u: "s-ok", p: "araclar", f: "A-mac.pkg", e: now + 60}, L.ticketSecret(pem)), ITEMS), null, "PHASEFORGE bileti burada geçmez");
  assert.equal(L.readTicket(t, L.ticketSecret(pem), now), null, "buradaki bilet PHASEFORGE'da geçmez");
});

test("video parçaları (Range)", () => {
  const MB = 1024 * 1024;
  assert.equal(T.parseRange(undefined, 100), null);
  assert.equal(T.parseRange("bytes=-", 100), null);
  assert.deepEqual(T.parseRange("bytes=0-1", 100), {start: 0, end: 1});
  assert.deepEqual(T.parseRange("bytes=90-", 100), {start: 90, end: 99});
  assert.deepEqual(T.parseRange("bytes=-10", 100), {start: 90, end: 99});
  assert.deepEqual(T.parseRange("bytes=10-999", 100), {start: 10, end: 99});
  assert.deepEqual(T.parseRange("bytes=0-", 20 * MB), {start: 0, end: 8 * MB - 1});
  assert.equal(T.parseRange("bytes=100-", 100), false);
  assert.equal(T.parseRange("bytes=9-3", 100), false);
});
