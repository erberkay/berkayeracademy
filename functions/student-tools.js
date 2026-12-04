/* eslint-disable max-len */
// Öğrenci araçları: yalnız dersi süren, ödemesi onaylı öğrencinin (ve adminin) gördüğü indirme listesi.
//   studentTools (callable)        öğrenciyse listeyi ve 15 dakikalık indirme bağlantılarını verir; değilse hiçbir şey vermez
//   studentToolDownload (HTTP)     ?t=<imzalı bilet> → dosyayı herkese kapalı kovadan akıtır
// Listenin kendisi (adlar, metinler, görseller, dosyalar) kodda DEĞİL, kapalı kovada durur:
//   gs://ableton-tutorial-plugin/plugin/araclar/liste.json   [{id, name, kind, lead, points, install, image, files: [{os, label, file}]}]
//   gs://ableton-tutorial-plugin/plugin/araclar/<dosya>
// Listede "video" alanı olan kayıt araç değil, bölümün üstündeki tanıtım videosudur: {id, video: "<dosya>.mp4", poster, alt}.
// Bu depo herkese açık olduğu için araç adları buraya yazılmaz. Araç eklemek / kaldırmak için deploy gerekmez.
"use strict";

const crypto = require("crypto");
const {onCall, HttpsError, onRequest} = require("firebase-functions/v2/https");
const {getFirestore} = require("firebase-admin/firestore");
const {getStorage} = require("firebase-admin/storage");
const {isActiveStudent, makeTicket, readTicket} = require("./plugin-licence")._test;
const licence = require("./student-tool-licence");

const BUCKET = "ableton-tutorial-plugin";
const DIR = "plugin/araclar/";
const TICKET_TTL_S = 15 * 60;
const VIDEO_TTL_S = 6 * 60 * 60; // sayfa açık dururken de oynasın
const VIDEO_CHUNK = 8 * 1024 * 1024;
const LIST_TTL_MS = 60 * 1000;
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

let isAdminAuth = () => false;
function setAdminCheck(fn) {
  isAdminAuth = fn;
}
let notify = async () => {};
function setNotifier(fn) {
  notify = fn;
}

let cached = null;
async function readList() {
  if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.items;
  const [buf] = await getStorage().bucket(BUCKET).file(DIR + "liste.json").download();
  cached = {at: Date.now(), items: JSON.parse(buf.toString("utf8"))};
  return cached.items;
}

// Bilet sırrı: PHASEFORGE imza anahtarından türetilir (yalnız okunur), ama ayrı bir amaç etiketiyle; bu yüzden
// PHASEFORGE indirme bileti burada, buradaki bilet orada geçmez.
async function toolSecret(db) {
  const snap = await db.collection("plugin_secrets").doc("phaseforge").get();
  if (!snap.exists) throw new Error("plugin_secrets/phaseforge yok");
  return crypto.createHash("sha256").update("ogrenci-araclari|" + snap.data().private_key).digest();
}

async function isAllowed(db, auth) {
  if (isAdminAuth(auth)) return true;
  const snap = await db.collection("reservations").doc(auth.uid).get();
  return isActiveStudent(snap.exists ? snap.data() : null);
}

async function list(db, auth, baseUrl, items) {
  if (!await isAllowed(db, auth)) return {ok: false};
  const secret = await toolSecret(db);
  const exp = Math.floor(Date.now() / 1000) + TICKET_TTL_S;
  const all = items || await readList();
  const link = (f, e) => baseUrl + "?t=" + encodeURIComponent(makeTicket({u: auth.uid, p: "araclar", f, e}, secret));
  const v = all.find((t) => t.video);
  const tools = all.filter((t) => !t.video).map((t) => ({
    id: t.id, name: t.name, kind: t.kind, lead: t.lead, points: t.points || [], install: t.install || [], image: t.image || "", image_alt: t.image_alt || "",
    files: (t.files || []).map((f) => ({
      label: f.label,
      url: link(f.file, exp),
    })),
  }));
  const rec = await db.collection("reservations").doc(auth.uid).get();
  return {ok: true, tools, licence: await licence.keyFor(db, auth, rec.exists ? rec.data().student_name : ""), video: v ? {url: link(v.video, exp - TICKET_TTL_S + VIDEO_TTL_S), poster: v.poster || "", alt: v.alt || ""} : null};
}

/** {action: "reset"} öğrenci; "admin…" yalnız admin. */
async function act(db, auth, data) {
  if (String(data.action).startsWith("admin")) {
    if (!isAdminAuth(auth)) throw new HttpsError("permission-denied", "Yalnız admin");
    return licence.admin(db, data);
  }
  if (data.action !== "reset") throw new HttpsError("invalid-argument", "Bilinmeyen işlem");
  if (!await isAllowed(db, auth)) return {ok: false};
  return licence.requestReset(db, auth, data.reason, notify);
}

/** "bytes=a-b" → {start, end}; Range yoksa null, karşılanamıyorsa false. Parça en çok VIDEO_CHUNK (tarayıcı gerisini kendisi ister). */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || ""));
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const last = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || last < start) return false;
  return {start, end: Math.min(last, start + VIDEO_CHUNK - 1)};
}

/** Bileti çözer; listede olmayan dosya verilmez. */
async function resolveTicket(db, raw, items) {
  const d = readTicket(raw, await toolSecret(db), Math.floor(Date.now() / 1000));
  if (!d || d.p !== "araclar" || !SAFE_FILE.test(String(d.f || ""))) return null;
  const known = (items || await readList()).some((t) => t.video === d.f || (t.files || []).some((f) => f.file === d.f));
  return known ? d.f : null;
}

const studentTools = onCall(
    {region: "europe-west1", maxInstances: 5},
    async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Giriş gerekli");
      const project = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "ableton-tutorial";
      const db = getFirestore();
      const data = request.data || {};
      if (data.action) return act(db, request.auth, data);
      return list(db, request.auth, `https://europe-west1-${project}.cloudfunctions.net/studentToolDownload`);
    },
);

const studentToolDownload = onRequest(
    {region: "europe-west1", maxInstances: 5, memory: "512MiB", timeoutSeconds: 300},
    async (req, res) => {
      res.set("Cache-Control", "private, no-store");
      try {
        const name = await resolveTicket(getFirestore(), String(req.query.t || ""));
        if (!name) {
          res.status(403).type("text/plain; charset=utf-8").send("Bu bağlantının süresi dolmuş ya da geçersiz. Sayfayı yenileyip tekrar deneyin.");
          return;
        }
        const file = getStorage().bucket(BUCKET).file(DIR + name);
        const [exists] = await file.exists();
        if (!exists) {
          res.status(404).type("text/plain; charset=utf-8").send("Dosya henüz yüklenmemiş.");
          return;
        }
        let part = null;
        if (name.endsWith(".mp4")) { // sayfadaki oynatıcı: Safari yalnız Range ile oynatır
          const size = Number((await file.getMetadata())[0].size);
          part = parseRange(req.get("range"), size);
          if (part === false) {
            res.status(416).set("Content-Range", `bytes */${size}`).end();
            return;
          }
          res.set("Content-Type", "video/mp4");
          res.set("Accept-Ranges", "bytes");
          res.set("Content-Length", String(part ? part.end - part.start + 1 : size));
          if (part) res.set("Content-Range", `bytes ${part.start}-${part.end}/${size}`);
          res.status(part ? 206 : 200);
          if (req.method === "HEAD") {
            res.end();
            return;
          }
        } else {
          res.status(200);
          res.set("Content-Type", "application/octet-stream");
          res.set("Content-Disposition", `attachment; filename="${name}"`);
        }
        file.createReadStream(part || {})
            .on("error", (e) => {
              console.error("studentToolDownload stream", e);
              res.destroy(e);
            })
            .pipe(res);
      } catch (e) {
        console.error("studentToolDownload", e);
        if (!res.headersSent) res.status(500).type("text/plain; charset=utf-8").send("Sunucu hatası.");
      }
    },
);

module.exports = {studentTools, studentToolDownload, studentToolActivate: licence.studentToolActivate, setAdminCheck, setNotifier, _test: {list, act, resolveTicket, toolSecret, parseRange}};
