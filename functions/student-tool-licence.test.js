/* eslint-disable max-len */
// firebase emulators:exec --only firestore --project demo-plugin "node --test functions/student-tool-licence.test.js"
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const S = require("./student-tools");
const A = require("./student-tool-licence");
const L = require("./plugin-licence")._test;
const withDb = process.env.FIRESTORE_EMULATOR_HOST ? test : test.skip;
const M1 = "a".repeat(32);
const M2 = "b".repeat(32);

test("anahtar biçimi", () => {
  const k = A._test.newKey();
  assert.match(k, /^BE(-[0-9A-HJKMNP-TV-Z]{5}){4}$/);
  assert.equal(A._test.normaliseKey(" " + k.toLowerCase().replace(/-/g, " ")), k);
  assert.equal(A._test.normaliseKey("BE-OOOOO-IIIII-LLLLL-22222"), "BE-00000-11111-11111-22222");
  for (const bad of ["", null, "PF-11111-11111-11111-11111", k + "1", "BE-1"]) assert.equal(A._test.normaliseKey(bad), "");
});

withDb("öğrenci araçları anahtarı: tek anahtar, tek bilgisayar", async () => {
  const {initializeApp, getApps} = require("firebase-admin/app");
  const {getFirestore} = require("firebase-admin/firestore");
  if (!getApps().length) initializeApp({projectId: process.env.GCLOUD_PROJECT || "demo-plugin"});
  const db = getFirestore();
  await db.collection("plugin_secrets").doc("phaseforge").set({private_key: L.newKeyPair().private_key, modulus: "x"});
  await db.collection("reservations").doc("t-ok").set({payment_confirmed: true, lesson_type: "monthly", student_name: "Ada Öğrenci"});
  S.setAdminCheck((a) => a.uid === "t-admin");
  const ok = {uid: "t-ok", token: {email: "Ada@x.com"}};
  const lists = await Promise.all([1, 2, 3].map(() => S._test.list(db, ok, "https://x", [])));
  const key = lists[0].licence.key;
  assert.ok(key && lists.every((l) => l.licence.key === key), "aynı anda üç istek → tek anahtar");
  assert.deepEqual(await S._test.list(db, {uid: "t-no", token: {}}, "https://x", []), {ok: false});
  assert.equal((await db.collection(A._test.COL).doc("t-no").get()).exists, false, "öğrenci olmayana anahtar üretilmez");
  assert.ok((await S._test.list(db, {uid: "t-admin", token: {}}, "https://x", [])).licence.key);

  assert.equal((await A._test.activate(db, {proto: 2, key: "BE-11111-11111-11111-11111", machine: M1}, "1")).code, "invalid");
  assert.equal((await A._test.activate(db, {proto: 2, key, machine: "x"}, "1")).code, "invalid");
  const r = await A._test.activate(db, {proto: 2, key, machine: M1, os: "macOS"}, "1");
  assert.ok(r.ok);
  const n = Buffer.from((await A._test.secret(db)).modulus, "hex").toString("base64url");
  const pub = crypto.createPublicKey({key: {kty: "RSA", n, e: "AQAB"}, format: "jwk"}).export({type: "spki", format: "pem"});
  const p = L.verifyToken(r.token, pub);
  assert.equal(p.p, "academytools");
  assert.equal(p.m, M1);
  assert.equal(p.n, "Ada Öğrenci");
  assert.equal(p.x - p.t, 30 * 86400);
  assert.equal((await A._test.activate(db, {key, machine: M1}, "1")).code, L.MIN_PROTO ? "update" : undefined, "eski sürüm");
  const renew = (token, machine) => A._test.activate(db, {proto: 2, renew: token, machine}, "1");
  const r2 = await renew(r.token, M1);
  assert.ok(r2.ok && L.verifyToken(r2.token, pub).x >= p.x, "yenilenir");
  assert.equal((await renew(r.token, M2)).code, "bad", "başka bilgisayar yenileyemez");
  assert.equal((await renew(r.token.slice(0, -6) + "AAAAAA", M1)).code, "bad", "bozuk imza");
  assert.equal((await renew({a: 1}, M1)).code, "bad");
  const priv = (await A._test.secret(db)).private_key;
  assert.ok((await renew(L.signToken(Object.assign({}, p, {t: 1, x: 2}), priv), M1)).ok, "süresi dolmuş onay da yenilenir");
  assert.equal((await renew(L.signToken(Object.assign({}, p, {k: "BASKA"}), priv), M1)).code, "ended", "başka anahtarın onayı");
  assert.ok((await A._test.activate(db, {proto: 2, key, machine: M1}, "1")).ok, "aynı bilgisayar yeniden");
  assert.equal((await A._test.activate(db, {proto: 2, key, machine: M2}, "1")).code, "used");
  assert.equal((await L.activate(db, {proto: 2, key, machine: M2, product: "academytools"}, "2")).code, "invalid", "PHASEFORGE ucu bu anahtarı tanımaz");

  assert.deepEqual(await S._test.act(db, {uid: "t-no", token: {}}, {action: "reset"}), {ok: false});
  let mails = 0;
  S.setNotifier(async () => {
    mails++;
  });
  assert.ok((await S._test.act(db, ok, {action: "reset", reason: "yeni mac"})).ok);
  assert.ok((await S._test.act(db, ok, {action: "reset"})).ok);
  assert.equal(mails, 1, "tek bildirim");
  for (const action of ["adminList", "adminReset"]) await assert.rejects(S._test.act(db, ok, {action, uid: "t-ok"}), /Yalnız admin/);
  const list = await S._test.act(db, {uid: "t-admin"}, {action: "adminList"});
  assert.equal(list.items[0].uid, "t-ok", "sıfırlama isteyen üstte");
  await S._test.act(db, {uid: "t-admin"}, {action: "adminReset", uid: "t-ok"});
  assert.equal((await renew(r.token, M1)).code, "ended", "sıfırlanan bilgisayar kilitlenir");
  const r3 = await A._test.activate(db, {proto: 2, key, machine: M2}, "1");
  assert.ok(r3.ok, "sıfırlanınca yeni bilgisayar");
  assert.ok((await renew(r3.token, M2)).ok);
  assert.equal((await A._test.activate(db, {proto: 2, key, machine: M1}, "1")).code, "used");
  await S._test.act(db, {uid: "t-admin"}, {action: "adminRevoke", uid: "t-ok"});
  assert.equal((await A._test.activate(db, {proto: 2, key, machine: M2}, "1")).code, "revoked");
  assert.equal((await renew(r3.token, M2)).code, "ended", "iptal edilen anahtar yenilenmez");
  assert.equal((await S._test.list(db, ok, "https://x", [])).licence.key, "");
  for (let i = 0; i < L.RATE_MAX; i++) await A._test.activate(db, {proto: 2, key, machine: M1}, "9");
  assert.equal((await A._test.activate(db, {proto: 2, key, machine: M1}, "9")).code, "rate");
});
