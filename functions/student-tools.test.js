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
  // PHASEFORGE'u satın almış ama öğrenci olmayan biri
  await db.collection("plugin_licences").doc("PF-11111-11111-11111-11111").set({product: "phaseforge", owner_uid: "s-alici", revoked: false});
  for (const uid of ["s-yok", "s-odemedi", "s-deneme", "s-sandbox", "s-alici"]) {
    assert.deepEqual(await T.list(db, {uid, token: {}}, "https://x/d", ITEMS), {ok: false}, uid + " hiçbir şey görmez");
  }
  const ok = await T.list(db, {uid: "s-ok", token: {}}, "https://x/d", ITEMS);
  assert.ok(ok.ok && ok.tools[0].name === "Araç A" && ok.tools[0].files.length === 1);
  assert.ok(!JSON.stringify(ok).includes("A-mac.pkg\""), "dosya yolu ayrıca verilmez");
  S.setAdminCheck((a) => a.uid === "admin");
  assert.ok((await T.list(db, {uid: "admin", token: {}}, "https://x/d", ITEMS)).ok, "admin görür");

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
