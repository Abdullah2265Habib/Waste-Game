'use strict';

/**
 * Universal Multiplayer Network Layer for Co-Op (2 - 4 players).
 *
 * Topology: star. The host (Player 1) is the hub; joiners (Players 2-4) only talk to the host.
 * The host broadcasts to all joiners or sends to one joiner (`sendTo`).
 *
 * Transport priority in 'auto' mode:
 *   1. 'relay'  - Dedicated WebSocket relay (server.js / relay_server.py), used when the
 *                 game is served by the relay or a custom relay URL is configured.
 *   2. 'mqtt'   - Public MQTT-over-WebSocket brokers. Zero setup, works from static
 *                 hosting (GitHub Pages) and through any NAT / CGNAT / firewall.
 *   3. 'webrtc' - PeerJS direct P2P (STUN only). Last resort; fails on symmetric NAT.
 *
 * Mode can be forced with localStorage 'fate_coop_network_mode' = auto | relay | mqtt | webrtc.
 *
 * Handshake (identical on every transport, every packet carries `from` = sender session id):
 *   joiner -> host : JOIN {playerId?}          (repeated until acknowledged)
 *   host -> joiner : HOST_ACK {playerId, roster} | ROOM_FULL
 *   host -> all    : HOST_READY                 (host page (re)started: joiners re-JOIN)
 *   both           : HB every 2 s; silence for 10 s = gone. PEER_LEFT on clean exit.
 */

export const MAX_PLAYERS = 4;

const DEFAULT_STUN_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.services.mozilla.com' }
];

const MQTT_BROKERS = [
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://broker.emqx.io:8084/mqtt',
    'wss://test.mosquitto.org:8081/mqtt'
];
const MQTT_TOPIC_ROOT = 'fate-runner-coop/v2';

// High-frequency state packets: only the latest value matters, so on brokered transports
// they are coalesced and flushed at a fixed rate instead of every frame.
const STREAM_TYPES = new Set(['PLAYER_STATE', 'PLAYERS_STATE', 'WORLD_SYNC']);
const STREAM_FLUSH_MS = 33; // ~30 Hz

const HEARTBEAT_MS = 2000;
const PEER_TIMEOUT_MS = 10000;
const RELAY_KEEPALIVE_MS = 20000;

function randomId(len = 10) {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < len; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
    return s;
}

function roomFullError() {
    const err = new Error(`Room is full (max ${MAX_PLAYERS} players).`);
    err.code = 'ROOM_FULL';
    return err;
}

export class CoopNetwork {
    constructor() {
        this.listeners = new Map();
        this.sessionId = randomId();
        this.transportMode = 'relay'; // 'relay' | 'mqtt' | 'webrtc'
        this.isHost = false;
        this.roomCode = null;
        this.playerId = null;     // local player number (host = 1)
        this.isConnected = false; // host: at least one joiner; joiner: linked to host
        this.pingMs = 0;

        // Transports
        this.ws = null;
        this.mqttClients = null;
        this.peer = null;
        this.rtcHostConn = null;          // joiner -> host DataConnection
        this.rtcConns = new Set();        // host: all DataConnections
        this.rtcConnBySession = new Map();

        // Host state
        this.peers = new Map(); // sessionId -> { playerId, lastSeen }

        // Joiner state
        this.hostSessionId = null;
        this.hostLastSeen = 0;
        this.requestedPlayerId = null;
        this._joinWaiter = null;

        // Timers / buffers
        this.retryTimeout = null;
        this.keepaliveTimer = null;
        this.flushTimer = null;
        this.heartbeatTimer = null;
        this.joinTimer = null;
        this.pendingStream = new Map();
        this.mqttSeq = 0;
        this.seenPackets = new Set();
        this.lastBatchSeq = new Map();
    }

    // ==========================================
    // EVENTS
    // ==========================================

    on(eventType, callback) {
        if (!this.listeners.has(eventType)) {
            this.listeners.set(eventType, []);
        }
        this.listeners.get(eventType).push(callback);
    }

    off(eventType, callback) {
        if (!this.listeners.has(eventType)) return;
        if (!callback) {
            this.listeners.delete(eventType);
        } else {
            const list = this.listeners.get(eventType).filter(cb => cb !== callback);
            this.listeners.set(eventType, list);
        }
    }

    /** Listeners receive (payload, meta) where meta = { from, playerId } of the sender. */
    emit(eventType, data, meta = {}) {
        const cbs = this.listeners.get(eventType);
        if (cbs) {
            cbs.slice().forEach(cb => {
                try {
                    cb(data, meta);
                } catch (e) {
                    console.error(`[CoopNetwork] Error in listener for ${eventType}:`, e);
                }
            });
        }
    }

    // ==========================================
    // CONFIG
    // ==========================================

    _getNetworkMode() {
        try {
            return localStorage.getItem('fate_coop_network_mode') || 'auto';
        } catch (e) {
            return 'auto';
        }
    }

    _getCustomRelayUrl() {
        try {
            return (localStorage.getItem('fate_coop_relay_url') || '').trim();
        } catch (e) {
            return '';
        }
    }

    _isStaticHost() {
        if (typeof window === 'undefined' || !window.location) return true;
        const { protocol, hostname } = window.location;
        if (protocol !== 'http:' && protocol !== 'https:') return true;
        return /(\.github\.io|\.netlify\.app|\.vercel\.app|\.pages\.dev)$/i.test(hostname);
    }

    getRelayUrl() {
        const custom = this._getCustomRelayUrl();
        if (custom) return custom;
        if (typeof window !== 'undefined' && window.location) {
            const proto = window.location.protocol;
            if (proto === 'http:' || proto === 'https:') {
                const wsProto = proto === 'https:' ? 'wss:' : 'ws:';
                return `${wsProto}//${window.location.host}/ws`;
            }
        }
        return 'ws://localhost:8080/ws';
    }

    _shouldTryRelay() {
        return !!this._getCustomRelayUrl() || !this._isStaticHost();
    }

    getIceServers() {
        const servers = [...DEFAULT_STUN_SERVERS];
        try {
            const customTurn = localStorage.getItem('fate_coop_turn_config');
            if (customTurn) {
                const parsed = JSON.parse(customTurn);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    servers.unshift(...parsed);
                } else if (parsed && parsed.urls) {
                    servers.unshift(parsed);
                }
            }
        } catch (e) {
            console.warn('[CoopNetwork] Error loading custom TURN config:', e);
        }
        return servers;
    }

    _generateRoomCode() {
        const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
        let code = '';
        for (let i = 0; i < 6; i++) {
            code += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return code;
    }

    /** Player numbers currently in the session (host only has the authoritative list). */
    getRoster() {
        if (!this.isHost) return this._lastRoster || (this.playerId ? [1, this.playerId] : [1]);
        const ids = [1, ...[...this.peers.values()].map(p => p.playerId)];
        return [...new Set(ids)].sort((a, b) => a - b);
    }

    // ==========================================
    // ROOM LIFECYCLE
    // ==========================================

    async createRoom(existingCode = null) {
        this.isHost = true;
        this.playerId = 1;
        if (existingCode) {
            this.roomCode = existingCode.toUpperCase().trim();
        } else if (!this.roomCode) {
            this.roomCode = this._generateRoomCode();
        }

        const mode = this._getNetworkMode();
        let lastErr = null;
        const attempts = [];
        if (mode === 'relay' || (mode === 'auto' && this._shouldTryRelay())) attempts.push('relay');
        if (mode === 'mqtt' || mode === 'auto') attempts.push('mqtt');
        if (mode === 'webrtc' || mode === 'auto') attempts.push('webrtc');

        for (const transport of attempts) {
            try {
                if (transport === 'relay') await this._openRelay('host', this.roomCode);
                else if (transport === 'mqtt') await this._startMqtt(this.roomCode);
                else await this._createRoomWebRTC();
                this._startSession();
                // Joiners that are already waiting (e.g. game page loaded before ours) re-join now.
                this.send('HOST_READY', {});
                console.log(`[CoopNetwork] Hosting room ${this.roomCode} via ${transport}`);
                return { roomCode: this.roomCode, peerId: `host-${this.roomCode}` };
            } catch (err) {
                lastErr = err;
                console.warn(`[CoopNetwork] Host via ${transport} failed:`, err.message || err);
            }
        }
        throw lastErr || new Error('No network transport available.');
    }

    /**
     * @param {string} code room code
     * @param {number} maxRetries WebRTC retries
     * @param {{waitForHostMs?: number, playerId?: number}} opts
     *   waitForHostMs: how long to wait for the host (longer on the game page, where the host may load after us)
     *   playerId: preferred player number (kept from the lobby when moving to the game page)
     */
    async joinRoom(code, maxRetries = 3, opts = {}) {
        this.isHost = false;
        this.roomCode = code.toUpperCase().trim();
        this.requestedPlayerId = opts.playerId || null;
        const waitForHostMs = opts.waitForHostMs || 6000;

        const mode = this._getNetworkMode();
        let lastErr = null;
        const attempts = [];
        if (mode === 'relay' || (mode === 'auto' && this._shouldTryRelay())) attempts.push('relay');
        if (mode === 'mqtt' || mode === 'auto') attempts.push('mqtt');
        if (mode === 'webrtc' || mode === 'auto') attempts.push('webrtc');

        for (const transport of attempts) {
            try {
                if (transport === 'relay') await this._openRelay('client', this.roomCode);
                else if (transport === 'mqtt') await this._startMqtt(this.roomCode);
                else await this._joinRoomWebRTC(maxRetries);
                this._startSession();
                this.emit('connecting_attempt', { attempt: attempts.indexOf(transport) + 1, maxRetries: attempts.length });
                await this._awaitHostAck(transport === 'webrtc' ? 8000 : waitForHostMs);
                console.log(`[CoopNetwork] Joined room ${this.roomCode} as P${this.playerId} via ${transport}`);
                return { roomCode: this.roomCode, hostId: `host-${this.roomCode}`, playerId: this.playerId };
            } catch (err) {
                this._closeTransports(false);
                if (err && err.code === 'ROOM_FULL') throw err;
                lastErr = err;
                console.warn(`[CoopNetwork] Join via ${transport} failed:`, err.message || err);
            }
        }
        throw lastErr || new Error('No network transport available.');
    }

    _awaitHostAck(waitMs) {
        return new Promise((resolve, reject) => {
            let waitTimer = null;
            const done = (err) => {
                clearInterval(this.joinTimer);
                this.joinTimer = null;
                clearTimeout(waitTimer);
                this._joinWaiter = null;
                if (err) reject(err); else resolve();
            };
            this._joinWaiter = { ok: () => done(null), fail: (err) => done(err) };
            this._sendJoin();
            this.joinTimer = setInterval(() => this._sendJoin(), 1000);
            waitTimer = setTimeout(() => {
                const err = new Error('Room not found. Check the code and make sure the Host is still in the lobby.');
                err.code = 'ROOM_NOT_FOUND';
                done(err);
            }, waitMs);
        });
    }

    _sendJoin() {
        this._transportSend({ type: 'JOIN', payload: { playerId: this.playerId || this.requestedPlayerId } }, 1);
    }

    /** Heartbeat + watchdog shared by all transports. */
    _startSession() {
        this.hostLastSeen = Date.now();
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
            this._transportSend({ type: 'HB', payload: {} }, 0);
            const now = Date.now();
            if (this.isHost) {
                for (const [sessionId, peer] of [...this.peers.entries()]) {
                    if (now - peer.lastSeen > PEER_TIMEOUT_MS) {
                        console.warn(`[CoopNetwork] P${peer.playerId} timed out`);
                        this._removePeer(sessionId);
                    }
                }
            } else if (this.isConnected && now - this.hostLastSeen > PEER_TIMEOUT_MS) {
                console.warn('[CoopNetwork] Host heartbeat lost');
                this._hostLost();
            }
        }, HEARTBEAT_MS);

        clearInterval(this.flushTimer);
        if (this.transportMode === 'mqtt') {
            this.flushTimer = setInterval(() => this._flushStream(), STREAM_FLUSH_MS);
        }
    }

    // ==========================================
    // SHARED PACKET HANDLING
    // ==========================================

    _onPacket(msg, rtcConn) {
        if (!msg || typeof msg !== 'object' || !msg.type) return;
        if (msg.to && msg.to !== this.sessionId) return;
        if (msg.from && msg.from === this.sessionId) return;
        if (this.isHost) this._onHostPacket(msg, rtcConn);
        else this._onClientPacket(msg);
    }

    _onHostPacket(msg, rtcConn) {
        const { type, payload = {}, from } = msg;
        if (!from) return;
        if (rtcConn) this.rtcConnBySession.set(from, rtcConn);

        if (type === 'JOIN') {
            this._acceptJoin(from, payload);
            return;
        }

        const peer = this.peers.get(from);
        if (type === 'PEER_LEFT' || type === 'PEER_GONE') {
            if (peer) this._removePeer(from);
            return;
        }
        if (!peer) {
            // A joiner we don't know (e.g. our page was reloaded): ask it to join again.
            if (type === 'HB') this.sendTo(from, 'HOST_READY', {});
            return;
        }
        peer.lastSeen = Date.now();
        if (type === 'HB') return;
        this._handleAppPacket(type, payload, from, peer.playerId);
    }

    _acceptJoin(from, payload) {
        const now = Date.now();
        let peer = this.peers.get(from);
        const isNew = !peer;

        if (!peer) {
            const wanted = Number(payload && payload.playerId);
            let playerId = null;
            if (wanted >= 2 && wanted <= MAX_PLAYERS) {
                const holder = [...this.peers.entries()].find(([, p]) => p.playerId === wanted);
                if (!holder) {
                    playerId = wanted;
                } else if (now - holder[1].lastSeen > 3000) {
                    // Slot held by a stale session (that player's previous page): hand it over.
                    this._removePeer(holder[0]);
                    playerId = wanted;
                }
            }
            if (!playerId) {
                const taken = new Set(this.getRoster());
                for (let id = 2; id <= MAX_PLAYERS; id++) {
                    if (!taken.has(id)) { playerId = id; break; }
                }
            }
            if (!playerId) {
                this.sendTo(from, 'ROOM_FULL', { max: MAX_PLAYERS });
                return;
            }
            peer = { playerId, lastSeen: now };
            this.peers.set(from, peer);
        }

        peer.lastSeen = now;
        this.sendTo(from, 'HOST_ACK', { roomCode: this.roomCode, playerId: peer.playerId, roster: this.getRoster() });

        if (isNew) {
            console.log(`[CoopNetwork] P${peer.playerId} joined`);
            this.isConnected = true;
            this.emit('connected', { isHost: true, roomCode: this.roomCode, transport: this.transportMode });
            this.emit('PLAYER_JOINED', { playerId: peer.playerId, sessionId: from, roster: this.getRoster() }, { from, playerId: peer.playerId });
            this.emit('roster', this.getRoster());
        }
    }

    _removePeer(sessionId) {
        const peer = this.peers.get(sessionId);
        if (!peer) return;
        this.peers.delete(sessionId);
        const conn = this.rtcConnBySession.get(sessionId);
        this.rtcConnBySession.delete(sessionId);
        if (conn) {
            this.rtcConns.delete(conn);
            try { conn.close(); } catch (e) {}
        }
        console.log(`[CoopNetwork] P${peer.playerId} left`);
        this.emit('PLAYER_LEFT', { playerId: peer.playerId, sessionId, roster: this.getRoster() }, { from: sessionId, playerId: peer.playerId });
        this.emit('roster', this.getRoster());
        if (this.peers.size === 0 && this.isConnected) {
            this.isConnected = false;
            this.emit('disconnected', {});
        }
    }

    _onClientPacket(msg) {
        const { type, payload = {}, from } = msg;

        if (type === 'HOST_ACK') {
            this.hostSessionId = from;
            this.hostLastSeen = Date.now();
            this.playerId = payload.playerId;
            if (Array.isArray(payload.roster)) this._lastRoster = payload.roster;
            const wasConnected = this.isConnected;
            this.isConnected = true;
            if (this._joinWaiter) this._joinWaiter.ok();
            if (!wasConnected) {
                this.emit('connected', { isHost: false, roomCode: this.roomCode, playerId: this.playerId, transport: this.transportMode });
            }
            this.emit('HOST_ACK', payload, { from, playerId: 1 });
            if (Array.isArray(payload.roster)) this.emit('roster', payload.roster);
            return;
        }
        if (type === 'ROOM_FULL') {
            if (this._joinWaiter) this._joinWaiter.fail(roomFullError());
            return;
        }
        if (type === 'HOST_READY') {
            this._sendJoin();
            return;
        }
        if (type === 'HOST_GONE') {
            this._hostLost();
            return;
        }

        if (!this.hostSessionId || from !== this.hostSessionId) {
            // Heartbeat from a host session we haven't shaken hands with (host page changed).
            if (type === 'HB' && this.playerId) this._sendJoin();
            return;
        }

        this.hostLastSeen = Date.now();
        if (type === 'PEER_LEFT') {
            this._hostLost();
            return;
        }
        if (type === 'HB') {
            if (!this.isConnected) this._sendJoin();
            return;
        }
        if (type === 'ROSTER' && Array.isArray(payload.roster)) {
            this._lastRoster = payload.roster;
            this.emit('roster', payload.roster);
            return;
        }
        this._handleAppPacket(type, payload, from, 1);
    }

    _hostLost() {
        if (this.isConnected) {
            this.isConnected = false;
            this.emit('disconnected', {});
        }
    }

    _handleAppPacket(type, payload = {}, from, playerId) {
        const meta = { from, playerId };
        if (type === 'BATCH') {
            if (Array.isArray(payload)) {
                payload.forEach(p => p && this.emit(p.type, p.payload, meta));
            }
            return;
        }
        if (type === 'PING') {
            if (this.isHost) this.sendTo(from, 'PONG', { time: payload.time });
            else this.send('PONG', { time: payload.time });
            return;
        }
        if (type === 'PONG') {
            if (payload && payload.time) {
                this.pingMs = Math.max(1, Math.round(performance.now() - payload.time));
                this.emit('ping_updated', this.pingMs);
            }
            return;
        }
        this.emit(type, payload, meta);
    }

    // ==========================================
    // DATA TRANSMISSION
    // ==========================================

    /** Host: broadcast to all joiners. Joiner: send to host. */
    send(type, payload = {}) {
        if (this.transportMode === 'mqtt' && STREAM_TYPES.has(type)) {
            this.pendingStream.set(type, payload);
            return;
        }
        const qos = (type === 'PING' || type === 'PONG') ? 0 : 1;
        this._transportSend({ type, payload }, qos);
    }

    /** Host only: send to one joiner session. */
    sendTo(sessionId, type, payload = {}) {
        this._transportSend({ type, payload, to: sessionId }, 1);
    }

    /** Host only: tell all joiners the current roster. */
    broadcastRoster() {
        if (this.isHost) this.send('ROSTER', { roster: this.getRoster() });
    }

    sendPing() {
        if (this.isConnected) {
            this.send('PING', { time: performance.now() });
        }
    }

    _flushStream() {
        if (this.pendingStream.size === 0) return;
        const batch = [];
        this.pendingStream.forEach((payload, type) => batch.push({ type, payload }));
        this.pendingStream.clear();
        this._transportSend({ type: 'BATCH', payload: batch }, 0);
    }

    _transportSend(packet, qos = 0) {
        packet.from = this.sessionId;
        if (this.transportMode === 'relay') {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                try { this.ws.send(JSON.stringify(packet)); } catch (e) { console.warn('[CoopNetwork] Relay send error:', e); }
            }
        } else if (this.transportMode === 'mqtt') {
            this._mqttPublish(packet, qos);
        } else if (this.transportMode === 'webrtc') {
            const sendOn = (conn) => {
                if (conn && conn.open) {
                    try { conn.send(packet); } catch (e) { console.warn('[CoopNetwork] WebRTC send error:', e); }
                }
            };
            if (!this.isHost) sendOn(this.rtcHostConn);
            else if (packet.to) sendOn(this.rtcConnBySession.get(packet.to));
            else this.rtcConns.forEach(sendOn);
        }
    }

    // ==========================================
    // DEDICATED WEBSOCKET RELAY
    // ==========================================

    _openRelay(role, roomCode) {
        return new Promise((resolve, reject) => {
            this._closeTransports(false);
            this.transportMode = 'relay';
            const relayUrl = this.getRelayUrl();
            // Cloud hosts (e.g. Render free tier) can take a while to wake up.
            const timeoutMs = this._getCustomRelayUrl() ? 15000 : 4000;
            let settled = false;
            let ws;

            try {
                ws = new WebSocket(relayUrl);
            } catch (err) {
                reject(err);
                return;
            }
            this.ws = ws;

            const finish = (err) => {
                if (settled) return;
                settled = true;
                clearTimeout(connectTimeout);
                if (err) {
                    try { ws.close(); } catch (e) {}
                    if (this.ws === ws) this.ws = null;
                    reject(err);
                } else {
                    resolve();
                }
            };

            const connectTimeout = setTimeout(() => {
                finish(new Error(`Relay Server connection timed out at ${relayUrl}`));
            }, timeoutMs);

            ws.onopen = () => {
                ws.send(JSON.stringify(role === 'host'
                    ? { type: 'CREATE_ROOM', roomCode }
                    : { type: 'JOIN_ROOM', roomCode, clientId: this.sessionId }));
                clearInterval(this.keepaliveTimer);
                // Keep idle sockets alive through tunnels / proxies that drop them.
                this.keepaliveTimer = setInterval(() => {
                    if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({ type: 'KEEPALIVE' }));
                    }
                }, RELAY_KEEPALIVE_MS);
            };

            ws.onmessage = (event) => {
                if (this.ws !== ws) return;
                let msg;
                try {
                    msg = JSON.parse(event.data);
                } catch (e) {
                    return;
                }
                switch (msg.type) {
                    case 'ROOM_CREATED':
                    case 'JOINED_ROOM':
                        finish(null);
                        return;
                    case 'ROOM_NOT_FOUND': {
                        const err = new Error('Room not found. Check code and verify Host is in lobby.');
                        err.code = 'ROOM_NOT_FOUND';
                        finish(err);
                        return;
                    }
                    case 'KEEPALIVE':
                        return;
                    default:
                        this._onPacket(msg);
                }
            };

            ws.onclose = () => {
                if (this.ws !== ws) return;
                console.warn('[CoopNetwork] Relay server connection closed');
                this.ws = null;
                clearInterval(this.keepaliveTimer);
                if (this.isHost) {
                    [...this.peers.keys()].forEach(id => this._removePeer(id));
                } else {
                    this._hostLost();
                }
                finish(new Error(`Failed to connect to Relay Server at ${relayUrl}`));
            };

            ws.onerror = () => {
                finish(new Error(`Relay Server error at ${relayUrl}`));
            };
        });
    }

    // ==========================================
    // PUBLIC MQTT RELAY (zero setup, any network)
    // ==========================================
    // Connects to every broker at once and publishes through all of them, so players can
    // talk as long as ANY broker is reachable by everyone. Duplicates are dropped using
    // per-sender sequence numbers.

    _mqttTopics(roomCode) {
        const base = `${MQTT_TOPIC_ROOT}/${roomCode}`;
        const toHost = `${base}/h`;
        const toClients = `${base}/c`;
        return this.isHost
            ? { inbox: toHost, outbox: toClients }
            : { inbox: toClients, outbox: toHost };
    }

    _startMqtt(roomCode) {
        return new Promise((resolve, reject) => {
            if (typeof window.mqtt === 'undefined') {
                reject(new Error('MQTT library not loaded.'));
                return;
            }
            this._closeTransports(false);
            this.transportMode = 'mqtt';
            this.mqttSeq = 0;
            this.seenPackets = new Set();
            this.lastBatchSeq = new Map();

            const { inbox } = this._mqttTopics(roomCode);
            const clients = [];
            this.mqttClients = clients;
            let settled = false;
            let failures = 0;

            const giveUp = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                this._closeTransports(false);
                reject(new Error('No public relay broker reachable (check internet / firewall).'));
            };
            const timer = setTimeout(giveUp, 12000);

            MQTT_BROKERS.forEach((brokerUrl, idx) => {
                const client = window.mqtt.connect(brokerUrl, {
                    clientId: `fr_${this.isHost ? 'h' : 'c'}_${this.sessionId}_${idx}`,
                    clean: true,
                    keepalive: 20,
                    reconnectPeriod: 3000,
                    connectTimeout: 8000
                });
                clients.push(client);

                client.on('connect', () => {
                    if (this.mqttClients !== clients) return;
                    client.subscribe(inbox, { qos: 1 }, (err) => {
                        if (err || this.mqttClients !== clients) return;
                        if (!settled) {
                            settled = true;
                            clearTimeout(timer);
                            resolve();
                        } else if (this.isHost) {
                            this.send('HOST_READY', {});
                        } else if (this.playerId) {
                            this._sendJoin();
                        }
                    });
                });

                client.on('message', (_topic, raw) => {
                    if (this.mqttClients !== clients) return;
                    let msg;
                    try {
                        msg = JSON.parse(raw.toString());
                    } catch (e) {
                        return;
                    }
                    if (!msg || !msg.from || msg.from === this.sessionId) return;
                    if (msg.to && msg.to !== this.sessionId) return;
                    const key = `${msg.from}:${msg.seq}`;
                    if (this.seenPackets.has(key)) return;
                    this.seenPackets.add(key);
                    if (this.seenPackets.size > 5000) this.seenPackets.clear();
                    if (msg.type === 'BATCH') {
                        // State snapshots: never apply one older than what we already have.
                        if (msg.seq <= (this.lastBatchSeq.get(msg.from) || 0)) return;
                        this.lastBatchSeq.set(msg.from, msg.seq);
                    }
                    this._onPacket(msg);
                });

                client.on('error', (err) => {
                    console.warn('[CoopNetwork] MQTT broker issue:', brokerUrl, err && err.message);
                    if (++failures >= MQTT_BROKERS.length * 2) giveUp();
                });
            });
        });
    }

    _mqttPublish(packet, qos = 0) {
        if (!this.mqttClients || !this.roomCode) return;
        const { outbox } = this._mqttTopics(this.roomCode);
        packet.seq = ++this.mqttSeq;
        const data = JSON.stringify(packet);
        this.mqttClients.forEach(client => {
            if (!client.connected) return;
            try {
                client.publish(outbox, data, { qos });
            } catch (e) {
                console.warn('[CoopNetwork] MQTT publish error:', e);
            }
        });
    }

    // ==========================================
    // WEBRTC PEERJS FALLBACK
    // ==========================================

    _createRoomWebRTC(attempt = 1) {
        return new Promise((resolve, reject) => {
            if (typeof window.Peer === 'undefined') {
                reject(new Error('WebRTC PeerJS library not loaded.'));
                return;
            }
            this._closeTransports(false);
            this.transportMode = 'webrtc';
            const hostPeerId = `fr-coop-v3-${this.roomCode.toLowerCase()}`;

            const peer = new window.Peer(hostPeerId, {
                debug: 1,
                config: { iceServers: this.getIceServers() }
            });
            this.peer = peer;

            peer.on('open', () => resolve());

            peer.on('connection', (conn) => {
                this.rtcConns.add(conn);
                conn.on('data', (packet) => this._onPacket(packet, conn));
                conn.on('close', () => {
                    this.rtcConns.delete(conn);
                    for (const [sessionId, c] of this.rtcConnBySession.entries()) {
                        if (c === conn) this._removePeer(sessionId);
                    }
                });
            });

            peer.on('error', (err) => {
                console.error('[CoopNetwork] Host WebRTC error:', err);
                // After a page change the signalling server may still hold the old ID briefly.
                if (err && err.type === 'unavailable-id' && attempt < 6) {
                    try { peer.destroy(); } catch (e) {}
                    this.retryTimeout = setTimeout(() => {
                        this._createRoomWebRTC(attempt + 1).then(resolve, reject);
                    }, 3000);
                    return;
                }
                reject(err);
            });
        });
    }

    _joinRoomWebRTC(maxRetries = 3) {
        return new Promise((resolve, reject) => {
            if (typeof window.Peer === 'undefined') {
                reject(new Error('WebRTC PeerJS library not loaded.'));
                return;
            }
            this._closeTransports(false);
            this.transportMode = 'webrtc';
            const hostPeerId = `fr-coop-v3-${this.roomCode.toLowerCase()}`;

            let attempt = 0;
            let resolved = false;
            let activeTimer = null;

            this.peer = new window.Peer({
                debug: 1,
                config: { iceServers: this.getIceServers() }
            });

            const retryOrFail = (err) => {
                clearTimeout(activeTimer);
                if (resolved) return;
                if (attempt < maxRetries) {
                    this.retryTimeout = setTimeout(tryConnect, 2000);
                } else {
                    resolved = true;
                    reject(err || new Error('Unable to connect to host via WebRTC.'));
                }
            };

            const tryConnect = () => {
                if (resolved || !this.peer || this.peer.destroyed) return;
                attempt++;
                const conn = this.peer.connect(hostPeerId, { reliable: true, serialization: 'json' });
                activeTimer = setTimeout(() => {
                    try { conn.close(); } catch (e) {}
                    retryOrFail();
                }, 15000);

                conn.on('open', () => {
                    clearTimeout(activeTimer);
                    if (resolved) return;
                    resolved = true;
                    this.rtcHostConn = conn;
                    conn.on('data', (packet) => this._onPacket(packet));
                    conn.on('close', () => {
                        if (this.rtcHostConn === conn) {
                            this.rtcHostConn = null;
                            this._hostLost();
                        }
                    });
                    resolve();
                });
                conn.on('error', (err) => retryOrFail(err));
            };

            this.peer.on('open', tryConnect);
            this.peer.on('error', (err) => retryOrFail(err));
        });
    }

    // ==========================================
    // TEARDOWN
    // ==========================================

    _closeTransports(announce) {
        if (announce) {
            try { this._transportSend({ type: 'PEER_LEFT', payload: {} }, 0); } catch (e) {}
        }
        clearTimeout(this.retryTimeout);
        clearInterval(this.keepaliveTimer);
        clearInterval(this.flushTimer);
        clearInterval(this.heartbeatTimer);
        clearInterval(this.joinTimer);
        this.retryTimeout = this.keepaliveTimer = this.flushTimer = this.heartbeatTimer = this.joinTimer = null;
        this.pendingStream.clear();

        if (this.ws) {
            const ws = this.ws;
            this.ws = null;
            try { ws.close(); } catch (e) {}
        }
        if (this.mqttClients) {
            const clients = this.mqttClients;
            this.mqttClients = null;
            clients.forEach(client => {
                try { client.end(false); } catch (e) {}
            });
        }
        this.rtcConns.forEach(conn => { try { conn.close(); } catch (e) {} });
        this.rtcConns.clear();
        this.rtcConnBySession.clear();
        if (this.rtcHostConn) {
            try { this.rtcHostConn.close(); } catch (e) {}
            this.rtcHostConn = null;
        }
        if (this.peer) {
            try { this.peer.destroy(); } catch (e) {}
            this.peer = null;
        }
    }

    disconnect() {
        this._closeTransports(true);
        this.peers.clear();
        this.hostSessionId = null;
        this._lastRoster = null;
        this.isConnected = false;
    }
}

export const coopNet = new CoopNetwork();
