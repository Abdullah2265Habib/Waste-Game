/**
 * Waste Game - Co-Op Multiplayer Relay Server (Node.js version)
 * =============================================================
 * Ideal for free cloud deployments (Render.com, Railway, Glitch, etc.)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const BASE_DIR = __dirname;
const CLEANUP_GRACE_MS = 30000;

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
    let filePath = path.join(BASE_DIR, req.url.split('?')[0]);
    if (filePath.endsWith(path.sep) || fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
    }

    fs.readFile(filePath, (err, content) => {
        if (err) {
            if (err.code === 'ENOENT') {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('404 Not Found');
            } else {
                res.writeHead(500);
                res.end('500 Internal Server Error');
            }
            return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(content, 'utf-8');
    });
});

const wss = new WebSocketServer({ server, path: '/ws' });
const rooms = new Map();

wss.on('connection', (ws) => {
    let roomCode = null;
    let role = null;

    ws.on('message', (raw) => {
        try {
            const msg = JSON.parse(raw.toString());
            const type = msg.type;
            const payload = msg.payload || {};
            const code = (msg.roomCode || payload.roomCode || '').toUpperCase().trim();

            if (type === 'CREATE_ROOM') {
                role = 'host';
                roomCode = code;
                let room = rooms.get(roomCode);
                if (!room) {
                    room = { host: ws, client: null, hostDisc: null, clientDisc: null };
                    rooms.set(roomCode, room);
                } else {
                    room.host = ws;
                    room.hostDisc = null;
                }
                ws.send(JSON.stringify({ type: 'ROOM_CREATED', roomCode }));
                if (room.client && room.client.readyState === 1) {
                    ws.send(JSON.stringify({ type: 'PLAYER_JOINED', playerId: 2, name: 'Player 2 (Orange)' }));
                    room.client.send(JSON.stringify({ type: 'HOST_ACK', roomCode }));
                }
                return;
            }

            if (type === 'JOIN_ROOM') {
                role = 'client';
                roomCode = code;
                const room = rooms.get(roomCode);
                if (!room) {
                    ws.send(JSON.stringify({ type: 'ROOM_NOT_FOUND', roomCode, message: 'Room not found.' }));
                    return;
                }
                room.client = ws;
                room.clientDisc = null;
                ws.send(JSON.stringify({ type: 'HOST_ACK', roomCode }));
                if (room.host && room.host.readyState === 1) {
                    room.host.send(JSON.stringify({ type: 'PLAYER_JOINED', playerId: 2, name: 'Player 2 (Orange)' }));
                }
                return;
            }

            if (type === 'PING') {
                ws.send(JSON.stringify({ type: 'PONG', time: msg.time || payload.time }));
                return;
            }

            if (roomCode && rooms.has(roomCode)) {
                const room = rooms.get(roomCode);
                const target = role === 'host' ? room.client : room.host;
                if (target && target.readyState === 1) {
                    target.send(raw.toString());
                }
            }
        } catch (e) {
            console.error('Relay error:', e);
        }
    });

    ws.on('close', () => {
        if (!roomCode || !rooms.has(roomCode)) return;
        const room = rooms.get(roomCode);
        const now = Date.now();
        // Ignore a late close from a stale socket (e.g. the lobby page) that was already replaced.
        if (role === 'host' && room.host === ws) {
            room.host = null;
            room.hostDisc = now;
            if (room.client && room.client.readyState === 1) {
                room.client.send(JSON.stringify({ type: 'PEER_DISCONNECTED', role: 'host' }));
            }
        } else if (role === 'client' && room.client === ws) {
            room.client = null;
            room.clientDisc = now;
            if (room.host && room.host.readyState === 1) {
                room.host.send(JSON.stringify({ type: 'PLAYER_LEFT' }));
            }
        }
    });
});

setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms.entries()) {
        const hostGone = !room.host;
        const clientGone = !room.client;
        if (hostGone && clientGone) {
            if (now - Math.max(room.hostDisc || 0, room.clientDisc || 0) > CLEANUP_GRACE_MS) {
                rooms.delete(code);
            }
        } else if (hostGone && now - (room.hostDisc || 0) > CLEANUP_GRACE_MS) {
            rooms.delete(code);
        }
    }
}, 5000);

server.listen(PORT, () => {
    console.log(`[Relay Server] Running on port ${PORT}`);
});
