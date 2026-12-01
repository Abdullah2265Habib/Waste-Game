'use strict';

import { LEVELS_COOP } from './coopLevelsData.js';
import { LEVELS_SQUAD } from './coopSquadLevelsData.js';
import { AnimationRunner } from '../frontEndRendering/animation.js';
import { KeyTracker } from '../bussinessLogic/keyTracker.js';
import { CoopDOMDisplay } from './coopDisplay.js';
import { CoopLevel } from './coopLevel.js';
import { CoopStorage } from './coopStorage.js';
import { PLAYER_INFO } from './coopPlayers.js';
import { EMOTES } from './coopPlayer.js';
import { coopNet, MAX_PLAYERS } from './network.js';

const WORLD_SYNC_INTERVAL_MS = 50; // 20 Hz world snapshots from host

function parseRoster(text) {
    const ids = String(text || '')
        .split(',')
        .map(n => parseInt(n, 10))
        .filter(n => n >= 1 && n <= MAX_PLAYERS);
    return [...new Set(ids)];
}

class CoopGameManager {
    constructor() {
        const urlParams = new URLSearchParams(window.location.search);
        this.isHost = urlParams.get('host') === 'true';
        this.roomCode = (urlParams.get('room') || '').toUpperCase().trim();
        this.currentLevelIndex = parseInt(urlParams.get('level') || '0', 10);
        // Level pack: 'duo' (classic 2-player levels) or 'squad' (built for 3-4 players).
        this.pack = urlParams.get('pack') === 'squad' ? 'squad' : 'duo';
        this.levels = this.pack === 'squad' ? LEVELS_SQUAD : LEVELS_COOP;
        const pid = parseInt(urlParams.get('pid') || '2', 10);
        this.localPlayerId = this.isHost ? 1 : (pid >= 2 && pid <= MAX_PLAYERS ? pid : 2);
        // Players expected from the lobby, so everyone appears immediately.
        this.roster = parseRoster(urlParams.get('players'));
        if (!this.roster.includes(1)) this.roster.push(1);
        if (!this.roster.includes(this.localPlayerId)) this.roster.push(this.localPlayerId);
        this.difficulty = localStorage.getItem('fateRunnerDifficulty') || 'normal';

        this.level = null;
        this.display = null;
        this.keyTracker = new KeyTracker();
        this.isRunning = false;
        this.runId = 0;

        this._setupHUDMeta('CONNECTING...');
        this._initNetworkAndStart();
    }

    _roleText() {
        const info = PLAYER_INFO[this.localPlayerId];
        return this.isHost ? 'HOST (BLUE)' : `${info.label} (${info.color.toUpperCase()})`;
    }

    _setupHUDMeta(state) {
        const roomBadge = document.getElementById('hudRoomCode');
        if (roomBadge) roomBadge.textContent = `ROOM: ${this.roomCode}`;

        const roleBadge = document.getElementById('hudRole');
        if (roleBadge) {
            roleBadge.textContent = `${this._roleText()} - ${state}`;
            roleBadge.className = `hud-item role-badge role-p${this.localPlayerId}`;
        }
    }

    async _initNetworkAndStart() {
        if (!this.roomCode) {
            alert('Missing Room Code. Returning to lobby.');
            window.location.href = 'coopLobby.html';
            return;
        }

        this._bindNetworkEvents();
        this._bindEmoteKeys();
        this._startLevel(this.currentLevelIndex);

        try {
            if (this.isHost) {
                await coopNet.createRoom(this.roomCode);
            } else {
                // Host may still be loading its game page, so wait longer than in the lobby.
                await coopNet.joinRoom(this.roomCode, 3, { waitForHostMs: 30000, playerId: this.localPlayerId });
            }
        } catch (e) {
            console.warn('[CoopGameManager] Network connect notice:', e);
            this._showDisconnectModal(true, e && e.code === 'ROOM_FULL' ? e.message : null);
        }
    }

    _applyRoster(roster) {
        if (!Array.isArray(roster)) return;
        this.roster = roster.slice();
        if (this.level) this.level.setRoster(this.roster);
    }

    _bindEmoteKeys() {
        window.addEventListener('keydown', (event) => {
            if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
            const n = parseInt(event.key, 10);
            if (!(n >= 1 && n <= EMOTES.length) || !this.level) return;
            this.level.localPlayer.setEmote(EMOTES[n - 1]);
        });
    }

    _bindNetworkEvents() {
        coopNet.on('connected', (info) => {
            console.log('[CoopGameManager] Connected via', coopNet.transportMode);
            this._showDisconnectModal(false);
            // The host may hand us a different slot than the lobby did (e.g. it was taken).
            if (!this.isHost && info && info.playerId && info.playerId !== this.localPlayerId) {
                this.localPlayerId = info.playerId;
                this._startLevel(this.currentLevelIndex);
            }
            this._setupHUDMeta('ONLINE');
        });

        // Ping tracker
        setInterval(() => coopNet.sendPing(), 1000);
        coopNet.on('ping_updated', (ping) => {
            const pingElem = document.getElementById('hudPing');
            if (pingElem) pingElem.textContent = `📶 ${ping}ms`;
        });

        if (this.isHost) {
            coopNet.on('PLAYER_JOINED', (data, meta) => {
                this._applyRoster(coopNet.getRoster());
                coopNet.broadcastRoster();
                // Someone joining from the lobby while we're in-game: send them straight in.
                coopNet.sendTo(meta.from, 'START_GAME', {
                    roomCode: this.roomCode,
                    level: this.currentLevelIndex,
                    pack: this.pack,
                    players: coopNet.getRoster()
                });
                this._toast(`${PLAYER_INFO[data.playerId].label} joined`);
            });

            coopNet.on('PLAYER_LEFT', (data) => {
                this._applyRoster(coopNet.getRoster());
                coopNet.broadcastRoster();
                this._toast(`${PLAYER_INFO[data.playerId].label} left the game`);
            });

            // A joiner's own position and state.
            coopNet.on('PLAYER_STATE', (state, meta) => {
                if (!this.level || !state || !meta.playerId) return;
                if (state.lv !== undefined && state.lv !== this.currentLevelIndex) return;
                if (!this.level.roster.includes(meta.playerId)) this._applyRoster(coopNet.getRoster());
                const player = this.level.getPlayer(meta.playerId);
                if (player) player.deserialize(state);
            });

            // A joiner picked up a coin / shield (or its shield destroyed a projectile).
            coopNet.on('REMOVE', (data) => {
                if (this.level && data && data.id && data.lv === this.currentLevelIndex) {
                    this.level.applyRemoteRemoval(data.id);
                }
            });
        } else {
            coopNet.on('roster', (roster) => this._applyRoster(roster));

            // Every other player's position and state, relayed by the host.
            coopNet.on('PLAYERS_STATE', (data) => {
                if (!this.level || !data || data.lv !== this.currentLevelIndex) return;
                if (Array.isArray(data.roster)) this._applyRoster(data.roster);
                (data.players || []).forEach(state => {
                    if (!state || state.id === this.localPlayerId) return;
                    const player = this.level.getPlayer(state.id);
                    if (player) player.deserialize(state);
                });
                // Revive progress is timed by the host.
                this.level.reviveProgress = data.rv || {};
            });

            // A teammate finished reviving us.
            coopNet.on('REVIVE', (data) => {
                if (!this.level || !data || data.lv !== this.currentLevelIndex) return;
                if (data.playerId === this.localPlayerId && !this.level.localPlayer.isAlive) {
                    this.level.localPlayer.revive();
                    this._toast('You were revived! 💚');
                }
            });

            // World state (hazards, coins, game status)
            coopNet.on('WORLD_SYNC', (data) => {
                if (!this.level || !data) return;
                // Ignore snapshots from a different level (in flight during a level change).
                if (data.lv !== undefined && data.lv !== this.currentLevelIndex) return;
                this.level.collectedCoins = data.coins;
                if (data.status) this.level.status = data.status;
                if (data.world) this.level.applyWorld(data.world);
            });

            coopNet.on('LEVEL_CHANGE', (data) => {
                this.currentLevelIndex = data.levelIndex;
                this._startLevel(this.currentLevelIndex);
            });

            coopNet.on('RESET_TO_LEVEL_1', (data) => {
                const index = data && Number.isInteger(data.levelIndex) ? data.levelIndex : 0;
                alert(index === 0 ? '⚠️ Everyone went down! Back to Level 1.' : `⚠️ Everyone went down! Retrying level ${index + 1}.`);
                this.currentLevelIndex = index;
                this._startLevel(index);
            });
        }

        coopNet.on('disconnected', () => {
            this._setupHUDMeta('RECONNECTING...');
            // Short drops are normal (lobby -> game page switch, mobile network hiccups);
            // only show the modal if nobody comes back.
            clearTimeout(this._disconnectTimer);
            this._disconnectTimer = setTimeout(() => {
                if (!coopNet.isConnected) this._showDisconnectModal(true);
            }, 10000);
        });
    }

    _toast(text, durationMs = 3000, isHint = false) {
        let box = document.getElementById('coopToast');
        if (!box) {
            box = document.createElement('div');
            box.id = 'coopToast';
            box.className = 'coop-toast';
            box.setAttribute('role', 'status');
            document.body.appendChild(box);
        }
        box.textContent = text;
        box.classList.toggle('hint', isHint);
        box.classList.add('visible');
        clearTimeout(this._toastTimer);
        this._toastTimer = setTimeout(() => box.classList.remove('visible'), durationMs);
    }

    _showDisconnectModal(show, message = null) {
        if (!show) clearTimeout(this._disconnectTimer);
        const overlay = document.getElementById('disconnectModal');
        if (overlay) overlay.classList.toggle('active', show);
        if (!show) return;

        const title = document.getElementById('disconnectTitle');
        const text = document.getElementById('disconnectText');
        if (title) title.textContent = this.isHost ? 'Everyone Left' : 'Host Disconnected';
        if (text) {
            text.textContent = message || (this.isHost
                ? 'All other players left the session or lost their connection.'
                : 'The host left the game session or the network connection was lost.');
        }
        const roleBadge = document.getElementById('hudRole');
        if (roleBadge) roleBadge.textContent = 'DISCONNECTED';
    }

    _startLevel(index) {
        // Stop the previous frame loop before starting a new one.
        this.isRunning = false;
        const runId = ++this.runId;

        if (this.display) {
            this.display.clear();
            this.display = null;
        }

        if (index >= this.levels.length) {
            alert(`🏆 VICTORY! Your team has conquered all ${this.pack === 'squad' ? 'Squad' : 'Co-Op'} levels!`);
            CoopStorage.recordLevelCleared(index - 1, 0, this.pack);
            window.location.href = 'coopLobby.html';
            return;
        }

        this.level = new CoopLevel(this.levels[index], this.difficulty, this.localPlayerId, this.roster);
        this.level.packLabel = this.pack === 'squad' ? 'Squad Level' : 'Co-Op Level';
        const levelIndex = index;
        if (!this.isHost) {
            this.level.onLocalRemove = (id) => coopNet.send('REMOVE', { id, lv: levelIndex });
        } else {
            this.level.onReviveRemote = (playerId) => {
                coopNet.send('REVIVE', { playerId, lv: levelIndex });
                this._toast(`${PLAYER_INFO[playerId].label} is back on their feet!`);
            };
        }
        this.lastWorldSyncAt = 0;
        this.display = new CoopDOMDisplay(
            document.body,
            this.level,
            index,
            this.levels.length,
            this.localPlayerId
        );

        if (this.level.hint) {
            this._toast(`${this.level.name}: ${this.level.hint}`, 8000, true);
        }

        this.isRunning = true;

        const frameStep = (step) => {
            if (!this.isRunning || runId !== this.runId) return false;

            const myKeys = {
                left: !!this.keyTracker.keys.left,
                right: !!this.keyTracker.keys.right,
                up: !!this.keyTracker.keys.up,
                down: !!this.keyTracker.keys.down
            };

            // Everyone simulates only their own player; the host also runs the world.
            this.level.animate(step, myKeys, this.localPlayerId);
            this.display.drawFrame();

            if (this.isHost) {
                if (coopNet.isConnected) {
                    // Every player's state, so joiners see each other too.
                    coopNet.send('PLAYERS_STATE', {
                        lv: this.currentLevelIndex,
                        roster: this.level.roster,
                        rv: this.level.reviveProgress,
                        players: this.level.players.map(p => p.serialize())
                    });
                    // Host is the single source of truth for lava, enemies, bullets, etc.
                    const now = performance.now();
                    if (now - this.lastWorldSyncAt >= WORLD_SYNC_INTERVAL_MS) {
                        this.lastWorldSyncAt = now;
                        coopNet.send('WORLD_SYNC', {
                            lv: this.currentLevelIndex,
                            coins: this.level.collectedCoins,
                            status: this.level.status,
                            world: this.level.serializeWorld()
                        });
                    }
                }

                if (this.level.isFinished()) {
                    this.isRunning = false;
                    this.display.clear();
                    this._handleLevelEnd(this.level.status);
                    return false;
                }
            } else {
                if (coopNet.isConnected) {
                    const state = this.level.localPlayer.serialize();
                    state.lv = this.currentLevelIndex;
                    coopNet.send('PLAYER_STATE', state);
                }

                if (this.level.isFinished()) {
                    // Wait for the host's LEVEL_CHANGE / RESET_TO_LEVEL_1.
                    this.isRunning = false;
                    this.display.clear();
                    return false;
                }
            }
        };

        AnimationRunner.run(frameStep);
    }

    _handleLevelEnd(status) {
        if (status === 'lost') {
            // Squad levels are hard: retry the same level. Classic keeps its back-to-level-1 rule.
            const retryIndex = this.pack === 'squad' ? this.currentLevelIndex : 0;
            CoopStorage.recordBothDiedReset(this.pack);
            coopNet.send('RESET_TO_LEVEL_1', { levelIndex: retryIndex });
            alert(retryIndex === 0 ? '💀 Everyone went down! Back to Level 1.' : `💀 Everyone went down! Retrying level ${retryIndex + 1}.`);
            this.currentLevelIndex = retryIndex;
            this._startLevel(retryIndex);

        } else if (status === 'won') {
            CoopStorage.recordLevelCleared(this.currentLevelIndex, this.level.collectedCoins, this.pack);
            this.currentLevelIndex++;
            coopNet.send('LEVEL_CHANGE', { levelIndex: this.currentLevelIndex });
            this._startLevel(this.currentLevelIndex);
        }
    }
}

window.addEventListener('load', () => {
    new CoopGameManager();
});
