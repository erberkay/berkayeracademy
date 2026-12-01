// plugin-licence.js sınaması.
//   node --test functions/plugin-licence.test.js           → saf mantık
//   firebase emulators:exec --only firestore --project demo-plugin "node --test functions/plugin-licence.test.js"
//                                                          → + Firestore ile uçtan uca (anahtar üret, etkinleştir, sıfırla…)
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const L = require("./plugin-licence")._test;

const M1 = "00112233445566778899aabbccddeeff";
const M2 = "ffeeddccbbaa99887766554433221100";

test("anahtar biçimi", () => {
  assert.equal(L.normaliseKey("PF-ABCDE-FGHJK-MNPQR-STVWX"), "PF-ABCDE-FGHJK-MNPQR-STVWX");
  assert.equal(L.normaliseKey("  pf abcde fghjk mnpqr stvwx "), "PF-ABCDE-FGHJK-MNPQR-STVWX");
  assert.equal(L.normaliseKey("PF-ABCDE-FGHJK-MNPQR-STVWO"), "PF-ABCDE-FGHJK-MNPQR-STVW0");
  assert.equal(L.normaliseKey("PF-ILCDE-FGHJK-MNPQR-STVWX"), "PF-11CDE-FGHJK-MNPQR-STVWX");
  for (const bad of ["", null, undefined, "PF-ABCDE-FGHJK-MNPQR", "XX-ABCDE-FGHJK-MNPQR-STVWX", "PF-ABCDE-FGHJK-MNPQR-STVWXY", "PF-ABCDU-FGHJK-MNPQR-STVWX", {a: 1}]) {
    assert.equal(L.normaliseKey(bad), "");
  }
});

test("üretilen anahtarlar geçerli, farklı ve alfabeden", () => {
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const k = L.newKey();
    assert.match(k, /^PF(-[0-9A-HJKMNP-TV-Z]{5}){4}$/);
    assert.equal(L.normaliseKey(k), k);
    seen.add(k);
  }
  assert.equal(seen.size, 500);
  assert.equal(L.newKey(() => Buffer.alloc(20, 0xff)), "PF-ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ");
});

test("bilgisayar kimliği biçimi", () => {
  assert.ok(L.isMachineId(M1));
  for (const bad of ["", "abc", M1.toUpperCase(), M1 + "0", M1.slice(1) + "g", 12, null]) assert.ok(!L.isMachineId(bad));
});

test("token: imzala, doğrula, bozulmuşu reddet", () => {
  const pair = L.newKeyPair();
  assert.equal(pair.modulus.length, 512);
  const pub = crypto.createPublicKey(pair.private_key).export({type: "spki", format: "pem"});
  const payload = {p: "phaseforge", m: M1, k: "ABCDEF0123", n: "Örnek Öğrenci", t: 1764547200};
  const token = L.signToken(payload, pair.private_key);
  assert.match(token, /^PF1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{342}$/);
  assert.deepEqual(L.verifyToken(token, pub), payload);
  assert.equal(L.signToken(payload, pair.private_key), token, "PKCS#1 v1.5 belirlenimlidir");
  const other = L.newKeyPair();
  const otherPub = crypto.createPublicKey(other.private_key).export({type: "spki", format: "pem"});
  assert.equal(L.verifyToken(token, otherPub), null);
  const parts = token.split(".");
  const tampered = parts[0] + "." + Buffer.from(JSON.stringify(Object.assign({}, payload, {m: M2}))).toString("base64url") + "." + parts[2];
  assert.equal(L.verifyToken(tampered, pub), null);
  assert.equal(L.verifyToken("PF2." + parts[1] + "." + parts[2], pub), null);
});

test("etkinleştirme kararı", () => {
  const lic = {product: "phaseforge", revoked: false, machine: null};
  assert.deepEqual(L.decideActivation(null, M1, "phaseforge"), {ok: false, code: "invalid"});
  assert.deepEqual(L.decideActivation(lic, M1, "baska"), {ok: false, code: "invalid"});
  assert.deepEqual(L.decideActivation(lic, M1, "phaseforge"), {ok: true, bind: true});
  assert.deepEqual(L.decideActivation(Object.assign({}, lic, {machine: M1}), M1, "phaseforge"), {ok: true, bind: false});
  assert.deepEqual(L.decideActivation(Object.assign({}, lic, {machine: M1}), M2, "phaseforge"), {ok: false, code: "used"});
  assert.deepEqual(L.decideActivation(Object.assign({}, lic, {revoked: true}), M1, "phaseforge"), {ok: false, code: "revoked"});
  assert.deepEqual(L.decideActivation(Object.assign({}, lic, {revoked: true, machine: M1}), M1, "phaseforge"), {ok: false, code: "revoked"});
});

test("deneme sınırı", () => {
  let s = null;
  const t0 = 1000000;
  for (let i = 0; i < L.RATE_MAX; i++) {
    const r = L.rateStep(s, t0 + i);
    assert.ok(r.allowed);
    s = r.next;
  }
  assert.ok(!L.rateStep(s, t0 + 100).allowed, "sınırdan sonraki deneme reddedilir");
  assert.ok(L.rateStep(s, t0 + L.RATE_WINDOW_MS + 1).allowed, "pencere bitince yeniden açılır");
});

test("öğrenci kuralı", () => {
  assert.ok(L.isPaidStudent({payment_confirmed: true, lesson_type: "monthly"}));
  assert.ok(L.isPaidStudent({payment_confirmed: true, lesson_type: "subscription"}));
  assert.ok(L.isPaidStudent({payment_confirmed: true, lesson_type: "single"}));
  assert.ok(!L.isPaidStudent({payment_confirmed: true, lesson_type: "trial"}), "deneme dersi öğrenci sayılmaz");
  assert.ok(!L.isPaidStudent({payment_confirmed: false, lesson_type: "monthly"}), "ödemesi onaylanmamış");
  assert.ok(!L.isPaidStudent({lesson_type: "monthly"}));
  assert.ok(!L.isPaidStudent(null));
});

test("indirme bileti", () => {
  const secret = L.ticketSecret("ozel-anahtar");
  const t = L.makeTicket({u: "uid1", p: "phaseforge", f: "mac", e: 2000}, secret);
  assert.deepEqual(L.readTicket(t, secret, 1999), {u: "uid1", p: "phaseforge", f: "mac", e: 2000});
  assert.equal(L.readTicket(t, secret, 2001), null, "süresi dolmuş");
  assert.equal(L.readTicket(t, L.ticketSecret("baska"), 1999), null, "başka gizle imzalanmış");
  const forged = Buffer.from(JSON.stringify({u: "uid1", p: "phaseforge", f: "win", e: 9999999999})).toString("base64url") + "." + t.split(".")[1];
  assert.equal(L.readTicket(forged, secret, 1999), null, "içeriği değiştirilmiş");
  for (const bad of ["", "abc", "a.b.c", null]) assert.equal(L.readTicket(bad, secret, 1), null);
});

// ───────────────────────────── Firestore ile (yalnız emülatörde)
const withDb = process.env.FIRESTORE_EMULATOR_HOST ? test : test.skip;

withDb("uçtan uca: anahtar üret → etkinleştir → başka bilgisayar reddi → sıfırla → iptal", async () => {
  const {initializeApp, getApps} = require("firebase-admin/app");
  const {getFirestore} = require("firebase-admin/firestore");
  if (!getApps().length) initializeApp({projectId: process.env.GCLOUD_PROJECT || "demo-plugin"});
  const db = getFirestore();
  L.resetCache();

  // imza anahtarı yokken etkinleştirme "server" der, anahtar üretmez
  assert.deepEqual(await L.activate(db, {key: "PF-ABCDE-FGHJK-MNPQR-STVWX", machine: M1, product: "phaseforge"}, "1.1.1.1"), {ok: false, code: "server"});

  const init = await L.adminAction(db, {action: "init"});
  assert.ok(init.created && init.modulus.length === 512);
  const again = await L.adminAction(db, {action: "init"});
  assert.ok(!again.created && again.modulus === init.modulus, "ikinci init anahtarı değiştirmez");
  const secretDoc = (await db.collection("plugin_secrets").doc("phaseforge").get()).data();
  const pub = crypto.createPublicKey(secretDoc.private_key).export({type: "spki", format: "pem"});

  const made = await L.adminAction(db, {action: "create", owners: [{name: "Ayşe Yılmaz", email: "Ayse@Example.com", uid: "uid-ayse"}, {name: "Mehmet", email: "mehmet@example.com"}], note: "Kasım grubu"});
  assert.equal(made.created.length, 2);
  const [k1, k2] = made.created.map((x) => x.key);
  assert.notEqual(k1, k2);

  // yanlış / bilinmeyen anahtar, bozuk bilgisayar kimliği
  assert.deepEqual(await L.activate(db, {key: "PF-00000-00000-00000-00000", machine: M1, product: "phaseforge"}, "2.2.2.2"), {ok: false, code: "invalid"});
  assert.deepEqual(await L.activate(db, {key: k1, machine: "kisa", product: "phaseforge"}, "2.2.2.2"), {ok: false, code: "invalid"});
  assert.deepEqual(await L.activate(db, {key: k1, machine: M1, product: "baska"}, "2.2.2.2"), {ok: false, code: "invalid"});

  // ilk etkinleştirme bağlar ve imzalı token döner
  const a = await L.activate(db, {key: k1.toLowerCase().replace(/-/g, " "), machine: M1, product: "phaseforge", os: "Mac OSX 15", version: "0.1.0"}, "3.3.3.3");
  assert.ok(a.ok);
  const p = L.verifyToken(a.token, pub);
  assert.equal(p.p, "phaseforge");
  assert.equal(p.m, M1);
  assert.equal(p.n, "Ayşe Yılmaz");
  assert.equal(p.k, L.keyId(k1));
  // aynı bilgisayar yeniden: yine onay, sayaç artmaz
  assert.ok((await L.activate(db, {key: k1, machine: M1, product: "phaseforge"}, "3.3.3.3")).ok);
  // başka bilgisayar: ret
  assert.deepEqual(await L.activate(db, {key: k1, machine: M2, product: "phaseforge"}, "3.3.3.3"), {ok: false, code: "used"});
  let item = (await L.adminAction(db, {action: "list"})).items.find((x) => x.key === k1);
  assert.ok(item.bound && item.activations === 1 && item.owner_email === "ayse@example.com" && item.os === "Mac OSX 15");

  // sıfırla → ikinci bilgisayar bağlanır, ilki artık reddedilir
  await L.adminAction(db, {action: "reset", key: k1});
  assert.ok((await L.activate(db, {key: k1, machine: M2, product: "phaseforge"}, "3.3.3.3")).ok);
  assert.deepEqual(await L.activate(db, {key: k1, machine: M1, product: "phaseforge"}, "3.3.3.3"), {ok: false, code: "used"});
  item = (await L.adminAction(db, {action: "list"})).items.find((x) => x.key === k1);
  assert.ok(item.activations === 2 && item.resets === 1);

  // iptal → kendi bilgisayarında bile yeniden etkinleşmez; geri aç → olur
  await L.adminAction(db, {action: "revoke", key: k1});
  assert.deepEqual(await L.activate(db, {key: k1, machine: M2, product: "phaseforge"}, "3.3.3.3"), {ok: false, code: "revoked"});
  await L.adminAction(db, {action: "restore", key: k1});
  assert.ok((await L.activate(db, {key: k1, machine: M2, product: "phaseforge"}, "3.3.3.3")).ok);

  // aynı anda iki bilgisayar aynı boş anahtarı isterse yalnız biri alır
  const race = await Promise.all([
    L.activate(db, {key: k2, machine: M1, product: "phaseforge"}, "4.4.4.1"),
    L.activate(db, {key: k2, machine: M2, product: "phaseforge"}, "4.4.4.2"),
  ]);
  assert.equal(race.filter((r) => r.ok).length, 1);
  assert.equal(race.filter((r) => r.code === "used").length, 1);

  // deneme sınırı: aynı IP'den RATE_MAX'tan sonrası "rate"
  let last = null;
  for (let i = 0; i < L.RATE_MAX + 1; i++) last = await L.activate(db, {key: "PF-00000-00000-00000-00000", machine: M1, product: "phaseforge"}, "9.9.9.9");
  assert.deepEqual(last, {ok: false, code: "rate"});

  // öğrencinin gördüğü: kendi anahtarı + indirme bağlantıları; başkası hiçbir şey görmez
  const mineA = await L.mine(db, {uid: "uid-ayse", token: {email: "ayse@example.com", email_verified: true}}, "https://x/pluginDownload");
  assert.deepEqual(mineA.licences.map((x) => x.key), [k1]);
  assert.equal(mineA.downloads.length, 2);
  const ticket = decodeURIComponent(mineA.downloads[0].url.split("?t=")[1]);
  assert.equal(L.readTicket(ticket, L.ticketSecret(secretDoc.private_key), Math.floor(Date.now() / 1000)).u, "uid-ayse");
  const mineM = await L.mine(db, {uid: "uid-m", token: {email: "mehmet@example.com", email_verified: true}}, "https://x/d");
  assert.deepEqual(mineM.licences.map((x) => x.key), [k2]);
  const unverified = await L.mine(db, {uid: "uid-x", token: {email: "mehmet@example.com", email_verified: false}}, "https://x/d");
  assert.deepEqual(unverified, {eligible: false, licences: [], downloads: []}, "doğrulanmamış e-posta başkasının anahtarını göremez");
  const stranger = await L.mine(db, {uid: "uid-y", token: {email: "biri@example.com", email_verified: true}}, "https://x/d");
  assert.deepEqual(stranger, {eligible: false, licences: [], downloads: []});
  // öğrencinin kendi anahtarını alması
  await db.collection("reservations").doc("uid-ogr").set({payment_confirmed: true, lesson_type: "monthly", student_name: "Zeynep Kaya"});
  await db.collection("reservations").doc("uid-deneme").set({payment_confirmed: false, lesson_type: "trial"});
  const ogr = {uid: "uid-ogr", token: {email: "Zeynep@Example.com", email_verified: true}};
  assert.deepEqual((await L.mine(db, ogr, "https://x/d")).eligible, true, "öğrenci, anahtarı yokken de hak sahibi görünür");
  assert.equal((await L.mine(db, ogr, "https://x/d")).downloads.length, 0, "anahtar almadan indirme yok");
  const both = await Promise.all([L.claim(db, ogr), L.claim(db, ogr)]);
  const got = both.filter((r) => r.ok);
  assert.ok(got.length >= 1 && new Set(got.map((r) => r.key)).size === 1, "aynı anda iki istek tek anahtar üretir");
  const again2 = await L.claim(db, ogr);
  assert.ok(again2.ok && !again2.created && again2.key === got[0].key, "ikinci kez almak aynı anahtarı verir");
  const mineO = await L.mine(db, ogr, "https://x/d");
  assert.deepEqual(mineO.licences.map((x) => x.key), [again2.key]);
  assert.equal(mineO.downloads.length, 2);
  const row = (await L.adminAction(db, {action: "list"})).items.find((x) => x.key === again2.key);
  assert.ok(row.owner_name === "Zeynep Kaya" && row.owner_email === "zeynep@example.com");
  assert.deepEqual(await L.claim(db, {uid: "uid-deneme", token: {}}), {ok: false, code: "not_student"}, "deneme dersi alan alamaz");
  assert.deepEqual(await L.claim(db, {uid: "uid-hic", token: {}}), {ok: false, code: "not_student"}, "rezervasyonu olmayan alamaz");
  assert.equal((await L.mine(db, {uid: "uid-deneme", token: {}}, "https://x/d")).eligible, false);
  await L.adminAction(db, {action: "revoke", key: again2.key});
  assert.deepEqual(await L.claim(db, ogr), {ok: false, code: "revoked"}, "iptal edilen öğrenci yenisini alamaz");

  await L.adminAction(db, {action: "revoke", key: k2});
  assert.deepEqual(await L.mine(db, {uid: "uid-m", token: {email: "mehmet@example.com", email_verified: true}}, "https://x/d"), {eligible: false, licences: [], downloads: []}, "iptal edilen anahtar indirme hakkı vermez");
});
