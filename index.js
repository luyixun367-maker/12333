(function () {
    'use strict';

    if (window.__stReplySoundInitialized) {
        return;
    }
    window.__stReplySoundInitialized = true;

    const EXT_KEY = 'st_reply_sound';
    const STORAGE_KEY = 'st_reply_sound_settings_v1';
    const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB
    const DEDUP_WINDOW_MS = 1500;

    const DEFAULT_SETTINGS = {
        enabled: true,
        preset: 'chime',
        volume: 0.7,
        replayOnReturn: true,
        iosKeepAlive: false,
        customAudioDataUrl: '',
        customAudioUrl: '',
        customAudioName: '',
    };

    const KEEP_ALIVE_STATUS_MAP = {
        off: { text: '未开启', cls: 'st-rs-badge-off' },
        running: { text: '保活运行中', cls: 'st-rs-badge-running' },
        waiting_gesture: { text: '待触碰页面激活', cls: 'st-rs-badge-waiting' },
        interrupted: { text: '已暂停（切回/触碰自动恢复）', cls: 'st-rs-badge-interrupted' },
    };

    let settings = { ...DEFAULT_SETTINGS };
    let audioCtx = null;
    let customAudioEl = null;
    let keepAliveAudioEl = null;
    let keepAliveBlobUrl = null;
    let keepAliveState = 'off';
    let manualStopKeepAlive = false;

    let isGenerating = false;
    let wasAborted = false;
    let lastNotifiedKey = '';
    let lastRingAt = 0;
    let pendingReturnReplay = false;
    let hiddenSince = 0;

    function getSTContext() {
        try {
            return window.SillyTavern?.getContext?.() || null;
        } catch {
            return null;
        }
    }

    function clamp(num, min, max) {
        const n = Number(num);
        if (Number.isNaN(n)) return min;
        return Math.min(max, Math.max(min, n));
    }

    function loadSettings() {
        let localData = {};
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (raw) {
                localData = JSON.parse(raw) || {};
            }
        } catch {
            localData = {};
        }

        const ctx = getSTContext();
        const extStore = ctx?.extensionSettings || null;
        const remoteData = (extStore && extStore[EXT_KEY] && typeof extStore[EXT_KEY] === 'object')
            ? extStore[EXT_KEY]
            : {};

        settings = {
            ...DEFAULT_SETTINGS,
            ...localData,
            ...remoteData,
        };
        settings.volume = clamp(settings.volume, 0, 1);

        if (extStore) {
            extStore[EXT_KEY] = settings;
        }
    }

    function saveSettings() {
        const ctx = getSTContext();
        if (ctx?.extensionSettings) {
            ctx.extensionSettings[EXT_KEY] = settings;
            try {
                ctx.saveSettingsDebounced?.();
            } catch {
                // ignore
            }
        }
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
        } catch {
            // QuotaExceededError when custom DataURL is large; save without DataURL as fallback
            try {
                const lite = { ...settings, customAudioDataUrl: '' };
                localStorage.setItem(STORAGE_KEY, JSON.stringify(lite));
            } catch {
                // ignore
            }
        }
    }

    // ==================== Web Audio Synthesis Engine ====================

    function ensureAudioContext() {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        if (!audioCtx) {
            audioCtx = new AudioCtx();
        }
        return audioCtx;
    }

    async function unlockAudioContext() {
        const ctx = ensureAudioContext();
        if (!ctx) return false;
        if (ctx.state === 'suspended') {
            try {
                await ctx.resume();
            } catch {
                return false;
            }
        }
        return ctx.state === 'running';
    }

    function scheduleTone(ctx, opts) {
        const now = ctx.currentTime + (opts.startOffset || 0);
        const duration = opts.duration || 0.25;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();

        osc.type = opts.type || 'sine';
        osc.frequency.setValueAtTime(opts.freqStart, now);
        if (opts.freqEnd && opts.freqEnd !== opts.freqStart) {
            osc.frequency.exponentialRampToValueAtTime(opts.freqEnd, now + duration * 0.75);
        }

        const peak = Math.max(0.0005, opts.peakGain || 0.2);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(peak, now + Math.min(0.015, duration * 0.2));
        gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

        osc.connect(gain);
        gain.connect(ctx.destination);

        osc.start(now);
        osc.stop(now + duration + 0.02);
    }

    async function playSynthesizedPreset(preset, volume) {
        const ctx = ensureAudioContext();
        if (!ctx) return false;

        if (ctx.state === 'suspended') {
            try {
                await ctx.resume();
            } catch {
                return false;
            }
        }
        if (ctx.state !== 'running') {
            return false;
        }

        const vol = clamp(volume, 0, 1);
        if (vol <= 0.001) return true;

        switch (preset) {
            case 'bell': {
                scheduleTone(ctx, { type: 'sine', freqStart: 587.33, startOffset: 0, duration: 0.55, peakGain: vol * 0.32 });
                scheduleTone(ctx, { type: 'sine', freqStart: 880.0, startOffset: 0.01, duration: 0.48, peakGain: vol * 0.2 });
                scheduleTone(ctx, { type: 'triangle', freqStart: 1174.66, startOffset: 0.02, duration: 0.38, peakGain: vol * 0.12 });
                break;
            }
            case 'drop': {
                scheduleTone(ctx, { type: 'sine', freqStart: 460, freqEnd: 1320, startOffset: 0, duration: 0.16, peakGain: vol * 0.36 });
                scheduleTone(ctx, { type: 'sine', freqStart: 880, freqEnd: 1520, startOffset: 0.11, duration: 0.14, peakGain: vol * 0.22 });
                break;
            }
            case 'chord': {
                scheduleTone(ctx, { type: 'sine', freqStart: 523.25, startOffset: 0, duration: 0.42, peakGain: vol * 0.26 });
                scheduleTone(ctx, { type: 'sine', freqStart: 659.25, startOffset: 0.07, duration: 0.42, peakGain: vol * 0.24 });
                scheduleTone(ctx, { type: 'triangle', freqStart: 783.99, startOffset: 0.14, duration: 0.48, peakGain: vol * 0.22 });
                break;
            }
            case 'chime':
            default: {
                scheduleTone(ctx, { type: 'sine', freqStart: 1318.51, startOffset: 0, duration: 0.34, peakGain: vol * 0.28 });
                scheduleTone(ctx, { type: 'triangle', freqStart: 1975.53, startOffset: 0.09, duration: 0.42, peakGain: vol * 0.22 });
                break;
            }
        }
        return true;
    }

    function ensureCustomAudioElement() {
        if (!customAudioEl) {
            customAudioEl = document.createElement('audio');
            customAudioEl.preload = 'auto';
            customAudioEl.playsInline = true;
            customAudioEl.setAttribute('playsinline', '');
            customAudioEl.setAttribute('webkit-playsinline', '');
        }
        return customAudioEl;
    }

    async function playCustomAudio(volume) {
        const src = (settings.customAudioDataUrl || settings.customAudioUrl || '').trim();
        if (!src) {
            return false;
        }
        const el = ensureCustomAudioElement();
        if (el.src !== src) {
            el.src = src;
        }
        el.volume = clamp(volume, 0, 1);
        try {
            el.currentTime = 0;
        } catch {
            // ignore if metadata not loaded yet
        }
        try {
            await el.play();
            return true;
        } catch {
            return false;
        }
    }

    async function playNotificationSound() {
        const vol = clamp(settings.volume, 0, 1);
        if (settings.preset === 'custom') {
            const ok = await playCustomAudio(vol);
            if (ok) return true;
        }
        return playSynthesizedPreset(settings.preset === 'custom' ? 'chime' : settings.preset, vol);
    }

    // ==================== iOS Continuous Background Keep-Alive ====================

    function createKeepAliveWavBlobUrl() {
        if (keepAliveBlobUrl) return keepAliveBlobUrl;

        const sampleRate = 8000;
        const durationSec = 2;
        const numSamples = sampleRate * durationSec;
        const dataSize = numSamples * 2; // 16-bit mono
        const buffer = new ArrayBuffer(44 + dataSize);
        const view = new DataView(buffer);

        function writeStr(offset, str) {
            for (let i = 0; i < str.length; i++) {
                view.setUint8(offset + i, str.charCodeAt(i));
            }
        }

        writeStr(0, 'RIFF');
        view.setUint32(4, 36 + dataSize, true);
        writeStr(8, 'WAVE');
        writeStr(12, 'fmt ');
        view.setUint32(16, 16, true); // PCM chunk size
        view.setUint16(20, 1, true);  // PCM format
        view.setUint16(22, 1, true);  // mono
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * 2, true); // byte rate
        view.setUint16(32, 2, true);  // block align
        view.setUint16(34, 16, true); // bits per sample
        writeStr(36, 'data');
        view.setUint32(40, dataSize, true);

        // Ultra-low non-zero waveform (~ -84 dB): inaudible to humans, avoids dead-silence detection
        for (let i = 0; i < numSamples; i++) {
            const sample = Math.round(Math.sin(i * 0.05) * 2) || 1;
            view.setInt16(44 + i * 2, sample, true);
        }

        const blob = new Blob([buffer], { type: 'audio/wav' });
        keepAliveBlobUrl = URL.createObjectURL(blob);
        return keepAliveBlobUrl;
    }

    function updateKeepAliveBadge() {
        const badge = document.getElementById('st_rs_keepalive_badge');
        if (!badge) return;
        const info = KEEP_ALIVE_STATUS_MAP[keepAliveState] || KEEP_ALIVE_STATUS_MAP.off;
        badge.textContent = info.text;
        badge.className = `st-rs-badge ${info.cls}`;
    }

    function setKeepAliveState(nextState) {
        keepAliveState = nextState;
        updateKeepAliveBadge();
    }

    function updateMediaSession(active) {
        if (!('mediaSession' in navigator)) return;
        try {
            if (active) {
                if (typeof window.MediaMetadata === 'function') {
                    navigator.mediaSession.metadata = new window.MediaMetadata({
                        title: 'SillyTavern 后台保活',
                        artist: 'Reply Sound 扩展',
                    });
                }
                navigator.mediaSession.playbackState = 'playing';
            } else {
                navigator.mediaSession.playbackState = 'none';
            }
        } catch {
            // ignore
        }
    }

    function ensureKeepAliveAudioElement() {
        if (keepAliveAudioEl) return keepAliveAudioEl;

        keepAliveAudioEl = document.createElement('audio');
        keepAliveAudioEl.src = createKeepAliveWavBlobUrl();
        keepAliveAudioEl.loop = true;
        keepAliveAudioEl.playsInline = true;
        keepAliveAudioEl.preload = 'auto';
        keepAliveAudioEl.muted = false;
        keepAliveAudioEl.volume = 0.05; // Never 0 or muted
        keepAliveAudioEl.setAttribute('playsinline', '');
        keepAliveAudioEl.setAttribute('webkit-playsinline', '');

        keepAliveAudioEl.addEventListener('playing', () => {
            if (settings.iosKeepAlive) {
                setKeepAliveState('running');
                updateMediaSession(true);
            }
        });

        keepAliveAudioEl.addEventListener('pause', () => {
            if (manualStopKeepAlive || !settings.iosKeepAlive) {
                setKeepAliveState('off');
                updateMediaSession(false);
            } else {
                // Interrupted by iOS or another media app
                setKeepAliveState('interrupted');
            }
        });

        return keepAliveAudioEl;
    }

    async function startKeepAlive() {
        if (!settings.iosKeepAlive) {
            stopKeepAlive();
            return false;
        }
        manualStopKeepAlive = false;
        const el = ensureKeepAliveAudioElement();
        el.muted = false;
        el.volume = 0.05;

        if (!el.paused) {
            setKeepAliveState('running');
            updateMediaSession(true);
            return true;
        }

        try {
            await el.play();
            setKeepAliveState('running');
            updateMediaSession(true);
            return true;
        } catch {
            // Blocked by autoplay policy until next user gesture
            setKeepAliveState('waiting_gesture');
            return false;
        }
    }

    function stopKeepAlive() {
        manualStopKeepAlive = true;
        if (keepAliveAudioEl) {
            try {
                keepAliveAudioEl.pause();
                keepAliveAudioEl.currentTime = 0;
            } catch {
                // ignore
            }
        }
        updateMediaSession(false);
        setKeepAliveState('off');
    }

    function handleUserGesture() {
        unlockAudioContext();
        if (settings.iosKeepAlive && (keepAliveState === 'waiting_gesture' || keepAliveState === 'interrupted')) {
            startKeepAlive();
        }
    }

    // ==================== AI Reply Completion & Return Replay ====================

    function getLastAiMessageFingerprint() {
        const ctx = getSTContext();
        const chat = ctx?.chat;
        if (!Array.isArray(chat) || chat.length === 0) {
            return null;
        }
        for (let i = chat.length - 1; i >= 0; i--) {
            const msg = chat[i];
            if (!msg || msg.is_user || msg.is_system) continue;
            const text = typeof msg.mes === 'string' ? msg.mes.trim() : '';
            if (!text) continue;
            const sendDate = msg.send_date ?? '';
            const head = text.slice(0, 24);
            const tail = text.slice(-24);
            return {
                index: i,
                key: `${i}|${sendDate}|${text.length}|${head}|${tail}`,
            };
        }
        return null;
    }

    function syncBaselineFingerprint() {
        const fp = getLastAiMessageFingerprint();
        lastNotifiedKey = fp ? fp.key : '';
        isGenerating = false;
        wasAborted = false;
        pendingReturnReplay = false;
    }

    async function triggerReplyNotification(fpKey) {
        if (!fpKey) return;
        const now = Date.now();
        if (fpKey === lastNotifiedKey || (now - lastRingAt) < DEDUP_WINDOW_MS) {
            return;
        }
        lastNotifiedKey = fpKey;
        lastRingAt = now;

        if (!settings.enabled) return;

        const played = await playNotificationSound();
        if (!played && document.hidden && settings.replayOnReturn) {
            pendingReturnReplay = true;
        }
    }

    async function checkReturnReplay() {
        if (document.hidden) return;

        if (settings.iosKeepAlive && keepAliveAudioEl && keepAliveAudioEl.paused) {
            startKeepAlive();
        }

        if (!settings.enabled || !settings.replayOnReturn) {
            pendingReturnReplay = false;
            return;
        }

        if (pendingReturnReplay) {
            pendingReturnReplay = false;
            lastRingAt = Date.now();
            await playNotificationSound();
            return;
        }

        // Detect new AI message persisted by cloud backend while Safari was suspended
        if (hiddenSince > 0) {
            hiddenSince = 0;
            const fp = getLastAiMessageFingerprint();
            if (fp && fp.key !== lastNotifiedKey) {
                lastNotifiedKey = fp.key;
                lastRingAt = Date.now();
                await playNotificationSound();
            }
        }
    }

    function bindSillyTavernEvents(ctx) {
        const eventSource = ctx?.eventSource;
        const eventTypes = ctx?.eventTypes || ctx?.event_types;
        if (!eventSource || !eventTypes) return;

        const onGenStart = () => {
            isGenerating = true;
            wasAborted = false;
        };

        if (eventTypes.GENERATION_STARTED) {
            eventSource.on(eventTypes.GENERATION_STARTED, onGenStart);
        }
        if (eventTypes.GENERATION_AFTER_COMMANDS) {
            eventSource.on(eventTypes.GENERATION_AFTER_COMMANDS, onGenStart);
        }
        if (eventTypes.GENERATION_STOPPED) {
            eventSource.on(eventTypes.GENERATION_STOPPED, () => {
                wasAborted = true;
                isGenerating = false;
            });
        }
        if (eventTypes.MESSAGE_RECEIVED) {
            eventSource.on(eventTypes.MESSAGE_RECEIVED, () => {
                if (wasAborted) return;
                setTimeout(() => {
                    if (wasAborted) return;
                    const fp = getLastAiMessageFingerprint();
                    if (fp) {
                        triggerReplyNotification(fp.key);
                    }
                }, 80);
            });
        }
        if (eventTypes.GENERATION_ENDED) {
            eventSource.on(eventTypes.GENERATION_ENDED, () => {
                const aborted = wasAborted;
                isGenerating = false;
                wasAborted = false;
                if (aborted) return;
                setTimeout(() => {
                    const fp = getLastAiMessageFingerprint();
                    if (fp) {
                        triggerReplyNotification(fp.key);
                    }
                }, 100);
            });
        }
        if (eventTypes.CHAT_CHANGED) {
            eventSource.on(eventTypes.CHAT_CHANGED, () => {
                // Delay slightly so ctx.chat reflects the newly opened chat
                setTimeout(syncBaselineFingerprint, 120);
            });
        }
    }

    function bindGlobalLifecycleEvents() {
        ['pointerdown', 'touchstart', 'click', 'keydown'].forEach((evt) => {
            document.addEventListener(evt, handleUserGesture, { capture: true, passive: true });
        });

        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                hiddenSince = Date.now();
            } else {
                setTimeout(checkReturnReplay, 180);
            }
        });

        window.addEventListener('pageshow', () => {
            setTimeout(checkReturnReplay, 180);
        });

        window.addEventListener('focus', () => {
            setTimeout(checkReturnReplay, 180);
        });
    }

    // ==================== Settings Drawer UI ====================

    function renderSettingsUI() {
        const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!container || document.getElementById('st_reply_sound_settings')) {
            return;
        }

        const root = document.createElement('div');
        root.id = 'st_reply_sound_settings';
        root.className = 'st-rs-root';
        root.innerHTML = `
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>回复提示音 & iOS 后台保活</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <div class="st-rs-section">
                        <label class="checkbox_label st-rs-toggle-row" for="st_rs_enabled">
                            <input id="st_rs_enabled" type="checkbox" />
                            <span>启用 AI 回复完成提示音</span>
                        </label>

                        <div class="st-rs-row">
                            <label class="st-rs-label" for="st_rs_preset">提示音效</label>
                            <div class="st-rs-inline-group">
                                <select id="st_rs_preset" class="text_pole st-rs-select">
                                    <option value="chime">清脆风铃（内置）</option>
                                    <option value="bell">柔和铃声（内置）</option>
                                    <option value="drop">清亮水滴（内置）</option>
                                    <option value="chord">双音和弦（内置）</option>
                                    <option value="custom">自定义音频</option>
                                </select>
                                <button id="st_rs_test_btn" type="button" class="menu_button st-rs-btn">试听</button>
                            </div>
                        </div>

                        <div class="st-rs-row">
                            <div class="st-rs-label-line">
                                <label class="st-rs-label" for="st_rs_volume">提示音量</label>
                                <span id="st_rs_volume_val" class="st-rs-value">70%</span>
                            </div>
                            <input id="st_rs_volume" type="range" min="0" max="100" step="1" class="st-rs-range" />
                        </div>

                        <div id="st_rs_custom_box" class="st-rs-custom-box" style="display: none;">
                            <div class="st-rs-row">
                                <label class="st-rs-label" for="st_rs_custom_file">上传本地音频（≤ 2MB）</label>
                                <div class="st-rs-inline-group">
                                    <input id="st_rs_custom_file" type="file" accept="audio/*" class="st-rs-file-input" />
                                    <button id="st_rs_clear_custom" type="button" class="menu_button st-rs-btn">清除</button>
                                </div>
                                <div id="st_rs_custom_name" class="st-rs-hint"></div>
                            </div>
                            <div class="st-rs-row">
                                <label class="st-rs-label" for="st_rs_custom_url">或填写音频外链 URL</label>
                                <input id="st_rs_custom_url" type="url" class="text_pole" placeholder="https://example.com/notify.mp3" />
                            </div>
                        </div>

                        <label class="checkbox_label st-rs-toggle-row" for="st_rs_replay_return">
                            <input id="st_rs_replay_return" type="checkbox" />
                            <span>切回前台自动补播（后台/锁屏期间完成的回复）</span>
                        </label>
                    </div>

                    <hr class="sysHR st-rs-divider" />

                    <div class="st-rs-section">
                        <div class="st-rs-keepalive-header">
                            <label class="checkbox_label st-rs-toggle-row" for="st_rs_ios_keepalive">
                                <input id="st_rs_ios_keepalive" type="checkbox" />
                                <span>iOS 网页端持续音频保活（独立开关）</span>
                            </label>
                            <span id="st_rs_keepalive_badge" class="st-rs-badge st-rs-badge-off">未开启</span>
                        </div>
                        <p class="st-rs-hint">
                            开启后将持续循环播放人耳不可闻的极微弱音频以维持 iOS Safari 后台活跃；刷新页面后首次触碰屏幕即自动接续，若被其他视频/音乐打断会在切回页面时自动恢复。关闭即刻释放。
                        </p>
                    </div>
                </div>
            </div>
        `;

        container.appendChild(root);

        const enabledEl = document.getElementById('st_rs_enabled');
        const presetEl = document.getElementById('st_rs_preset');
        const testBtn = document.getElementById('st_rs_test_btn');
        const volumeEl = document.getElementById('st_rs_volume');
        const volumeValEl = document.getElementById('st_rs_volume_val');
        const customBoxEl = document.getElementById('st_rs_custom_box');
        const customFileEl = document.getElementById('st_rs_custom_file');
        const clearCustomBtn = document.getElementById('st_rs_clear_custom');
        const customNameEl = document.getElementById('st_rs_custom_name');
        const customUrlEl = document.getElementById('st_rs_custom_url');
        const replayEl = document.getElementById('st_rs_replay_return');
        const keepAliveEl = document.getElementById('st_rs_ios_keepalive');

        function syncCustomVisibility() {
            customBoxEl.style.display = settings.preset === 'custom' ? 'block' : 'none';
            if (settings.customAudioDataUrl) {
                customNameEl.textContent = `已载入本地音频：${settings.customAudioName || '自定义文件'}`;
            } else if (settings.customAudioUrl) {
                customNameEl.textContent = '当前使用外链音频 URL';
            } else {
                customNameEl.textContent = '未设置自定义音频（将回退至清脆风铃）';
            }
        }

        // Hydrate UI from settings
        enabledEl.checked = Boolean(settings.enabled);
        presetEl.value = settings.preset || 'chime';
        const volPct = Math.round(clamp(settings.volume, 0, 1) * 100);
        volumeEl.value = String(volPct);
        volumeValEl.textContent = `${volPct}%`;
        customUrlEl.value = settings.customAudioUrl || '';
        replayEl.checked = Boolean(settings.replayOnReturn);
        keepAliveEl.checked = Boolean(settings.iosKeepAlive);
        syncCustomVisibility();
        updateKeepAliveBadge();

        // Bind UI events
        enabledEl.addEventListener('change', () => {
            settings.enabled = enabledEl.checked;
            saveSettings();
        });

        presetEl.addEventListener('change', () => {
            settings.preset = presetEl.value;
            syncCustomVisibility();
            saveSettings();
        });

        testBtn.addEventListener('click', async () => {
            await unlockAudioContext();
            await playNotificationSound();
        });

        volumeEl.addEventListener('input', () => {
            const pct = clamp(volumeEl.value, 0, 100);
            volumeValEl.textContent = `${Math.round(pct)}%`;
            settings.volume = pct / 100;
            saveSettings();
        });

        customFileEl.addEventListener('change', () => {
            const file = customFileEl.files?.[0];
            if (!file) return;
            if (file.size > MAX_UPLOAD_BYTES) {
                customNameEl.textContent = '文件超过 2MB 限制，请选择更小的音频或改用外链 URL。';
                customFileEl.value = '';
                return;
            }
            const reader = new FileReader();
            reader.onload = () => {
                if (typeof reader.result === 'string') {
                    settings.customAudioDataUrl = reader.result;
                    settings.customAudioName = file.name;
                    saveSettings();
                    syncCustomVisibility();
                }
            };
            reader.readAsDataURL(file);
        });

        clearCustomBtn.addEventListener('click', () => {
            settings.customAudioDataUrl = '';
            settings.customAudioUrl = '';
            settings.customAudioName = '';
            customFileEl.value = '';
            customUrlEl.value = '';
            saveSettings();
            syncCustomVisibility();
        });

        customUrlEl.addEventListener('change', () => {
            settings.customAudioUrl = customUrlEl.value.trim();
            saveSettings();
            syncCustomVisibility();
        });

        replayEl.addEventListener('change', () => {
            settings.replayOnReturn = replayEl.checked;
            saveSettings();
        });

        keepAliveEl.addEventListener('change', () => {
            settings.iosKeepAlive = keepAliveEl.checked;
            saveSettings();
            if (settings.iosKeepAlive) {
                startKeepAlive();
            } else {
                stopKeepAlive();
            }
        });
    }

    // ==================== Bootstrap ====================

    function initExtension(attempt = 0) {
        const ctx = getSTContext();
        const mountTarget = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');

        if ((!ctx || !mountTarget) && attempt < 30) {
            setTimeout(() => initExtension(attempt + 1), 300);
            return;
        }

        loadSettings();
        syncBaselineFingerprint();
        renderSettingsUI();
        bindGlobalLifecycleEvents();
        if (ctx) {
            bindSillyTavernEvents(ctx);
        }

        if (settings.iosKeepAlive) {
            startKeepAlive();
        } else {
            setKeepAliveState('off');
        }
    }

    if (typeof window.jQuery === 'function') {
        window.jQuery(() => initExtension(0));
    } else if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => initExtension(0));
    } else {
        initExtension(0);
    }
})();
