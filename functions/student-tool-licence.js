/* eslint-disable max-len */
// Öğrenci araçlarının seri anahtarı: her öğrenciye TEK anahtar (BE-…), tek bilgisayar; o bilgisayarda bütün araçları açar.
//   studentTools callable'ının yanıtında öğrencinin anahtarı gelir (ilk bakışta üretilir).
//   studentToolActivate (HTTP)  POST {proto: 2, key, machine, os, version} → {ok, token}; POST {proto: 2, renew: token, machine} → {ok, token}; GET → {modulus} (araçlara gömülen açık anahtar)
// İmzalı onay bilgisayarda durur ve TOKEN_DAYS gün geçerlidir; araçlar internet varken günde en çok bir kez kendileri yeniler.
// İptal edilen ya da sıfırlanan anahtar yenilenmez ("ended"): araç bir sonraki açılışta, internetsiz en geç TOKEN_DAYS günde kilitlenir.
// proto 2'den eski araçlar etkinleştirilemez ("update"), çünkü onlar onayı süresiz sayar. PHASEFORGE anahtarlarından tamamen ayrıdır.
// Veri (yalnız Admin SDK; firestore.rules'ta karşılığı olmayan koleksiyon istemciye kapalıdır):
//   student_tool_licences/{uid}   key, owner_name, owner_email, revoked, machine, os, version, activations, resets, …_at
//   plugin_secrets/academytools   private_key, modulus  (ilk istekte bir kez üretilir, hiç ezilmez)
"use strict";

const crypto = require("crypto");
const {HttpsError, onRequest} = require("firebase-functions/v2/https");
const {getFirestore, FieldValue} = require("firebase-admin/firestore");
const L = require("./plugin-licence")._test;

const PRODUCT = "academytools";
const COL = "student_tool_licences";
const PROTO = 2;
const TOKEN_DAYS = 30;

const group = (s) => "BE-" + [0, 5, 10, 15].map((i) => s.slice(i, i + 5)).join("-");
function normaliseKey(typed) {
  let s = String(typed == null ? "" : typed).toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (s.slice(0, 2) !== "BE") return "";
  s = s.slice(2).replace(/O/g, "0").replace(/[IL]/g, "1");
  if (s.length !== 20) return "";
  for (const c of s) if (L.ALPHABET.indexOf(c) < 0) return "";
  return group(s);
}
function newKey() {
  return group(Array.from(crypto.randomBytes(20), (b) => L.ALPHABET[b & 31]).join(""));
}

let cached = null;
async function secret(db) {
  if (cached) return cached;
  const ref = db.collection("plugin_secrets").doc(PRODUCT);
  let snap = await ref.get();
  if (!snap.exists) {
    const pair = L.newKeyPair();
    try { // create(): aynı anda ikinci istek gelirse ilki kalır
      await ref.create({private_key: pair.private_key, modulus: pair.modulus, created_at: FieldValue.serverTimestamp()});
    } catch (e) {
      if (e.code !== 6) throw e;
    }
    snap = await ref.get();
  }
  cached = {private_key: snap.data().private_key, modulus: snap.data().modulus};
  return cached;
}

const ms = (t) => (t && t.toMillis ? t.toMillis() : null);

/** Öğrencinin anahtarı; yoksa üretir. Çağıran, kişinin öğrenci ya da admin olduğunu ÖNCE denetler. */
async function keyFor(db, auth, name) {
  const ref = db.collection(COL).doc(auth.uid);
  let snap = await ref.get();
  if (!snap.exists) {
    const token = auth.token || {};
    try {
      await ref.create({
        key: newKey(), owner_name: L.cleanText(name || token.name || "", 80), owner_email: L.cleanText(token.email || "", 120).toLowerCase(),
        revoked: false, machine: null, activations: 0, resets: 0, created_at: FieldValue.serverTimestamp(),
      });
    } catch (e) {
      if (e.code !== 6) throw e;
    }
    snap = await ref.get();
  }
  const d = snap.data();
  return {key: d.revoked ? "" : d.key, revoked: d.revoked === true, bound: !!d.machine, os: d.os || "", reset_requested: !!d.reset_requested_at};
}

async function requestReset(db, auth, reason, notify) {
  const ref = db.collection(COL).doc(auth.uid);
  const r = await db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    const d = snap.exists ? snap.data() : null;
    if (!d || d.revoked) return {code: "invalid"};
    if (!d.machine) return {code: "not_bound"};
    if (d.reset_requested_at) return {ok: true};
    t.update(ref, {reset_requested_at: FieldValue.serverTimestamp(), reset_reason: L.cleanText(reason, 200)});
    return {ok: true, first: d};
  });
  if (r.first) {
    await notify({to: "admin", subject: `Öğrenci araçları: sıfırlama isteği (${r.first.owner_name || r.first.owner_email || "öğrenci"})`,
      text: `${r.first.owner_name || "—"} (${r.first.owner_email || "—"}) bilgisayar değiştirdiğini söylüyor.\nŞu anki bilgisayar: ${r.first.os || "bilinmiyor"}\nSıfırlama sayısı: ${r.first.resets || 0}\n\nOnaylamak için: https://berkayeracademy.com/plugin#araclar`})
        .catch((e) => console.error("tool reset notify", e));
  }
  return r.ok ? {ok: true} : {ok: false, code: r.code};
}

async function admin(db, data) {
  const col = db.collection(COL);
  if (data.action !== "adminList") {
    const uid = L.cleanText(data.uid, 128);
    const ref = uid ? col.doc(uid) : null;
    if (!ref || !(await ref.get()).exists) throw new HttpsError("not-found", "Anahtar yok");
    if (data.action === "adminReset") await ref.update({machine: null, resets: FieldValue.increment(1), reset_requested_at: null, reset_reason: ""});
    else if (data.action === "adminRevoke") await ref.update({revoked: true});
    else if (data.action === "adminRestore") await ref.update({revoked: false});
    else throw new HttpsError("invalid-argument", "Bilinmeyen işlem");
  }
  const items = (await col.limit(2000).get()).docs.map((x) => {
    const d = x.data();
    return {uid: x.id, key: d.key, owner_name: d.owner_name || "", owner_email: d.owner_email || "", revoked: d.revoked === true, bound: !!d.machine,
      os: d.os || "", resets: d.resets || 0, activated_at: ms(d.activated_at), reset_requested_at: ms(d.reset_requested_at), reset_reason: d.reset_reason || "", created_at: ms(d.created_at)};
  });
  items.sort((a, b) => ((b.reset_requested_at ? 1 : 0) - (a.reset_requested_at ? 1 : 0)) || ((b.created_at || 0) - (a.created_at || 0)));
  return {ok: true, items};
}

async function allow(db, ip) {
  const ref = db.collection("plugin_rate").doc(crypto.createHash("sha256").update("be-rate|" + ip).digest("hex").slice(0, 32));
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    const step = L.rateStep(snap.exists ? snap.data() : null, Date.now());
    if (step.allowed) t.set(ref, step.next);
    return step.allowed;
  });
}

function issue(s, machine, kid, owner) {
  const t = Math.floor(Date.now() / 1000);
  return {ok: true, token: L.signToken({p: PRODUCT, m: machine, k: kid, n: L.cleanText(owner, 80), t, x: t + TOKEN_DAYS * 86400}, s.private_key)};
}

/** Araçtaki onayı yeniler. İmzası bizim olmayan istek veritabanına hiç gitmez. Süresi dolmuş onay da yenilenebilir. */
async function renew(db, body) {
  const s = await secret(db);
  const pub = crypto.createPublicKey(s.private_key).export({type: "spki", format: "pem"});
  const old = typeof body.renew === "string" && body.renew.length < 4096 ? L.verifyToken(body.renew.trim(), pub) : null;
  if (!old || old.p !== PRODUCT || !L.isMachineId(old.m) || old.m !== body.machine) return {ok: false, code: "bad"};
  const snap = await db.collection(COL).where("machine", "==", old.m).limit(20).get();
  const doc = snap.docs.find((d) => d.data().revoked !== true && L.keyId(d.data().key) === old.k);
  if (!doc) return {ok: false, code: "ended"};
  await doc.ref.update({last_seen_at: FieldValue.serverTimestamp()});
  return issue(s, old.m, old.k, doc.data().owner_name || "");
}

async function activate(db, body, ip) {
  if (!body || !(body.proto >= PROTO)) return {ok: false, code: "update"};
  if (body.renew !== undefined) return renew(db, body);
  const key = normaliseKey(body && body.key);
  const machine = body && body.machine;
  if (!key || !L.isMachineId(machine)) return {ok: false, code: "invalid"};
  if (!await allow(db, ip)) return {ok: false, code: "rate"};
  const s = await secret(db);
  const q = db.collection(COL).where("key", "==", key).limit(1);
  const r = await db.runTransaction(async (t) => {
    const found = await t.get(q);
    if (found.empty) return {ok: false, code: "invalid"};
    const d = found.docs[0].data();
    const step = L.decideActivation(Object.assign({product: PRODUCT}, d), machine, PRODUCT);
    if (!step.ok) return step;
    const upd = {last_seen_at: FieldValue.serverTimestamp(), os: L.cleanText(body.os, 80), version: L.cleanText(body.version, 40)};
    if (step.bind) Object.assign(upd, {machine, activated_at: FieldValue.serverTimestamp(), activations: FieldValue.increment(1)});
    t.update(found.docs[0].ref, upd);
    return {ok: true, owner: d.owner_name || ""};
  });
  if (!r.ok) return {ok: false, code: r.code};
  return issue(s, machine, L.keyId(key), r.owner);
}

const studentToolActivate = onRequest(
    {region: "europe-west1", maxInstances: 5, memory: "256MiB", timeoutSeconds: 30},
    async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        if (req.method === "GET") {
          res.status(200).json({modulus: (await secret(getFirestore())).modulus});
          return;
        }
        if (req.method !== "POST") {
          res.status(405).json({ok: false, code: "method"});
          return;
        }
        const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
        res.status(200).json(await activate(getFirestore(), req.body && typeof req.body === "object" ? req.body : {}, fwd || req.ip || "unknown"));
      } catch (e) {
        console.error("studentToolActivate", e);
        res.status(200).json({ok: false, code: "server"});
      }
    },
);

module.exports = {studentToolActivate, keyFor, requestReset, admin, _test: {activate, secret, normaliseKey, newKey, PRODUCT, COL}};
