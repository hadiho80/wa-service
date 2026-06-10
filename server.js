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
// KONFIGURASI — GANTI SESUAI KEBUTUHAN
// =============================================
const API_SECRET = process.env.API_SECRET || "rahasia_ganti_ini";
const PORT = process.env.PORT || 3000;
const SESSION_DIR = path.join(__dirname, "wa_session");
// =============================================

let sock = null;
let qrBase64 = null;
let waStatus = "disconnected"; // disconnected | connecting | qr_ready | connected

// Middleware auth
function requireSecret(req, res, next) {
  const secret = req.headers["x-api-secret"] || req.query.secret;
  if (secret !== API_SECRET) {
    return res.status(401).json({ ok: false, message: "Unauthorized" });
  }
  next();
}

async function startWA() {
  if (!fs.existsSync(SESSION_DIR)) {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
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
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      waStatus = "qr_ready";
      qrBase64 = await QRCode.toDataURL(qr);
      console.log("[WA] QR baru tersedia, silakan scan.");
    }

    if (connection === "open") {
      waStatus = "connected";
      qrBase64 = null;
      console.log("[WA] Terhubung!");
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log("[WA] Koneksi terputus, kode:", code);

      waStatus = "disconnected";
      sock = null;

      if (shouldReconnect) {
        console.log("[WA] Reconnecting dalam 5 detik...");
        setTimeout(startWA, 5000);
      } else {
        console.log("[WA] Logged out. Hapus sesi dan restart.");
        // Hapus sesi agar bisa scan ulang
        fs.rmSync(SESSION_DIR, { recursive: true, force: true });
      }
    }
  });
}

// =============================================
// ENDPOINT API
// =============================================

// GET /status — cek status koneksi WA
app.get("/status", requireSecret, (req, res) => {
  res.json({ ok: true, status: waStatus });
});

// GET /qr — ambil QR code sebagai base64 image
app.get("/qr", requireSecret, (req, res) => {
  if (waStatus === "connected") {
    return res.json({ ok: true, status: "connected", qr: null });
  }
  if (!qrBase64) {
    return res.json({
      ok: false,
      status: waStatus,
      qr: null,
      message: "QR belum siap, tunggu sebentar.",
    });
  }
  res.json({ ok: true, status: waStatus, qr: qrBase64 });
});

// POST /send — kirim pesan WA
// Body: { "phone": "081234567890", "message": "Halo {nama}" }
app.post("/send", requireSecret, async (req, res) => {
  if (waStatus !== "connected" || !sock) {
    return res.status(503).json({
      ok: false,
      message: "WhatsApp belum terhubung. Status: " + waStatus,
    });
  }

  const { phone, message } = req.body;

  if (!phone || !message) {
    return res
      .status(422)
      .json({ ok: false, message: "phone dan message wajib diisi." });
  }

  // Format nomor: hilangkan karakter non-digit, ganti awalan 0 dengan 62
  let formatted = phone.replace(/\D/g, "");
  if (formatted.startsWith("0")) {
    formatted = "62" + formatted.slice(1);
  }
  const jid = formatted + "@s.whatsapp.net";

  try {
    await sock.sendMessage(jid, { text: message });
    res.json({ ok: true, message: "Terkirim ke " + formatted });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

// POST /restart — restart koneksi WA (untuk re-scan QR)
app.post("/restart", requireSecret, async (req, res) => {
  console.log("[WA] Restart diminta...");
  if (sock) {
    try {
      sock.end();
    } catch (_) {}
    sock = null;
  }
  // Hapus sesi lama agar muncul QR baru
  if (fs.existsSync(SESSION_DIR)) {
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  }
  setTimeout(startWA, 1000);
  res.json({
    ok: true,
    message: "Restart dijadwalkan, QR akan muncul dalam beberapa detik.",
  });
});

app.listen(PORT, () => {
  console.log("[Server] Berjalan di port", PORT);
  startWA();
});
