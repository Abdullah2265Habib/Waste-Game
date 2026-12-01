'use strict';

import { LEVELS_COOP } from './coopLevelsData.js';
import { AnimationRunner } from '../frontEndRendering/animation.js';
import { KeyTracker } from '../bussinessLogic/keyTracker.js';
import { CoopDOMDisplay } from './coopDisplay.js';
import { CoopLevel } from './coopLevel.js';
import { CoopStorage } from './coopStorage.js';
import { coopNet } from './network.js';

const WORLD_SYNC_INTERVAL_MS = 50; // 20 Hz world snapshots from host

class CoopGameManager {
    constructor() {
        const urlParams = new URLSearchParams(window.location.search);
        this.isHost = urlParams.get('host') === 'true';
        this.roomCode = (urlParams.get('room') || '').toUpperCase().trim();
        this.currentLevelIndex = parseInt(urlParams.get('level') || '0', 10);
        this.localPlayerId = this.isHost ? 1 : 2;
        this.difficulty = localStorage.getItem('fateRunnerDifficulty') || 'normal';

        this.level = null;
        this.display = null;
        this.keyTracker = new KeyTracker();
        this.isRunning = false;

        this._setupHUDMeta();
        this._initNetworkAndStart();
    }

    _setupHUDMeta() {
        const roomBadge = document.getElementById('hudRoomCode');
        if (roomBadge) roomBadge.textContent = `ROOM: ${this.roomCode}`;

        const roleBadge = document.getElementById('hudRole');
        if (roleBadge) {
            roleBadge.textContent = this.isHost ? 'HOST (BLUE) - CONNECTING...' : 'PLAYER 2 (ORANGE) - CONNECTING...';
            roleBadge.className = `hud-item role-badge ${this.isHost ? 'role-host' : 'role-p2'}`;
        }
    }

    async _initNetworkAndStart() {
        if (!this.roomCode) {
            alert('Missing Room Code. Returning to lobby.');
            window.location.href = 'coopLobby.html';
            return;
        }

        this._bindNetworkEvents();
        this._startLevel(this.currentLevelIndex);

        try {
            if (this.isHost) {
                await coopNet.createRoom(this.roomCode);
            } else {
                // Host may still be loading its game page, so wait longer than in the lobby.
                await coopNet.joinRoom(this.roomCode, 3, { waitForHostMs: 30000 });
            }
        } catch (e) {
            console.warn('[CoopGameManager] Network connect notice:', e);
            this._showDisconnectModal(true);
        }
    }

    _bindNetworkEvents() {
        coopNet.on('connected', () => {
            console.log('[CoopGameManager] Partner connected via', coopNet.transportMode);
            this._showDisconnectModal(false);
            const roleBadge = document.getElementById('hudRole');
            if (roleBadge) {
                roleBadge.textContent = this.isHost ? 'HOST (BLUE) - ONLINE' : 'PLAYER 2 (ORANGE) - ONLINE';
            }
        });

        // Ping tracker
        setInterval(() => coopNet.sendPing(), 1000);
        coopNet.on('ping_updated', (ping) => {
            const pingElem = document.getElementById('hudPing');
            if (pingElem) pingElem.textContent = `📶 ${ping}ms`;
        });

        if (this.isHost) {
            // Host receives Orange Player 2's direct position and state
            coopNet.on('P2_STATE', (state) => {
                if (this.level && this.level.player2 && state) {
                    this.level.player2.deserialize(state);
                }
            });

            // Player 2 picked up a coin / shield (or its shield destroyed a projectile).
            coopNet.on('P2_REMOVE', (data) => {
                if (this.level && data && data.id && data.lv === this.currentLevelIndex) {
                    this.level.applyRemoteRemoval(data.id);
                }
            });
        } else {
            // Player 2 receives Host Player 1's direct position and state
            coopNet.on('P1_STATE', (state) => {
                if (this.level && this.level.player1 && state) {
                    this.level.player1.deserialize(state);
                }
            });

            // Player 2 receives World state (coins, game status)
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

            coopNet.on('RESET_TO_LEVEL_1', () => {
                alert('⚠️ Both players died! Game resetting to Level 1.');
                this.currentLevelIndex = 0;
                this._startLevel(0);
            });
        }

        coopNet.on('disconnected', () => {
            const roleBadge = document.getElementById('hudRole');
            if (roleBadge) roleBadge.textContent = this.isHost ? 'HOST (BLUE) - RECONNECTING...' : 'PLAYER 2 (ORANGE) - RECONNECTING...';
            // Short drops are normal (lobby -> game page switch, mobile network hiccups);
            // only show the modal if the partner does not come back.
            clearTimeout(this._disconnectTimer);
            this._disconnectTimer = setTimeout(() => {
                if (!coopNet.isConnected) this._showDisconnectModal(true);
            }, 10000);
        });
    }

    _showDisconnectModal(show) {
        if (!show) clearTimeout(this._disconnectTimer);
        const overlay = document.getElementById('disconnectModal');
        if (overlay) overlay.classList.toggle('active', show);
        if (show) {
            const roleBadge = document.getElementById('hudRole');
            if (roleBadge) roleBadge.textContent = 'DISCONNECTED';
        }
    }

    _startLevel(index) {
        if (this.display) {
            this.display.clear();
        }

        if (index >= LEVELS_COOP.length) {
            alert('🏆 VICTORY! You and your partner have conquered all Co-Op levels!');
            CoopStorage.recordLevelCleared(index - 1, 0);
            window.location.href = 'coopLobby.html';
            return;
        }

        this.level = new CoopLevel(LEVELS_COOP[index], this.difficulty, this.localPlayerId);
        if (!this.isHost) {
            const levelIndex = index;
            this.level.onLocalRemove = (id) => coopNet.send('P2_REMOVE', { id, lv: levelIndex });
        }
        this.lastWorldSyncAt = 0;
        this.display = new CoopDOMDisplay(
            document.body,
            this.level,
            index,
            LEVELS_COOP.length,
            this.localPlayerId
        );

        this.isRunning = true;

        const frameStep = (step) => {
            if (!this.isRunning) return false;

            const myKeys = {
                left: !!this.keyTracker.keys.left,
                right: !!this.keyTracker.keys.right,
                up: !!this.keyTracker.keys.up,
                down: !!this.keyTracker.keys.down
            };

            if (this.isHost) {
                // Host runs local physics for Player 1 and world hazards
                this.level.animate(step, myKeys, 1);
                this.display.drawFrame();

                // Broadcast Player 1 state and World state
                if (coopNet.isConnected && this.level.player1) {
                    coopNet.send('P1_STATE', this.level.player1.serialize());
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
                // Player 2 runs local physics for Player 2 and world hazards
                this.level.animate(step, myKeys, 2);
                this.display.drawFrame();

                // Send Player 2 position and movement to Host
                if (coopNet.isConnected && this.level.player2) {
                    coopNet.send('P2_STATE', this.level.player2.serialize());
                }

                if (this.level.isFinished()) {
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
            CoopStorage.recordBothDiedReset();
            coopNet.send('RESET_TO_LEVEL_1', {});
            alert('💀 Both players perished! Resetting to Level 1.');
            this.currentLevelIndex = 0;
            this._startLevel(0);

        } else if (status === 'won') {
            CoopStorage.recordLevelCleared(this.currentLevelIndex, this.level.collectedCoins);
            this.currentLevelIndex++;
            coopNet.send('LEVEL_CHANGE', { levelIndex: this.currentLevelIndex });
            this._startLevel(this.currentLevelIndex);
        }
    }
}

window.addEventListener('load', () => {
    new CoopGameManager();
});
