/**
 * Waste Game - Co-Op Multiplayer Relay Server (Node.js version)
 * =============================================================
 * Serves the game files and relays co-op traffic for rooms of up to 4 players.
 * Ideal for free cloud deployments (Render.com, Railway, Glitch, etc.)
 *
 * Routing (the game handles the join handshake itself):
 *   - host  -> server : CREATE_ROOM {roomCode}             -> ROOM_CREATED
 *   - client-> server : JOIN_ROOM {roomCode, clientId}     -> JOINED_ROOM | ROOM_NOT_FOUND
 *   - client packets are forwarded to the host (with `from` = clientId)
 *   - host packets go to one client (`to`) or are broadcast to all clients
 *   - socket closes are reported as PEER_GONE (to host) / HOST_GONE (to clients)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const BASE_DIR = __dirname;
const CLEANUP_GRACE_MS = 30000;
const MAX_CLIENTS_PER_ROOM = 8; // the game itself caps players at 4

const MIME_TYPES = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.gif': 'image/gif',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.svg': 'image/svg+xml'
};

const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(req.url.split('?')[0]);
    let filePath = path.normalize(path.join(BASE_DIR, urlPath));
    if (!filePath.startsWith(BASE_DIR)) {
        res.writeHead(403);
        res.end('403 Forbidden');
        return;
    }
    if (filePath.endsWith(path.sep) || (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory())) {
        filePath = path.join(filePath, 'index.html');
    }

    fs.readFile(filePath, (err, content) => {
        if (err) {
            res.writeHead(err.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain' });
            res.end(err.code === 'ENOENT' ? '404 Not Found' : '500 Internal Server Error');
            return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        res.end(content);
    });
});

const wss = new WebSocketServer({ server, path: '/ws' });
// roomCode -> { host: ws|null, hostGoneAt: number|null, clients: Map<clientId, ws> }
const rooms = new Map();

function sendJson(ws, obj) {
    if (ws && ws.readyState === 1) ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
}

wss.on('connection', (ws) => {
    let roomCode = null;
    let role = null;
    let clientId = null;

    ws.on('message', (raw) => {
        let msg;
        try {
            msg = JSON.parse(raw.toString());
        } catch (e) {
            return;
        }
        const type = msg.type;

        if (type === 'KEEPALIVE') return;

        if (type === 'CREATE_ROOM') {
            role = 'host';
            roomCode = String(msg.roomCode || '').toUpperCase().trim();
            let room = rooms.get(roomCode);
            if (!room) {
                room = { host: null, hostGoneAt: null, clients: new Map() };
                rooms.set(roomCode, room);
            }
            room.host = ws;
            room.hostGoneAt = null;
            sendJson(ws, { type: 'ROOM_CREATED', roomCode });
            return;
        }

        if (type === 'JOIN_ROOM') {
            role = 'client';
            roomCode = String(msg.roomCode || '').toUpperCase().trim();
            clientId = String(msg.clientId || Math.random().toString(36).slice(2));
            const room = rooms.get(roomCode);
            if (!room) {
                sendJson(ws, { type: 'ROOM_NOT_FOUND', roomCode });
                return;
            }
            if (room.clients.size >= MAX_CLIENTS_PER_ROOM && !room.clients.has(clientId)) {
                sendJson(ws, { type: 'ROOM_NOT_FOUND', roomCode, message: 'Room is full.' });
                return;
            }
            room.clients.set(clientId, ws);
            sendJson(ws, { type: 'JOINED_ROOM', roomCode });
            return;
        }

        const room = roomCode && rooms.get(roomCode);
        if (!room) return;

        if (role === 'host') {
            const data = raw.toString();
            if (msg.to) {
                sendJson(room.clients.get(msg.to), data);
            } else {
                room.clients.forEach(client => sendJson(client, data));
            }
        } else if (role === 'client') {
            msg.from = clientId;
            sendJson(room.host, msg);
        }
    });

    ws.on('close', () => {
        const room = roomCode && rooms.get(roomCode);
        if (!room) return;
        // Ignore a late close from a stale socket that was already replaced.
        if (role === 'host' && room.host === ws) {
            room.host = null;
            room.hostGoneAt = Date.now();
            room.clients.forEach(client => sendJson(client, { type: 'HOST_GONE' }));
        } else if (role === 'client' && room.clients.get(clientId) === ws) {
            room.clients.delete(clientId);
            sendJson(room.host, { type: 'PEER_GONE', from: clientId });
        }
    });
});

setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms.entries()) {
        if (!room.host && now - (room.hostGoneAt || 0) > CLEANUP_GRACE_MS) {
            rooms.delete(code);
        }
    }
}, 5000);

server.listen(PORT, () => {
    console.log(`[Relay Server] Running on port ${PORT}`);
});
