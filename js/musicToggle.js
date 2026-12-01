/**
 * Music mute button shared by every page that plays music.
 * - Adds a speaker button in the top-right corner (also toggled with the M key).
 * - The choice is remembered across pages and visits.
 * - Exposes window.FateMusic = { isMuted(), setMuted(bool), toggle() } for page scripts.
 */
(function () {
    'use strict';

    var STORAGE_KEY = 'fate_music_muted';
    var muted = false;
    try {
        muted = localStorage.getItem(STORAGE_KEY) === '1';
    } catch (e) { /* storage unavailable: default to unmuted */ }

    var button = null;

    function applyToAudio() {
        var audios = document.querySelectorAll('audio');
        for (var i = 0; i < audios.length; i++) {
            audios[i].muted = muted;
        }
    }

    function updateButton() {
        if (!button) return;
        button.textContent = muted ? '🔇' : '🔊';
        button.setAttribute('aria-pressed', muted ? 'true' : 'false');
        button.setAttribute('aria-label', muted ? 'Unmute music' : 'Mute music');
        button.title = (muted ? 'Unmute music' : 'Mute music') + ' (M)';
    }

    function setMuted(value) {
        muted = !!value;
        try {
            localStorage.setItem(STORAGE_KEY, muted ? '1' : '0');
        } catch (e) { /* ignore */ }
        applyToAudio();
        updateButton();
    }

    function createButton() {
        var style = document.createElement('style');
        style.textContent =
            '.music-toggle{position:fixed;top:15px;right:15px;z-index:2500;width:46px;height:46px;' +
            'border-radius:50%;border:2px solid #36FF01;background:rgba(10,25,10,0.9);color:#fff;' +
            'font-size:1.3rem;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;' +
            'transition:transform 0.15s ease,background 0.15s ease;}' +
            '.music-toggle:hover{background:rgba(41,108,2,0.95);transform:scale(1.06);}' +
            '.music-toggle:focus-visible{outline:3px solid #fff;outline-offset:2px;}' +
            '.music-toggle[aria-pressed="true"]{border-color:#888;}';
        document.head.appendChild(style);

        button = document.createElement('button');
        button.type = 'button';
        button.className = 'music-toggle';
        button.addEventListener('click', function () {
            setMuted(!muted);
            // Don't keep focus: Space / Enter are game controls.
            button.blur();
        });
        document.body.appendChild(button);
        updateButton();
    }

    function init() {
        createButton();
        applyToAudio();
        // Pages start their music on load; keep it silent if the player muted it.
        // (Never auto-unmute here: browsers stop muted-autoplay audio that gets unmuted
        // without a user gesture.)
        var audios = document.querySelectorAll('audio');
        for (var i = 0; i < audios.length; i++) {
            audios[i].addEventListener('play', function () {
                if (muted) this.muted = true;
            });
        }
    }

    document.addEventListener('keydown', function (event) {
        var target = event.target;
        var tag = target && target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || (target && target.isContentEditable)) return;
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === 'm' || event.key === 'M') {
            setMuted(!muted);
        }
    });

    window.FateMusic = {
        isMuted: function () { return muted; },
        setMuted: setMuted,
        toggle: function () { setMuted(!muted); }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
