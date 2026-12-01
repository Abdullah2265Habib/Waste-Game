'use strict';

const STORAGE_KEY = 'fateRunner_coop_data';

export const CoopStorage = {
    getDefaultData() {
        return {
            roomCode: '',
            isHost: false,
            currentLevel: 0,
            maxLevelCleared: 0,
            squadLevel: 0,          // progress in the 3-4 player Squad pack
            squadMaxCleared: 0,
            totalCoinsCollected: 0,
            totalDeaths: 0,
            lastPlayed: new Date().toISOString(),
            status: 'in_progress'
        };
    },

    getData() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return this.getDefaultData();
            const parsed = JSON.parse(raw);
            return { ...this.getDefaultData(), ...parsed };
        } catch (e) {
            console.error('[CoopStorage] Failed to read data:', e);
            return this.getDefaultData();
        }
    },

    saveData(data) {
        try {
            const updated = {
                ...this.getData(),
                ...data,
                lastPlayed: new Date().toISOString()
            };
            localStorage.setItem(STORAGE_KEY, JSON.stringify(updated, null, 2));
            return updated;
        } catch (e) {
            console.error('[CoopStorage] Failed to save data:', e);
        }
    },

    /** Level to resume from for a pack ('duo' | 'squad'). */
    getLevel(pack = 'duo') {
        const data = this.getData();
        return (pack === 'squad' ? data.squadLevel : data.currentLevel) || 0;
    },

    recordLevelCleared(levelIndex, coinsInLevel = 0, pack = 'duo') {
        const current = this.getData();
        const nextLevel = levelIndex + 1;
        const updatedCoins = (current.totalCoinsCollected || 0) + coinsInLevel;
        const progress = pack === 'squad'
            ? { squadLevel: nextLevel, squadMaxCleared: Math.max(current.squadMaxCleared || 0, nextLevel) }
            : { currentLevel: nextLevel, maxLevelCleared: Math.max(current.maxLevelCleared, nextLevel) };

        return this.saveData({
            ...progress,
            totalCoinsCollected: updatedCoins,
            status: 'level_cleared'
        });
    },

    recordBothDiedReset(pack = 'duo') {
        const current = this.getData();
        return this.saveData({
            // Squad retries the same level; classic goes back to level 1.
            ...(pack === 'squad' ? {} : { currentLevel: 0 }),
            totalDeaths: (current.totalDeaths || 0) + 1,
            status: 'both_died_reset_level_1'
        });
    },

    resetAll() {
        const defaultData = this.getDefaultData();
        localStorage.setItem(STORAGE_KEY, JSON.stringify(defaultData, null, 2));
        return defaultData;
    }
};
