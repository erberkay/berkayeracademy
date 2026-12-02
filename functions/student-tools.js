/* eslint-disable max-len */
// Öğrenci araçları: yalnız dersi satın almış öğrencinin (ve adminin) gördüğü indirme listesi.
//   studentTools (callable)        öğrenciyse listeyi ve 15 dakikalık indirme bağlantılarını verir; değilse hiçbir şey vermez
//   studentToolDownload (HTTP)     ?t=<imzalı bilet> → dosyayı herkese kapalı kovadan akıtır
// Listenin kendisi (adlar, metinler, görseller, dosyalar) kodda DEĞİL, kapalı kovada durur:
//   gs://ableton-tutorial-plugin/plugin/araclar/liste.json   [{id, name, kind, lead, points, install, image, files: [{os, label, file}]}]
//   gs://ableton-tutorial-plugin/plugin/araclar/<dosya>
// Bu depo herkese açık olduğu için araç adları buraya yazılmaz. Araç eklemek / kaldırmak için deploy gerekmez.
"use strict";

const crypto = require("crypto");
const {onCall, HttpsError, onRequest} = require("firebase-functions/v2/https");
const {getFirestore} = require("firebase-admin/firestore");
const {getStorage} = require("firebase-admin/storage");
const {isPaidStudent, makeTicket, readTicket} = require("./plugin-licence")._test;

const BUCKET = "ableton-tutorial-plugin";
const DIR = "plugin/araclar/";
const TICKET_TTL_S = 15 * 60;
const LIST_TTL_MS = 60 * 1000;
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

let isAdminAuth = () => false;
function setAdminCheck(fn) {
  isAdminAuth = fn;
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
  return isPaidStudent(snap.exists ? snap.data() : null);
}

async function list(db, auth, baseUrl, items) {
  if (!await isAllowed(db, auth)) return {ok: false};
  const secret = await toolSecret(db);
  const exp = Math.floor(Date.now() / 1000) + TICKET_TTL_S;
  const tools = (items || await readList()).map((t) => ({
    id: t.id, name: t.name, kind: t.kind, lead: t.lead, points: t.points || [], install: t.install || [], image: t.image || "", image_alt: t.image_alt || "",
    files: (t.files || []).map((f) => ({
      label: f.label,
      url: baseUrl + "?t=" + encodeURIComponent(makeTicket({u: auth.uid, p: "araclar", f: f.file, e: exp}, secret)),
    })),
  }));
  return {ok: true, tools};
}

/** Bileti çözer; listede olmayan dosya verilmez. */
async function resolveTicket(db, raw, items) {
  const d = readTicket(raw, await toolSecret(db), Math.floor(Date.now() / 1000));
  if (!d || d.p !== "araclar" || !SAFE_FILE.test(String(d.f || ""))) return null;
  const known = (items || await readList()).some((t) => (t.files || []).some((f) => f.file === d.f));
  return known ? d.f : null;
}

const studentTools = onCall(
    {region: "europe-west1", maxInstances: 5},
    async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Giriş gerekli");
      const project = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "ableton-tutorial";
      return list(getFirestore(), request.auth, `https://europe-west1-${project}.cloudfunctions.net/studentToolDownload`);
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
        res.status(200);
        res.set("Content-Type", "application/octet-stream");
        res.set("Content-Disposition", `attachment; filename="${name}"`);
        file.createReadStream()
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

module.exports = {studentTools, studentToolDownload, setAdminCheck, _test: {list, resolveTicket, toolSecret}};
