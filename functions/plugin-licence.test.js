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
  assert.ok(L.isPaidStudent({payment_confirmed: true, lesson_type: "subscription", subscription: {environment: "Production"}}));
  assert.ok(!L.isPaidStudent({payment_confirmed: true, lesson_type: "subscription", subscription: {environment: "Sandbox"}}), "TestFlight (Sandbox) aboneliği bedava, sayılmaz");
  assert.ok(!L.isPaidStudent({payment_confirmed: true, lesson_type: "subscription"}), "ortamı bilinmeyen abonelik sayılmaz");
  assert.ok(L.isPaidStudent({payment_confirmed: true, lesson_type: "single"}));
  const paid = (x) => L.isPaidStudent(Object.assign({payment_confirmed: true, lesson_type: "monthly"}, x));
  assert.ok(!paid({custom_total_price: 0, custom_lesson_price: 0}), "0 TL'lik ders");
  assert.ok(!paid({custom_total_price: 0}));
  assert.ok(!paid({custom_lesson_price: 0}));
  assert.ok(!paid({custom_total_price: "0"}));
  assert.ok(paid({custom_total_price: 12000, custom_lesson_price: 2000}));
  assert.ok(paid({custom_lesson_price: 2500}));
  assert.ok(L.isPaidStudent({payment_confirmed: true, lesson_type: "subscription", custom_total_price: 0, subscription: {environment: "Production"}}), "abonelikte ücreti Apple tahsil eder");
  assert.ok(!L.isPaidStudent({payment_confirmed: true, lesson_type: "trial"}), "deneme dersi öğrenci sayılmaz");
  assert.ok(!L.isPaidStudent({payment_confirmed: false, lesson_type: "monthly"}), "ödemesi onaylanmamış");
  assert.ok(!L.isPaidStudent({lesson_type: "monthly"}));
  assert.ok(!L.isPaidStudent(null));
});

test("paketi biten öğrenci alamaz", () => {
  const r = (statuses, extra) => Object.assign({payment_confirmed: true, lesson_type: "monthly", lessons: statuses.map((status) => ({status}))}, extra);
  for (const s of ["scheduled", "rescheduled", "frozen", "cancel_requested"]) assert.ok(L.isActiveStudent(r(["completed", s])), s);
  assert.ok(!L.isActiveStudent(r(["completed", "completed"])));
  assert.ok(!L.isActiveStudent(r(["completed", "cancelled"])));
  assert.ok(!L.isActiveStudent(r(["completed"], {lesson_type: "single"})));
  assert.ok(L.isActiveStudent(r([])), "dersi henüz planlanmamış");
  assert.ok(!L.isActiveStudent(r(["scheduled"], {payment_confirmed: false})));
  assert.ok(!L.isActiveStudent(r(["scheduled"], {lesson_type: "trial"})));
  const sub = (status, environment) => r(["completed"], {lesson_type: "subscription", subscription: {status, environment}});
  assert.ok(L.isActiveStudent(sub("active", "Production")), "süren abonelik");
  assert.ok(!L.isActiveStudent(sub("ended", "Production")));
  assert.ok(!L.isActiveStudent(sub("active", "Sandbox")));
  assert.ok(!L.isActiveStudent(null));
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
  assert.deepEqual(await L.activate(db, {proto: 2, key: "PF-ABCDE-FGHJK-MNPQR-STVWX", machine: M1, product: "phaseforge"}, "1.1.1.1"), {ok: false, code: "server"});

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
  assert.deepEqual(await L.activate(db, {proto: 2, key: "PF-00000-00000-00000-00000", machine: M1, product: "phaseforge"}, "2.2.2.2"), {ok: false, code: "invalid"});
  assert.deepEqual(await L.activate(db, {proto: 2, key: k1, machine: "kisa", product: "phaseforge"}, "2.2.2.2"), {ok: false, code: "invalid"});
  assert.deepEqual(await L.activate(db, {proto: 2, key: k1, machine: M1, product: "baska"}, "2.2.2.2"), {ok: false, code: "invalid"});

  // ilk etkinleştirme bağlar ve imzalı token döner
  const a = await L.activate(db, {proto: 2, key: k1.toLowerCase().replace(/-/g, " "), machine: M1, product: "phaseforge", os: "Mac OSX 15", version: "0.1.0"}, "3.3.3.3");
  assert.ok(a.ok);
  const p = L.verifyToken(a.token, pub);
  assert.equal(p.p, "phaseforge");
  assert.equal(p.m, M1);
  assert.equal(p.n, "Ayşe Yılmaz");
  assert.equal(p.k, L.keyId(k1));
  // aynı bilgisayar yeniden: yine onay, sayaç artmaz
  assert.ok((await L.activate(db, {proto: 2, key: k1, machine: M1, product: "phaseforge"}, "3.3.3.3")).ok);
  // başka bilgisayar: ret
  assert.deepEqual(await L.activate(db, {proto: 2, key: k1, machine: M2, product: "phaseforge"}, "3.3.3.3"), {ok: false, code: "used"});
  let item = (await L.adminAction(db, {action: "list"})).items.find((x) => x.key === k1);
  assert.ok(item.bound && item.activations === 1 && item.owner_email === "ayse@example.com" && item.os === "Mac OSX 15");

  // yenileme: satın alan / elle üretilen anahtarın onayı dolmaz; başka bilgisayar ve bozuk imza reddedilir
  const renew = (token, machine) => L.activate(db, {proto: 2, renew: token, machine, product: "phaseforge"}, "3.3.3.3");
  assert.equal(p.x, undefined);
  const rn = await renew(a.token, M1);
  assert.ok(rn.ok && L.verifyToken(rn.token, pub).x === undefined);
  assert.deepEqual(await renew(a.token, M2), {ok: false, code: "bad"});
  assert.deepEqual(await renew(a.token.slice(0, -6) + "AAAAAA", M1), {ok: false, code: "bad"});
  assert.deepEqual(await renew(null, M1), {ok: false, code: "bad"});
  if (L.MIN_PROTO) assert.deepEqual(await L.activate(db, {key: k1, machine: M1, product: "phaseforge"}, "3.3.3.3"), {ok: false, code: "update"});

  // sıfırla → ikinci bilgisayar bağlanır, ilki artık reddedilir
  await L.adminAction(db, {action: "reset", key: k1});
  assert.deepEqual(await renew(a.token, M1), {ok: false, code: "ended"}, "sıfırlanan bilgisayar yenileyemez");
  assert.ok((await L.activate(db, {proto: 2, key: k1, machine: M2, product: "phaseforge"}, "3.3.3.3")).ok);
  assert.deepEqual(await L.activate(db, {proto: 2, key: k1, machine: M1, product: "phaseforge"}, "3.3.3.3"), {ok: false, code: "used"});
  item = (await L.adminAction(db, {action: "list"})).items.find((x) => x.key === k1);
  assert.ok(item.activations === 2 && item.resets === 1);

  const a2 = await L.activate(db, {proto: 2, key: k1, machine: M2, product: "phaseforge"}, "3.3.3.4");
  assert.ok((await renew(a2.token, M2)).ok);
  // iptal → kendi bilgisayarında bile yeniden etkinleşmez; geri aç → olur
  await L.adminAction(db, {action: "revoke", key: k1});
  assert.deepEqual(await L.activate(db, {proto: 2, key: k1, machine: M2, product: "phaseforge"}, "3.3.3.3"), {ok: false, code: "revoked"});
  assert.deepEqual(await renew(a2.token, M2), {ok: false, code: "ended"}, "iptal edilen anahtar yenilenmez");
  await L.adminAction(db, {action: "restore", key: k1});
  assert.ok((await L.activate(db, {proto: 2, key: k1, machine: M2, product: "phaseforge"}, "3.3.3.3")).ok);

  // aynı anda iki bilgisayar aynı boş anahtarı isterse yalnız biri alır
  const race = await Promise.all([
    L.activate(db, {proto: 2, key: k2, machine: M1, product: "phaseforge"}, "4.4.4.1"),
    L.activate(db, {proto: 2, key: k2, machine: M2, product: "phaseforge"}, "4.4.4.2"),
  ]);
  assert.equal(race.filter((r) => r.ok).length, 1);
  assert.equal(race.filter((r) => r.code === "used").length, 1);

  // deneme sınırı: aynı IP'den RATE_MAX'tan sonrası "rate"
  let last = null;
  for (let i = 0; i < L.RATE_MAX + 1; i++) last = await L.activate(db, {proto: 2, key: "PF-00000-00000-00000-00000", machine: M1, product: "phaseforge"}, "9.9.9.9");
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
  await db.collection("reservations").doc("uid-bitti").set({payment_confirmed: true, lesson_type: "monthly", lessons: [{status: "completed"}]});
  const ogr = {uid: "uid-ogr", token: {email: "Zeynep@Example.com", email_verified: true}};
  assert.deepEqual((await L.mine(db, ogr, "https://x/d")).eligible, true, "öğrenci, anahtarı yokken de hak sahibi görünür");
  assert.equal((await L.mine(db, ogr, "https://x/d")).downloads.length, 0, "anahtar almadan indirme yok");
  const both = await Promise.all([L.claim(db, ogr), L.claim(db, ogr)]);
  const got = both.filter((r) => r.ok);
  assert.ok(got.length >= 1 && new Set(got.map((r) => r.key)).size === 1, "aynı anda iki istek tek anahtar üretir");
  const again2 = await L.claim(db, ogr);
  assert.ok(again2.ok && !again2.created && again2.key === got[0].key, "ikinci kez almak aynı anahtarı verir");
  const so = L.verifyToken((await L.activate(db, {proto: 2, key: got[0].key, machine: "c".repeat(32), product: "phaseforge"}, "3.3.3.5")).token, pub);
  assert.equal(so.x - so.t, 30 * 86400, "öğrencinin onayı 30 günlük");
  const mineO = await L.mine(db, ogr, "https://x/d");
  assert.deepEqual(mineO.licences.map((x) => x.key), [again2.key]);
  assert.equal(mineO.downloads.length, 2);
  for (const x of [{custom_total_price: 0}, {lessons: [{status: "completed"}]}]) {
    await db.collection("reservations").doc("uid-ogr").update(x);
    const c = await L.mine(db, ogr, "https://x/d");
    assert.deepEqual([c.licences.length, c.downloads.length, c.downloads_closed], [1, 0, true], "anahtarı var ama artık para vermiyor: indiremez " + JSON.stringify(x));
    await db.collection("reservations").doc("uid-ogr").set({payment_confirmed: true, lesson_type: "monthly", student_name: "Zeynep Kaya"});
  }
  const row = (await L.adminAction(db, {action: "list"})).items.find((x) => x.key === again2.key);
  assert.ok(row.owner_name === "Zeynep Kaya" && row.owner_email === "zeynep@example.com");
  assert.deepEqual(await L.claim(db, {uid: "uid-deneme", token: {}}), {ok: false, code: "not_student"}, "deneme dersi alan alamaz");
  assert.deepEqual(await L.claim(db, {uid: "uid-bitti", token: {}}), {ok: false, code: "not_student"}, "paketi biten alamaz");
  assert.deepEqual(await L.claim(db, {uid: "uid-hic", token: {}}), {ok: false, code: "not_student"}, "rezervasyonu olmayan alamaz");
  assert.equal((await L.mine(db, {uid: "uid-deneme", token: {}}, "https://x/d")).eligible, false);
  await L.adminAction(db, {action: "revoke", key: again2.key});
  assert.deepEqual(await L.claim(db, ogr), {ok: false, code: "revoked"}, "iptal edilen öğrenci yenisini alamaz");

  await L.adminAction(db, {action: "revoke", key: k2});
  assert.deepEqual(await L.mine(db, {uid: "uid-m", token: {email: "mehmet@example.com", email_verified: true}}, "https://x/d"), {eligible: false, licences: [], downloads: []}, "iptal edilen anahtar indirme hakkı vermez");
});

test("sipariş referansı biçimi", () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const r = L.newOrderRef();
    assert.match(r, /^PF[0-9A-HJKMNP-TV-Z]{6}$/);
    seen.add(r);
  }
  assert.ok(seen.size > 190);
  assert.ok(L.PRICES.phaseforge.amount > 0 && L.PRICES.phaseforge.list >= L.PRICES.phaseforge.amount);
});

withDb("satın alma: sipariş → ödedim → admin onayı → anahtar ve indirme", async () => {
  const {initializeApp, getApps} = require("firebase-admin/app");
  const {getFirestore} = require("firebase-admin/firestore");
  if (!getApps().length) initializeApp({projectId: process.env.GCLOUD_PROJECT || "demo-plugin"});
  const db = getFirestore();
  L.resetCache();
  await L.adminAction(db, {action: "init"});
  const buyer = {uid: "uid-alici", token: {email: "Alici@Example.com", email_verified: true}};

  const st0 = await L.order(db, buyer, {action: "status"});
  assert.equal(st0.order, null);
  assert.equal(st0.price.amount, L.PRICES.phaseforge.amount);
  assert.deepEqual(await L.order(db, buyer, {action: "create", name: "x"}), {ok: false, code: "name"});
  const c1 = await L.order(db, buyer, {action: "create", name: "Ali Veli", amount: 1});
  assert.ok(c1.ok && c1.created && c1.order.status === "pending");
  assert.equal(c1.order.amount, L.PRICES.phaseforge.amount, "tutarı istemci belirleyemez");
  const c2 = await L.order(db, buyer, {action: "create", name: "Başka Ad"});
  assert.ok(c2.ok && !c2.created && c2.order.ref === c1.order.ref, "açık sipariş varken yenisi açılmaz");
  assert.equal((await L.mine(db, buyer, "https://x/d")).downloads.length, 0, "ödeme onaylanmadan indirme yok");

  // ödenmeden de admin onaylayabilir ama önce ödedim akışı
  const p1 = await L.order(db, buyer, {action: "paid"});
  assert.ok(p1.ok && p1.order.status === "paid");
  assert.ok((await L.order(db, buyer, {action: "paid"})).ok, "ikinci bildirim zararsız");
  assert.deepEqual(await L.order(db, buyer, {action: "cancel"}), {ok: false, code: "no_order"}, "ödendi bildirilen sipariş iptal edilemez");

  const list = (await L.orderAdmin(db, {action: "orders"})).items;
  assert.equal(list[0].uid, "uid-alici");
  assert.equal(list[0].status, "paid");

  const a1 = await L.orderAdmin(db, {action: "approve", uid: "uid-alici"});
  assert.ok(a1.ok && /^PF-/.test(a1.key));
  const a2 = await L.orderAdmin(db, {action: "approve", uid: "uid-alici"});
  assert.equal(a2.key, a1.key, "iki kez onay iki anahtar üretmez");
  const m = await L.mine(db, buyer, "https://x/d");
  assert.deepEqual(m.licences.map((x) => x.key), [a1.key]);
  assert.equal(m.downloads.length, 2);
  assert.deepEqual(await L.order(db, buyer, {action: "create", name: "Ali Veli"}), {ok: false, code: "owned"});
  // satın alınan anahtar da tek bilgisayarda
  const act = await L.activate(db, {proto: 2, key: a1.key, machine: M1, product: "phaseforge"}, "7.7.7.7");
  assert.ok(act.ok, JSON.stringify(act));
  assert.deepEqual(await L.activate(db, {proto: 2, key: a1.key, machine: M2, product: "phaseforge"}, "7.7.7.7"), {ok: false, code: "used"});

  // öğrenci satın almaz; red edilen sipariş yeniden açılabilir
  await db.collection("reservations").doc("uid-ogr2").set({payment_confirmed: true, lesson_type: "package"});
  assert.deepEqual(await L.order(db, {uid: "uid-ogr2", token: {}}, {action: "create", name: "Öğrenci Bir"}), {ok: false, code: "student"});
  const other = {uid: "uid-red", token: {}};
  assert.ok((await L.order(db, other, {action: "create", name: "Red Edilen"})).ok);
  assert.ok((await L.orderAdmin(db, {action: "reject", uid: "uid-red", reason: "Ödeme gelmedi"})).ok);
  const st = await L.order(db, other, {action: "status"});
  assert.ok(st.order.status === "rejected" && st.order.reject_reason === "Ödeme gelmedi");
  assert.deepEqual(await L.orderAdmin(db, {action: "approve", uid: "uid-red"}), {ok: false, code: "closed"});
  const again = await L.order(db, other, {action: "create", name: "Red Edilen"});
  assert.ok(again.ok && again.created && again.order.ref !== st.order.ref);
  assert.ok((await L.order(db, other, {action: "cancel"})).ok);
  assert.equal((await L.order(db, other, {action: "status"})).order, null);
});

withDb("bilgisayar değişimi: sahibi sıfırlama ister, admin sıfırlar", async () => {
  const {initializeApp, getApps} = require("firebase-admin/app");
  const {getFirestore} = require("firebase-admin/firestore");
  if (!getApps().length) initializeApp({projectId: process.env.GCLOUD_PROJECT || "demo-plugin"});
  const db = getFirestore();
  L.resetCache();
  await L.adminAction(db, {action: "init"});
  const made = await L.adminAction(db, {action: "create", owners: [{name: "Sıfır Deneme", email: "sifir@example.com", uid: "uid-sifir"}]});
  const key = made.created[0].key;
  const me = {uid: "uid-sifir", token: {}};
  assert.deepEqual(await L.order(db, me, {action: "reset_request", key}), {ok: false, code: "not_bound"}, "bağlı değilken istek gerekmez");
  assert.ok((await L.activate(db, {proto: 2, key, machine: M1, product: "phaseforge"}, "6.6.6.6")).ok);
  assert.deepEqual(await L.order(db, {uid: "uid-baska", token: {email: "x@example.com", email_verified: true}}, {action: "reset_request", key}), {ok: false, code: "invalid"}, "başkası isteyemez");
  assert.deepEqual(await L.order(db, me, {action: "reset_request", key, reason: "Yeni Mac"}), {ok: true});
  assert.deepEqual(await L.order(db, me, {action: "reset_request", key}), {ok: true}, "ikinci istek zararsız");
  assert.equal((await L.mine(db, me, "https://x/d")).licences[0].reset_requested, true);
  let row = (await L.adminAction(db, {action: "list"})).items[0];
  assert.ok(row.key === key && row.reset_requested_at && row.reset_reason === "Yeni Mac", "istek listede en üstte");
  // istek tek başına bağı çözmez
  assert.deepEqual(await L.activate(db, {proto: 2, key, machine: M2, product: "phaseforge"}, "6.6.6.6"), {ok: false, code: "used"});
  await L.adminAction(db, {action: "reset", key});
  row = (await L.adminAction(db, {action: "list"})).items.find((x) => x.key === key);
  assert.ok(!row.reset_requested_at && !row.bound);
  assert.ok((await L.activate(db, {proto: 2, key, machine: M2, product: "phaseforge"}, "6.6.6.6")).ok);
});

withDb("TestFlight (Sandbox) abonesi ücretsiz anahtar alamaz; eskiden alınmışsa listede uyarı", async () => {
  const {initializeApp, getApps} = require("firebase-admin/app");
  const {getFirestore} = require("firebase-admin/firestore");
  if (!getApps().length) initializeApp({projectId: process.env.GCLOUD_PROJECT || "demo-plugin"});
  const db = getFirestore();
  await L.adminAction(db, {action: "init"});
  await db.collection("reservations").doc("uid-sb").set({payment_confirmed: true, lesson_type: "subscription", subscription: {environment: "Sandbox"}});
  await db.collection("reservations").doc("uid-pr").set({payment_confirmed: true, lesson_type: "subscription", subscription: {environment: "Production"}});
  assert.deepEqual(await L.claim(db, {uid: "uid-sb", token: {}}), {ok: false, code: "not_student"});
  assert.equal((await L.mine(db, {uid: "uid-sb", token: {}}, "https://x/d")).eligible, false);
  assert.ok((await L.claim(db, {uid: "uid-pr", token: {}})).ok, "gerçek abone alır");
  // açık kapanmadan önce alınmış anahtar
  await db.collection("plugin_licences").doc("PF-SBSBS-SBSBS-SBSBS-SBSBS").set({product: "phaseforge", owner_uid: "uid-sb", note: "öğrenci kendisi aldı", revoked: false, machine: null});
  const items = (await L.adminAction(db, {action: "list"})).items;
  assert.equal(items.find((x) => x.key === "PF-SBSBS-SBSBS-SBSBS-SBSBS").not_student, true);
  assert.ok(!items.find((x) => x.owner_name === "" && x.key !== "PF-SBSBS-SBSBS-SBSBS-SBSBS" && x.not_student), "gerçek abone uyarı almaz");
});
