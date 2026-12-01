'use strict';

import { CoopPlayer } from './coopPlayer.js';
import { Lava } from '../bussinessLogic/actors/lava.js';
import { Vector } from '../bussinessLogic/vector.js';
import { Coin } from '../bussinessLogic/actors/coin.js';
import { Spring } from '../bussinessLogic/actors/spring.js';
import { Enemy } from '../bussinessLogic/actors/enemy.js';
import { TrackingEnemy } from '../bussinessLogic/actors/trackingEnemy.js';
import { Turret } from '../bussinessLogic/actors/turret.js';
import { Cannon } from '../bussinessLogic/actors/cannon.js';
import { Laser } from '../bussinessLogic/actors/laser.js';
import { Ladder } from '../bussinessLogic/actors/ladder.js';
import { Shield } from '../bussinessLogic/actors/shield.js';
import { Bullet } from '../bussinessLogic/actors/bullet.js';
import { CannonBall } from '../bussinessLogic/actors/cannonBall.js';
import { Explosion } from '../bussinessLogic/actors/explosion.js';
import { Plate, Gate, PLATE_CHARS, GATE_CHARS } from './coopMechanics.js';

// Player start markers: @ = P1 (host), % = P2, & = P3, $ = P4.
const START_MARKERS = { '@': 1, '%': 2, '&': 3, '$': 4 };
export const ALL_PLAYER_IDS = [1, 2, 3, 4];

var coopActorChars = {
    o: Coin,
    '=': Lava,
    '|': Lava,
    v: Lava,
    s: Spring,
    e: Enemy,
    t: TrackingEnemy,
    'T': Turret,
    'C': Cannon,
    'H': Laser,
    'V': Laser,
    'L': Ladder,
    'l': Ladder,
    'i': Shield,
    'I': Shield,
    'S': Shield,
};

// Moving / dangerous actors simulated ONLY by the host (Player 1) and streamed to the other players.
// Plates are host-driven too: the host knows where every player stands.
const NET_DRIVEN_KINDS = new Set(['lava', 'enemy', 'trackingEnemy', 'turret', 'cannon', 'bullet', 'cannonBall', 'explosion', 'plate']);
// Kinds included in the world snapshot (lasers are only time-synced; joiners run them locally).
const SYNCED_KINDS = new Set([...NET_DRIVEN_KINDS, 'laser']);
const ANGLE_KINDS = new Set(['turret', 'cannon', 'bullet', 'cannonBall']);

function kindOf(actor) {
    return actor.emitterPos ? 'laser' : actor.type;
}

function round2(n) {
    return Math.round(n * 100) / 100;
}

function overlaps(a, b) {
    return a.pos.x + a.size.x > b.pos.x &&
        a.pos.x < b.pos.x + b.size.x &&
        a.pos.y + a.size.y > b.pos.y &&
        a.pos.y < b.pos.y + b.size.y;
}

export class CoopLevel {
    static maxStep = 0.05;
    static REVIVE_SECONDS = 1.5;
    static REVIVE_RANGE = 1.3;

    /**
     * @param {string[]|{map: string[], need?: Object, name?: string, hint?: string}} levelDef
     *        a plan (array of rows) or a squad level object
     * @param {number} localPlayerId 1 = host (authoritative world), 2-4 = joiner (world streamed from host)
     * @param {number[]} roster player numbers taking part (always includes the local player)
     */
    constructor(levelDef, difficulty = 'normal', localPlayerId = 1, roster = [1, 2]) {
        const plan = Array.isArray(levelDef) ? levelDef : levelDef.map;
        this.name = Array.isArray(levelDef) ? null : (levelDef.name || null);
        this.hint = Array.isArray(levelDef) ? null : (levelDef.hint || null);
        this.gateNeed = (!Array.isArray(levelDef) && levelDef.need) || {};
        this.gateGroupAt = new Map();   // grid index -> group letter
        this.gateCells = {};            // group -> [{x, y}]
        this.platesByGroup = {};        // group -> [Plate]
        this.gateState = {};            // group -> {open, pressed, required}
        this._actingActor = null;
        this.reviveProgress = {};       // playerId -> seconds a teammate has spent reviving them
        this.onReviveRemote = null;     // host: called with playerId when a joiner gets revived
        this.localPlayerId = localPlayerId;
        this.isNetClient = localPlayerId !== 1;
        this.onLocalRemove = null; // joiner: called with netId when it picks up / destroys an actor
        this._dynCounter = 0;
        this.localRemoved = new Set();
        this.width = plan[0].length;
        this.height = plan.length;
        this.grid = [];
        this.actors = [];
        this.difficulty = difficulty;
        const startPositions = {};

        const speedMult = difficulty === 'hardcore' ? 1.3 : difficulty === 'easy' ? 0.8 : 1.0;

        for (let y = 0; y < this.height; y++) {
            let line = plan[y];
            let gridLine = [];

            for (let x = 0; x < this.width; x++) {
                let ch = line[x];
                let fieldType = null;

                if (START_MARKERS[ch]) {
                    startPositions[START_MARKERS[ch]] = new Vector(x, y);
                } else if (PLATE_CHARS[ch]) {
                    const plate = new Plate(new Vector(x, y), PLATE_CHARS[ch]);
                    (this.platesByGroup[plate.group] = this.platesByGroup[plate.group] || []).push(plate);
                    this.actors.push(plate);
                } else if (GATE_CHARS[ch]) {
                    const group = GATE_CHARS[ch];
                    fieldType = 'gate';
                    this.gateGroupAt.set(y * this.width + x, group);
                    const cells = (this.gateCells[group] = this.gateCells[group] || []);
                    const gate = new Gate(new Vector(x, y), group);
                    gate.showLabel = cells.length === 0;   // first tile of each gate shows the counter
                    cells.push({ x, y });
                    this.actors.push(gate);
                } else {
                    let Actor = coopActorChars[ch];
                    if (Actor && typeof Actor === 'function') {
                        let actorInstance;
                        if (ch === '=' || ch === '|' || ch === 'v') {
                            actorInstance = new Actor(new Vector(x, y), ch);
                            actorInstance.speed = actorInstance.speed.times(speedMult);
                        } else if (ch === 'e' || ch === 't' || ch === 'T' || ch === 'C') {
                            actorInstance = new Actor(new Vector(x, y), speedMult);
                        } else {
                            actorInstance = new Actor(new Vector(x, y), ch);
                        }
                        this.actors.push(actorInstance);
                    } else if (ch === 'x') {
                        fieldType = 'wall';
                    } else if (ch === '!' || ch === '|' || ch === '=' || ch === 'v') {
                        fieldType = 'lava';
                    }
                }

                gridLine.push(fieldType);
            }

            this.grid.push(gridLine);
        }

        // Fallback spawn positions if not explicitly placed:
        // P2 near P1, P3 next to P1, P4 next to P2.
        if (!startPositions[1]) startPositions[1] = new Vector(2, 2);
        if (!startPositions[2]) startPositions[2] = this._freeSpotNear(startPositions[1], [2, 3, -2, 1, -1]);
        if (!startPositions[3]) startPositions[3] = this._freeSpotNear(startPositions[1], [1, -1, 2, -2, 3]);
        if (!startPositions[4]) startPositions[4] = this._freeSpotNear(startPositions[2], [1, -1, 2, -2, 3]);

        // All four player objects exist; only roster members are in the world.
        this.playersById = new Map();
        ALL_PLAYER_IDS.forEach(id => this.playersById.set(id, new CoopPlayer(startPositions[id], id)));

        // Plan actors get identical IDs on every machine because all build from the same plan.
        this.actors.forEach((actor, i) => { actor.netId = 's' + i; });
        this.staticIds = this.actors.map(a => a.netId);

        this.roster = [];
        this.setRoster(roster);
        this._updateGates();

        this.totalCoins = this.actors.filter(actor => actor.type === 'coin').length;
        this.collectedCoins = 0;
        this.status = null;
        this.finishDelay = null;
    }

    _freeSpotNear(pos, xOffsets) {
        for (const dx of xOffsets) {
            const x = pos.x + dx;
            if (x < 0 || x >= this.width) continue;
            const row = this.grid[pos.y];
            const above = pos.y > 0 ? this.grid[pos.y - 1] : null;
            if (row && !row[x] && (!above || !above[x])) return new Vector(x, pos.y);
        }
        return pos;
    }

    /** Set which players take part. Players keep their state when they stay in the roster. */
    setRoster(ids) {
        const wanted = [...new Set([...(ids || []), this.localPlayerId])]
            .filter(id => this.playersById.has(id))
            .sort((a, b) => a - b);
        if (wanted.join() === this.roster.join()) return false;
        this.roster = wanted;
        this.actors = this.actors.filter(a => a.type !== 'player');
        wanted.forEach(id => this.actors.push(this.playersById.get(id)));
        return true;
    }

    getPlayer(id) {
        return this.playersById.get(id);
    }

    get player1() {
        return this.playersById.get(1);
    }

    get players() {
        return this.roster.map(id => this.playersById.get(id));
    }

    get localPlayer() {
        return this.playersById.get(this.localPlayerId);
    }

    /**
     * Dynamic getter for existing tracking actors (turrets, tracking enemy)
     * Target the first living player
     */
    get player() {
        const alivePlayers = this.players.filter(p => p.isAlive);
        if (alivePlayers.length === 0) return this.localPlayer;
        const from = this._actingActor;
        if (!from || alivePlayers.length === 1) return alivePlayers[0];
        // Turrets, cannons and trackers go after the NEAREST player.
        const cx = from.pos.x + from.size.x / 2;
        const cy = from.pos.y + from.size.y / 2;
        let best = alivePlayers[0];
        let bestDist = Infinity;
        alivePlayers.forEach(p => {
            const dx = p.pos.x + p.size.x / 2 - cx;
            const dy = p.pos.y + p.size.y / 2 - cy;
            const d = dx * dx + dy * dy;
            if (d < bestDist) { bestDist = d; best = p; }
        });
        return best;
    }

    get allPlayersDead() {
        return this.players.length > 0 && this.players.every(p => !p.isAlive);
    }

    isFinished() {
        return this.status != null && this.finishDelay < 0;
    }

    obstacleAt(pos, size) {
        var xStart = Math.floor(pos.x);
        var xEnd = Math.ceil(pos.x + size.x);
        var yStart = Math.floor(pos.y);
        var yEnd = Math.ceil(pos.y + size.y);

        if (xStart < 0 || xEnd > this.width || yStart < 0) return 'wall';
        if (yEnd > this.height) return 'lava';

        for (var y = yStart; y < yEnd; y++) {
            for (var x = xStart; x < xEnd; x++) {
                var fieldType = this.grid[y][x];
                if (fieldType === 'gate') {
                    const state = this.gateState[this.gateGroupAt.get(y * this.width + x)];
                    if (state && state.open) continue;
                    return 'wall';
                }
                if (fieldType) return fieldType;
            }
        }
    }

    /**
     * Gate rule (identical on every machine): open while at least `required` plates of its
     * letter are pressed, where required = min(need, living players - 1). So a gate never needs
     * everyone (someone must walk through), a lone survivor finds every gate open, and a gate
     * never closes on a player standing in it.
     */
    _updateGates() {
        const alive = this.players.filter(p => p.isAlive);
        Object.keys(this.gateCells).forEach(group => {
            const plates = this.platesByGroup[group] || [];
            const need = Math.min(this.gateNeed[group] || plates.length, plates.length);
            const required = Math.max(0, Math.min(need, alive.length - 1));
            const pressed = plates.filter(p => p.pressed).length;
            const occupied = this.gateCells[group].some(c => alive.some(p =>
                p.pos.x + p.size.x > c.x && p.pos.x < c.x + 1 &&
                p.pos.y + p.size.y > c.y && p.pos.y < c.y + 1));
            this.gateState[group] = { open: pressed >= required || occupied, pressed, required };
        });
    }

    _isRemotePlayer(actor) {
        return actor.type === 'player' && actor.playerId !== this.localPlayerId;
    }

    /**
     * Used by hazards (bullets, lasers...) to find what they hit. Hazards never "see" the
     * remote player: that player's own machine decides whether it got hit.
     */
    actorAt(actor) {
        const isHazard = actor.type !== 'player';
        for (var i = 0; i < this.actors.length; i++) {
            var other = this.actors[i];
            if (other == actor) continue;
            // Hazards only ever look for players (and never the remote ones).
            if (isHazard && (other.type !== 'player' || this._isRemotePlayer(other))) continue;
            if (overlaps(actor, other)) return other;
        }
    }

    /**
     * Human towers: the living teammate whose head `me` lands on when moving to `newPos`.
     */
    playerBelow(me, newPos) {
        const oldBottom = me.pos.y + me.size.y;
        const newBottom = newPos.y + me.size.y;
        return this.players.find(o =>
            o !== me && o.isAlive &&
            newPos.x + me.size.x > o.pos.x && newPos.x < o.pos.x + o.size.x &&
            oldBottom <= o.pos.y + 0.05 && newBottom > o.pos.y
        ) || null;
    }

    /**
     * Revive (host only - it knows where everyone is): a living teammate standing next to a
     * downed player for REVIVE_SECONDS brings them back.
     */
    _updateRevives(step) {
        const alive = this.players.filter(p => p.isAlive);
        this.players.forEach(p => {
            if (p.isAlive) {
                delete this.reviveProgress[p.playerId];
                return;
            }
            const cx = p.pos.x + p.size.x / 2;
            const cy = p.pos.y + p.size.y / 2;
            const helped = alive.some(a => {
                const dx = a.pos.x + a.size.x / 2 - cx;
                const dy = a.pos.y + a.size.y / 2 - cy;
                return dx * dx + dy * dy < CoopLevel.REVIVE_RANGE * CoopLevel.REVIVE_RANGE;
            });
            const progress = helped ? (this.reviveProgress[p.playerId] || 0) + step : 0;
            if (progress >= CoopLevel.REVIVE_SECONDS) {
                delete this.reviveProgress[p.playerId];
                if (p.playerId === this.localPlayerId) p.revive();
                else if (this.onReviveRemote) this.onReviveRemote(p.playerId);
            } else if (progress > 0) {
                this.reviveProgress[p.playerId] = progress;
            } else {
                delete this.reviveProgress[p.playerId];
            }
        });
    }

    actorsAt(actor) {
        return this.actors.filter(other => other !== actor && overlaps(actor, other));
    }

    animate(step, localKeys, localPlayerId = this.localPlayerId) {
        const frameStep = step;
        if (this.status != null) this.finishDelay -= step;

        while (step > 0) {
            var thisStep = Math.min(step, CoopLevel.maxStep);

            this._updateGates();
            // Copy: actors may add/remove themselves while acting.
            this.actors.slice().forEach((actor) => {
                if (actor.type === 'player') {
                    // Only the local player is simulated here; the others come from the network.
                    if (actor.playerId === localPlayerId) {
                        actor.act(thisStep, this, localKeys);
                    }
                } else if (this.isNetClient && NET_DRIVEN_KINDS.has(kindOf(actor))) {
                    this._animateNetActor(actor, thisStep);
                } else {
                    this._actingActor = actor;
                    actor.act(thisStep, this);
                    this._actingActor = null;
                }
            });

            step -= thisStep;
        }

        this._updateGates();
        if (!this.isNetClient) this._updateRevives(frameStep);

        // Check if every player is dead
        if (this.allPlayersDead && this.status == null) {
            this.status = 'lost';
            this.finishDelay = 1.2;
        }
    }

    _inBlast(explosion, player) {
        if (explosion.timer >= explosion.duration * 0.6) return false;
        const c = explosion.pos.plus(explosion.size.times(0.5));
        const p = player.pos.plus(player.size.times(0.5));
        const dx = p.x - c.x;
        const dy = p.y - c.y;
        return Math.sqrt(dx * dx + dy * dy) < explosion.blastRadius;
    }

    _removeActor(actor) {
        this.actors = this.actors.filter(other => other != actor);
        if (this.isNetClient && actor && actor.netId) {
            // Don't let the next host snapshot bring it back; tell the host to remove it too.
            this.localRemoved.add(actor.netId);
            if (this.onLocalRemove) this.onLocalRemove(actor.netId);
        }
    }

    playerTouched(type, actor, playerInst) {
        let targetPlayer = playerInst;
        if (!targetPlayer && actor && actor.type === 'player') {
            targetPlayer = actor; // obstacle (grid) contact reported by the player itself
        }
        if (!targetPlayer && actor) {
            // Hazard reported a hit without saying who: it can only be the local player.
            const local = this.localPlayer;
            const hit = type === 'explosion' ? this._inBlast(actor, local) : overlaps(actor, local);
            targetPlayer = hit ? local : null;
        }
        if (!targetPlayer || !targetPlayer.isAlive) return;
        // The remote player's life, shield and pickups are decided on its own machine.
        if (targetPlayer.playerId !== this.localPlayerId) return;

        if (type === 'laserOn') type = 'laser';
        if (type === 'explosion' && actor && actor.blastRadius && !this._inBlast(actor, targetPlayer)) return;

        if (
            type === 'lava' ||
            type === 'enemy' ||
            type === 'trackingEnemy' ||
            type === 'bullet' ||
            type === 'cannonBall' ||
            type === 'explosion' ||
            type === 'laser'
        ) {
            if (targetPlayer.invulnerableTimer > 0) return;

            if (targetPlayer.hasShield) {
                targetPlayer.hasShield = false;
                targetPlayer.invulnerableTimer = 0.8;
                if (type === 'bullet' || type === 'cannonBall') {
                    this._removeActor(actor);
                }
                return;
            }

            // Player takes fatal hit
            targetPlayer.down();

            // Check if EVERY player is now dead
            if (this.allPlayersDead) {
                if (this.status == null) {
                    this.status = 'lost';
                    this.finishDelay = 1.2;
                }
            }

        } else if (type === 'shield') {
            this._removeActor(actor);
            targetPlayer.hasShield = true;

        } else if (type === 'spring') {
            targetPlayer.speed.y = -30;

        } else if (type === 'coin') {
            this._removeActor(actor);
            this.collectedCoins++;
            this._checkWin();
        }
    }

    _checkWin() {
        if (this.status == null && !this.actors.some(act => act.type === 'coin')) {
            this.status = 'won';
            this.finishDelay = 1.2;
        }
    }

    // ==========================================
    // NETWORK WORLD SYNC
    // ==========================================

    /** Host: compact snapshot of every moving / dangerous actor. */
    serializeWorld() {
        const list = [];
        const present = new Set();
        this.actors.forEach(actor => {
            if (actor.type === 'player') return;
            if (!actor.netId) actor.netId = 'd' + (++this._dynCounter);
            present.add(actor.netId);
            const kind = kindOf(actor);
            if (!SYNCED_KINDS.has(kind)) return;
            const entry = [actor.netId, kind, round2(actor.pos.x), round2(actor.pos.y)];
            if (ANGLE_KINDS.has(kind)) entry.push(round2(actor.angle || 0));
            else if (kind === 'laser' || kind === 'explosion') entry.push(round2(actor.timer || 0));
            else if (kind === 'plate') entry.push(actor.pressed ? 1 : 0);
            list.push(entry);
        });
        return {
            a: list,
            g: this.staticIds.filter(id => !present.has(id)) // picked-up coins / shields
        };
    }

    /** Joiner: apply the host's snapshot. */
    applyWorld(snap) {
        if (!snap || !Array.isArray(snap.a)) return;
        const now = performance.now();
        const byId = new Map();
        this.actors.forEach(a => { if (a.netId) byId.set(a.netId, a); });

        const seen = new Set();
        snap.a.forEach(([id, kind, x, y, extra]) => {
            if (this.localRemoved.has(id)) return;
            seen.add(id);
            const target = new Vector(x, y);
            let actor = byId.get(id);

            if (!actor) {
                actor = this._spawnNetActor(kind, target, extra);
                if (!actor) return;
                actor.netId = id;
                // Keep players drawn on top.
                const firstPlayer = this.actors.findIndex(a => a.type === 'player');
                this.actors.splice(firstPlayer < 0 ? this.actors.length : firstPlayer, 0, actor);
                actor._netTarget = target;
                actor._netSnap = target;
                actor._netTime = now;
                actor._netAge = 0;
                actor._netVel = actor.dir ? actor.dir.times(actor.speed) : new Vector(0, 0);
                return;
            }

            if (kind === 'laser') {
                if (Math.abs((actor.timer || 0) - extra) > 0.15) actor.timer = extra;
                return;
            }
            if (kind === 'plate') {
                actor.pressed = !!extra;
                return;
            }

            // Estimate velocity from consecutive snapshots for smooth extrapolation.
            let vel = new Vector(0, 0);
            if (actor._netSnap && actor._netTime) {
                const dt = (now - actor._netTime) / 1000;
                if (dt > 0.005 && dt < 0.5) {
                    vel = target.minus(actor._netSnap).times(1 / dt);
                }
            }
            if (Math.abs(vel.x) + Math.abs(vel.y) > 40) {
                // Teleport (e.g. dripping lava reset): jump straight there.
                vel = new Vector(0, 0);
                actor.pos = target;
            }
            actor._netVel = vel;
            actor._netSnap = target;
            actor._netTarget = target;
            actor._netTime = now;
            actor._netAge = 0;

            if (ANGLE_KINDS.has(kind)) actor.angle = extra;
            if (kind === 'explosion') {
                actor.timer = extra;
                actor.progress = Math.min(extra / actor.duration, 1);
            }
        });

        // Projectiles / explosions the host no longer has.
        this.actors = this.actors.filter(a => a.type === 'player' || !a.netId || a.netId[0] !== 'd' || seen.has(a.netId));

        // Coins / shields picked up on the host.
        if (Array.isArray(snap.g) && snap.g.length) {
            const gone = new Set(snap.g);
            this.actors = this.actors.filter(a => !gone.has(a.netId));
        }
    }

    _spawnNetActor(kind, pos, extra) {
        const dir = new Vector(Math.cos(extra || 0), Math.sin(extra || 0));
        const speedMult = this.difficulty === 'hardcore' ? 1.3 : this.difficulty === 'easy' ? 0.8 : 1.0;
        let actor = null;
        if (kind === 'bullet') actor = new Bullet(pos, dir, speedMult);
        else if (kind === 'cannonBall') actor = new CannonBall(pos, dir, speedMult);
        else if (kind === 'explosion') {
            actor = new Explosion(pos);
            actor.pos = pos;
            actor.timer = extra || 0;
            actor.progress = Math.min(actor.timer / actor.duration, 1);
        }
        return actor;
    }

    /** Joiner: move a host-driven actor toward its latest snapshot (with short extrapolation). */
    _animateNetActor(actor, step) {
        if (actor.type === 'explosion') {
            actor.timer = (actor.timer || 0) + step;
            actor.progress = Math.min(actor.timer / actor.duration, 1);
        }
        if (!actor._netTarget) return;
        actor._netAge = (actor._netAge || 0) + step;
        if (actor._netAge < 0.25 && actor._netVel) {
            actor._netTarget = actor._netTarget.plus(actor._netVel.times(step));
        }
        const d = actor._netTarget.minus(actor.pos);
        if (Math.abs(d.x) + Math.abs(d.y) > 2) {
            actor.pos = actor._netTarget;
        } else {
            actor.pos = actor.pos.plus(d.times(Math.min(1, step * 15)));
        }
    }

    /** Host: a joiner picked up / destroyed an actor on its screen. */
    applyRemoteRemoval(netId) {
        const actor = this.actors.find(a => a.netId === netId);
        if (!actor) return;
        this.actors = this.actors.filter(a => a !== actor);
        if (actor.type === 'coin') {
            this.collectedCoins++;
            this._checkWin();
        }
    }
}
