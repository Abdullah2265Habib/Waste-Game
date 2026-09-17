'use strict';

/**
 * Universal WebRTC Network Layer for 2-Player Co-Op.
 * - Works on ALL networks: same Wi-Fi (LAN), different Wi-Fi, mobile 4G/5G, and Internet (WAN).
 * - Multi-STUN (Google, Twilio, Mozilla) for direct P2P hole-punching.
 * - Free OpenRelay TURN servers for symmetric NAT / carrier firewalls.
 * - Clean connection lifecycle preventing overlapping/stale connections.
 */

const ICE_SERVERS = [
    // Public STUN servers for direct P2P
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },

    // Free OpenRelay TURN servers for cross-network / symmetric NAT traversal
    {
        urls: [
            'turn:openrelay.metered.ca:80',
            'turn:openrelay.metered.ca:443',
            'turn:openrelay.metered.ca:443?transport=tcp'
        ],
        username: 'openrelayproject',
        credential: 'openrelayproject'
    }
];

export class CoopNetwork {
    constructor() {
        this.peer = null;
        this.connection = null;
        this.isHost = false;
        this.roomCode = null;
        this.peerId = null;
        this.listeners = new Map();
        this.isConnected = false;
        this.pingMs = 0;
        this.retryTimeout = null;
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

    _generateRoomCode() {
        const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
        let code = '';
        for (let i = 0; i < 6; i++) {
            code += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return code;
    }

    createRoom(existingCode = null) {
        return new Promise((resolve, reject) => {
            this.isHost = true;
            if (existingCode) {
                this.roomCode = existingCode.toUpperCase().trim();
            } else if (!this.roomCode) {
                this.roomCode = this._generateRoomCode();
            }

            const hostPeerId = `fr-coop-v2-${this.roomCode.toLowerCase()}`;

            if (typeof window.Peer === 'undefined') {
                reject(new Error('WebRTC PeerJS library not loaded.'));
                return;
            }

            // Reuse existing active peer if already open
            if (this.peer && !this.peer.destroyed && this.peerId === hostPeerId) {
                console.log('[CoopNetwork] Host peer already active with ID:', hostPeerId);
                resolve({ roomCode: this.roomCode, peerId: this.peerId });
                return;
            }

            this.disconnect();

            console.log('[CoopNetwork] Creating host peer:', hostPeerId);

            this.peer = new window.Peer(hostPeerId, {
                debug: 1,
                config: {
                    iceServers: ICE_SERVERS
                }
            });

            this.peer.on('open', (id) => {
                this.peerId = id;
                console.log('[CoopNetwork] Host online with ID:', id, 'Room:', this.roomCode);
                resolve({ roomCode: this.roomCode, peerId: id });
            });

            this.peer.on('connection', (conn) => {
                console.log('[CoopNetwork] Host received incoming connection from peer:', conn.peer);
                this._setupDataChannel(conn);
            });

            this.peer.on('error', (err) => {
                console.error('[CoopNetwork] Host peer error:', err);
                reject(err);
            });
        });
    }

    joinRoom(code, maxRetries = 5) {
        return new Promise((resolve, reject) => {
            this.isHost = false;
            this.roomCode = code.toUpperCase().trim();
            const hostPeerId = `fr-coop-v2-${this.roomCode.toLowerCase()}`;

            if (typeof window.Peer === 'undefined') {
                reject(new Error('WebRTC PeerJS library not loaded.'));
                return;
            }

            this.disconnect();

            let attempt = 0;
            let resolved = false;
            let activeTimer = null;

            this.peer = new window.Peer({
                debug: 1,
                config: {
                    iceServers: ICE_SERVERS
                }
            });

            const cleanupAttemptTimer = () => {
                if (activeTimer) {
                    clearTimeout(activeTimer);
                    activeTimer = null;
                }
            };

            const tryConnect = () => {
                if (resolved || !this.peer || this.peer.destroyed) return;
                attempt++;
                cleanupAttemptTimer();

                console.log(`[CoopNetwork] Connecting to host: ${hostPeerId} (Attempt ${attempt}/${maxRetries})...`);

                const conn = this.peer.connect(hostPeerId, {
                    reliable: true,
                    serialization: 'json'
                });

                // WebRTC ICE connection timeout - allow adequate time (10s) for cross-network candidate gathering
                activeTimer = setTimeout(() => {
                    if (resolved) return;
                    console.warn(`[CoopNetwork] Connection attempt ${attempt} timed out.`);
                    try { conn.close(); } catch (e) {}

                    if (attempt < maxRetries && !resolved) {
                        this.retryTimeout = setTimeout(tryConnect, 1500);
                    } else if (!resolved) {
                        reject(new Error('Unable to connect to host across network. Please verify the code and ensure Host is in the lobby.'));
                    }
                }, 10000);

                conn.on('open', () => {
                    cleanupAttemptTimer();
                    if (!resolved) {
                        resolved = true;
                        console.log('[CoopNetwork] Connected to host over WebRTC DataChannel!');
                        this._setupDataChannel(conn);
                        resolve({ roomCode: this.roomCode, hostId: hostPeerId });
                    }
                });

                conn.on('error', (err) => {
                    console.warn('[CoopNetwork] Connection error:', err);
                    cleanupAttemptTimer();
                    if (!resolved && attempt < maxRetries) {
                        this.retryTimeout = setTimeout(tryConnect, 1500);
                    } else if (!resolved) {
                        reject(err);
                    }
                });

                conn.on('close', () => {
                    if (!resolved) {
                        console.warn('[CoopNetwork] Connection closed before opening.');
                        cleanupAttemptTimer();
                        if (attempt < maxRetries) {
                            this.retryTimeout = setTimeout(tryConnect, 1500);
                        }
                    }
                });
            };

            this.peer.on('open', () => {
                this.peerId = this.peer.id;
                tryConnect();
            });

            this.peer.on('error', (err) => {
                console.error('[CoopNetwork] Client peer error:', err);
                cleanupAttemptTimer();

                if (err.type === 'peer-unavailable') {
                    // Host not yet registered with signaling server, retry if early attempt
                    if (!resolved && attempt < 2) {
                        this.retryTimeout = setTimeout(tryConnect, 1500);
                        return;
                    }
                    if (!resolved) {
                        reject(new Error('Host room not found. Please verify the code and ensure Host is in the lobby.'));
                    }
                } else if (!resolved && attempt < maxRetries) {
                    this.retryTimeout = setTimeout(tryConnect, 1500);
                } else if (!resolved) {
                    reject(err);
                }
            });
        });
    }

    _setupDataChannel(conn) {
        if (this.connection && this.connection !== conn) {
            try { this.connection.close(); } catch (e) {}
        }

        this.connection = conn;

        const handleChannelOpen = () => {
            if (this.connection !== conn) return;
            this.isConnected = true;
            console.log(`[CoopNetwork] DataChannel OPEN and ACTIVE (isHost: ${this.isHost})`);
            this.emit('connected', { isHost: this.isHost, roomCode: this.roomCode });

            if (this.isHost) {
                this.emit('PLAYER_JOINED', { playerId: 2, name: 'Player 2 (Orange)' });
                this.send('HOST_ACK', { roomCode: this.roomCode });
            } else {
                this.send('PLAYER_JOINED', { playerId: 2, name: 'Player 2 (Orange)' });
            }
        };

        if (conn.open) {
            handleChannelOpen();
        } else {
            conn.on('open', handleChannelOpen);
        }

        conn.on('data', (packet) => {
            if (!packet || typeof packet !== 'object') return;

            if (packet.type === 'PING') {
                this.send('PONG', { time: packet.time });
                return;
            }
            if (packet.type === 'PONG') {
                this.pingMs = Math.round(performance.now() - packet.time);
                this.emit('ping_updated', this.pingMs);
                return;
            }

            if (packet.type === 'PLAYER_JOINED') {
                console.log('[CoopNetwork] Host received PLAYER_JOINED from peer');
                if (this.isHost) {
                    this.emit('PLAYER_JOINED', packet.payload || { playerId: 2 });
                    this.send('HOST_ACK', { roomCode: this.roomCode });
                }
                return;
            }

            if (packet.type === 'HOST_ACK') {
                console.log('[CoopNetwork] Client received HOST_ACK from host');
                this.emit('HOST_ACK', packet.payload);
                return;
            }

            this.emit(packet.type, packet.payload);
        });

        conn.on('close', () => {
            console.warn('[CoopNetwork] DataChannel closed');
            if (this.connection === conn) {
                this.connection = null;
                this.isConnected = false;
                this.emit('disconnected', {});
                if (this.isHost) {
                    this.emit('PLAYER_LEFT', { playerId: 2 });
                }
            }
        });

        conn.on('error', (err) => {
            console.error('[CoopNetwork] DataChannel error:', err);
            this.emit('error', err);
        });
    }

    send(type, payload = {}) {
        if (this.connection && this.connection.open) {
            try {
                this.connection.send({ type, payload });
            } catch (e) {
                console.warn('[CoopNetwork] Send error:', e);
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
        if (this.connection) {
            try { this.connection.close(); } catch (e) {}
            this.connection = null;
        }
        if (this.peer) {
            try { this.peer.destroy(); } catch (e) {}
            this.peer = null;
        }
        this.isConnected = false;
    }
}

export const coopNet = new CoopNetwork();
