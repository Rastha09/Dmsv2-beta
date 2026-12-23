const fs = require("fs");
const path = require("path");
const { verifySessionToken } = require("./_lib");

let cachedHtml = null;

function getPanelHtml() {
  if (!cachedHtml) {
    const htmlPath = path.join(process.cwd(), "panel", "index.html");
    cachedHtml = fs.readFileSync(htmlPath, "utf8");
  }
  return cachedHtml;
}

module.exports = (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.method !== "GET") {
    return res.status(405).send("Method not allowed");
  }

  const token = String(req.headers["x-session-token"] || "").trim();
  const hwid = String(req.headers["x-hwid"] || "").trim();

  if (!verifySessionToken(token, hwid)) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(403).send(
      "<!doctype html><html><body style='background:#0D101A;color:#F87171;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;text-align:center;padding:20px'><div><h3>Akses Ditolak</h3><p style='color:#94A3B8;font-size:13px'>Sesi login tidak valid atau kedaluwarsa.</p></div></body></html>"
    );
  }

  try {
    const html = getPanelHtml();
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(200).send(html);
  } catch (err) {
    console.error("PANEL_ERR:", err);
    return res.status(500).send("Gagal memuat panel.");
  }
};
