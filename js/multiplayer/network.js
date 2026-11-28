'use strict';

/**
 * Universal Multiplayer Network Layer for 2-Player Co-Op.
 *
 * Transport priority in 'auto' mode (both players resolve to the same one):
 *   1. 'relay'  - Dedicated WebSocket relay (server.js / relay_server.py), used when the
 *                 game is served by the relay or a custom relay URL is configured.
 *   2. 'mqtt'   - Public MQTT-over-WebSocket brokers. Zero setup, works from static
 *                 hosting (GitHub Pages) and through any NAT / CGNAT / firewall that
 *                 allows HTTPS, because all traffic goes through the broker.
 *   3. 'webrtc' - PeerJS direct P2P (STUN only). Last resort; fails on symmetric NAT.
 *
 * Mode can be forced with localStorage 'fate_coop_network_mode' = auto | relay | mqtt | webrtc.
 */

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
const MQTT_TOPIC_ROOT = 'fate-runner-coop/v1';
const MQTT_HEARTBEAT_MS = 2000;
const MQTT_PEER_TIMEOUT_MS = 10000;

// High-frequency state packets: only the latest value matters, so they are coalesced
// and flushed at a fixed rate on brokered transports instead of every frame.
const STREAM_TYPES = new Set(['P1_STATE', 'P2_STATE', 'WORLD_SYNC']);
const STREAM_FLUSH_MS = 33; // ~30 Hz

const RELAY_KEEPALIVE_MS = 20000;

function randomId(len = 10) {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < len; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
    return s;
}

export class CoopNetwork {
    constructor() {
        this.peer = null;
        this.connection = null;
        this.ws = null;
        this.mqttClients = null;
        this.heartbeatTimer = null;
        this.mqttSeq = 0;
        this.seenPackets = new Set();
        this.lastBatchSeq = 0;
        this.lastPeerPacketAt = 0;
        this.transportMode = 'relay'; // 'relay' | 'mqtt' | 'webrtc'
        this.isHost = false;
        this.roomCode = null;
        this.peerId = null;
        this.sessionId = randomId();
        this.peerSessionId = null;
        this.listeners = new Map();
        this.isConnected = false;
        this.pingMs = 0;
        this.retryTimeout = null;
        this.keepaliveTimer = null;
        this.flushTimer = null;
        this.joinTimer = null;
        this.pendingStream = new Map();
    }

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

    emit(eventType, data) {
        const cbs = this.listeners.get(eventType);
        if (cbs) {
            cbs.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[CoopNetwork] Error in listener for ${eventType}:`, e);
                }
            });
        }
    }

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

        // Auto-detect if served by the relay server or a hosted domain
        if (typeof window !== 'undefined' && window.location) {
            const proto = window.location.protocol;
            if (proto === 'http:' || proto === 'https:') {
                const wsProto = proto === 'https:' ? 'wss:' : 'ws:';
                return `${wsProto}//${window.location.host}/ws`;
            }
        }
        return 'ws://localhost:8080/ws';
    }

    /** Whether a dedicated relay is worth trying in auto mode. */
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

    _setConnected(value, extra = {}) {
        const changed = this.isConnected !== value;
        this.isConnected = value;
        if (!changed) return;
        if (value) {
            this.emit('connected', { isHost: this.isHost, roomCode: this.roomCode, transport: this.transportMode });
            if (this.isHost) {
                this.emit('PLAYER_JOINED', extra.payload || { playerId: 2, name: 'Player 2 (Orange)' });
            } else {
                this.emit('HOST_ACK', extra.payload || { roomCode: this.roomCode });
            }
        } else {
            if (this.isHost) this.emit('PLAYER_LEFT', { playerId: 2 });
            this.emit('disconnected', {});
        }
    }

    // ==========================================
    // ROOM LIFECYCLE
    // ==========================================

    async createRoom(existingCode = null) {
        this.isHost = true;
        if (existingCode) {
            this.roomCode = existingCode.toUpperCase().trim();
        } else if (!this.roomCode) {
            this.roomCode = this._generateRoomCode();
        }

        const mode = this._getNetworkMode();
        let lastErr = null;

        if (mode === 'relay' || (mode === 'auto' && this._shouldTryRelay())) {
            try {
                const res = await this._openRelay('host', this.roomCode);
                console.log('[CoopNetwork] Hosting via dedicated relay:', res.roomCode);
                return res;
            } catch (err) {
                lastErr = err;
                console.warn('[CoopNetwork] Relay unavailable:', err.message || err);
                if (mode === 'relay') throw err;
            }
        }

        if (mode === 'mqtt' || mode === 'auto') {
            try {
                const res = await this._createRoomMqtt(this.roomCode);
                console.log('[CoopNetwork] Hosting via public MQTT relay:', res.roomCode);
                return res;
            } catch (err) {
                lastErr = err;
                console.warn('[CoopNetwork] MQTT relay unavailable:', err.message || err);
                if (mode === 'mqtt') throw err;
            }
        }

        try {
            return await this._createRoomWebRTC();
        } catch (err) {
            throw lastErr || err;
        }
    }

    /**
     * @param {string} code room code
     * @param {number} maxRetries WebRTC retries
     * @param {{waitForHostMs?: number}} opts waitForHostMs: how long to wait for the host to
     *        appear (use a long value on the game page where the host may load after us).
     */
    async joinRoom(code, maxRetries = 3, opts = {}) {
        this.isHost = false;
        this.roomCode = code.toUpperCase().trim();
        const waitForHostMs = opts.waitForHostMs || 6000;

        const mode = this._getNetworkMode();
        let lastErr = null;

        if (mode === 'relay' || (mode === 'auto' && this._shouldTryRelay())) {
            try {
                const res = await this._openRelay('client', this.roomCode);
                console.log('[CoopNetwork] Joined via dedicated relay:', res.roomCode);
                return res;
            } catch (err) {
                lastErr = err;
                console.warn('[CoopNetwork] Relay join failed:', err.message || err);
                if (mode === 'relay') throw err;
            }
        }

        if (mode === 'mqtt' || mode === 'auto') {
            try {
                const res = await this._joinRoomMqtt(this.roomCode, waitForHostMs);
                console.log('[CoopNetwork] Joined via public MQTT relay:', res.roomCode);
                return res;
            } catch (err) {
                lastErr = err;
                console.warn('[CoopNetwork] MQTT join failed:', err.message || err);
                if (mode === 'mqtt') throw err;
            }
        }

        try {
            return await this._joinRoomWebRTC(maxRetries);
        } catch (err) {
            throw lastErr && /not found/i.test(lastErr.message || '') ? lastErr : err;
        }
    }

    // ==========================================
    // DEDICATED WEBSOCKET RELAY
    // ==========================================

    _openRelay(role, roomCode) {
        return new Promise((resolve, reject) => {
            this.disconnect();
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

            const finish = (err, value) => {
                if (settled) return;
                settled = true;
                clearTimeout(connectTimeout);
                if (err) {
                    try { ws.close(); } catch (e) {}
                    if (this.ws === ws) this.ws = null;
                    reject(err);
                } else {
                    resolve(value);
                }
            };

            const connectTimeout = setTimeout(() => {
                finish(new Error(`Relay Server connection timed out at ${relayUrl}`));
            }, timeoutMs);

            ws.onopen = () => {
                ws.send(JSON.stringify({
                    type: role === 'host' ? 'CREATE_ROOM' : 'JOIN_ROOM',
                    roomCode
                }));
                // Keep idle connections alive through tunnels / proxies that drop idle sockets.
                clearInterval(this.keepaliveTimer);
                this.keepaliveTimer = setInterval(() => {
                    if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({ type: 'PING', payload: { time: performance.now() } }));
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
                const type = msg.type;
                const payload = msg.payload || {};

                switch (type) {
                    case 'ROOM_CREATED':
                        this.peerId = `host-${roomCode}`;
                        finish(null, { roomCode: this.roomCode, peerId: this.peerId });
                        return;
                    case 'PLAYER_JOINED':
                        if (this.isHost) this._setConnected(true, { payload });
                        return;
                    case 'PLAYER_LEFT':
                        if (this.isHost) this._setConnected(false);
                        return;
                    case 'HOST_ACK':
                        // Also arrives again whenever the host reconnects (e.g. lobby -> game page).
                        this.peerId = `client-${roomCode}`;
                        finish(null, { roomCode: this.roomCode, hostId: `host-${roomCode}` });
                        this._setConnected(true, { payload });
                        return;
                    case 'ROOM_NOT_FOUND':
                        finish(new Error(msg.message || 'Room not found. Check code and verify Host is in lobby.'));
                        return;
                    case 'PEER_DISCONNECTED':
                        this._setConnected(false);
                        return;
                    default:
                        this._handleAppPacket(type, payload, msg.time);
                }
            };

            ws.onclose = () => {
                if (this.ws !== ws) return;
                console.warn('[CoopNetwork] Relay server connection closed');
                this.ws = null;
                clearInterval(this.keepaliveTimer);
                this._setConnected(false);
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
    // Connects to every broker at once and publishes through all of them, so the two
    // players can talk as long as ANY broker is reachable by both. Duplicate packets
    // are dropped using per-sender sequence numbers.

    _mqttTopics(roomCode) {
        const base = `${MQTT_TOPIC_ROOT}/${roomCode}`;
        const toHost = `${base}/h`;
        const toClient = `${base}/c`;
        return this.isHost
            ? { inbox: toHost, outbox: toClient }
            : { inbox: toClient, outbox: toHost };
    }

    /** Opens connections to all brokers; resolves once the first one is subscribed. */
    _startMqtt(roomCode) {
        return new Promise((resolve, reject) => {
            if (typeof window.mqtt === 'undefined') {
                reject(new Error('MQTT library not loaded.'));
                return;
            }
            this.disconnect();
            this.transportMode = 'mqtt';
            this.mqttSeq = 0;
            this.seenPackets = new Set();
            this.lastBatchSeq = 0;
            this.lastPeerPacketAt = 0;

            const { inbox } = this._mqttTopics(roomCode);
            const clients = [];
            this.mqttClients = clients;
            let settled = false;
            let failures = 0;

            const giveUp = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                this._closeMqtt(false);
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
                        } else {
                            // A broker came up (or came back): announce ourselves on it too.
                            this._mqttAnnounce();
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
                    const key = `${msg.from}:${msg.seq}`;
                    if (this.seenPackets.has(key)) return;
                    this.seenPackets.add(key);
                    if (this.seenPackets.size > 3000) this.seenPackets.clear();
                    this._handleMqttPacket(msg);
                });

                client.on('error', (err) => {
                    console.warn('[CoopNetwork] MQTT broker issue:', brokerUrl, err && err.message);
                    if (++failures >= MQTT_BROKERS.length * 2) giveUp();
                });
            });

            clearInterval(this.flushTimer);
            this.flushTimer = setInterval(() => this._flushStream(), STREAM_FLUSH_MS);

            // Heartbeat + watchdog: detects a partner that vanished (tab closed, network lost).
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = setInterval(() => {
                this._mqttPublish('HB', {}, 0);
                if (this.isConnected && Date.now() - this.lastPeerPacketAt > MQTT_PEER_TIMEOUT_MS) {
                    console.warn('[CoopNetwork] Partner heartbeat lost');
                    this._setConnected(false);
                }
            }, MQTT_HEARTBEAT_MS);
        });
    }

    _mqttAnnounce() {
        if (this.isHost) {
            this._mqttPublish('HOST_READY', {}, 1);
        } else {
            this._mqttPublish('JOIN', { playerId: 2, name: 'Player 2 (Orange)' }, 1);
        }
    }

    _mqttPublish(type, payload, qos = 0) {
        if (!this.mqttClients || !this.roomCode) return;
        const { outbox } = this._mqttTopics(this.roomCode);
        const data = JSON.stringify({ type, payload, from: this.sessionId, seq: ++this.mqttSeq });
        this.mqttClients.forEach(client => {
            if (!client.connected) return;
            try {
                client.publish(outbox, data, { qos });
            } catch (e) {
                console.warn('[CoopNetwork] MQTT publish error:', e);
            }
        });
    }

    _handleMqttPacket(msg) {
        const { type, payload = {}, from, seq } = msg;

        if (this.isHost) {
            if (type === 'JOIN') {
                const isNewPeer = this.peerSessionId !== from;
                this.peerSessionId = from;
                if (isNewPeer) this.lastBatchSeq = 0;
                this.lastPeerPacketAt = Date.now();
                this._mqttPublish('HOST_ACK', { roomCode: this.roomCode }, 1);
                if (isNewPeer && this.isConnected) {
                    // Player 2 reloaded / moved pages: report a fresh join.
                    this.isConnected = false;
                }
                this._setConnected(true, { payload });
                return;
            }
        } else {
            if (type === 'HOST_ACK') {
                if (this.peerSessionId !== from) this.lastBatchSeq = 0;
                this.peerSessionId = from;
                this.lastPeerPacketAt = Date.now();
                this._setConnected(true, { payload });
                if (this._onHostAck) this._onHostAck();
                return;
            }
            if (type === 'HOST_READY') {
                // Host (re)started its session: ask to join again.
                this._mqttAnnounce();
                return;
            }
        }

        // Everything below must come from the current partner session.
        if (!this.peerSessionId || from !== this.peerSessionId) return;
        this.lastPeerPacketAt = Date.now();

        if (type === 'PEER_LEFT') {
            this.peerSessionId = null;
            this._setConnected(false);
            return;
        }
        if (type === 'HB') {
            // Partner is alive again after a temporary drop.
            if (!this.isConnected) this._setConnected(true);
            return;
        }
        if (type === 'BATCH') {
            // State snapshots: never apply one older than what we already have.
            if (seq <= this.lastBatchSeq) return;
            this.lastBatchSeq = seq;
        }

        this._handleAppPacket(type, payload);
    }

    async _createRoomMqtt(roomCode) {
        await this._startMqtt(roomCode);
        this.peerId = `host-${roomCode}`;
        // Let a Player 2 that is already waiting (game page loaded first) rejoin right away.
        this._mqttAnnounce();
        return { roomCode: this.roomCode, peerId: this.peerId };
    }

    async _joinRoomMqtt(roomCode, waitForHostMs) {
        await this._startMqtt(roomCode);
        this.emit('connecting_attempt', { attempt: 1, maxRetries: 1 });

        const acked = await new Promise((resolve) => {
            let waitTimer = null;
            const done = (ok) => {
                clearInterval(this.joinTimer);
                this.joinTimer = null;
                clearTimeout(waitTimer);
                this._onHostAck = null;
                resolve(ok);
            };
            this._onHostAck = () => done(true);
            this._mqttAnnounce();
            this.joinTimer = setInterval(() => this._mqttAnnounce(), 1000);
            waitTimer = setTimeout(() => done(false), waitForHostMs);
        });

        if (!acked) {
            this._closeMqtt(false);
            throw new Error('Room not found. Check the code and make sure the Host is still in the lobby.');
        }
        this.peerId = `client-${roomCode}`;
        return { roomCode: this.roomCode, hostId: `host-${roomCode}` };
    }

    _closeMqtt(announce) {
        clearInterval(this.flushTimer);
        clearInterval(this.joinTimer);
        clearInterval(this.heartbeatTimer);
        this.flushTimer = null;
        this.joinTimer = null;
        this.heartbeatTimer = null;
        this._onHostAck = null;
        this.pendingStream.clear();
        const clients = this.mqttClients;
        if (!clients) return;
        if (announce) this._mqttPublish('PEER_LEFT', {}, 0);
        this.mqttClients = null;
        clients.forEach(client => {
            try { client.end(false); } catch (e) {}
        });
    }

    // ==========================================
    // WEBRTC PEERJS FALLBACK
    // ==========================================

    _createRoomWebRTC(attempt = 1) {
        return new Promise((resolve, reject) => {
            this.transportMode = 'webrtc';
            const hostPeerId = `fr-coop-v2-${this.roomCode.toLowerCase()}`;

            if (typeof window.Peer === 'undefined') {
                reject(new Error('WebRTC PeerJS library not loaded.'));
                return;
            }

            if (this.peer && !this.peer.destroyed && this.peerId === hostPeerId) {
                resolve({ roomCode: this.roomCode, peerId: this.peerId });
                return;
            }

            this.disconnect();
            this.transportMode = 'webrtc';

            const peer = new window.Peer(hostPeerId, {
                debug: 1,
                config: { iceServers: this.getIceServers() }
            });
            this.peer = peer;

            peer.on('open', (id) => {
                this.peerId = id;
                console.log('[CoopNetwork] Host WebRTC online with ID:', id);
                resolve({ roomCode: this.roomCode, peerId: id });
            });

            peer.on('connection', (conn) => {
                this._attachConnectionDiagnostics(conn);
                this._setupDataChannel(conn);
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
            const hostPeerId = `fr-coop-v2-${this.roomCode.toLowerCase()}`;

            if (typeof window.Peer === 'undefined') {
                reject(new Error('WebRTC PeerJS library not loaded.'));
                return;
            }

            this.disconnect();
            this.transportMode = 'webrtc';

            let attempt = 0;
            let resolved = false;
            let activeTimer = null;

            this.peer = new window.Peer({
                debug: 1,
                config: { iceServers: this.getIceServers() }
            });

            const cleanupTimer = () => {
                if (activeTimer) {
                    clearTimeout(activeTimer);
                    activeTimer = null;
                }
            };

            const tryConnect = () => {
                if (resolved || !this.peer || this.peer.destroyed) return;
                attempt++;
                cleanupTimer();

                this.emit('connecting_attempt', { attempt, maxRetries });

                const conn = this.peer.connect(hostPeerId, {
                    reliable: true,
                    serialization: 'json'
                });

                this._attachConnectionDiagnostics(conn);

                activeTimer = setTimeout(() => {
                    if (resolved) return;
                    try { conn.close(); } catch (e) {}
                    if (attempt < maxRetries) {
                        this.retryTimeout = setTimeout(tryConnect, 2000);
                    } else {
                        reject(new Error('Unable to connect to host across different networks via WebRTC.'));
                    }
                }, 15000);

                conn.on('open', () => {
                    cleanupTimer();
                    if (!resolved) {
                        resolved = true;
                        this._setupDataChannel(conn);
                        resolve({ roomCode: this.roomCode, hostId: hostPeerId });
                    }
                });

                conn.on('error', (err) => {
                    cleanupTimer();
                    if (!resolved && attempt < maxRetries) {
                        this.retryTimeout = setTimeout(tryConnect, 2000);
                    } else if (!resolved) {
                        reject(err);
                    }
                });
            };

            this.peer.on('open', () => {
                this.peerId = this.peer.id;
                tryConnect();
            });

            this.peer.on('error', (err) => {
                cleanupTimer();
                if (!resolved && attempt < maxRetries) {
                    this.retryTimeout = setTimeout(tryConnect, 2000);
                } else if (!resolved) {
                    reject(err);
                }
            });
        });
    }

    _attachConnectionDiagnostics(conn) {
        if (!conn) return;
        const checkPC = () => {
            const pc = conn.peerConnection;
            if (pc && !pc._hasDiagnostics) {
                pc._hasDiagnostics = true;
                pc.addEventListener('iceconnectionstatechange', () => {
                    this.emit('ice_state', pc.iceConnectionState);
                });
            }
        };
        checkPC();
        setTimeout(checkPC, 500);
    }

    _setupDataChannel(conn) {
        if (this.connection && this.connection !== conn) {
            try { this.connection.close(); } catch (e) {}
        }
        this.connection = conn;

        const handleOpen = () => {
            if (this.connection !== conn) return;
            this._setConnected(true);
            if (this.isHost) {
                this.send('HOST_ACK', { roomCode: this.roomCode });
            } else {
                this.send('PLAYER_JOINED', { playerId: 2, name: 'Player 2 (Orange)' });
            }
        };

        if (conn.open) {
            handleOpen();
        } else {
            conn.on('open', handleOpen);
        }

        conn.on('data', (packet) => {
            if (!packet || typeof packet !== 'object') return;
            if (packet.type === 'PLAYER_JOINED' || packet.type === 'HOST_ACK') return; // handshake handled on open
            this._handleAppPacket(packet.type, packet.payload, packet.time);
        });

        conn.on('close', () => {
            if (this.connection === conn) {
                this.connection = null;
                this._setConnected(false);
            }
        });

        conn.on('error', (err) => {
            this.emit('error', err);
        });
    }

    // ==========================================
    // SHARED PACKET HANDLING
    // ==========================================

    _handleAppPacket(type, payload = {}, legacyTime) {
        if (type === 'BATCH') {
            if (Array.isArray(payload)) {
                payload.forEach(p => p && this.emit(p.type, p.payload));
            }
            return;
        }
        if (type === 'PING') {
            this.send('PONG', { time: (payload && payload.time) || legacyTime });
            return;
        }
        if (type === 'PONG') {
            const pingTime = (payload && payload.time) || legacyTime || 0;
            if (pingTime) {
                this.pingMs = Math.max(1, Math.round(performance.now() - pingTime));
                this.emit('ping_updated', this.pingMs);
            }
            return;
        }
        this.emit(type, payload);
    }

    _flushStream() {
        if (this.pendingStream.size === 0) return;
        const batch = [];
        this.pendingStream.forEach((payload, type) => batch.push({ type, payload }));
        this.pendingStream.clear();
        this._mqttPublish('BATCH', batch, 0);
    }

    // ==========================================
    // DATA TRANSMISSION
    // ==========================================

    send(type, payload = {}) {
        if (this.transportMode === 'mqtt' && this.mqttClients) {
            if (STREAM_TYPES.has(type)) {
                this.pendingStream.set(type, payload);
            } else {
                const qos = (type === 'PING' || type === 'PONG') ? 0 : 1;
                this._mqttPublish(type, payload, qos);
            }
        } else if (this.transportMode === 'relay' && this.ws && this.ws.readyState === WebSocket.OPEN) {
            try {
                this.ws.send(JSON.stringify({ type, payload, roomCode: this.roomCode }));
            } catch (e) {
                console.warn('[CoopNetwork] Relay send error:', e);
            }
        } else if (this.connection && this.connection.open) {
            try {
                this.connection.send({ type, payload });
            } catch (e) {
                console.warn('[CoopNetwork] WebRTC send error:', e);
            }
        }
    }

    sendPing() {
        if (this.isConnected) {
            this.send('PING', { time: performance.now() });
        }
    }

    disconnect() {
        if (this.retryTimeout) {
            clearTimeout(this.retryTimeout);
            this.retryTimeout = null;
        }
        clearInterval(this.keepaliveTimer);
        this.keepaliveTimer = null;
        if (this.ws) {
            const ws = this.ws;
            this.ws = null;
            try { ws.close(); } catch (e) {}
        }
        this._closeMqtt(true);
        if (this.connection) {
            try { this.connection.close(); } catch (e) {}
            this.connection = null;
        }
        if (this.peer) {
            try { this.peer.destroy(); } catch (e) {}
            this.peer = null;
        }
        this.peerSessionId = null;
        this.isConnected = false;
    }
}

export const coopNet = new CoopNetwork();
