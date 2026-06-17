const express = require("express");
const makeWASocket = require("baileys").default;
const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require("baileys");
const QRCode = require("qrcode");
const path = require("path");
const fs = require("fs");

const app = express();
app.use(express.json());

// =============================================
// KONFIGURASI
// =============================================
const API_SECRET = process.env.API_SECRET || "rahasia_ganti_ini";
const PORT = process.env.PORT || 3000;
const SESSION_DIR = path.join(__dirname, "wa_session");

// Delay default — bisa di-override per-request dari PHP
// Bisa juga set via Railway Environment Variables
const DEFAULT_DELAY_MIN_MS = parseInt(process.env.DELAY_MIN_MS) || 8000;
const DEFAULT_DELAY_MAX_MS = parseInt(process.env.DELAY_MAX_MS) || 15000;

// Auto-expire sesi 7 hari
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// =============================================

let sock = null;
let qrBase64 = null;
let waStatus = "disconnected";
let lastDisconnectReason = "";

// Antrian kirim — 1 per 1, tidak paralel
const sendQueue = [];
let queueRunning = false;

function randomDelay(minMs, maxMs) {
  const min = Math.max(1000, parseInt(minMs) || DEFAULT_DELAY_MIN_MS);
  const max = Math.max(min + 500, parseInt(maxMs) || DEFAULT_DELAY_MAX_MS);
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requireSecret(req, res, next) {
  const secret = req.headers["x-api-secret"] || req.query.secret;
  if (secret !== API_SECRET) {
    return res.status(401).json({ ok: false, message: "Unauthorized" });
  }
  next();
}

// ---- Queue processor ----
async function processQueue() {
  if (queueRunning) return;
  queueRunning = true;

  while (sendQueue.length > 0) {
    const { jid, message, delayMin, delayMax, resolve, reject } =
      sendQueue.shift();

    // Cek koneksi SEBELUM kirim
    if (waStatus !== "connected" || !sock) {
      reject(
        new Error(
          "WhatsApp tidak terhubung (sebelum kirim). Status: " + waStatus,
        ),
      );
      continue;
    }

    try {
      const sendResult = await sock.sendMessage(jid, { text: message });

      // Verifikasi: sendMessage() resolve TIDAK SELALU berarti pesan benar diterima
      // server WA. Cek apakah masih connected SETELAH kirim, dan apakah ada key/id valid.
      if (waStatus !== "connected") {
        reject(
          new Error(
            "Koneksi WA putus tepat setelah kirim — status pesan tidak bisa dipastikan. Cek manual.",
          ),
        );
        continue;
      }

      if (!sendResult || !sendResult.key || !sendResult.key.id) {
        reject(
          new Error(
            "WA tidak mengembalikan konfirmasi pengiriman (kemungkinan gagal).",
          ),
        );
        continue;
      }

      resolve({ ok: true, messageId: sendResult.key.id });
    } catch (err) {
      reject(err);
    }

    if (sendQueue.length > 0) {
      const delay = randomDelay(delayMin, delayMax);
      console.log(
        `[Queue] Sisa: ${sendQueue.length} pesan. Tunggu ${(delay / 1000).toFixed(1)}s...`,
      );
      await sleep(delay);
    }
  }

  queueRunning = false;
}

function queueSend(jid, message, delayMin, delayMax) {
  return new Promise((resolve, reject) => {
    sendQueue.push({ jid, message, delayMin, delayMax, resolve, reject });
    processQueue();
  });
}

function formatPhone(phone) {
  let n = phone.replace(/\D/g, "");
  if (n.startsWith("0")) n = "62" + n.slice(1);
  else if (!n.startsWith("62")) n = "62" + n;
  return n + "@s.whatsapp.net";
}

// ---- WA Connection ----
async function startWA() {
  if (!fs.existsSync(SESSION_DIR))
    fs.mkdirSync(SESSION_DIR, { recursive: true });

  // Auto-expire sesi
  if (fs.existsSync(SESSION_DIR)) {
    try {
      const stat = fs.statSync(SESSION_DIR);
      if (Date.now() - stat.mtimeMs > SESSION_MAX_AGE_MS) {
        console.log("[WA] Sesi > 7 hari, dihapus. Silakan scan ulang.");
        fs.rmSync(SESSION_DIR, { recursive: true, force: true });
        fs.mkdirSync(SESSION_DIR, { recursive: true });
      }
    } catch (_) {}
  }

  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  const { version } = await fetchLatestBaileysVersion();

  waStatus = "connecting";
  qrBase64 = null;

  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: require("pino")({ level: "silent" }),
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      waStatus = "qr_ready";
      qrBase64 = await QRCode.toDataURL(qr);
      console.log("[WA] QR siap untuk di-scan.");
    }

    if (connection === "open") {
      waStatus = "connected";
      qrBase64 = null;
      lastDisconnectReason = "";
      console.log("[WA] Terhubung!");
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log("[WA] Terputus. Kode:", code);
      waStatus = "disconnected";
      lastDisconnectReason =
        `Terputus dengan kode ${code}` +
        (code === 401
          ? " — kemungkinan terdeteksi sebagai spam/banned oleh WhatsApp."
          : ".");
      sock = null;

      // PENTING: batalkan semua pesan yang masih di antrian.
      // Jangan biarkan mereka dianggap "terkirim" hanya karena belum sempat diproses.
      if (sendQueue.length > 0) {
        console.log(
          `[WA] Membatalkan ${sendQueue.length} pesan di antrian akibat disconnect.`,
        );
        while (sendQueue.length > 0) {
          const item = sendQueue.shift();
          item.reject(
            new Error(
              "Dibatalkan: WhatsApp terputus di tengah broadcast. " +
                lastDisconnectReason,
            ),
          );
        }
      }

      if (shouldReconnect) {
        console.log("[WA] Reconnect dalam 5 detik...");
        setTimeout(startWA, 5000);
      } else {
        console.log("[WA] Logged out. Sesi dihapus.");
        fs.rmSync(SESSION_DIR, { recursive: true, force: true });
      }
    }
  });
}

// =============================================
// ENDPOINT
// =============================================

// GET /status
app.get("/status", requireSecret, (req, res) => {
  res.json({
    ok: true,
    status: waStatus,
    queue_length: sendQueue.length,
    last_disconnect_reason: lastDisconnectReason || null,
  });
});

// GET /qr
app.get("/qr", requireSecret, (req, res) => {
  if (waStatus === "connected")
    return res.json({ ok: true, status: "connected", qr: null });
  if (!qrBase64)
    return res.json({
      ok: false,
      status: waStatus,
      qr: null,
      message: "QR belum siap.",
    });
  res.json({ ok: true, status: waStatus, qr: qrBase64 });
});

// POST /send
// Body: { phone, message, delay_min_ms?, delay_max_ms? }
app.post("/send", requireSecret, async (req, res) => {
  if (waStatus !== "connected" || !sock) {
    return res
      .status(503)
      .json({
        ok: false,
        message: "WhatsApp belum terhubung. Status: " + waStatus,
      });
  }

  const { phone, message, delay_min_ms, delay_max_ms } = req.body;
  if (!phone || !message) {
    return res
      .status(422)
      .json({ ok: false, message: "phone dan message wajib diisi." });
  }

  try {
    await queueSend(formatPhone(phone), message, delay_min_ms, delay_max_ms);
    res.json({ ok: true, message: "Masuk antrian → " + phone });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

// GET /queue
app.get("/queue", requireSecret, (req, res) => {
  res.json({ ok: true, queue_length: sendQueue.length });
});

// POST /restart
app.post("/restart", requireSecret, async (req, res) => {
  if (sock) {
    try {
      sock.end();
    } catch (_) {}
    sock = null;
  }
  if (fs.existsSync(SESSION_DIR))
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  setTimeout(startWA, 1000);
  res.json({
    ok: true,
    message: "Restart dijadwalkan. QR akan muncul dalam beberapa detik.",
  });
});

app.listen(PORT, () => {
  console.log("[Server] Berjalan di port", PORT);
  console.log(
    `[Config] Delay default: ${DEFAULT_DELAY_MIN_MS}–${DEFAULT_DELAY_MAX_MS}ms`,
  );
  startWA();
});
