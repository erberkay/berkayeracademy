/* eslint-disable max-len */
// firebase emulators:exec --only firestore --project demo-plugin "node --test functions/tool-updates.test.js"
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("./plugin-licence")._test;
const A = require("./student-tool-licence")._test;
const S = require("./student-tools")._test;
const {answer} = require("./tool-updates")._test;
const withDb = process.env.FIRESTORE_EMULATOR_HOST ? test : test.skip;

const M = {tools: [{id: "a", name: "Araç A", version: "1.2.0", file: "A-mac.pkg", sha256: "x"}], phaseforge: [{id: "p", name: "P", version: "0.5.0", file: "P-mac.pkg"}]};
const m1 = "1".repeat(32);
const m2 = "2".repeat(32);
const ticket = (u) => decodeURIComponent(u.split("?t=")[1]);

withDb("güncelleme listesi: yalnız geçerli onayı olan bilgisayar", async () => {
  const {initializeApp, getApps} = require("firebase-admin/app");
  const {getFirestore} = require("firebase-admin/firestore");
  if (!getApps().length) initializeApp({projectId: process.env.GCLOUD_PROJECT || "demo-plugin"});
  const db = getFirestore();
  L.resetCache();
  const kp = L.newKeyPair();
  await db.collection("plugin_secrets").doc("phaseforge").set(kp);
  const s = await A.secret(db);
  const key = A.newKey();
  const ref = db.collection(A.COL).doc("gunc");
  await ref.set({key, owner_name: "D", revoked: false, machine: m1});
  const stu = db.collection("reservations").doc("gunc");
  const paying = {payment_confirmed: true, lesson_type: "monthly", custom_total_price: 10000, lessons: [{status: "scheduled"}]};
  await stu.set(paying);
  const pkey = L.newKey();
  const pref = db.collection("plugin_licences").doc(pkey);
  await pref.set({product: "phaseforge", owner_name: "B", revoked: false, machine: m2});
  const tt = L.issue(s.private_key, A.PRODUCT, m1, L.keyId(key), "D", true).token;
  const pt = L.issue(kp.private_key, "phaseforge", m2, L.keyId(pkey), "B", false).token;
  const ask = (b) => answer(db, b, "https://x/", M);

  for (const b of [{}, null, {tools: "x"}, {tools: {}}, {tools: {token: "PF1.a.b", machine: m1}}, {tools: {token: tt, machine: m2}}, {tools: {token: pt, machine: m2}}, {phaseforge: {token: tt, machine: m1}}]) {
    assert.deepEqual((await ask(b)).items, [], JSON.stringify(b).slice(0, 40));
  }
  const a = await ask({tools: {token: tt, machine: m1}});
  assert.equal(a.tools, "ok");
  assert.deepEqual(a.items.map((i) => i.id), ["a", "p"], "öğrenci hepsini görür");
  assert.ok(!JSON.stringify(a).includes("mac.pkg"), "dosya yolu ayrıca verilmez");
  assert.equal(await S.resolveTicket(db, ticket(a.items[0].url), [{files: [{file: "A-mac.pkg"}]}]), "A-mac.pkg");
  const d = L.readTicket(ticket(a.items[1].url), L.ticketSecret(kp.private_key), 0);
  assert.deepEqual([d.p, d.f], ["phaseforge", "mac"]);

  const b = await ask({phaseforge: {token: pt, machine: m2}});
  assert.deepEqual([b.tools, b.phaseforge, b.items.map((i) => i.id).join()], ["none", "ok", "p"], "satın alan yalnız PHASEFORGE'u görür");
  assert.ok(!JSON.stringify(b).includes("Araç A"));

  // para vermeyen ya da dersi biten öğrenci: onay "ok" kalır (kurulu araç kilitlenmez), dosya verilmez
  const none = {ok: true, tools: "ok", phaseforge: "none", items: []};
  for (const x of [{custom_total_price: 0}, {payment_confirmed: false}, {lesson_type: "trial"}, {lessons: [{status: "completed"}]}]) {
    await stu.set(Object.assign({}, paying, x));
    assert.deepEqual(await ask({tools: {token: tt, machine: m1}}), none, JSON.stringify(x));
  }
  const both = await ask({tools: {token: tt, machine: m1}, phaseforge: {token: pt, machine: m2}});
  assert.deepEqual(both.items.map((i) => i.id), ["p"], "PHASEFORGE'u ayrıca satın aldıysa yalnız o");
  await pref.update({note: "öğrenci kendisi aldı", owner_uid: "gunc"});
  assert.deepEqual((await ask({phaseforge: {token: pt, machine: m2}})).items, [], "öğrenciyken alınan anahtar");
  await stu.delete();
  assert.deepEqual(await ask({tools: {token: tt, machine: m1}}), none, "kaydı silinen öğrenci");
  require("./plugin-licence").setAdminCheck((a) => a.token.email === "yonetici@x" && a.token.email_verified);
  await ref.update({owner_email: "yonetici@x"});
  assert.equal((await ask({tools: {token: tt, machine: m1}})).items.length, 2, "admin");
  await ref.update({owner_email: "d@x"});
  require("./plugin-licence").setAdminCheck(() => false);
  await stu.set(paying);
  assert.equal((await ask({phaseforge: {token: pt, machine: m2}})).items.length, 1, "para veren öğrenci");

  await ref.update({revoked: true});
  assert.deepEqual(await ask({tools: {token: tt, machine: m1}}), {ok: true, tools: "ended", phaseforge: "none", items: []});
  await ref.update({revoked: false, machine: null});
  assert.equal((await ask({tools: {token: tt, machine: m1}})).tools, "ended", "sıfırlanan bilgisayar");
  await pref.update({revoked: true});
  assert.deepEqual((await ask({phaseforge: {token: pt, machine: m2}})).items, []);
  await ref.delete();
  await pref.delete();
});
