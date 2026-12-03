/* eslint-disable max-len */
// Güncelleyici uygulamanın sorduğu uç: bu bilgisayardaki imzalı onaya bakar, izinli araçların son sürümünü ve 15 dakikalık indirme bağlantısını verir.
//   toolUpdates (HTTP)  POST {tools: {token, machine}, phaseforge: {token, machine}}  (ikisi de isteğe bağlı)
//     → {ok, tools, phaseforge: "ok"|"ended"|"bad"|"none", items: [{id, name, label, kind, version, size, sha256, targets, url}]}
// Öğrenci aracı onayı geçerliyse hepsi (PHASEFORGE dahil), yalnız PHASEFORGE onayı geçerliyse yalnız PHASEFORGE. Onay yoksa liste boştur.
// Onay geçerli olsa da dosya yalnız para veren, dersi süren öğrenciye (ve PHASEFORGE'u satın alana) verilir; değilse kod "ok" kalır, liste boş gelir
// ("ended" denseydi bilgisayardaki onay silinip kurulu araç kilitlenirdi).
// Sürüm bilgisi kodda DEĞİL, kapalı kovada: plugin/araclar/surumler.json ve plugin/phaseforge/surum.json (bu depo herkese açık, araç adı yazılmaz).
"use strict";

const {onRequest} = require("firebase-functions/v2/https");
const {getFirestore} = require("firebase-admin/firestore");
const {getStorage} = require("firebase-admin/storage");
const L = require("./plugin-licence")._test;
const licence = require("./student-tool-licence");
const {toolSecret} = require("./student-tools")._test;

const BUCKET = "ableton-tutorial-plugin";
const TTL_S = 15 * 60;
const CACHE_MS = 60 * 1000;
const PF = "phaseforge";

let cached = null;
async function readManifests() {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.m;
  const read = async (name) => {
    const f = getStorage().bucket(BUCKET).file(name);
    if (!(await f.exists())[0]) return [];
    return JSON.parse((await f.download())[0].toString("utf8")).items || [];
  };
  const m = {tools: await read("plugin/araclar/surumler.json"), phaseforge: await read("plugin/phaseforge/surum.json")};
  cached = {at: Date.now(), m};
  return m;
}

const part = (b, k) => (b && b[k] && typeof b[k] === "object" ? b[k] : null);

async function answer(db, body, base, manifests) {
  const t = part(body, "tools");
  const p = part(body, PF);
  const th = t ? await licence.holder(db, t.token, t.machine) : {code: "none"};
  const ph = p ? await L.holder(db, p.token, p.machine, PF) : {code: "none"};
  const out = {ok: true, tools: th.code, phaseforge: ph.code, items: []};
  const student = th.code === "ok" &&
    (L.isAdminEmail(th.doc.data().owner_email) || L.isActiveStudent(await L.studentRecord(db, th.doc.id)));
  const pf = student || (ph.code === "ok" && await L.mayDownload(db, ph.doc.data()));
  if (!pf) return out;
  const m = manifests || await readManifests();
  const e = Math.floor(Date.now() / 1000) + TTL_S;
  const u = "guncelleyici";
  const add = (it, url) => {
    const x = Object.assign({}, it, {url});
    delete x.file;
    out.items.push(x);
  };
  if (student) {
    const s = await toolSecret(db);
    for (const it of m.tools) add(it, base + "studentToolDownload?t=" + encodeURIComponent(L.makeTicket({u, p: "araclar", f: it.file, e}, s)));
  }
  const ps = await L.loadSecret(db, PF);
  if (ps) for (const it of m.phaseforge) add(it, base + "pluginDownload?t=" + encodeURIComponent(L.makeTicket({u, p: PF, f: "mac", e}, L.ticketSecret(ps.private_key))));
  return out;
}

const toolUpdates = onRequest(
    {region: "europe-west1", maxInstances: 5, memory: "256MiB", timeoutSeconds: 30},
    async (req, res) => {
      res.set("Cache-Control", "no-store");
      if (req.method !== "POST") {
        res.status(405).json({ok: false, code: "method"});
        return;
      }
      try {
        const project = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "ableton-tutorial";
        res.status(200).json(await answer(getFirestore(), req.body && typeof req.body === "object" ? req.body : {}, `https://europe-west1-${project}.cloudfunctions.net/`));
      } catch (e) {
        console.error("toolUpdates", e);
        res.status(200).json({ok: false, code: "server"});
      }
    },
);

module.exports = {toolUpdates, _test: {answer}};
