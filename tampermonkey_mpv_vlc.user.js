// ==UserScript==
// @name         Web Video - Play in MPV / VLC
// @namespace    http://tampermonkey.net/
// @version      2.4
// @description  Bắt link video (kể cả trong iframe), tự pause web khi mở MPV/VLC, kéo thả nút, quản lý danh sách web và tự cập nhật qua GitHub OTA
// @updateURL    https://raw.githubusercontent.com/tienminh4271/vieneu-tampermonkey/main/tampermonkey_mpv_vlc.user.js
// @downloadURL  https://raw.githubusercontent.com/tienminh4271/vieneu-tampermonkey/main/tampermonkey_mpv_vlc.user.js
// @match        *://*/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// ==/UserScript==

(function () {
    'use strict';

    const DEFAULT_HOSTS = ['rophimz.to', 'film4k.net'];

    function normalizeHost(raw) {
        return String(raw || '')
            .trim()
            .toLowerCase()
            .replace(/^https?:\/\//, '')
            .replace(/\/.*$/, '');
    }

    function getHosts() {
        const saved = GM_getValue('tm_hosts', null);
        const list = Array.isArray(saved) && saved.length > 0 ? saved : DEFAULT_HOSTS;
        return [...new Set(list.map(normalizeHost).filter(Boolean))];
    }

    function saveHosts(list) {
        const clean = [...new Set(list.map(normalizeHost).filter(Boolean))];
        GM_setValue('tm_hosts', clean);
        return clean;
    }

    const matchesTarget = (str, hosts) =>
        typeof str === 'string' && hosts.some(h => str.toLowerCase().includes(h));

    const hosts = getHosts();
    const isTop = window === window.top;

    if (isTop) {
        if (!matchesTarget(location.hostname, hosts)) {
            if (typeof GM_registerMenuCommand === 'function') {
                GM_registerMenuCommand(`➕ Thêm "${location.hostname}" vào MPV/VLC`, () => {
                    const current = getHosts();
                    current.push(location.hostname);
                    saveHosts(current);
                    location.reload();
                });
            }
            return;
        }
    } else {
        const ancestors = Array.from(location.ancestorOrigins || []);
        const fromTarget =
            ancestors.some(o => matchesTarget(o, hosts)) ||
            matchesTarget(document.referrer, hosts);
        if (!fromTarget) return;
    }

    const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const streamUrls = new Map(); // url -> referer
    const STREAM_REGEX = /\.(m3u8|mp4|mpd)(\?|$|#)/i;
    const MIME_REGEX = /(mpegurl|dash\+xml|^video\/)/i;
    const SUBTITLE_REGEX = /(\/s\d+\.m3u8|subtitle|caption|\.vtt)/i;

    function reportStream(url, referer = location.href) {
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return;
        if (SUBTITLE_REGEX.test(url)) return;
        if (isTop) {
            if (!streamUrls.has(url)) {
                streamUrls.set(url, referer);
                updateButton();
            }
        } else {
            window.top.postMessage({ type: 'TM_MPV_STREAM', url, referer }, '*');
        }
    }

    function pauseAllMediaInFrame(root = document) {
        try {
            root.querySelectorAll('video, audio').forEach(el => {
                try {
                    if (!el.paused) el.pause();
                } catch {}
            });
            root.querySelectorAll('*').forEach(el => {
                if (el.shadowRoot) pauseAllMediaInFrame(el.shadowRoot);
            });
        } catch {}
    }

    function broadcastPauseToFrames() {
        pauseAllMediaInFrame();
        document.querySelectorAll('iframe').forEach(frame => {
            try {
                frame.contentWindow?.postMessage({ type: 'TM_MPV_PAUSE' }, '*');
            } catch {}
        });
    }

    const origFetch = pageWin.fetch;
    pageWin.fetch = function (input, ...args) {
        const reqUrl = typeof input === 'string' ? input : input?.url;
        if (reqUrl && STREAM_REGEX.test(reqUrl)) {
            reportStream(reqUrl);
        }
        return origFetch.apply(this, [input, ...args]).then(res => {
            try {
                const ct = res.headers.get('content-type') || '';
                const finalUrl = res.url || reqUrl;
                if (finalUrl && (STREAM_REGEX.test(finalUrl) || MIME_REGEX.test(ct))) {
                    reportStream(finalUrl);
                }
            } catch {}
            return res;
        });
    };

    const origOpen = pageWin.XMLHttpRequest.prototype.open;
    pageWin.XMLHttpRequest.prototype.open = function (method, url, ...args) {
        this._tmUrl = url;
        if (typeof url === 'string' && STREAM_REGEX.test(url)) {
            reportStream(url);
        }
        this.addEventListener('load', () => {
            try {
                const ct = this.getResponseHeader('content-type') || '';
                const finalUrl = this.responseURL || this._tmUrl;
                if (finalUrl && (STREAM_REGEX.test(finalUrl) || MIME_REGEX.test(ct))) {
                    reportStream(finalUrl);
                }
            } catch {}
        });
        return origOpen.apply(this, [method, url, ...args]);
    };

    function scanDom() {
        document.querySelectorAll('video, video source').forEach(el => {
            const src = el.currentSrc || el.src;
            if (src && !src.startsWith('blob:')) reportStream(src);
        });
        performance.getEntriesByType('resource').forEach(entry => {
            if (STREAM_REGEX.test(entry.name)) reportStream(entry.name);
        });
    }
    setInterval(scanDom, 1500);

    if (!isTop) {
        window.addEventListener('message', e => {
            if (e.data?.type === 'TM_MPV_PAUSE') {
                broadcastPauseToFrames();
            }
        });
        return;
    }

    window.addEventListener('message', e => {
        if (e.data?.type === 'TM_MPV_STREAM' && e.data.url) {
            reportStream(e.data.url, e.data.referer || location.href);
        }
    });

    function encodePayload(url, referer, player) {
        const json = JSON.stringify({ url, referer, player });
        const bytes = new TextEncoder().encode(json);
        let bin = '';
        bytes.forEach(b => (bin += String.fromCharCode(b)));
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    let currentPlayer = GM_getValue('tm_player', 'mpv') === 'vlc' ? 'vlc' : 'mpv';
    let wrap, playBtn, gearBtn, menu;

    function updateButton() {
        if (!playBtn) return;
        const count = streamUrls.size;
        const label = currentPlayer.toUpperCase();
        playBtn.textContent = count > 0 ? `▶ Mở bằng ${label} (${count})` : `⏳ Chờ video (${label})...`;
        wrap.style.background = count > 0 ? '#16a34a' : '#475569';
    }

    function clampPosition(left, top) {
        const rect = wrap.getBoundingClientRect();
        const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
        const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
        return {
            left: Math.min(Math.max(8, left), maxLeft),
            top: Math.min(Math.max(8, top), maxTop),
        };
    }

    function applySavedPosition() {
        const saved = GM_getValue('tm_btn_pos', null);
        if (saved && typeof saved.left === 'number' && typeof saved.top === 'number') {
            wrap.style.right = 'auto';
            wrap.style.bottom = 'auto';
            const pos = clampPosition(saved.left, saved.top);
            wrap.style.left = `${pos.left}px`;
            wrap.style.top = `${pos.top}px`;
        }
    }

    function renderMenu() {
        menu.innerHTML = '';

        // --- Phần 1: Chọn trình phát ---
        const playerTitle = document.createElement('div');
        playerTitle.textContent = 'Trình phát mặc định';
        Object.assign(playerTitle.style, {
            fontSize: '11px',
            color: '#94a3b8',
            marginBottom: '6px',
            fontWeight: '600',
            textTransform: 'uppercase',
        });
        menu.appendChild(playerTitle);

        const playerRow = document.createElement('div');
        Object.assign(playerRow.style, {
            display: 'flex',
            gap: '6px',
            marginBottom: '10px',
        });

        ['mpv', 'vlc'].forEach(p => {
            const btn = document.createElement('button');
            const active = currentPlayer === p;
            btn.type = 'button';
            btn.textContent = `${active ? '✓ ' : ''}${p.toUpperCase()}`;
            Object.assign(btn.style, {
                flex: '1',
                padding: '6px 10px',
                border: '1px solid ' + (active ? '#3b82f6' : 'rgba(255,255,255,0.15)'),
                borderRadius: '6px',
                background: active ? '#2563eb' : 'rgba(255,255,255,0.06)',
                color: '#fff',
                fontSize: '13px',
                fontWeight: active ? '600' : '400',
                cursor: 'pointer',
            });
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                currentPlayer = p;
                GM_setValue('tm_player', p);
                updateButton();
                renderMenu();
            });
            playerRow.appendChild(btn);
        });
        menu.appendChild(playerRow);

        // --- Phần 2: Quản lý danh sách web ---
        const hostTitle = document.createElement('div');
        hostTitle.textContent = 'Danh sách web';
        Object.assign(hostTitle.style, {
            fontSize: '11px',
            color: '#94a3b8',
            marginBottom: '6px',
            paddingTop: '8px',
            borderTop: '1px solid rgba(255,255,255,0.12)',
            fontWeight: '600',
            textTransform: 'uppercase',
        });
        menu.appendChild(hostTitle);

        const addRow = document.createElement('div');
        Object.assign(addRow.style, {
            display: 'flex',
            gap: '4px',
            marginBottom: '8px',
        });

        const input = document.createElement('input');
        input.type = 'text';
        input.placeholder = 'vd: ophim.live';
        Object.assign(input.style, {
            flex: '1',
            minWidth: '0',
            padding: '5px 8px',
            borderRadius: '6px',
            border: '1px solid rgba(255,255,255,0.2)',
            background: '#0f172a',
            color: '#fff',
            fontSize: '12px',
            outline: 'none',
        });
        ['keydown', 'keyup', 'keypress'].forEach(ev => {
            input.addEventListener(ev, e => e.stopPropagation());
        });

        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.textContent = '+';
        addBtn.title = 'Thêm web';
        Object.assign(addBtn.style, {
            padding: '5px 10px',
            border: 'none',
            borderRadius: '6px',
            background: '#16a34a',
            color: '#fff',
            fontSize: '14px',
            fontWeight: '700',
            cursor: 'pointer',
        });

        const doAdd = () => {
            const h = normalizeHost(input.value);
            if (!h) return;
            const list = getHosts();
            if (!list.includes(h)) {
                list.push(h);
                saveHosts(list);
            }
            input.value = '';
            renderMenu();
        };

        addBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            doAdd();
        });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                doAdd();
            }
        });

        addRow.appendChild(input);
        addRow.appendChild(addBtn);
        menu.appendChild(addRow);

        const listBox = document.createElement('div');
        Object.assign(listBox.style, {
            maxHeight: '150px',
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: '4px',
        });

        const currentHosts = getHosts();
        currentHosts.forEach((host, idx) => {
            const row = document.createElement('div');
            Object.assign(row.style, {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '6px',
                padding: '4px 6px',
                borderRadius: '6px',
                background: 'rgba(255,255,255,0.05)',
                fontSize: '12px',
                color: '#e2e8f0',
            });

            const nameSpan = document.createElement('span');
            nameSpan.textContent = host;
            Object.assign(nameSpan.style, {
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                flex: '1',
            });

            const actions = document.createElement('div');
            Object.assign(actions.style, { display: 'flex', gap: '4px' });

            const editBtn = document.createElement('button');
            editBtn.type = 'button';
            editBtn.textContent = '✎';
            editBtn.title = 'Sửa';
            Object.assign(editBtn.style, {
                padding: '2px 6px',
                border: 'none',
                borderRadius: '4px',
                background: 'rgba(255,255,255,0.12)',
                color: '#fff',
                fontSize: '11px',
                cursor: 'pointer',
            });
            editBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const updated = prompt('Sửa tên miền:', host);
                if (updated === null) return;
                const clean = normalizeHost(updated);
                if (!clean) return;
                const list = getHosts();
                list[idx] = clean;
                saveHosts(list);
                renderMenu();
            });

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.textContent = '✕';
            delBtn.title = 'Xóa';
            Object.assign(delBtn.style, {
                padding: '2px 6px',
                border: 'none',
                borderRadius: '4px',
                background: 'rgba(239,68,68,0.75)',
                color: '#fff',
                fontSize: '11px',
                cursor: 'pointer',
            });
            delBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const list = getHosts().filter((_, i) => i !== idx);
                saveHosts(list);
                renderMenu();
            });

            actions.appendChild(editBtn);
            actions.appendChild(delBtn);
            row.appendChild(nameSpan);
            row.appendChild(actions);
            listBox.appendChild(row);
        });

        menu.appendChild(listBox);
    }

    function initUI() {
        if (document.getElementById('tm-mpv-wrap')) return;

        wrap = document.createElement('div');
        wrap.id = 'tm-mpv-wrap';
        Object.assign(wrap.style, {
            position: 'fixed',
            bottom: '20px',
            right: '20px',
            zIndex: '2147483647',
            display: 'inline-flex',
            alignItems: 'center',
            borderRadius: '10px',
            boxShadow: '0 4px 14px rgba(0,0,0,0.38)',
            fontFamily: 'system-ui, sans-serif',
            userSelect: 'none',
            touchAction: 'none',
        });

        playBtn = document.createElement('button');
        playBtn.type = 'button';
        Object.assign(playBtn.style, {
            padding: '10px 14px',
            background: 'transparent',
            color: '#fff',
            border: 'none',
            fontSize: '14px',
            fontWeight: '600',
            cursor: 'grab',
        });

        gearBtn = document.createElement('button');
        gearBtn.type = 'button';
        gearBtn.title = 'Cài đặt (MPV/VLC & Danh sách web)';
        gearBtn.textContent = '⚙';
        Object.assign(gearBtn.style, {
            padding: '10px 12px',
            background: 'rgba(0,0,0,0.18)',
            color: '#fff',
            border: 'none',
            borderLeft: '1px solid rgba(255,255,255,0.2)',
            borderRadius: '0 10px 10px 0',
            fontSize: '15px',
            cursor: 'pointer',
            lineHeight: '1',
        });

        menu = document.createElement('div');
        Object.assign(menu.style, {
            display: 'none',
            position: 'absolute',
            bottom: 'calc(100% + 8px)',
            right: '0',
            width: '240px',
            padding: '10px',
            background: '#1e293b',
            border: '1px solid rgba(255,255,255,0.15)',
            borderRadius: '10px',
            boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
        });

        wrap.appendChild(playBtn);
        wrap.appendChild(gearBtn);
        wrap.appendChild(menu);
        document.body.appendChild(wrap);

        renderMenu();
        updateButton();
        applySavedPosition();

        let dragging = false;
        let wasDragged = false;
        let startX = 0, startY = 0, origLeft = 0, origTop = 0;

        wrap.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || menu.contains(e.target)) return;
            const rect = wrap.getBoundingClientRect();
            dragging = true;
            wasDragged = false;
            startX = e.clientX;
            startY = e.clientY;
            origLeft = rect.left;
            origTop = rect.top;
            playBtn.style.cursor = 'grabbing';
        });

        document.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (!wasDragged && Math.hypot(dx, dy) > 4) {
                wasDragged = true;
                menu.style.display = 'none';
            }
            if (wasDragged) {
                wrap.style.right = 'auto';
                wrap.style.bottom = 'auto';
                const pos = clampPosition(origLeft + dx, origTop + dy);
                wrap.style.left = `${pos.left}px`;
                wrap.style.top = `${pos.top}px`;
            }
        });

        document.addEventListener('pointerup', () => {
            if (!dragging) return;
            dragging = false;
            playBtn.style.cursor = 'grab';
            if (wasDragged) {
                const rect = wrap.getBoundingClientRect();
                GM_setValue('tm_btn_pos', { left: rect.left, top: rect.top });
            }
        });

        playBtn.addEventListener('click', () => {
            if (wasDragged) return;
            scanDom();
            const entries = Array.from(streamUrls.entries());
            if (entries.length === 0) {
                alert('Chưa bắt được link video. Hãy bấm Play video trên trang trước rồi thử lại!');
                return;
            }
            const preferred =
                entries.find(([u]) => /(master|playlist|index).*\.m3u8/i.test(u)) ||
                entries.find(([u]) => /\.m3u8/i.test(u)) ||
                entries[0];

            const [targetUrl, referer] = preferred;
            broadcastPauseToFrames();
            setTimeout(() => {
                window.location.href = `mpv://play/${encodePayload(targetUrl, referer, currentPlayer)}`;
            }, 80);
        });

        gearBtn.addEventListener('click', (e) => {
            if (wasDragged) return;
            e.stopPropagation();
            const isOpen = menu.style.display === 'block';
            if (!isOpen) {
                renderMenu();
                const rect = wrap.getBoundingClientRect();
                if (rect.top < 280) {
                    menu.style.bottom = 'auto';
                    menu.style.top = 'calc(100% + 8px)';
                } else {
                    menu.style.top = 'auto';
                    menu.style.bottom = 'calc(100% + 8px)';
                }
            }
            menu.style.display = isOpen ? 'none' : 'block';
        });

        document.addEventListener('click', (e) => {
            if (!wrap.contains(e.target)) menu.style.display = 'none';
        });

        window.addEventListener('resize', () => {
            if (wrap.style.left) {
                const pos = clampPosition(parseFloat(wrap.style.left), parseFloat(wrap.style.top));
                wrap.style.left = `${pos.left}px`;
                wrap.style.top = `${pos.top}px`;
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initUI);
    } else {
        initUI();
    }
})();
