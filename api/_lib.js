const crypto = require("crypto");

let cachedToken = null;
let cachedTokenExp = 0;

function getServiceAccount() {
  const rawCred = (process.env.FIREBASE_SERVICE_ACCOUNT || "").trim();
  if (!rawCred) throw new Error("FIREBASE_SERVICE_ACCOUNT kosong");

  const jsonStr = rawCred.startsWith("{")
    ? rawCred
    : Buffer.from(rawCred.replace(/\s+/g, ""), "base64").toString("utf8");

  const sa = JSON.parse(jsonStr);
  if (sa.private_key) {
    sa.private_key = sa.private_key.replace(/\\n/g, "\n");
  }
  return sa;
}

async function getAuthQuery() {
  // Prioritas 1: Database Secret (paling cepat & bebas kendala OAuth/IAM)
  const dbSecret = (process.env.FIREBASE_DATABASE_SECRET || "").trim();
  if (dbSecret) {
    return `auth=${encodeURIComponent(dbSecret)}`;
  }

  // Prioritas 2: OAuth2 Access Token dari Service Account (pure REST)
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedTokenExp - 120) {
    return `access_token=${encodeURIComponent(cachedToken)}`;
  }

  const sa = getServiceAccount();
  const tokenUri = sa.token_uri || "https://oauth2.googleapis.com/token";
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claim = Buffer.from(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email",
    aud: tokenUri,
    iat: now,
    exp: now + 3600
  })).toString("base64url");

  const unsigned = `${header}.${claim}`;
  const sig = crypto.createSign("RSA-SHA256").update(unsigned).sign(sa.private_key, "base64url");
  const jwt = `${unsigned}.${sig}`;

  const tokenRes = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`
  });

  const tokenText = await tokenRes.text();
  if (!tokenRes.ok) {
    console.error("OAUTH_ERR:", tokenRes.status, tokenText);
    throw new Error(`OAuth failed (${tokenRes.status}): ${tokenText}`);
  }

  const tokenJson = JSON.parse(tokenText);
  cachedToken = tokenJson.access_token;
  cachedTokenExp = now + Number(tokenJson.expires_in || 3600);
  return `access_token=${encodeURIComponent(cachedToken)}`;
}

async function rtdbFetch(path, method = "GET", body = undefined, extraQuery = "") {
  const dbUrl = (process.env.FIREBASE_DATABASE_URL || "").trim().replace(/\/+$/, "");
  if (!dbUrl) throw new Error("FIREBASE_DATABASE_URL kosong");

  const cleanPath = String(path || "").replace(/^\/+|\/+$/g, "");
  const authQuery = await getAuthQuery();
  const query = extraQuery ? `${authQuery}&${extraQuery}` : authQuery;
  const url = cleanPath
    ? `${dbUrl}/${cleanPath}.json?${query}`
    : `${dbUrl}/.json?${query}`;

  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }

  const res = await fetch(url, opts);
  const text = await res.text();
  if (!res.ok) {
    console.error("RTDB_REST_ERR:", method, cleanPath, res.status, text);
    throw new Error(`RTDB REST failed (${res.status}): ${text}`);
  }

  return text ? JSON.parse(text) : null;
}

function makeRef(basePath, queryOpts = null) {
  const clean = String(basePath || "").replace(/^\/+|\/+$/g, "");
  return {
    child(sub) {
      const subClean = String(sub || "").replace(/^\/+|\/+$/g, "");
      return makeRef(clean ? `${clean}/${subClean}` : subClean);
    },
    orderByChild(field) {
      return makeRef(clean, Object.assign({}, queryOpts || {}, { orderBy: String(field) }));
    },
    equalTo(val) {
      return makeRef(clean, Object.assign({}, queryOpts || {}, { equalTo: val }));
    },
    async once() {
      let extraQuery = "";
      if (queryOpts && queryOpts.orderBy) {
        const parts = [`orderBy=${encodeURIComponent(JSON.stringify(queryOpts.orderBy))}`];
        if (queryOpts.equalTo !== undefined) {
          parts.push(`equalTo=${encodeURIComponent(JSON.stringify(queryOpts.equalTo))}`);
        }
        extraQuery = parts.join("&");
      }
      const data = await rtdbFetch(clean, "GET", undefined, extraQuery);
      return {
        val: () => data,
        exists: () => data !== null && data !== undefined
      };
    },
    async get() {
      return this.once();
    },
    async set(data) {
      return rtdbFetch(clean, "PUT", data);
    },
    async update(data) {
      return rtdbFetch(clean, "PATCH", data);
    },
    async remove() {
      return rtdbFetch(clean, "DELETE");
    }
  };
}

function getDb() {
  return {
    ref(path = "") {
      return makeRef(path);
    }
  };
}

function getSecret() {
  return process.env.SESSION_SECRET || "GANTI_DENGAN_STRING_ACAK_MIN_32_KARAKTER";
}

function pkgToFbKey(pkg = "") {
  return String(pkg).trim().replace(/[.#$\[\]\/]/g, "_");
}

function makeSessionToken(hwid, key, expMs) {
  const payload = Buffer.from(JSON.stringify({ hwid, key, exp: expMs })).toString("base64url");
  const sig = crypto.createHmac("sha256", getSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySessionToken(token, hwid) {
  try {
    if (!token || !hwid || !token.includes(".")) return null;
    const [payload, sig] = token.split(".");
    const expected = crypto.createHmac("sha256", getSecret()).update(payload).digest("base64url");
    if (sig !== expected) return null;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (String(data.hwid).toLowerCase() !== String(hwid).toLowerCase()) return null;
    if (Date.now() > Number(data.exp || 0)) return null;
    return data;
  } catch (e) {
    return null;
  }
}

function getEngineRules() {
  return {
    target_pkg: "sinet.startup.inDriver",
    accept_primary: ["terima dengan harga", "terima permintaan", "accept for", "accept request"],
    accept_fallback: ["terima", "accept", "ambil order"],
    skip_keywords: ["lewati tawaran", "skip offer", "lewati", "tutup", "tolak", "skip", "close", "decline"],
    waiting_keywords: [
      "sedang menawarkan ongkos", "tunggu balasannya", "tunggu balasan",
      "menawarkan ongkos anda", "menunggu penumpang", "penawaran dikirim",
      "tawaran anda", "menunggu konfirmasi", "offering your fare",
      "wait for the response", "wait for a response", "waiting for response",
      "waiting for passenger", "offer sent", "your offer", "waiting for confirmation"
    ],
    win_bid_keywords: [
      "saya di sini", "saya disini", "saya sudah sampai",
      "menuju penjemputan", "order diterima",
      "i'm here", "im here", "i've arrived",
      "on the way to pickup", "order accepted", "ride accepted"
    ]
  };
}

module.exports = { getDb, pkgToFbKey, makeSessionToken, verifySessionToken, getEngineRules };
