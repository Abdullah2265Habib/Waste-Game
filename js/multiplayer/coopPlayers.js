'use strict';

/** Display info for each co-op player slot (1 = host). */
export const PLAYER_INFO = {
    1: { label: 'P1', color: 'Blue', hex: '#00E5FF', heart: '💙' },
    2: { label: 'P2', color: 'Orange', hex: '#FF7700', heart: '🧡' },
    3: { label: 'P3', color: 'Purple', hex: '#B76BFF', heart: '💜' },
    4: { label: 'P4', color: 'Pink', hex: '#FF5CC8', heart: '🩷' }
};

export function playerName(id) {
    const info = PLAYER_INFO[id];
    return info ? `Player ${id} (${info.color})` : `Player ${id}`;
}
