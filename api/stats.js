const { getDb, verifySessionToken } = require("./_lib");

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^[A-Za-z0-9_-]{4,32}$/;

function getWibTodayKey(nowMs) {
  const d = new Date(nowMs + WIB_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function toSafeInt(val, maxVal) {
  const n = Math.floor(Number(val) || 0);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n > maxVal ? maxVal : n;
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, message: "Method not allowed" });
  }

  const token = String(req.headers["x-session-token"] || "").trim();
  const hwid = String(req.headers["x-hwid"] || "").trim();
  const session = verifySessionToken(token, hwid);

  if (!session || !session.key) {
    return res.status(403).json({ ok: false, message: "Sesi tidak valid atau kedaluwarsa." });
  }

  const cleanKey = String(session.key).trim().toUpperCase();
  const cleanHwid = String(hwid).trim().toUpperCase();

  if (!KEY_RE.test(cleanKey)) {
    return res.status(400).json({ ok: false, message: "Format key tidak valid." });
  }

  try {
    const db = getDb();
    const now = Date.now();

    // Pastikan key masih ada dan masih terikat ke HWID ini (cegah pembuatan node kosong)
    const boundHwidRaw = (await db.ref(`/keys/${cleanKey}/hwid`).once("value")).val();
    const boundHwid = boundHwidRaw == null ? "" : String(boundHwidRaw).trim().toUpperCase();
    if (!boundHwid || boundHwid !== cleanHwid) {
      return res.status(403).json({ ok: false, message: "Key tidak terikat ke perangkat ini." });
    }

    const body = (req.body && typeof req.body === "object") ? req.body : {};
    const rawDate = String(body.date || "").trim();
    const reqDate = DATE_RE.test(rawDate) ? rawDate : getWibTodayKey(now);
    const reqSkipped = toSafeInt(body.skipped, 100000);
    const reqCompleted = toSafeInt(body.completed, 10000);
    const reqEarnings = toSafeInt(body.earnings, 1000000000);

    const statsRef = db.ref(`/keys/${cleanKey}/daily_stats`);
    const cloud = (await statsRef.once("value")).val();

    const cloudDate = (cloud && typeof cloud === "object" && DATE_RE.test(String(cloud.date || "")))
      ? String(cloud.date)
      : "";
    const cloudSkipped = cloud ? toSafeInt(cloud.skipped, 100000) : 0;
    const cloudCompleted = cloud ? toSafeInt(cloud.completed, 10000) : 0;
    const cloudEarnings = cloud ? toSafeInt(cloud.earnings, 1000000000) : 0;

    let finalDate = reqDate;
    let finalSkipped = reqSkipped;
    let finalCompleted = reqCompleted;
    let finalEarnings = reqEarnings;
    let shouldWrite = false;

    if (!cloudDate || reqDate > cloudDate) {
      // Ganti hari/tanggal baru atau belum pernah ada data -> timpa langsung
      shouldWrite = true;
    } else if (reqDate === cloudDate) {
      // Tanggal sama -> gabungkan pakai nilai tertinggi agar aman saat offline / reinstall
      finalSkipped = Math.max(cloudSkipped, reqSkipped);
      finalCompleted = Math.max(cloudCompleted, reqCompleted);
      finalEarnings = Math.max(cloudEarnings, reqEarnings);
      shouldWrite = (finalSkipped !== cloudSkipped
        || finalCompleted !== cloudCompleted
        || finalEarnings !== cloudEarnings);
    } else {
      // Tanggal perangkat tertinggal dari tanggal cloud -> kembalikan data cloud tanpa menimpa
      finalDate = cloudDate;
      finalSkipped = cloudSkipped;
      finalCompleted = cloudCompleted;
      finalEarnings = cloudEarnings;
      shouldWrite = false;
    }

    if (shouldWrite) {
      await statsRef.set({
        date: finalDate,
        skipped: finalSkipped,
        completed: finalCompleted,
        earnings: finalEarnings,
        updated_at: now
      });
    }

    return res.status(200).json({
      ok: true,
      date: finalDate,
      skipped: finalSkipped,
      completed: finalCompleted,
      earnings: finalEarnings
    });
  } catch (err) {
    console.error("STATS_ERR:", err);
    return res.status(500).json({ ok: false, message: "Gagal menyinkronkan statistik." });
  }
};
