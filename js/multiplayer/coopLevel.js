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

var coopActorChars = {
    '@': 'p1_start',
    '%': 'p2_start',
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

// Moving / dangerous actors simulated ONLY by the host (Player 1) and streamed to Player 2.
const NET_DRIVEN_KINDS = new Set(['lava', 'enemy', 'trackingEnemy', 'turret', 'cannon', 'bullet', 'cannonBall', 'explosion']);
// Kinds included in the world snapshot (lasers are only time-synced; Player 2 runs them locally).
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

    /**
     * @param {number} localPlayerId 1 = host (authoritative world), 2 = Player 2 (world streamed from host)
     */
    constructor(plan, difficulty = 'normal', localPlayerId = 1) {
        this.localPlayerId = localPlayerId;
        this.isNetClient = localPlayerId === 2;
        this.onLocalRemove = null; // Player 2: called with netId when it picks up / destroys an actor
        this._dynCounter = 0;
        this.localRemoved = new Set();
        this.width = plan[0].length;
        this.height = plan.length;
        this.grid = [];
        this.actors = [];
        this.difficulty = difficulty;
        this.p1StartPos = null;
        this.p2StartPos = null;

        const speedMult = difficulty === 'hardcore' ? 1.3 : difficulty === 'easy' ? 0.8 : 1.0;

        for (let y = 0; y < this.height; y++) {
            let line = plan[y];
            let gridLine = [];

            for (let x = 0; x < this.width; x++) {
                let ch = line[x];
                let fieldType = null;

                if (ch === '@') {
                    this.p1StartPos = new Vector(x, y);
                } else if (ch === '%') {
                    this.p2StartPos = new Vector(x, y);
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

        // Fallback spawn positions if not explicitly placed
        if (!this.p1StartPos) this.p1StartPos = new Vector(2, 2);
        if (!this.p2StartPos) this.p2StartPos = this.p1StartPos.plus(new Vector(2, 0));

        this.player1 = new CoopPlayer(this.p1StartPos, 1);
        this.player2 = new CoopPlayer(this.p2StartPos, 2);

        // Plan actors get identical IDs on both machines because both build from the same plan.
        this.actors.forEach((actor, i) => { actor.netId = 's' + i; });
        this.staticIds = this.actors.map(a => a.netId);

        this.actors.push(this.player1);
        this.actors.push(this.player2);

        this.totalCoins = this.actors.filter(actor => actor.type === 'coin').length;
        this.collectedCoins = 0;
        this.status = null;
        this.finishDelay = null;
    }

    get players() {
        return [this.player1, this.player2];
    }

    get localPlayer() {
        return this.localPlayerId === 2 ? this.player2 : this.player1;
    }

    /**
     * Dynamic getter for existing tracking actors (turrets, tracking enemy)
     * Target the first living player
     */
    get player() {
        const alivePlayers = this.players.filter(p => p.isAlive);
        if (alivePlayers.length === 0) return this.player1;
        return alivePlayers[0];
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
                if (fieldType) return fieldType;
            }
        }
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
            if (isHazard && this._isRemotePlayer(other)) continue;
            if (overlaps(actor, other)) return other;
        }
    }

    actorsAt(actor) {
        return this.actors.filter(other => other !== actor && overlaps(actor, other));
    }

    animate(step, localKeys, localPlayerId = this.localPlayerId) {
        if (this.status != null) this.finishDelay -= step;

        while (step > 0) {
            var thisStep = Math.min(step, CoopLevel.maxStep);

            // Copy: actors may add/remove themselves while acting.
            this.actors.slice().forEach((actor) => {
                if (actor === this.player1) {
                    if (localPlayerId === 1) {
                        actor.act(thisStep, this, localKeys);
                    }
                } else if (actor === this.player2) {
                    if (localPlayerId === 2) {
                        actor.act(thisStep, this, localKeys);
                    }
                } else if (this.isNetClient && NET_DRIVEN_KINDS.has(kindOf(actor))) {
                    this._animateNetActor(actor, thisStep);
                } else {
                    actor.act(thisStep, this);
                }
            });

            step -= thisStep;
        }

        // Check if both players are dead
        if (!this.player1.isAlive && !this.player2.isAlive && this.status == null) {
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
            targetPlayer.isAlive = false;

            // Check if BOTH are now dead
            if (!this.player1.isAlive && !this.player2.isAlive) {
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
            list.push(entry);
        });
        return {
            a: list,
            g: this.staticIds.filter(id => !present.has(id)) // picked-up coins / shields
        };
    }

    /** Player 2: apply the host's snapshot. */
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
                this.actors.splice(this.actors.indexOf(this.player1), 0, actor);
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

    /** Player 2: move a host-driven actor toward its latest snapshot (with short extrapolation). */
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

    /** Host: Player 2 picked up / destroyed an actor on its screen. */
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
