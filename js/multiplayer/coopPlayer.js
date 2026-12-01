'use strict';

import { Vector } from '../bussinessLogic/vector.js';

/** Quick-chat lines for keys 1-5. */
export const EMOTES = ['HELP!', 'WAIT!', 'GO GO GO!', 'STAND HERE!', 'THANKS!'];
const EMOTE_SECONDS = 2.5;

export class CoopPlayer {
    static playerXSpeed = 10;
    static jumpSpeed = 17;
    static gravity = 30;
    static climbSpeed = 8;

    constructor(pos, playerId = 1) {
        this.playerId = playerId; // 1 = Host (Blue), 2 = Orange, 3 = Purple, 4 = Pink
        this.pos = pos.plus(new Vector(0, -0.5));
        this.size = new Vector(0.5, 1);
        this.speed = new Vector(0, 0);
        this.isCrouched = false;
        this.hasShield = false;
        this.invulnerableTimer = 0;
        this.isAlive = true;
        // Where a downed player waits to be revived (last spot they stood on safely).
        this.lastSafePos = this.pos;
        this.emote = '';
        this.emoteTimer = 0;
    }

    get type() {
        return 'player';
    }

    /** Knocked out: the body stays on the last safe ground so teammates can revive it. */
    down() {
        this.isAlive = false;
        this.hasShield = false;
        this.isCrouched = false;
        this.size = new Vector(0.5, 1);
        this.pos = this.lastSafePos;
        this.speed = new Vector(0, 0);
    }

    revive() {
        if (this.isAlive) return;
        this.isAlive = true;
        this.invulnerableTimer = 2; // grace period after getting back up
        this.speed = new Vector(0, 0);
    }

    setEmote(text) {
        this.emote = text;
        this.emoteTimer = EMOTE_SECONDS;
    }

    _handleCrouch(level, keys) {
        if (!this.isAlive) return;

        if (keys && keys.down) {
            if (!this.isCrouched) {
                this.isCrouched = true;
                this.size = new Vector(0.5, 0.5);
                this.pos = this.pos.plus(new Vector(0, 0.5));
            }
        } else if (this.isCrouched) {
            const standingPos = this.pos.plus(new Vector(0, -0.5));
            const standingSize = new Vector(0.5, 1);
            if (!level.obstacleAt(standingPos, standingSize)) {
                this.isCrouched = false;
                this.pos = standingPos;
                this.size = standingSize;
            }
        }
    }

    _moveX(step, level, keys) {
        if (!this.isAlive) return;
        this.speed.x = 0;
        if (keys && keys.left) this.speed.x -= CoopPlayer.playerXSpeed;
        if (keys && keys.right) this.speed.x += CoopPlayer.playerXSpeed;

        const motion = new Vector(this.speed.x * step, 0);
        const newPos = this.pos.plus(motion);
        const obstacle = level.obstacleAt(newPos, this.size);
        if (obstacle) {
            level.playerTouched(obstacle, this);
        } else {
            this.pos = newPos;
        }
    }

    _isOnLadder(level) {
        return level.actors.some(actor =>
            actor.type === 'ladder' &&
            this.pos.x + this.size.x > actor.pos.x &&
            this.pos.x < actor.pos.x + actor.size.x &&
            this.pos.y + this.size.y > actor.pos.y &&
            this.pos.y < actor.pos.y + actor.size.y
        );
    }

    _moveY(step, level, keys) {
        if (!this.isAlive) return;
        const onLadder = this._isOnLadder(level);

        if (onLadder) {
            this.speed.y = 0;
            if (keys && keys.up) {
                this.speed.y = -CoopPlayer.climbSpeed;
            } else if (keys && keys.down) {
                this.speed.y = CoopPlayer.climbSpeed;
            }

            const motion = new Vector(0, this.speed.y * step);
            const newPos = this.pos.plus(motion);
            const obstacle = level.obstacleAt(newPos, this.size);

            if (obstacle) {
                level.playerTouched(obstacle, this);
            } else {
                this.pos = newPos;
            }
        } else {
            // Gravity pulls player down
            this.speed.y += step * CoopPlayer.gravity;
            const motion = new Vector(0, this.speed.y * step);
            const newPos = this.pos.plus(motion);
            let obstacle = level.obstacleAt(newPos, this.size);
            // Human towers: a falling player lands on a teammate's head.
            if (!obstacle && this.speed.y > 0 && level.playerBelow && level.playerBelow(this, newPos)) {
                obstacle = 'player';
            }

            if (obstacle) {
                if (obstacle !== 'player') level.playerTouched(obstacle, this);
                if (this.isAlive && this.speed.y > 0 && obstacle !== 'lava') {
                    this.lastSafePos = this.pos; // standing on something solid
                }
                if (keys && keys.up && this.speed.y > 0) {
                    this.speed.y = -CoopPlayer.jumpSpeed;
                } else {
                    this.speed.y = 0;
                }
            } else {
                this.pos = newPos;
            }
        }
    }

    act(step, level, keys) {
        if (this.invulnerableTimer > 0) {
            this.invulnerableTimer = Math.max(0, this.invulnerableTimer - step);
        }
        if (this.emoteTimer > 0) {
            this.emoteTimer = Math.max(0, this.emoteTimer - step);
            if (this.emoteTimer === 0) this.emote = '';
        }

        // Downed: lie still and wait for a teammate.
        if (!this.isAlive) return;

        const onLadder = this._isOnLadder(level);
        if (!onLadder) {
            this._handleCrouch(level, keys);
        } else if (this.isCrouched) {
            const standingPos = this.pos.plus(new Vector(0, -0.5));
            const standingSize = new Vector(0.5, 1);
            if (!level.obstacleAt(standingPos, standingSize)) {
                this.isCrouched = false;
                this.pos = standingPos;
                this.size = standingSize;
            }
        }

        this._moveX(step, level, keys);
        this._moveY(step, level, keys);

        // Check every overlapping actor (the other player standing nearby must not
        // hide a hazard or coin underneath).
        const touching = level.actorsAt ? level.actorsAt(this) : [level.actorAt(this)].filter(Boolean);
        for (const other of touching) {
            if (other.type === 'player') continue;
            level.playerTouched(other.type, other, this);
            if (!this.isAlive) break;
        }
    }

    serialize() {
        return {
            id: this.playerId,
            x: Number(this.pos.x.toFixed(3)),
            y: Number(this.pos.y.toFixed(3)),
            vx: Number(this.speed.x.toFixed(2)),
            vy: Number(this.speed.y.toFixed(2)),
            crouch: this.isCrouched,
            shield: this.hasShield,
            invuln: this.invulnerableTimer > 0,
            alive: this.isAlive,
            em: this.emoteTimer > 0 ? this.emote : ''
        };
    }

    deserialize(data) {
        if (!data) return;
        this.pos = new Vector(data.x, data.y);
        this.speed = new Vector(data.vx, data.vy);
        this.isCrouched = data.crouch;
        this.hasShield = data.shield;
        this.isAlive = data.alive;
        this.invulnerableTimer = data.invuln ? 0.1 : 0;
        this.emote = data.em || '';
        if (data.crouch) {
            this.size = new Vector(0.5, 0.5);
        } else {
            this.size = new Vector(0.5, 1);
        }
    }
}
