'use strict';

require('dotenv').config();

const express = require('express');
const path = require('path');
const session = require('./lib/session');

const app = express();
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const GATEWAY_TOKEN = process.env.GATEWAY_TOKEN || '';

/* Inbound media is served publicly so the Perfex admin browser can render it. */
app.use('/media', express.static(session.MEDIA_DIR));

/* Health check is intentionally light but still token-guarded below. */
app.get('/health', auth, (req, res) => {
    res.json({ status: 'ok', uptime: process.uptime(), sessions: session.listSessions().length });
});

/* ---- Auth middleware (applied to everything except /media) ------------- */
function auth(req, res, next) {
    if (!GATEWAY_TOKEN) {
        return res.status(500).json({ error: 'GATEWAY_TOKEN is not configured on the gateway' });
    }
    const header = req.headers['authorization'] || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : (req.query.token || '');
    if (token !== GATEWAY_TOKEN) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
}

/* ---- Routes ------------------------------------------------------------ */
app.post('/session/:key/start', auth, async (req, res) => {
    try {
        const state = await session.startSession(req.params.key, req.body && req.body.webhookUrl);
        res.json(state);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/session/:key/qr', auth, (req, res) => {
    res.json(session.getState(req.params.key));
});

app.get('/session/:key/status', auth, (req, res) => {
    res.json(session.getState(req.params.key));
});

app.post('/session/:key/logout', auth, async (req, res) => {
    try {
        res.json(await session.logout(req.params.key));
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.delete('/session/:key', auth, async (req, res) => {
    try {
        res.json(await session.destroy(req.params.key));
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/session/:key/send', auth, async (req, res) => {
    try {
        const result = await session.sendMessage(req.params.key, req.body || {});
        res.json(result);
    } catch (e) {
        res.status(502).json({ error: e.message });
    }
});

app.get('/session/:key/check/:number', auth, async (req, res) => {
    try {
        res.json(await session.checkNumber(req.params.key, req.params.number));
    } catch (e) {
        res.status(502).json({ error: e.message });
    }
});

app.get('/sessions', auth, (req, res) => {
    res.json({ data: session.listSessions() });
});

/* ---- Boot -------------------------------------------------------------- */
app.listen(PORT, HOST, async () => {
    // eslint-disable-next-line no-console
    console.log(`[whatsapp-gateway] listening on http://${HOST}:${PORT}`);
    await session.restoreAll();
});

process.on('unhandledRejection', (e) => {
    // eslint-disable-next-line no-console
    console.error('unhandledRejection:', e && e.message ? e.message : e);
});
