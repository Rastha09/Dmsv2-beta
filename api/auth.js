const { getDb, pkgToFbKey, makeSessionToken, getEngineRules } = require("./_lib");

const MAX_WRONG = 3;
const LOCKOUT_MS = 5 * 60 * 1000;
const TOKEN_TTL_MS = 30 * 60 * 1000;
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

function pick(a, b = "") {
  const s = a == null ? "" : String(a).trim();
  return s && s.toLowerCase() !== "null" ? s : b;
}

function isTrialObj(k) {
  if (!k) return false;
  if (k.trial) return true;
  const note = String(k.note || "").toLowerCase();
  const type = String(k.type || "").toLowerCase();
  return note.includes("trial") || type.includes("trial");
}

function extractExpStr(k) {
  const raw = pick(k.expired_date, pick(k.expiry_date, k.expired));
  if (raw) return raw;
  if (k.expired_at > 0) {
    const d = new Date(Number(k.expired_at) + WIB_OFFSET_MS);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getUTCDate())}-${pad(d.getUTCMonth() + 1)}-${d.getUTCFullYear()}`;
  }
  return "-";
}

function computeTrialExpiryWib(nowMs, days) {
  const wibNow = new Date(nowMs + WIB_OFFSET_MS);
  const target = new Date(Date.UTC(
    wibNow.getUTCFullYear(),
    wibNow.getUTCMonth(),
    wibNow.getUTCDate() + days,
    23, 59, 59, 999
  ));
  const pad = (n) => String(n).padStart(2, "0");
  const dd = pad(target.getUTCDate());
  const mm = pad(target.getUTCMonth() + 1);
  const yyyy = target.getUTCFullYear();
  return {
    expiredAt: target.getTime() - WIB_OFFSET_MS,
    expiredDateDisp: `${dd} - ${mm} - ${yyyy}`
  };
}

async function hasClaimedOrRegistered(db, pkgKey, cleanPkg, cleanHwid, now) {
  const claimScope = pkgKey || "global";
  const claimRef = db.ref(`/trial_claims/${claimScope}/${cleanHwid}`);
  const claimed = (await claimRef.once("value")).val();
  if (claimed) return true;

  // Cek apakah HWID sudah pernah/sedang terikat di /keys (termasuk user VIP lama)
  try {
    const keySnap = await db.ref("/keys").orderByChild("hwid").equalTo(cleanHwid).once("value");
    const matchedKeys = keySnap.val();
    if (matchedKeys && typeof matchedKeys === "object") {
      const keysArr = Object.values(matchedKeys);
      for (const k of keysArr) {
        if (!k || typeof k !== "object") continue;
        const kPkg = pick(k.package_name, "");
        if (!kPkg || kPkg === "*" || kPkg.toLowerCase() === cleanPkg.toLowerCase()) {
          await claimRef.set({
            vip_bound: !isTrialObj(k),
            key: pick(k.key, ""),
            claimed_at: now,
            package_name: kPkg || cleanPkg
          });
          return true;
        }
      }
    }
  } catch (e) {
    console.warn("HWID_KEY_CHECK_WARN:", e && e.message ? e.message : e);
  }
  return false;
}

async function getTrialUiState(db, cfg, pkgKey, cleanPkg, cleanHwid, now) {
  const days = Math.max(0, Math.min(365, parseInt(cfg.auto_trial_days || 0, 10) || 0));
  if (!cfg.auto_trial || days <= 0 || !cleanHwid) {
    return { auto_trial: false, auto_trial_days: 0, auto_trial_label: "" };
  }
  const blocked = await hasClaimedOrRegistered(db, pkgKey, cleanPkg, cleanHwid, now);
  if (blocked) {
    return { auto_trial: false, auto_trial_days: 0, auto_trial_label: "" };
  }
  return {
    auto_trial: true,
    auto_trial_days: days,
    auto_trial_label: pick(cfg.auto_trial_label, `Trial ${days} Hari`)
  };
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ status: 2, message: "Method not allowed" });

  try {
    const db = getDb();
    const { action = "startup", key = "", hwid = "", pkg = "", ver_code = 1 } = req.body || {};
    const cleanHwid = String(hwid).trim().toUpperCase();
    const cleanPkg = String(pkg).trim();
    const cleanKey = String(key).trim().toUpperCase();
    const now = Date.now();

    if (!cleanHwid || !cleanPkg) {
      return res.status(400).json({ status: 2, message: "Parameter tidak lengkap." });
    }

    // 1. Ambil config global + fallback per-package (sama persis dengan tab System admin.html)
    const rootCfg = (await db.ref("/config").once("value")).val() || {};
    const pkgKey = pkgToFbKey(cleanPkg);
    const hasAppCfg = !!(rootCfg.apps && rootCfg.apps[pkgKey] && typeof rootCfg.apps[pkgKey] === "object");
    const appCfg = hasAppCfg ? rootCfg.apps[pkgKey] : {};
    const srcCfg = hasAppCfg ? appCfg : rootCfg;

    const cfg = {
      admin_url: pick(appCfg.admin_url, pick(rootCfg.admin_url, "https://t.me/DmsV2")),
      update_url: pick(appCfg.update_url, pick(rootCfg.update_url, "https://t.me/DmsV2")),
      icon_url: (hasAppCfg && appCfg.icon_url !== undefined)
        ? String(appCfg.icon_url || "")
        : String(rootCfg.icon_url || ""),
      maintenance: !!srcCfg.maintenance,
      maintenance_msg: pick(appCfg.maintenance_msg, pick(rootCfg.maintenance_msg, "Server sedang dalam pemeliharaan rutin.")),
      force_update: !!srcCfg.force_update,
      min_version_code: Number(srcCfg.min_version_code || 1),
      latest_version: pick(srcCfg.latest_version, "2.0"),
      update_msg: pick(appCfg.update_msg, pick(rootCfg.update_msg, "Wajib perbarui ke versi terbaru.")),
      trial_expired: !!srcCfg.trial_expired,
      trial_expired_at: Number(srcCfg.trial_expired_at || 0),
      trial_msg: pick(appCfg.trial_msg, pick(rootCfg.trial_msg, "Masa percobaan (trial) telah berakhir.")),
      auto_trial: !!srcCfg.auto_trial,
      auto_trial_days: Math.max(0, Math.min(365, parseInt(srcCfg.auto_trial_days || 0, 10) || 0)),
      auto_trial_label: pick(srcCfg.auto_trial_label, "")
    };

    // Jika hanya minta URL admin/update realtime
    if (action === "links") {
      return res.status(200).json({
        status: 0,
        admin_url: cfg.admin_url,
        update_url: cfg.update_url,
        icon_url: cfg.icon_url
      });
    }

    // 2. Cek Maintenance, Force Update, Global Trial
    if (cfg.maintenance) {
      return res.status(200).json({
        status: 3, title: "Under Maintenance", message: cfg.maintenance_msg,
        action_url: cfg.admin_url, icon_url: cfg.icon_url
      });
    }
    if (cfg.force_update && Number(ver_code) < cfg.min_version_code) {
      return res.status(200).json({
        status: 6, title: "Update Required", message: cfg.update_msg,
        action_url: cfg.update_url, latest_version: cfg.latest_version, icon_url: cfg.icon_url
      });
    }
    if (cfg.trial_expired || (cfg.trial_expired_at > 0 && now > cfg.trial_expired_at)) {
      return res.status(200).json({
        status: 8, title: "Trial Expired", message: cfg.trial_msg,
        action_url: cfg.admin_url, allow_new_key: false, icon_url: cfg.icon_url
      });
    }

    // 3. Cek Ban HWID
    const banObj = (await db.ref(`/banned_hwids/${cleanHwid}`).once("value")).val();
    if (banObj) {
      return res.status(200).json({
        status: 4, title: "Device Banned",
        message: pick(banObj.reason, "Perangkat ini diblokir permanen oleh Admin."),
        action_url: cfg.admin_url, icon_url: cfg.icon_url
      });
    }

    // 4. Cek Penalti Salah Kode (Server-side, kebal Clear Data)
    const lockRef = db.ref(`/lockouts/${cleanHwid}`);
    const lockData = (await lockRef.once("value")).val() || { fails: 0, until: 0 };

    // 4b. Handler Klaim Auto Trial (1 HWID = 1x klaim; HWID VIP otomatis diblokir dari Trial)
    if (action === "claim_trial") {
      const days = cfg.auto_trial_days;
      if (!cfg.auto_trial || days <= 0) {
        return res.status(200).json({
          status: 2,
          message: "Mode Trial sedang tidak aktif.",
          auto_trial: false,
          auto_trial_days: 0,
          auto_trial_label: ""
        });
      }

      const alreadyRegistered = await hasClaimedOrRegistered(db, pkgKey, cleanPkg, cleanHwid, now);
      if (alreadyRegistered) {
        return res.status(200).json({
          status: 2,
          message: "Perangkat ini sudah terdaftar sebelumnya. Hubungi Admin untuk perpanjangan VIP.",
          auto_trial: false,
          auto_trial_days: 0,
          auto_trial_label: ""
        });
      }

      const claimScope = pkgKey || "global";
      const claimRef = db.ref(`/trial_claims/${claimScope}/${cleanHwid}`);

      const { expiredAt, expiredDateDisp } = computeTrialExpiryWib(now, days);
      const userName = `Auto Trial ${days} Hari`;
      let genKey = "";

      for (let i = 0; i < 12; i++) {
        const candidate = String(Math.floor(100000 + Math.random() * 900000));
        const exists = (await db.ref(`/keys/${candidate}`).once("value")).val();
        if (!exists) {
          genKey = candidate;
          break;
        }
      }

      if (!genKey) {
        return res.status(200).json({
          status: 2,
          message: "Gagal membuat key trial, silakan coba lagi."
        });
      }

      const trialKeyObj = {
        key: genKey,
        hwid: cleanHwid,
        package_name: cleanPkg,
        trial: true,
        expired_date: expiredDateDisp,
        expired_at: expiredAt,
        banned: false,
        ban_reason: "",
        note: userName,
        created_at: now,
        bound_at: now
      };

      await Promise.all([
        db.ref(`/keys/${genKey}`).set(trialKeyObj),
        claimRef.set({
          vip_bound: false,
          key: genKey,
          claimed_at: now,
          expired_at: expiredAt,
          package_name: cleanPkg
        })
      ]);

      if (lockData.fails > 0 || lockData.until > 0) {
        await lockRef.remove();
      }

      const sessionToken = makeSessionToken(cleanHwid, genKey, now + TOKEN_TTL_MS);
      return res.status(200).json({
        status: 0,
        key: genKey,
        session_token: sessionToken,
        user_name: userName,
        status_type: "TRIAL",
        expired_date: expiredDateDisp,
        action_url: cfg.admin_url,
        update_url: cfg.update_url,
        icon_url: cfg.icon_url,
        engine_rules: getEngineRules(),
        auto_trial: false,
        auto_trial_days: 0,
        auto_trial_label: "",
        message: `Trial ${days} hari berhasil diaktifkan!`
      });
    }

    if (action === "activate" && lockData.until > now) {
      return res.status(200).json({
        status: 2,
        fails: MAX_WRONG,
        lockout_remaining_ms: lockData.until - now,
        message: "Terlalu banyak percobaan salah."
      });
    }

    if (cleanKey.length !== 6) {
      const trialUi = await getTrialUiState(db, cfg, pkgKey, cleanPkg, cleanHwid, now);
      return res.status(200).json({
        status: 1, action_url: cfg.admin_url, icon_url: cfg.icon_url, ...trialUi
      });
    }

    // 5. Validasi Key
    const keyRef = db.ref(`/keys/${cleanKey}`);
    const keyObj = (await keyRef.once("value")).val();

    if (!keyObj) {
      if (action === "activate") {
        const fails = (lockData.until > 0 && lockData.until <= now ? 0 : Number(lockData.fails || 0)) + 1;
        const until = fails >= MAX_WRONG ? now + LOCKOUT_MS : 0;
        await lockRef.set({ fails, until });
        return res.status(200).json({
          status: 2, fails, lockout_remaining_ms: until > now ? until - now : 0,
          message: "Key tidak ditemukan atau tidak valid."
        });
      }
      const trialUi = await getTrialUiState(db, cfg, pkgKey, cleanPkg, cleanHwid, now);
      return res.status(200).json({
        status: 1, action_url: cfg.admin_url, icon_url: cfg.icon_url, ...trialUi
      });
    }

    if (keyObj.banned) {
      return res.status(200).json({
        status: 4, title: "Device Banned",
        message: pick(keyObj.ban_reason, "Lisensi ini telah diblokir oleh Admin."),
        action_url: cfg.admin_url, icon_url: cfg.icon_url
      });
    }

    const boundPkg = pick(keyObj.package_name, "");
    if (boundPkg && boundPkg !== "*" && boundPkg.toLowerCase() !== cleanPkg.toLowerCase()) {
      if (action === "activate") {
        return res.status(200).json({ status: 2, message: `Key ini khusus untuk aplikasi lain (${boundPkg}).` });
      }
      const trialUi = await getTrialUiState(db, cfg, pkgKey, cleanPkg, cleanHwid, now);
      return res.status(200).json({
        status: 1, action_url: cfg.admin_url, icon_url: cfg.icon_url, ...trialUi
      });
    }

    const expStr = extractExpStr(keyObj);
    if (Number(keyObj.expired_at || 0) > 0 && now > Number(keyObj.expired_at)) {
      const trial = isTrialObj(keyObj);
      const trialUi = trial
        ? { auto_trial: false, auto_trial_days: 0, auto_trial_label: "" }
        : await getTrialUiState(db, cfg, pkgKey, cleanPkg, cleanHwid, now);
      return res.status(200).json({
        status: trial ? 8 : 5,
        title: trial ? "Trial Expired" : "License Expired",
        message: trial
          ? `Masa percobaan (trial) Anda telah habis (${expStr}). Salin Device ID di bawah dan kirim ke Admin untuk upgrade ke VIP.`
          : `Masa aktif key Anda telah habis (${expStr}). Hubungi Admin untuk perpanjangan atau masukkan key baru.`,
        action_url: cfg.admin_url,
        allow_new_key: !trial,
        icon_url: cfg.icon_url,
        ...trialUi
      });
    }

    // 6. Bind HWID
    const boundHwid = pick(keyObj.hwid, "");
    if (!boundHwid) {
      if (action !== "activate") {
        const trialUi = await getTrialUiState(db, cfg, pkgKey, cleanPkg, cleanHwid, now);
        return res.status(200).json({
          status: 1, action_url: cfg.admin_url, icon_url: cfg.icon_url, ...trialUi
        });
      }
      await keyRef.update({
        hwid: cleanHwid,
        bound_at: now,
        package_name: boundPkg || cleanPkg
      });
    } else if (boundHwid.toLowerCase() !== cleanHwid.toLowerCase()) {
      if (action === "activate") {
        return res.status(200).json({ status: 2, message: "Key sudah terikat permanen di perangkat lain." });
      }
      const trialUi = await getTrialUiState(db, cfg, pkgKey, cleanPkg, cleanHwid, now);
      return res.status(200).json({
        status: 1, action_url: cfg.admin_url, icon_url: cfg.icon_url, ...trialUi
      });
    } else if (!boundPkg) {
      await keyRef.child("package_name").set(cleanPkg);
    }

    if (lockData.fails > 0 || lockData.until > 0) {
      await lockRef.remove();
    }

    // Tandai HWID VIP/Trial agar tombol kiri terkunci kembali menjadi "Admin" secara permanen
    if (action !== "heartbeat") {
      const claimScope = pkgKey || "global";
      const vipClaimRef = db.ref(`/trial_claims/${claimScope}/${cleanHwid}`);
      const existingClaim = (await vipClaimRef.once("value")).val();
      if (!existingClaim) {
        await vipClaimRef.set({
          vip_bound: !isTrialObj(keyObj),
          key: cleanKey,
          claimed_at: now,
          package_name: boundPkg || cleanPkg
        });
      }
    }

    const userName = pick(keyObj.name, pick(keyObj.username, pick(keyObj.user_name, pick(keyObj.note, "Member"))));
    const statusType = isTrialObj(keyObj) ? "TRIAL" : pick(keyObj.status_type, pick(keyObj.type, "VIP")).toUpperCase();
    const sessionToken = makeSessionToken(cleanHwid, cleanKey, now + TOKEN_TTL_MS);

    return res.status(200).json({
      status: 0,
      session_token: sessionToken,
      user_name: userName,
      status_type: statusType,
      expired_date: expStr,
      action_url: cfg.admin_url,
      update_url: cfg.update_url,
      icon_url: cfg.icon_url,
      engine_rules: getEngineRules(),
      auto_trial: false,
      auto_trial_days: 0,
      auto_trial_label: ""
    });
  } catch (err) {
    console.error("AUTH_ERR:", err);
    return res.status(500).json({ status: 7, message: "Terjadi gangguan server." });
  }
};
