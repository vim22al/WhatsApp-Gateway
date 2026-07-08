'use strict';

/**
 * Baileys multi-session manager.
 *
 * Each Perfex "session" (a connected WhatsApp number) maps to one Baileys
 * socket whose auth credentials live under SESSIONS_DIR/<key>/. The manager:
 *   - starts / restores / logs out / destroys sessions
 *   - exposes the current QR (as a data URI) and connection status
 *   - sends text + media messages
 *   - forwards inbound messages and delivery receipts to the Perfex webhook
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const QRCode = require('qrcode');
const pino = require('pino');
// Baileys ships as an ESM-only package in recent versions, which cannot be
// require()'d on Node < 22. We load it with a dynamic import() (supported on
// every Node version) and cache the resolved exports. ensureBaileys() is
// awaited before the first socket is created.
let makeWASocket;
let useMultiFileAuthState;
let fetchLatestBaileysVersion;
let DisconnectReason;
let downloadMediaMessage;
let _baileysReady = null;

function ensureBaileys() {
    if (!_baileysReady) {
        _baileysReady = import('@whiskeysockets/baileys').then((m) => {
            const d = m.default || {};
            makeWASocket = (typeof m.default === 'function') ? m.default : (m.makeWASocket || d.makeWASocket);
            useMultiFileAuthState = m.useMultiFileAuthState || d.useMultiFileAuthState;
            fetchLatestBaileysVersion = m.fetchLatestBaileysVersion || d.fetchLatestBaileysVersion;
            DisconnectReason = m.DisconnectReason || d.DisconnectReason;
            downloadMediaMessage = m.downloadMediaMessage || d.downloadMediaMessage;
        });
    }
    return _baileysReady;
}

const SESSIONS_DIR = process.env.SESSIONS_DIR || path.join(__dirname, '..', 'sessions');
const MEDIA_DIR = process.env.MEDIA_DIR || path.join(__dirname, '..', 'media');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const DEFAULT_WEBHOOK = process.env.PERFEX_WEBHOOK_URL || '';

[SESSIONS_DIR, MEDIA_DIR].forEach((d) => {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });

/** In-memory registry: key -> session object */
const sessions = new Map();

function sessionDir(key) {
    return path.join(SESSIONS_DIR, key.replace(/[^a-zA-Z0-9_-]/g, ''));
}

function webhookFile(key) {
    return path.join(sessionDir(key), 'webhook.json');
}

function saveWebhookUrl(key, url) {
    try {
        if (!fs.existsSync(sessionDir(key))) fs.mkdirSync(sessionDir(key), { recursive: true });
        fs.writeFileSync(webhookFile(key), JSON.stringify({ url }));
    } catch (e) { /* ignore */ }
}

function loadWebhookUrl(key) {
    try {
        const raw = fs.readFileSync(webhookFile(key), 'utf8');
        return JSON.parse(raw).url || DEFAULT_WEBHOOK;
    } catch (e) {
        return DEFAULT_WEBHOOK;
    }
}

/** POST an event back to Perfex (best-effort, never throws). */
async function postWebhook(key, event, payload) {
    const url = (sessions.get(key) && sessions.get(key).webhookUrl) || loadWebhookUrl(key);
    if (!url) return;
    try {
        await axios.post(url, Object.assign({ event, sessionKey: key }, payload), {
            timeout: 15000,
            headers: { 'Content-Type': 'application/json' },
        });
    } catch (e) {
        logger.warn({ err: e.message }, 'webhook post failed');
    }
}

function getState(key) {
    const s = sessions.get(key);
    if (!s) return { status: 'disconnected', qr: null };
    return { status: s.status, qr: s.qr, phone: s.phone, name: s.name };
}

/* ---- Inbound message helpers ------------------------------------------ */
function extractType(message) {
    if (!message) return 'unknown';
    if (message.conversation || message.extendedTextMessage) return 'text';
    if (message.imageMessage) return 'image';
    if (message.videoMessage) return 'video';
    if (message.audioMessage) return 'audio';
    if (message.documentMessage) return 'document';
    if (message.stickerMessage) return 'sticker';
    if (message.locationMessage) return 'location';
    return 'unknown';
}

function extractBody(message) {
    if (!message) return '';
    if (message.conversation) return message.conversation;
    if (message.extendedTextMessage) return message.extendedTextMessage.text || '';
    if (message.imageMessage) return message.imageMessage.caption || '';
    if (message.videoMessage) return message.videoMessage.caption || '';
    if (message.documentMessage) return message.documentMessage.caption || message.documentMessage.fileName || '';
    if (message.locationMessage) {
        const l = message.locationMessage;
        return `📍 ${l.degreesLatitude},${l.degreesLongitude}`;
    }
    return '';
}

/**
 * LID -> phone-number cache, populated from contact events + successful
 * lookups, so history/older messages resolve even before the signal store
 * is warm.
 */
const lidCache = new Map();

function cacheLidFromContacts(contacts) {
    for (const c of (contacts || [])) {
        try {
            if (!c) continue;
            const id  = typeof c.id === 'string' ? c.id : '';
            const lid = typeof c.lid === 'string' ? c.lid : '';
            if (lid.endsWith('@lid') && id.endsWith('@s.whatsapp.net')) lidCache.set(lid, id);
            if (id.endsWith('@lid') && lid.endsWith('@s.whatsapp.net')) lidCache.set(id, lid);
        } catch (e) { /* ignore odd shapes */ }
    }
}

/**
 * Resolve a message to the real phone-number JID, translating WhatsApp's
 * "@lid" privacy identifiers. Async because Baileys' LID->PN lookup is async.
 */
async function resolveContactJid(sock, msg) {
    const key  = (msg && msg.key) || {};
    const rjid = typeof key.remoteJid === 'string' ? key.remoteJid : '';

    // 1) any field already carrying the real phone-number JID
    const candidates = [key.remoteJid, key.remoteJidAlt, key.senderPn, key.participantPn, key.participantAlt];
    let pnJid = '';
    for (const c of candidates) {
        if (typeof c === 'string' && c.endsWith('@s.whatsapp.net')) { pnJid = c; break; }
    }
    if (pnJid) {
        if (rjid.endsWith('@lid')) lidCache.set(rjid, pnJid); // remember for next time
        return pnJid;
    }

    if (!rjid.endsWith('@lid')) return rjid;             // already a normal number
    if (lidCache.has(rjid)) return lidCache.get(rjid);   // 2) cached mapping

    // 3) Baileys LID->PN mapping (await — it's a Promise in recent versions)
    try {
        const lm = sock && sock.signalRepository && sock.signalRepository.lidMapping;
        if (lm && typeof lm.getPNForLID === 'function') {
            let pn = lm.getPNForLID(rjid);
            if (pn && typeof pn.then === 'function') pn = await pn;
            if (typeof pn === 'string' && pn) {
                const digits = pn.replace(/[^0-9]/g, '');
                if (digits) {
                    const jid = digits + '@s.whatsapp.net';
                    lidCache.set(rjid, jid);
                    return jid;
                }
            }
        }
    } catch (e) { /* mapping not available */ }

    return rjid; // could not resolve — caller still gets something
}

async function saveInboundMedia(sock, msg, type) {
    try {
        const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
        const extMap = { image: 'jpg', video: 'mp4', audio: 'ogg', document: 'bin', sticker: 'webp' };
        const inner = msg.message[`${type}Message`] || {};
        let ext = extMap[type] || 'bin';
        let fileName = inner.fileName || '';
        if (fileName && fileName.includes('.')) ext = fileName.split('.').pop();
        const name = `in_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
        fs.writeFileSync(path.join(MEDIA_DIR, name), buffer);
        return {
            url: PUBLIC_URL ? `${PUBLIC_URL}/media/${name}` : null,
            mime: inner.mimetype || null,
            fileName: fileName || name,
        };
    } catch (e) {
        logger.warn({ err: e.message }, 'media download failed');
        return { url: null, mime: null, fileName: null };
    }
}

const STATUS_MAP = { 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read' };

/* ---- Core lifecycle ---------------------------------------------------- */
async function startSession(key, webhookUrl) {
    await ensureBaileys();

    if (webhookUrl) saveWebhookUrl(key, webhookUrl);

    // If already running and connected, don't recreate.
    const existing = sessions.get(key);
    if (existing && existing.sock && existing.status === 'connected') {
        return getState(key);
    }

    const dir = sessionDir(key);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(dir);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

    const sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        browser: ['Perfex CRM', 'Chrome', '1.0.0'],
        logger,
        syncFullHistory: true,
        markOnlineOnConnect: false,
    });

    const session = {
        sock,
        status: 'connecting',
        qr: null,
        phone: null,
        name: null,
        webhookUrl: webhookUrl || loadWebhookUrl(key),
    };
    sessions.set(key, session);

    sock.ev.on('creds.update', saveCreds);

    // Feed the LID->phone cache from contact sync events.
    sock.ev.on('contacts.upsert', cacheLidFromContacts);
    sock.ev.on('contacts.update', cacheLidFromContacts);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            session.status = 'qr';
            session.qr = await QRCode.toDataURL(qr).catch(() => null);
        }

        if (connection === 'open') {
            session.status = 'connected';
            session.qr = null;
            session.phone = (sock.user && sock.user.id ? sock.user.id.split(':')[0] : '').replace(/[^0-9]/g, '');
            session.name = sock.user && sock.user.name ? sock.user.name : null;
            logger.info({ key, phone: session.phone }, 'session connected');
            postWebhook(key, 'session', { status: 'connected', phone: session.phone, name: session.name });
        }

        if (connection === 'close') {
            const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
                ? lastDisconnect.error.output.statusCode : null;

            if (code === DisconnectReason.loggedOut) {
                // User unlinked the device — wipe creds, require re-scan.
                session.status = 'disconnected';
                session.qr = null;
                postWebhook(key, 'session', { status: 'disconnected' });
                try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
                sessions.delete(key);
            } else {
                // Transient drop — reconnect.
                session.status = 'connecting';
                postWebhook(key, 'session', { status: 'connecting' });
                setTimeout(() => startSession(key, session.webhookUrl).catch(() => {}), 3000);
            }
        }
    });

    // Real-time messages — both incoming AND messages you send from your phone
    // (multi-device echoes those to linked devices with fromMe = true).
    sock.ev.on('messages.upsert', async (m) => {
        // 'notify'  = brand-new messages (incoming, or sent through this socket)
        // 'append'  = messages synced from your phone / other linked devices
        //             (e.g. you replied from your phone). We need BOTH so the
        //             CRM mirrors everything. Dedup on the Perfex side prevents
        //             duplicates. Media is only downloaded for live (notify)
        //             messages to avoid heavy bulk downloads during sync.
        if (m.type !== 'notify' && m.type !== 'append') return;
        const realtime = m.type === 'notify';
        for (const msg of m.messages) {
            try {
                if (!msg.message) continue;
                const rjid = msg.key.remoteJid || '';
                if (rjid === 'status@broadcast' || rjid.endsWith('@g.us') || rjid.endsWith('@broadcast')) continue;
                const from = await resolveContactJid(sock, msg);

                // DIAGNOSTIC (LOG_LEVEL=info): dump key fields when a LID is seen
                // so the real phone-number field can be identified.
                if (rjid.endsWith('@lid')) {
                    logger.info({ key: msg.key, resolved: from }, 'WA-DIAG lid message');
                }

                const type = extractType(msg.message);
                const body = extractBody(msg.message);
                let media = { url: null, mime: null, fileName: null };
                if (realtime && ['image', 'video', 'audio', 'document', 'sticker'].includes(type)) {
                    media = await saveInboundMedia(sock, msg, type);
                    logger.info({ type, mediaUrl: media.url, publicUrl: PUBLIC_URL || '(EMPTY)' }, 'WA-DIAG media');
                }

                await postWebhook(key, 'message', {
                    from,
                    fromMe: !!msg.key.fromMe,
                    fromName: msg.pushName || null,
                    type,
                    body,
                    mediaUrl: media.url,
                    mediaMime: media.mime,
                    fileName: media.fileName,
                    messageId: msg.key.id,
                    timestamp: msg.messageTimestamp ? Number(msg.messageTimestamp) : Math.floor(Date.now() / 1000),
                });
            } catch (e) {
                logger.warn({ err: e.message }, 'message handling failed');
            }
        }
    });

    // Initial history sync — the recent chats WhatsApp pushes when the device
    // links. Forwarded in chunks so we don't overwhelm Perfex. Media in history
    // is not downloaded (too heavy); only type + caption are stored.
    sock.ev.on('messaging-history.set', async (hist) => {
        const messages = (hist && hist.messages) || [];
        if (!messages.length) return;

        const batch = [];
        for (const msg of messages) {
            try {
                const rjid = (msg.key && msg.key.remoteJid) || '';
                if (!rjid || rjid === 'status@broadcast' || rjid.endsWith('@g.us') || rjid.endsWith('@broadcast')) continue;
                if (!msg.message) continue;
                const from = await resolveContactJid(sock, msg);
                batch.push({
                    from,
                    fromMe: !!(msg.key && msg.key.fromMe),
                    fromName: msg.pushName || null,
                    type: extractType(msg.message),
                    body: extractBody(msg.message),
                    messageId: msg.key && msg.key.id,
                    timestamp: msg.messageTimestamp ? Number(msg.messageTimestamp) : Math.floor(Date.now() / 1000),
                });
            } catch (e) { /* skip bad record */ }
        }

        for (let i = 0; i < batch.length; i += 100) {
            await postWebhook(key, 'history', { messages: batch.slice(i, i + 100) });
        }
        logger.info({ key, count: batch.length }, 'history synced');
    });

    // Delivery / read receipts
    sock.ev.on('messages.update', async (updates) => {
        for (const u of updates) {
            const st = u.update && u.update.status;
            if (st && STATUS_MAP[st] && u.key && u.key.id) {
                postWebhook(key, 'status', { messageId: u.key.id, status: STATUS_MAP[st] });
            }
        }
    });

    return getState(key);
}

async function logout(key) {
    const s = sessions.get(key);
    if (s && s.sock) {
        try { await s.sock.logout(); } catch (e) {}
    }
    try { fs.rmSync(sessionDir(key), { recursive: true, force: true }); } catch (e) {}
    sessions.delete(key);
    postWebhook(key, 'session', { status: 'disconnected' });
    return { status: 'disconnected' };
}

async function destroy(key) {
    const s = sessions.get(key);
    if (s && s.sock) {
        try { s.sock.end(); } catch (e) {}
    }
    try { fs.rmSync(sessionDir(key), { recursive: true, force: true }); } catch (e) {}
    sessions.delete(key);
    return { status: 'destroyed' };
}

function jidFor(number) {
    const digits = String(number).replace(/[^0-9]/g, '');
    return `${digits}@s.whatsapp.net`;
}

async function sendMessage(key, payload) {
    const s = sessions.get(key);
    if (!s || !s.sock || s.status !== 'connected') {
        throw new Error('Session is not connected');
    }

    const jid = jidFor(payload.to);
    const type = payload.type || 'text';
    let content;

    switch (type) {
        case 'image':
            content = { image: { url: payload.mediaUrl }, caption: payload.text || payload.caption || '' };
            break;
        case 'video':
            content = { video: { url: payload.mediaUrl }, caption: payload.text || payload.caption || '' };
            break;
        case 'audio':
            content = { audio: { url: payload.mediaUrl }, mimetype: 'audio/mp4' };
            break;
        case 'document':
            content = {
                document: { url: payload.mediaUrl },
                fileName: payload.filename || 'document',
                caption: payload.text || payload.caption || '',
            };
            break;
        default:
            content = { text: payload.text || '' };
    }

    const result = await s.sock.sendMessage(jid, content);
    return { id: result && result.key ? result.key.id : null };
}

async function checkNumber(key, number) {
    const s = sessions.get(key);
    if (!s || !s.sock || s.status !== 'connected') {
        throw new Error('Session is not connected');
    }
    const res = await s.sock.onWhatsApp(jidFor(number));
    const hit = Array.isArray(res) && res[0];
    return { exists: !!(hit && hit.exists), jid: hit ? hit.jid : null };
}

function listSessions() {
    const out = [];
    for (const [key, s] of sessions.entries()) {
        out.push({ key, status: s.status, phone: s.phone, name: s.name });
    }
    return out;
}

/** On boot, resume any previously linked sessions found on disk. */
async function restoreAll() {
    let dirs = [];
    try {
        dirs = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name);
    } catch (e) { /* none */ }

    for (const key of dirs) {
        logger.info({ key }, 'restoring session');
        startSession(key, loadWebhookUrl(key)).catch((e) => logger.warn({ key, err: e.message }, 'restore failed'));
    }
}

module.exports = {
    startSession,
    logout,
    destroy,
    sendMessage,
    checkNumber,
    getState,
    listSessions,
    restoreAll,
    MEDIA_DIR,
};
