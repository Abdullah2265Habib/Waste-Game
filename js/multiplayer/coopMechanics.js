'use strict';

import { Vector } from '../bussinessLogic/vector.js';

/**
 * Squad mechanics: pressure plates (a b d f) open gates with the matching capital letter (A B D F).
 * Plate state is decided by the host (it knows every player's position) and streamed to joiners;
 * gate state is derived from plate state the same way on every machine (see CoopLevel._updateGates).
 */

export const PLATE_CHARS = { a: 'a', b: 'b', d: 'd', f: 'f' };
export const GATE_CHARS = { A: 'a', B: 'b', D: 'd', F: 'f' };

export class Plate {
    constructor(pos, group) {
        this.cell = pos;
        // Thin pad on the floor of its tile, so a player standing in the tile presses it.
        this.pos = pos.plus(new Vector(0.05, 0.8));
        this.size = new Vector(0.9, 0.2);
        this.group = group;
        this.pressed = false;
    }

    get type() {
        return 'plate';
    }

    act(step, level) {
        // Host only (joiners receive `pressed` in the world snapshot).
        this.pressed = level.players.some(p =>
            p.isAlive &&
            p.pos.x + p.size.x > this.cell.x &&
            p.pos.x < this.cell.x + 1 &&
            p.pos.y + p.size.y > this.cell.y + 0.5 &&
            p.pos.y < this.cell.y + 1.05
        );
    }
}

/** Visual for one gate tile. Collision lives in the level grid ('gate' cells). */
export class Gate {
    constructor(pos, group) {
        this.pos = pos;
        this.size = new Vector(1, 1);
        this.group = group;
        this.showLabel = false;
    }

    get type() {
        return 'gate';
    }

    act() {}
}
