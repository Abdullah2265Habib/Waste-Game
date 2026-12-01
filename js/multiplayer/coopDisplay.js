'use strict';

import { PLAYER_INFO } from './coopPlayers.js';
import { CoopLevel } from './coopLevel.js';

export class CoopDOMDisplay {
    static scale = 15;

    static element(name, className) {
        const elem = document.createElement(name);
        if (className) elem.className = className;
        return elem;
    }

    constructor(parent, level, currentLevelIndex = 0, totalLevels = 4, localPlayerId = 1) {
        this.level = level;
        this.currentLevelIndex = currentLevelIndex;
        this.totalLevels = totalLevels;
        this.localPlayerId = localPlayerId;
        this.wrap = parent.appendChild(CoopDOMDisplay.element('div', 'game coop-game'));
        this.actorLayer = null;
        this.wrap.style.position = 'relative';

        this._setupHUD();
        this.wrap.appendChild(this._drawBackground());
        this.drawFrame();
    }

    _setupHUD() {
        const hudLevel = document.getElementById('hudLevel');
        if (hudLevel) {
            const name = this.level.name ? `: ${this.level.name}` : '';
            hudLevel.textContent = `${this.level.packLabel || 'Co-Op Level'} ${this.currentLevelIndex + 1} / ${this.totalLevels}${name}`;
        }

        this._updateCoinsDisplay();
        this._updatePlayerStatusDisplay();
    }

    _updateCoinsDisplay() {
        const hudCoins = document.getElementById('hudCoins');
        if (hudCoins) {
            hudCoins.textContent = `🪙 ${this.level.collectedCoins} / ${this.level.totalCoins}`;
        }
    }

    _updatePlayerStatusDisplay() {
        const container = document.getElementById('hudPlayers');
        if (!container) return;
        const html = this.level.players.map(p => {
            const info = PLAYER_INFO[p.playerId] || { label: `P${p.playerId}`, heart: '💚' };
            const name = p.playerId === 1 ? `${info.label} (Host)` : info.label;
            const you = p.playerId === this.localPlayerId ? ' <span class="you-tag">YOU</span>' : '';
            let state;
            if (!p.isAlive) state = `💀 <span class="status-dead">DOWN - REVIVE!</span>`;
            else if (p.hasShield) state = `🛡️ <span class="status-shield">SHIELD</span>`;
            else state = `${info.heart} <span class="status-alive">ALIVE</span>`;
            return `<span class="hud-player"><span class="badge-tag tag-p${p.playerId}">${name}</span>${you} ${state}</span>`;
        }).join('');
        // Only touch the DOM when something changed (this runs every frame).
        if (html !== this._lastStatusHtml) {
            this._lastStatusHtml = html;
            container.innerHTML = html;
        }
    }

    _drawBackground() {
        const table = CoopDOMDisplay.element('table', 'background');
        table.style.width = this.level.width * CoopDOMDisplay.scale + 'px';
        table.style.height = this.level.height * CoopDOMDisplay.scale + 'px';

        this.level.grid.forEach(row => {
            const rowElement = table.appendChild(CoopDOMDisplay.element('tr'));
            rowElement.style.height = CoopDOMDisplay.scale + 'px';
            row.forEach(type => {
                rowElement.appendChild(CoopDOMDisplay.element('td', type));
            });
        });

        return table;
    }

    _drawActors() {
        const wrap = CoopDOMDisplay.element('div');

        this.level.actors.forEach(actor => {
            const rect = wrap.appendChild(CoopDOMDisplay.element('div', 'actor ' + actor.type));
            rect.style.width = actor.size.x * CoopDOMDisplay.scale + 'px';
            rect.style.height = actor.size.y * CoopDOMDisplay.scale + 'px';
            rect.style.left = actor.pos.x * CoopDOMDisplay.scale + 'px';
            rect.style.top = actor.pos.y * CoopDOMDisplay.scale + 'px';

            if (actor.type === 'player') {
                rect.classList.add(`player-p${actor.playerId}`);

                if (!actor.isAlive) {
                    rect.classList.add('player-dead');
                    // Revive meter: fills while a teammate stands next to the body.
                    const progress = (this.level.reviveProgress[actor.playerId] || 0) / CoopLevel.REVIVE_SECONDS;
                    const meter = rect.appendChild(CoopDOMDisplay.element('div', 'revive-meter'));
                    const fill = meter.appendChild(CoopDOMDisplay.element('div', 'revive-fill'));
                    fill.style.width = `${Math.min(100, Math.round(progress * 100))}%`;
                }
                if (actor.emote) {
                    const bubble = rect.appendChild(CoopDOMDisplay.element('div', `emote-bubble tag-p${actor.playerId}`));
                    bubble.textContent = actor.emote;
                }
                if (actor.hasShield) {
                    rect.classList.add('has-shield');
                }
                if (actor.invulnerableTimer > 0) {
                    rect.classList.add('invulnerable');
                }

                // Overhead Player Tag
                const info = PLAYER_INFO[actor.playerId];
                const tag = rect.appendChild(CoopDOMDisplay.element('div', `player-tag tag-p${actor.playerId}`));
                tag.textContent = actor.playerId === this.localPlayerId
                    ? `${info.label} (YOU)`
                    : `${info.label} (${info.color.toUpperCase()})`;

            } else if (actor.type === 'plate') {
                rect.classList.add(`group-${actor.group}`);
                if (actor.pressed) rect.classList.add('pressed');
            } else if (actor.type === 'gate') {
                const state = this.level.gateState[actor.group] || { open: false, pressed: 0, required: 0 };
                rect.classList.add(`group-${actor.group}`, state.open ? 'gate-open' : 'gate-closed');
                if (actor.showLabel) {
                    const label = rect.appendChild(CoopDOMDisplay.element('div', 'gate-label'));
                    label.textContent = state.open ? `${actor.group.toUpperCase()} ✓` : `${actor.group.toUpperCase()} ${state.pressed}/${state.required}`;
                }
            } else if (actor.type === 'turret') {
                const barrel = rect.appendChild(CoopDOMDisplay.element('div', 'turret-barrel'));
                barrel.style.transform = `rotate(${actor.angle}rad)`;
            } else if (actor.type === 'cannon') {
                const barrel = rect.appendChild(CoopDOMDisplay.element('div', 'cannon-barrel'));
                barrel.style.transform = `rotate(${actor.angle}rad)`;
            } else if (actor.type === 'bullet' && actor.angle !== undefined) {
                rect.style.transform = `rotate(${actor.angle}rad)`;
            } else if (actor.type === 'cannonBall' && actor.angle !== undefined) {
                rect.style.transform = `rotate(${actor.angle}rad)`;
            } else if (actor.type === 'explosion') {
                const scale = actor.progress !== undefined ? actor.progress : 1;
                const opacity = 1 - (actor.progress || 0);
                rect.style.transform = `scale(${0.3 + scale * 0.7})`;
                rect.style.opacity = Math.max(0.1, opacity);
            } else if (actor.emitterPos) {
                rect.classList.add('laser-beam', `laser-${actor.axis}`);
                const emitter = wrap.appendChild(CoopDOMDisplay.element('div', `actor laser-emitter laser-${actor.axis} ${actor.state}`));
                emitter.style.width = CoopDOMDisplay.scale + 'px';
                emitter.style.height = CoopDOMDisplay.scale + 'px';
                emitter.style.left = actor.emitterPos.x * CoopDOMDisplay.scale + 'px';
                emitter.style.top = actor.emitterPos.y * CoopDOMDisplay.scale + 'px';
                emitter.appendChild(CoopDOMDisplay.element('div', 'laser-nozzle'));
                emitter.appendChild(CoopDOMDisplay.element('div', 'laser-barrel'));

                if (actor.beamPos && actor.beamSize) {
                    rect.style.width = actor.beamSize.x * CoopDOMDisplay.scale + 'px';
                    rect.style.height = actor.beamSize.y * CoopDOMDisplay.scale + 'px';
                    rect.style.left = actor.beamPos.x * CoopDOMDisplay.scale + 'px';
                    rect.style.top = actor.beamPos.y * CoopDOMDisplay.scale + 'px';
                }

                if (actor.state === 'off') {
                    rect.style.display = 'none';
                } else {
                    rect.style.display = 'block';
                    rect.appendChild(CoopDOMDisplay.element('div', 'laser-energy-flow'));
                }
            }
        });

        return wrap;
    }

    drawFrame() {
        if (this.actorLayer) {
            this.wrap.removeChild(this.actorLayer);
        }
        this.actorLayer = this.wrap.appendChild(this._drawActors());
        this.wrap.className = 'game coop-game ' + (this.level.status || '');
        this._updateCoinsDisplay();
        this._updatePlayerStatusDisplay();
        this._scrollCamera();
    }

    _scrollCamera() {
        const width = this.wrap.clientWidth;
        const height = this.wrap.clientHeight;
        const margin = width / 3;

        const left = this.wrap.scrollLeft;
        const right = left + width;
        const top = this.wrap.scrollTop;
        const bottom = top + height;

        // Follow local player or centroid between alive players
        const myPlayer = this.level.localPlayer;
        let focalPlayer = myPlayer && myPlayer.isAlive ? myPlayer : this.level.player;

        if (!focalPlayer) return;
        const center = focalPlayer.pos.plus(focalPlayer.size.times(0.5)).times(CoopDOMDisplay.scale);

        if (center.x < left + margin) {
            this.wrap.scrollLeft = center.x - margin;
        } else if (center.x > right - margin) {
            this.wrap.scrollLeft = center.x + margin - width;
        }

        if (center.y < top + margin) {
            this.wrap.scrollTop = center.y - margin;
        } else if (center.y > bottom - margin) {
            this.wrap.scrollTop = center.y + margin - height;
        }
    }

    clear() {
        if (this.wrap && this.wrap.parentNode) {
            this.wrap.parentNode.removeChild(this.wrap);
        }
    }
}
