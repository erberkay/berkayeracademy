// Plugin lisansı (PHASEFORGE) — sunucu tarafı.
//
// Kural: her öğrenciye ayrı bir seri anahtarı, her anahtar tek bir bilgisayarda çalışır.
//
//   pluginActivate (HTTP, plugin çağırır): { key, machine, product } alır. Anahtar geçerliyse ve
//     boşsa o bilgisayara bağlar; zaten aynı bilgisayara bağlıysa yeniden onaylar; başka bir
//     bilgisayara bağlıysa reddeder. Onayda plugin'e imzalı bir "token" döner; plugin imzayı
//     içine gömülü açık anahtarla doğrular ve o bilgisayarda internetsiz çalışır.
//   pluginLicenceAdmin (callable, yalnız admin): anahtar üretir, listeler, sıfırlar (başka
//     bilgisayara geçiş), iptal eder / geri açar; imza anahtarını ilk kez üretir ("init").
//   pluginLicenceMine (callable, giriş yapmış öğrenci): öğrencinin kendi anahtar(lar)ını, indirme
//     bağlantılarını ve öğrenci olup olmadığını (eligible) döner. Anahtarı olmayan indirme göremez.
//   pluginClaim (callable): ödemesi onaylı öğrenci kendi anahtarını alır (bir kez; uid'ine bağlanır).
//   pluginDownload (HTTP): pluginLicenceMine'ın verdiği kısa ömürlü imzalı biletle kurulum
//     dosyasını depolama alanından (Storage, plugin/…) aktarır. Bilet yoksa dosya inmez.
//   pluginOrder (callable, giriş yapmış herkes): öğrenci olmayanın satın alması. Havale/EFT ile:
//     sipariş aç (tutarı SUNUCU belirler, referans kodu üretir) → "ödemeyi yaptım" → admin
//     /plugin'de onaylar → anahtar alıcının uid'ine bağlanır, indirme açılır.
//
// Veri (yalnız Admin SDK; firestore.rules istemciye kapalı tutar):
//   plugin_licences/{key}   product, owner_name, owner_email, owner_uid, note, created_at,
//                           revoked, machine (bağlı bilgisayarın kimlik özeti ya da null),
//                           activated_at, last_seen_at, os, version, activations, resets
//   plugin_secrets/{product}  private_key (PEM), modulus (hex), created_at
//   plugin_rate/{ipHash}      count, window_start  (deneme sınırı)
//   plugin_claims/{uid}       key, at  (öğrencinin kendi aldığı anahtar; ikinci anahtarı önler)
//   plugin_orders/{uid}       product, ref, amount, list, currency, status (pending → paid →
//                             approved | rejected), buyer_name, buyer_email, key, created_at, paid_at
//
// İmza: RSASSA-PKCS1-v1_5 / SHA-256, 2048 bit. Özel anahtar sunucuda üretilir ve hiç dışarı
// çıkmaz; plugin yalnız açık anahtarı (modulus) bilir. Token metni:
//   "PF1." + base64url(payload JSON) + "." + base64url(imza)
//   payload: { p: ürün, m: bilgisayar, k: anahtarın kısa kimliği, n: sahibi, t: zaman (sn) }

const crypto = require("crypto");
const {onCall, HttpsError, onRequest} = require("firebase-functions/v2/https");
const {getFirestore, FieldValue} = require("firebase-admin/firestore");
const {getStorage} = require("firebase-admin/storage");

const PRODUCTS = {
  phaseforge: {name: "PHASEFORGE"},
};
// Satış fiyatı (TL) YALNIZ burada; istemcinin gönderdiği tutara bakılmaz. list: üstü çizili normal fiyat.
const PRICES = {
  phaseforge: {amount: 1490, list: 1990, currency: "TRY"},
};
// Kurulum dosyaları: DOWNLOAD_BUCKET içinde plugin/<ürün>/<dosya>. Listede olmayan dosya indirilemez.
// Ayrı ve herkese KAPALI bir kova (public access prevention açık; yalnız proje sahipleri ve bu
// fonksiyonun hizmet hesabı okur). ableton-tutorial-assets herkese açık olduğu için oraya konmaz.
const DOWNLOAD_BUCKET = "ableton-tutorial-plugin";
const DOWNLOADS = {
  phaseforge: {
    mac: {file: "PHASEFORGE-mac.pkg", label: "macOS (Apple Silicon + Intel)", type: "application/octet-stream"},
    win: {file: "PHASEFORGE-windows.exe", label: "Windows 10 / 11 (64 bit)", type: "application/octet-stream"},
  },
};
// Karışan harfler yok: I, L, O, U
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RATE_WINDOW_MS = 10 * 60 * 1000;
// Onayın ömrü: araçlar internet varken günde en çok bir kez kendileri yeniler (POST {proto: 2, renew: onay, machine, product}).
// İptal edilen ya da sıfırlanan anahtar yenilenmez ("ended") ve plugin bir sonraki açılışta kilitlenir. Öğrencinin onayı ayrıca
// TOKEN_DAYS gün sonra dolar (internetsiz de kilitlenir); satın alanın onayı dolmaz.
// MIN_PROTO: bundan eski sürümler YENİ etkinleştirme yapamaz ("update"), çünkü iptali görmezler.
const TOKEN_DAYS = 30;
const MIN_PROTO = 2;
const STUDENT_NOTE = "öğrenci kendisi aldı";
const RATE_MAX = 12; // IP başına 10 dakikada en çok deneme
const TICKET_TTL_S = 15 * 60;

// Admin denetimi index.js'teki isAdminAuth'tur (tek yerde dursun diye oradan verilir).
let isAdminAuth = () => false;
// Bildirim (e-posta) index.js'ten verilir: notify({to: "admin" | adres, subject, text}). Hata satışı durdurmaz.
let notify = async () => {};
function setNotifier(fn) {
  if (typeof fn === "function") notify = fn;
}
function setAdminCheck(fn) {
  isAdminAuth = fn;
}
// Giriş bilgisi olmayan uçlar (güncelleyici) için: anahtarın sahibi admin mi
function isAdminEmail(email) {
  return !!email && isAdminAuth({token: {email, email_verified: true}});
}

// ───────────────────────────── saf mantık (plugin-licence.test.js ile sınanır)

// "pf abcde fghjk mnpqr stvwx" → "PF-ABCDE-FGHJK-MNPQR-STVWX"; anahtar olamayacak metin → ""
function normaliseKey(typed) {
  let s = String(typed == null ? "" : typed).toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (s.slice(0, 2) !== "PF") return "";
  s = s.slice(2).replace(/O/g, "0").replace(/[IL]/g, "1");
  if (s.length !== 20) return "";
  for (const c of s) if (ALPHABET.indexOf(c) < 0) return "";
  return "PF-" + [0, 5, 10, 15].map((i) => s.slice(i, i + 5)).join("-");
}

// 20 karakter × 5 bit = 100 bit rastgelelik
function newKey(randomBytes) {
  const bytes = (randomBytes || crypto.randomBytes)(20);
  let s = "";
  for (let i = 0; i < 20; i++) s += ALPHABET[bytes[i] & 31];
  return "PF-" + [0, 5, 10, 15].map((i) => s.slice(i, i + 5)).join("-");
}

function isMachineId(s) {
  return typeof s === "string" && /^[0-9a-f]{32}$/.test(s);
}

// Anahtarın token'da ve panelde görünen kısa kimliği (anahtarın kendisi değil)
function keyId(key) {
  return crypto.createHash("sha256").update("pf-key|" + key).digest("hex").slice(0, 10).toUpperCase();
}

function b64url(buf) {
  return Buffer.from(buf).toString("base64url");
}

function signToken(payload, privateKeyPem) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const sig = crypto.sign("sha256", body, {key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING});
  return "PF1." + b64url(body) + "." + b64url(sig);
}

function verifyToken(token, publicKeyPem) {
  const parts = String(token).split(".");
  if (parts.length !== 3 || parts[0] !== "PF1") return null;
  const body = Buffer.from(parts[1], "base64url");
  const sig = Buffer.from(parts[2], "base64url");
  const ok = crypto.verify("sha256", body, {key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING}, sig);
  return ok ? JSON.parse(body.toString("utf8")) : null;
}

function newKeyPair() {
  const {privateKey} = crypto.generateKeyPairSync("rsa", {modulusLength: 2048, publicExponent: 65537});
  return {
    private_key: privateKey.export({type: "pkcs8", format: "pem"}),
    modulus: modulusOf(privateKey),
  };
}

// Açık anahtarın modulus'u, 512 hex karakter (plugin'e bu gömülür: licence/public-key.txt)
function modulusOf(key) {
  const k = typeof key === "string" ? crypto.createPrivateKey(key) : key;
  return Buffer.from(k.export({format: "jwk"}).n, "base64url").toString("hex").padStart(512, "0");
}

// Etkinleştirme kararı. lic: plugin_licences belgesi (yoksa null).
//   → { ok: true, bind: true|false }  ya da  { ok: false, code: "invalid"|"revoked"|"used" }
function decideActivation(lic, machine, product) {
  if (!lic || lic.product !== product) return {ok: false, code: "invalid"};
  if (lic.revoked === true) return {ok: false, code: "revoked"};
  if (!lic.machine) return {ok: true, bind: true};
  if (lic.machine === machine) return {ok: true, bind: false};
  return {ok: false, code: "used"};
}

// Deneme sınırı: pencere içinde RATE_MAX'tan fazla deneme → reddet. Yeni durumu döner.
function rateStep(state, nowMs) {
  if (!state || !(nowMs - state.window_start < RATE_WINDOW_MS)) {
    return {allowed: true, next: {window_start: nowMs, count: 1}};
  }
  if (state.count >= RATE_MAX) return {allowed: false, next: state};
  return {allowed: true, next: {window_start: state.window_start, count: state.count + 1}};
}

// İndirme bileti: base64url(JSON{u, p, f, e}) + "." + base64url(HMAC-SHA256)
function ticketSecret(privateKeyPem) {
  return crypto.createHash("sha256").update("pf-download|" + privateKeyPem).digest();
}
function makeTicket(data, secret) {
  const body = b64url(Buffer.from(JSON.stringify(data), "utf8"));
  return body + "." + b64url(crypto.createHmac("sha256", secret).update(body).digest());
}
function readTicket(ticket, secret, nowS) {
  const parts = String(ticket || "").split(".");
  if (parts.length !== 2) return null;
  const want = crypto.createHmac("sha256", secret).update(parts[0]).digest();
  const got = Buffer.from(parts[1], "base64url");
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let data;
  try {
    data = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch (e) {
    return null;
  }
  if (!data || typeof data.e !== "number" || data.e < nowS) return null;
  return data;
}

function cleanText(v, max) {
  // kontrol karakterleri (satır sonu, sekme …) boşluğa çevrilir
  let out = "";
  for (const c of String(v == null ? "" : v)) {
    const code = c.charCodeAt(0);
    out += (code < 32 || code === 127) ? " " : c;
  }
  return out.trim().slice(0, max);
}

// ───────────────────────────── Firestore yardımcıları

let cachedSecret = null; // {product: {private_key, modulus}}
async function loadSecret(db, product) {
  if (cachedSecret && cachedSecret[product]) return cachedSecret[product];
  const snap = await db.collection("plugin_secrets").doc(product).get();
  if (!snap.exists) return null;
  const d = snap.data();
  cachedSecret = cachedSecret || {};
  cachedSecret[product] = {private_key: d.private_key, modulus: d.modulus};
  return cachedSecret[product];
}

function clientIp(req) {
  const fwd = String((req.headers && req.headers["x-forwarded-for"]) || "").split(",")[0].trim();
  return fwd || req.ip || "unknown";
}

async function allowAttempt(db, ip) {
  const id = crypto.createHash("sha256").update("pf-rate|" + ip).digest("hex").slice(0, 32);
  const ref = db.collection("plugin_rate").doc(id);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const step = rateStep(snap.exists ? snap.data() : null, Date.now());
    if (step.allowed) tx.set(ref, step.next);
    return step.allowed;
  });
}

// ───────────────────────────── pluginActivate (HTTP)

function issue(privateKey, product, machine, kid, owner, expires) {
  const t = Math.floor(Date.now() / 1000);
  const p = {p: product, m: machine, k: kid, n: cleanText(owner, 80), t};
  if (expires) p.x = t + TOKEN_DAYS * 86400;
  return {ok: true, token: signToken(p, privateKey)};
}

// İmzası bizim olan onayı okur; değilse null. (İmzasız istek veritabanına hiç gitmez.)
function readOwnToken(text, machine, product, privateKey) {
  if (typeof text !== "string" || text.length > 4096) return null;
  const pub = crypto.createPublicKey(privateKey).export({type: "spki", format: "pem"});
  const d = verifyToken(text.trim(), pub);
  return d && d.p === product && isMachineId(d.m) && d.m === machine ? d : null;
}

/** Onayın sahibi: {code: "ok", doc, old, secret}; iptal / sıfırlama → "ended"; imza bizim değilse "bad". */
async function holder(db, token, machine, product) {
  const secret = await loadSecret(db, product);
  if (!secret) return {code: "server"};
  const old = readOwnToken(token, machine, product, secret.private_key);
  if (!old) return {code: "bad"};
  const snap = await db.collection("plugin_licences").where("machine", "==", old.m).limit(20).get();
  const doc = snap.docs.find((d) => d.data().product === product && d.data().revoked !== true && keyId(d.id) === old.k);
  return doc ? {code: "ok", doc, old, secret} : {code: "ended"};
}

async function renew(db, body, product) {
  const h = await holder(db, body.renew, body.machine, product);
  if (h.code !== "ok") return {ok: false, code: h.code};
  const upd = {last_seen_at: FieldValue.serverTimestamp()};
  const version = cleanText(body.version, 20);
  if (version) upd.version = version;
  await h.doc.ref.update(upd);
  return issue(h.secret.private_key, product, h.old.m, h.old.k, h.doc.data().owner_name || "", h.doc.data().note === STUDENT_NOTE);
}

async function activate(db, body, ip) {
  const product = cleanText(body && body.product, 40) || "phaseforge";
  if (body && body.renew !== undefined) return PRODUCTS[product] ? renew(db, body, product) : {ok: false, code: "bad"};
  if (MIN_PROTO && !(body && body.proto >= MIN_PROTO)) return {ok: false, code: "update"};
  const key = normaliseKey(body && body.key);
  const machine = body && body.machine;
  if (!PRODUCTS[product] || !key || !isMachineId(machine)) return {ok: false, code: "invalid"};
  if (!(await allowAttempt(db, ip))) return {ok: false, code: "rate"};
  const secret = await loadSecret(db, product);
  if (!secret) return {ok: false, code: "server"};

  const ref = db.collection("plugin_licences").doc(key);
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const lic = snap.exists ? snap.data() : null;
    const d = decideActivation(lic, machine, product);
    if (!d.ok) return d;
    const upd = {last_seen_at: FieldValue.serverTimestamp()};
    const os = cleanText(body.os, 80);
    const version = cleanText(body.version, 20);
    if (os) upd.os = os;
    if (version) upd.version = version;
    if (d.bind) {
      upd.machine = machine;
      upd.activated_at = FieldValue.serverTimestamp();
      upd.activations = FieldValue.increment(1);
    }
    tx.update(ref, upd);
    return {ok: true, owner: lic.owner_name || "", student: lic.note === STUDENT_NOTE};
  });
  if (!result.ok) return {ok: false, code: result.code};
  return issue(secret.private_key, product, machine, keyId(key), result.owner, result.student);
}

const pluginActivate = onRequest(
    {region: "europe-west1", maxInstances: 5, memory: "256MiB", timeoutSeconds: 30},
    async (req, res) => {
      res.set("Cache-Control", "no-store");
      if (req.method !== "POST") {
        res.status(405).json({ok: false, code: "method"});
        return;
      }
      try {
        const body = (req.body && typeof req.body === "object") ? req.body : {};
        res.status(200).json(await activate(getFirestore(), body, clientIp(req)));
      } catch (e) {
        console.error("pluginActivate", e);
        res.status(200).json({ok: false, code: "server"});
      }
    },
);

// ───────────────────────────── pluginLicenceAdmin (callable, yalnız admin)

function publicView(key, d) {
  const ts = (v) => (v && v.toMillis ? v.toMillis() : null);
  return {
    key,
    key_id: keyId(key),
    product: d.product,
    owner_name: d.owner_name || "",
    owner_email: d.owner_email || "",
    note: d.note || "",
    revoked: d.revoked === true,
    bound: !!d.machine,
    os: d.os || "",
    version: d.version || "",
    activations: d.activations || 0,
    resets: d.resets || 0,
    created_at: ts(d.created_at),
    activated_at: ts(d.activated_at),
    last_seen_at: ts(d.last_seen_at),
    reset_requested_at: ts(d.reset_requested_at),
    reset_reason: d.reset_reason || "",
  };
}

async function adminAction(db, data) {
  const action = cleanText(data && data.action, 20);
  const product = cleanText(data && data.product, 40) || "phaseforge";
  if (!PRODUCTS[product]) throw new HttpsError("invalid-argument", "Bilinmeyen ürün");
  const col = db.collection("plugin_licences");

  if (action === "init" || action === "publicKey") {
    const ref = db.collection("plugin_secrets").doc(product);
    const snap = await ref.get();
    if (snap.exists) return {modulus: snap.data().modulus, created: false};
    if (action === "publicKey") return {modulus: null, created: false};
    const pair = newKeyPair();
    // create(): aynı anda iki çağrı gelirse ikincisi hata alır, anahtar ezilmez
    await ref.create({private_key: pair.private_key, modulus: pair.modulus, created_at: FieldValue.serverTimestamp()});
    cachedSecret = null;
    return {modulus: pair.modulus, created: true};
  }

  if (action === "create") {
    // owners: [{name, email}] verilirse her birine bir anahtar; yoksa count kadar sahipsiz anahtar
    const owners = Array.isArray(data.owners) ? data.owners.slice(0, 200) : [];
    const count = owners.length || Math.max(1, Math.min(200, parseInt(data.count, 10) || 1));
    const note = cleanText(data.note, 200);
    const out = [];
    for (let i = 0; i < count; i++) {
      const o = owners[i] || {};
      const doc = {
        product,
        owner_name: cleanText(o.name, 80),
        owner_email: cleanText(o.email, 120).toLowerCase(),
        owner_uid: cleanText(o.uid, 128) || null,
        note,
        revoked: false,
        machine: null,
        activations: 0,
        resets: 0,
        created_at: FieldValue.serverTimestamp(),
      };
      let key = "";
      for (let attempt = 0; attempt < 5 && !key; attempt++) {
        const k = newKey();
        try {
          await col.doc(k).create(doc);
          key = k;
        } catch (e) {
          if (e.code !== 6) throw e; // 6 = ALREADY_EXISTS → başka anahtar dene
        }
      }
      if (!key) throw new HttpsError("internal", "Anahtar üretilemedi");
      out.push({key, owner_name: doc.owner_name, owner_email: doc.owner_email});
    }
    return {created: out};
  }

  if (action === "list") {
    const snap = await col.where("product", "==", product).limit(2000).get();
    const items = snap.docs.map((d) => publicView(d.id, d.data()));
    // Öğrencinin kendi aldığı anahtarlar: sahibi artık öğrenci sayılmıyorsa (ör. yalnız TestFlight/Sandbox
    // aboneliği) admin listede uyarı görür ve iptal edebilir.
    const claimed = snap.docs.filter((d) => d.data().owner_uid && d.data().note === STUDENT_NOTE);
    const refs = claimed.map((d) => db.collection("reservations").doc(d.data().owner_uid));
    const recs = refs.length ? await db.getAll(...refs) : [];
    const notStudent = new Set();
    recs.forEach((r, i) => {
      if (!isPaidStudent(r.exists ? r.data() : null)) notStudent.add(claimed[i].id);
    });
    items.forEach((it) => {
      if (notStudent.has(it.key)) it.not_student = true;
    });
    // sıfırlama isteyenler en üstte
    items.sort((a, b) => ((b.reset_requested_at ? 1 : 0) - (a.reset_requested_at ? 1 : 0)) ||
      ((b.created_at || 0) - (a.created_at || 0)));
    return {items};
  }

  const key = normaliseKey(data && data.key);
  if (!key) throw new HttpsError("invalid-argument", "Anahtar gerekli");
  const ref = col.doc(key);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Anahtar yok");

  if (action === "reset") { // başka bilgisayara geçiş: bağı çöz
    await ref.update({machine: null, resets: FieldValue.increment(1), reset_at: FieldValue.serverTimestamp(),
      reset_requested_at: null, reset_reason: ""});
  } else if (action === "revoke") {
    await ref.update({revoked: true, revoked_at: FieldValue.serverTimestamp()});
  } else if (action === "restore") {
    await ref.update({revoked: false});
  } else if (action === "assign") {
    const o = (data && data.owner) || {};
    await ref.update({
      owner_name: cleanText(o.name, 80),
      owner_email: cleanText(o.email, 120).toLowerCase(),
      owner_uid: cleanText(o.uid, 128) || null,
      note: cleanText(data.note, 200),
    });
  } else {
    throw new HttpsError("invalid-argument", "Bilinmeyen işlem");
  }
  return {item: publicView(key, (await ref.get()).data())};
}

const ORDER_ADMIN = new Set(["orders", "approve", "reject"]);
const pluginLicenceAdmin = onCall(
    {region: "europe-west1", maxInstances: 3},
    async (request) => {
      if (!isAdminAuth(request.auth)) throw new HttpsError("permission-denied", "Yalnız admin");
      const d = request.data || {};
      if (ORDER_ADMIN.has(d.action)) return orderAdmin(getFirestore(), d);
      return adminAction(getFirestore(), d);
    },
);

// ───────────────────────────── öğrenci mi?
// Dersi satın almış öğrenci: reservations/{uid} var, deneme dersi değil ve ödemesi onaylı (havale onayı ya da
// App Store aboneliği — appstore.js aboneliği payment_confirmed: true yazar). Yeni anahtar ve araçlar için ayrıca
// dersinin sürmesi gerekir (isActiveStudent); daha önce alınmış PHASEFORGE anahtarı paket bitince de çalışır.
// Güvenlik: App Store aboneliği yalnız GERÇEK (Production) satın almaysa sayılır. TestFlight/Xcode satın almaları
// Sandbox'tır ve bedavadır; appstore.js bunlara da payment_confirmed: true yazar. Herkese açık TestFlight
// bağlantısıyla bedava "abone" olup ücretsiz anahtar almak böylece kapanır.
// Dersi 0 TL olan öğrenci de sayılmaz (panelde "Fiyat düzenle" ile 0 girilmiş): ödemesi "onaylı" görünse bile para vermiyor.
function isFree(res) {
  if (res.custom_total_price != null) return !(Number(res.custom_total_price) > 0);
  return res.custom_lesson_price != null && !(Number(res.custom_lesson_price) > 0);
}
function isPaidStudent(res) {
  if (!res || res.payment_confirmed !== true || !res.lesson_type || res.lesson_type === "trial") return false;
  if (res.lesson_type === "subscription") return !!(res.subscription && res.subscription.environment === "Production");
  return !isFree(res);
}

// Paketi tamamlanmış mı: dersi var ama önünde ders kalmamış. Admin panelindeki "paketi tamamlandı" sayımıyla aynı
// hesap (assets/js/bk-admin.js, finished); biri değişirse öbürü de değişmeli.
const LIVE_LESSON = new Set(["scheduled", "rescheduled", "frozen", "cancel_requested"]);
function isFinished(res) {
  const lessons = (res && Array.isArray(res.lessons)) ? res.lessons : [];
  return lessons.length > 0 && !lessons.some((l) => l && LIVE_LESSON.has(l.status));
}

// Şu an öğrenci: ödemesi onaylı ve dersi sürüyor. Süren gerçek abonelikte o ayın dersleri bitmiş olsa da sayılır.
function isActiveStudent(res) {
  if (!isPaidStudent(res)) return false;
  if (res.lesson_type === "subscription" && ["active", "grace"].includes(res.subscription.status)) return true;
  return !isFinished(res);
}

async function studentRecord(db, uid) {
  const snap = await db.collection("reservations").doc(uid).get();
  return snap.exists ? snap.data() : null;
}

// Bu anahtarla dosya indirilebilir mi? Satın alanın ve adminin elle verdiği anahtar: evet. Öğrencinin ücretsiz aldığı anahtar:
// yalnız hâlâ para veren, dersi süren öğrenciyse. Kurulu plugin çalışmaya devam eder; burada yalnız indirme kapanır.
async function mayDownload(db, licence) {
  if (licence.note !== STUDENT_NOTE || isAdminEmail(licence.owner_email)) return true;
  return !!licence.owner_uid && isActiveStudent(await studentRecord(db, licence.owner_uid));
}

// Öğrencinin kendi anahtarını alması: öğrenciyse ve henüz anahtarı yoksa bir anahtar üretip uid'ine bağlar.
// plugin_claims/{uid} kilidi aynı anda iki çağrının iki anahtar üretmesini önler.
async function claim(db, auth) {
  const uid = auth.uid;
  const res = await studentRecord(db, uid);
  if (!isActiveStudent(res)) return {ok: false, code: "not_student"};
  const col = db.collection("plugin_licences");
  const own = await col.where("owner_uid", "==", uid).limit(5).get();
  if (!own.empty) {
    const live = own.docs.find((d) => d.data().revoked !== true);
    return live ? {ok: true, key: live.id, created: false} : {ok: false, code: "revoked"};
  }
  const lockRef = db.collection("plugin_claims").doc(uid);
  try {
    await lockRef.create({at: FieldValue.serverTimestamp()});
  } catch (e) {
    if (e.code === 6) return {ok: false, code: "busy"}; // ALREADY_EXISTS: aynı anda ikinci istek
    throw e;
  }
  const email = auth.token && auth.token.email_verified === true ? String(auth.token.email || "").toLowerCase() : "";
  const doc = {
    product: "phaseforge",
    owner_name: cleanText(res.student_name || (auth.token && auth.token.name) || "", 80),
    owner_email: cleanText(email || res.student_email || "", 120).toLowerCase(),
    owner_uid: uid,
    note: STUDENT_NOTE,
    revoked: false, machine: null, activations: 0, resets: 0,
    created_at: FieldValue.serverTimestamp(),
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    const k = newKey();
    try {
      await col.doc(k).create(doc);
      await lockRef.set({key: k}, {merge: true});
      return {ok: true, key: k, created: true};
    } catch (e) {
      if (e.code !== 6) throw e;
    }
  }
  await lockRef.delete();
  throw new HttpsError("internal", "Anahtar üretilemedi");
}

const pluginClaim = onCall(
    {region: "europe-west1", maxInstances: 5},
    async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Giriş gerekli");
      return claim(getFirestore(), request.auth);
    },
);

// ───────────────────────────── pluginLicenceMine (callable, öğrenci)

async function mine(db, auth, baseUrl) {
  const email = String((auth.token && auth.token.email) || "").toLowerCase();
  const verified = !!(auth.token && auth.token.email_verified === true);
  const col = db.collection("plugin_licences");
  const found = new Map();
  const byUid = await col.where("owner_uid", "==", auth.uid).limit(20).get();
  byUid.docs.forEach((d) => found.set(d.id, d.data()));
  if (email && verified) { // doğrulanmamış e-posta başkasının anahtarını göremez
    const byMail = await col.where("owner_email", "==", email).limit(20).get();
    byMail.docs.forEach((d) => found.set(d.id, d.data()));
  }
  const licences = [];
  const products = new Set();
  let closed = false;
  for (const [key, d] of found) {
    if (d.revoked === true) continue;
    if (isAdminAuth(auth) || await mayDownload(db, d)) products.add(d.product);
    else closed = true;
    licences.push({
      key, product: d.product, product_name: (PRODUCTS[d.product] || {}).name || d.product,
      bound: !!d.machine, os: d.os || "", reset_requested: !!d.reset_requested_at,
    });
  }
  const eligible = licences.length > 0 || isActiveStudent(await studentRecord(db, auth.uid));
  const downloads = [];
  for (const product of products) {
    const secret = await loadSecret(db, product);
    const list = DOWNLOADS[product] || {};
    if (!secret) continue;
    const exp = Math.floor(Date.now() / 1000) + TICKET_TTL_S;
    for (const os of Object.keys(list)) {
      const ticket = makeTicket({u: auth.uid, p: product, f: os, e: exp}, ticketSecret(secret.private_key));
      downloads.push({product, os, label: list[os].label, url: baseUrl + "?t=" + encodeURIComponent(ticket)});
    }
  }
  return Object.assign({eligible, licences, downloads}, closed && !downloads.length ? {downloads_closed: true} : {});
}

const pluginLicenceMine = onCall(
    {region: "europe-west1", maxInstances: 5},
    async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Giriş gerekli");
      const project = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "ableton-tutorial";
      return mine(getFirestore(), request.auth, `https://europe-west1-${project}.cloudfunctions.net/pluginDownload`);
    },
);

// ───────────────────────────── pluginOrder (callable) — havale ile satın alma

const ORDER_OPEN = new Set(["pending", "paid"]);

function newOrderRef(randomBytes) {
  const b = (randomBytes || crypto.randomBytes)(6);
  let out = "PF";
  for (let i = 0; i < 6; i++) out += ALPHABET[b[i] % 32];
  return out;
}

function msOf(ts) {
  return ts && typeof ts.toMillis === "function" ? ts.toMillis() : null;
}

function publicOrder(d) {
  if (!d) return null;
  return {
    ref: d.ref, product: d.product, amount: d.amount, list: d.list || null, currency: d.currency || "TRY",
    status: d.status, buyer_name: d.buyer_name || "", reject_reason: d.reject_reason || "",
    created_at: msOf(d.created_at), paid_at: msOf(d.paid_at),
  };
}

async function liveLicenceOf(db, uid) {
  const own = await db.collection("plugin_licences").where("owner_uid", "==", uid).limit(5).get();
  const live = own.docs.find((d) => d.data().revoked !== true);
  return live ? live.id : "";
}

async function order(db, auth, data) {
  const uid = auth.uid;
  const action = cleanText(data && data.action, 20) || "status";
  const product = "phaseforge";
  const price = PRICES[product];
  const ref = db.collection("plugin_orders").doc(uid);

  if (action === "status") {
    const snap = await ref.get();
    return {price: {amount: price.amount, list: price.list, currency: price.currency},
      order: snap.exists ? publicOrder(snap.data()) : null};
  }

  if (action === "create") {
    if (await liveLicenceOf(db, uid)) return {ok: false, code: "owned"};
    if (isActiveStudent(await studentRecord(db, uid))) return {ok: false, code: "student"};
    const name = cleanText(data && data.name, 80);
    if (name.length < 3) return {ok: false, code: "name"};
    const email = auth.token && auth.token.email_verified === true ? String(auth.token.email || "").toLowerCase() : "";
    const out = await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      const cur = snap.exists ? snap.data() : null;
      if (cur && ORDER_OPEN.has(cur.status)) return {ok: true, order: publicOrder(cur), created: false};
      if (cur && cur.status === "approved") return {ok: false, code: "owned"};
      const doc = {
        uid, product, ref: newOrderRef(), amount: price.amount, list: price.list, currency: price.currency,
        status: "pending", buyer_name: name, buyer_email: cleanText(email, 120),
        created_at: FieldValue.serverTimestamp(), paid_at: null, key: null, reject_reason: "",
      };
      t.set(ref, doc);
      return {ok: true, order: publicOrder(Object.assign({}, doc, {created_at: null})), created: true};
    });
    return out;
  }

  if (action === "paid") {
    const res = await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      const cur = snap.exists ? snap.data() : null;
      if (!cur || !ORDER_OPEN.has(cur.status)) return {ok: false, code: "no_order"};
      if (cur.status === "pending") t.update(ref, {status: "paid", paid_at: FieldValue.serverTimestamp()});
      return {ok: true, first: cur.status === "pending", order: cur};
    });
    if (res.ok && res.first) {
      const o = res.order;
      await notify({to: "admin", subject: `PHASEFORGE satışı: ${o.ref} · ${o.amount} TL`,
        text: `${o.buyer_name}${o.buyer_email ? " (" + o.buyer_email + ")" : ""} PHASEFORGE için ödemeyi yaptığını bildirdi.\n\n` +
          `Referans: ${o.ref}\nTutar: ${o.amount} TL\n\nHesaba geldiyse Yönetim paneli > Gelen talepler'den onayla, anahtarı otomatik verilir:\nhttps://berkayeracademy.com/booking`})
          .catch((e) => console.error("plugin order notify", e));
    }
    return res.ok ? {ok: true, order: publicOrder(Object.assign({}, res.order, {status: "paid"}))} : res;
  }

  if (action === "reset_request") return resetRequest(db, auth, data);

  if (action === "cancel") {
    const snap = await ref.get();
    if (!snap.exists || snap.data().status !== "pending") return {ok: false, code: "no_order"};
    await ref.delete();
    return {ok: true};
  }

  throw new HttpsError("invalid-argument", "Bilinmeyen işlem");
}

// Sahibi bilgisayar değiştirince sıfırlama ister; admin /plugin'de "Sıfırla" ile onaylar (bağ çözülür).
// Sahiplik: anahtar uid'ine bağlı ya da doğrulanmış e-postası anahtardaki e-postayla aynı.
async function resetRequest(db, auth, data) {
  const key = normaliseKey(data && data.key);
  if (!key) return {ok: false, code: "invalid"};
  const ref = db.collection("plugin_licences").doc(key);
  const email = auth.token && auth.token.email_verified === true ? String(auth.token.email || "").toLowerCase() : "";
  const res = await db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (!snap.exists) return {ok: false, code: "invalid"};
    const d = snap.data();
    const owner = d.owner_uid === auth.uid || (!!email && d.owner_email === email);
    if (!owner) return {ok: false, code: "invalid"};
    if (d.revoked === true) return {ok: false, code: "revoked"};
    if (!d.machine) return {ok: false, code: "not_bound"};
    if (d.reset_requested_at) return {ok: true, first: false, d};
    t.update(ref, {reset_requested_at: FieldValue.serverTimestamp(), reset_reason: cleanText(data && data.reason, 200)});
    return {ok: true, first: true, d};
  });
  if (res.ok && res.first) {
    const d = res.d;
    await notify({to: "admin", subject: `PHASEFORGE sıfırlama isteği: ${d.owner_name || d.owner_email || key}`,
      text: `${d.owner_name || "—"}${d.owner_email ? " (" + d.owner_email + ")" : ""} bilgisayar değiştirdiğini söyleyip anahtarının sıfırlanmasını istiyor.\n\n` +
        `Anahtar: ${key}\nŞu anki bilgisayar: ${d.os || "bilinmiyor"}\nSıfırlama sayısı: ${d.resets || 0}\n` +
        `${cleanText(data && data.reason, 200) ? "Not: " + cleanText(data && data.reason, 200) + "\n" : ""}\n` +
        `Onaylamak için Yönetim paneli > Gelen talepler'de "Sıfırla"ya bas:\nhttps://berkayeracademy.com/booking`})
        .catch((e) => console.error("plugin reset notify", e));
  }
  return res.ok ? {ok: true} : {ok: false, code: res.code};
}

// Admin: siparişi onayla → alıcıya anahtar üret (uid'ine bağlı) ya da reddet.
async function orderAdmin(db, data) {
  const action = cleanText(data && data.action, 20);
  if (action === "orders") {
    const snap = await db.collection("plugin_orders").limit(500).get();
    const items = snap.docs.map((d) => Object.assign({uid: d.id, buyer_email: d.data().buyer_email || "", key: d.data().key || ""},
        publicOrder(d.data())));
    const rank = {paid: 0, pending: 1, approved: 2, rejected: 3};
    items.sort((a, b) => (rank[a.status] - rank[b.status]) || ((b.created_at || 0) - (a.created_at || 0)));
    return {items};
  }
  const uid = cleanText(data && data.uid, 128);
  if (!uid) throw new HttpsError("invalid-argument", "Sipariş gerekli");
  const ref = db.collection("plugin_orders").doc(uid);

  if (action === "approve") {
    const col = db.collection("plugin_licences");
    const res = await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      if (!snap.exists) return {ok: false, code: "no_order"};
      const o = snap.data();
      if (o.status === "approved") return {ok: true, key: o.key, order: o, fresh: false};
      if (!ORDER_OPEN.has(o.status)) return {ok: false, code: "closed"};
      const key = newKey();
      t.create(col.doc(key), {
        product: o.product, owner_name: o.buyer_name, owner_email: o.buyer_email || "", owner_uid: uid,
        note: "satın aldı · " + o.ref + " · " + o.amount + " TL",
        revoked: false, machine: null, activations: 0, resets: 0, created_at: FieldValue.serverTimestamp(),
      });
      t.update(ref, {status: "approved", key, approved_at: FieldValue.serverTimestamp()});
      return {ok: true, key, order: o, fresh: true};
    });
    if (res.ok && res.fresh && res.order.buyer_email) {
      await notify({to: res.order.buyer_email, subject: "PHASEFORGE lisansın hazır",
        text: `Merhaba ${String(res.order.buyer_name).split(" ")[0]},\n\nÖdemen onaylandı. Seri anahtarın ve indirme bağlantıların hazır:\n` +
          `https://berkayeracademy.com/plugin\n\nSiteye satın alırken kullandığın hesapla gir.\n\nBerkay Er Academy`})
          .catch((e) => console.error("plugin order buyer mail", e));
    }
    return res.ok ? {ok: true, key: res.key} : res;
  }
  if (action === "reject") {
    const snap = await ref.get();
    if (!snap.exists || !ORDER_OPEN.has(snap.data().status)) return {ok: false, code: "closed"};
    await ref.update({status: "rejected", reject_reason: cleanText(data.reason, 200), rejected_at: FieldValue.serverTimestamp()});
    return {ok: true};
  }
  throw new HttpsError("invalid-argument", "Bilinmeyen işlem");
}

const pluginOrder = onCall(
    {region: "europe-west1", maxInstances: 5},
    async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Giriş gerekli");
      return order(getFirestore(), request.auth, request.data || {});
    },
);

// ───────────────────────────── pluginDownload (HTTP, biletle)

const pluginDownload = onRequest(
    {region: "europe-west1", maxInstances: 5, memory: "512MiB", timeoutSeconds: 300},
    async (req, res) => {
      res.set("Cache-Control", "private, no-store");
      try {
        const db = getFirestore();
        const raw = String(req.query.t || "");
        let data = null;
        for (const product of Object.keys(PRODUCTS)) {
          const secret = await loadSecret(db, product);
          if (!secret) continue;
          const d = readTicket(raw, ticketSecret(secret.private_key), Math.floor(Date.now() / 1000));
          if (d && d.p === product) data = d;
        }
        const entry = data && DOWNLOADS[data.p] && DOWNLOADS[data.p][data.f];
        if (!entry) {
          res.status(403).type("text/plain; charset=utf-8").send("Bu bağlantının süresi dolmuş ya da geçersiz. Sayfayı yenileyip tekrar deneyin.");
          return;
        }
        const file = getStorage().bucket(DOWNLOAD_BUCKET).file(`plugin/${data.p}/${entry.file}`);
        const [exists] = await file.exists();
        if (!exists) {
          res.status(404).type("text/plain; charset=utf-8").send("Kurulum dosyası henüz yüklenmemiş.");
          return;
        }
        const [meta] = await file.getMetadata();
        res.status(200);
        res.set("Content-Type", entry.type);
        res.set("Content-Disposition", `attachment; filename="${entry.file}"`);
        if (meta && meta.size) res.set("X-File-Size", String(meta.size));
        file.createReadStream()
            .on("error", (e) => {
              console.error("pluginDownload stream", e);
              res.destroy(e);
            })
            .pipe(res);
      } catch (e) {
        console.error("pluginDownload", e);
        if (!res.headersSent) res.status(500).type("text/plain; charset=utf-8").send("Sunucu hatası.");
      }
    },
);

module.exports = {
  pluginActivate, pluginLicenceAdmin, pluginLicenceMine, pluginDownload, pluginClaim, pluginOrder,
  setAdminCheck, setNotifier,
  // sınama için
  _test: {
    normaliseKey, newKey, isMachineId, keyId, signToken, verifyToken, newKeyPair, modulusOf,
    decideActivation, rateStep, makeTicket, readTicket, ticketSecret, cleanText,
    MIN_PROTO, issue, readOwnToken, holder, loadSecret, activate, adminAction, mine, claim, isPaidStudent, isActiveStudent, isAdminEmail, mayDownload, studentRecord, RATE_MAX, RATE_WINDOW_MS, ALPHABET,
    order, orderAdmin, newOrderRef, PRICES, resetRequest,
    resetCache: () => {
      cachedSecret = null;
    },
  },
};
