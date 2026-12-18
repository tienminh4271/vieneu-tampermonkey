// ==UserScript==
// @name         Universal Subtitle to VieNeu-TTS (HTTP)
// @namespace    http://tampermonkey.net/
// @version      4.6
// @description  Bắt phụ đề sạch + hỗ trợ sinh trước 0ms (YouTube/HTML5 cues), PiP, Skip Intro, kéo thả tự do, tự cập nhật GitHub OTA & đồng bộ cấu hình
// @updateURL    https://raw.githubusercontent.com/tienminh4271/vieneu-tampermonkey/main/tampermonkey_vieneu_v4.user.js
// @downloadURL  https://raw.githubusercontent.com/tienminh4271/vieneu-tampermonkey/main/tampermonkey_vieneu_v4.user.js
// @match        *://*/*
// @exclude      *://127.0.0.1:*/*
// @exclude      *://localhost:*/*
// @allFrames    true
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      script.google.com
// @connect      script.googleusercontent.com
// @connect      drive.usercontent.google.com
// @connect      drive.google.com
// @connect      raw.githubusercontent.com
// ==/UserScript==

(function () {
    'use strict';

    const BASE_URL = "http://127.0.0.1:18765";
    const ENDPOINT = `${BASE_URL}/text`;
    const ENDPOINT_CUES = `${BASE_URL}/sub_cues`;
    const ENDPOINT_SYNC = `${BASE_URL}/sub_sync`;
    const ENDPOINT_DEBUG = `${BASE_URL}/sub_debug`;

    const DEBOUNCE_MS = 350;
    const POLL_MS = 180;
    const SYNC_MS = 150;
    const SEEK_SETTLE_MS = 900;
    const POS_STORAGE_KEY = "vieneu_tts_positions_v1";
    const COLLAPSE_STORAGE_KEY = "vieneu_tts_collapsed_v1";
    const INTRO_SHOWS_KEY = "vieneu_skip_intro_shows_v1";
    const INTRO_AUTO_KEY = "vieneu_skip_intro_auto_v1";
    const ALLOWED_HOSTS_KEY = "vieneu_allowed_hosts_v1";
    const BLOCKED_HOSTS_KEY = "vieneu_blocked_hosts_v1";
    const CLOUD_URL_KEY = "vieneu_cloud_script_url_v1";
    const CLOUD_LAST_PULL_KEY = "vieneu_cloud_last_pull_v1";
    const CLOUD_PULL_INTERVAL_MS = 30 * 60 * 1000; // Tự kéo đồng bộ mỗi 30 phút
    let cloudPushTimer = null;
    const DEFAULT_ALLOWED_HOSTS = [
        "rophimz.to",
        "rophim.info",
        "youtube.com",
        "dailymotion.com",
        "film4k.net",
        "fiml4k.fun",
        "film4k.pl",
        "vodphim.com",
        "playembed.vip",
    ];
    const DEFAULT_SKIP_SEC = 85;
    const AUTO_SKIP_MAX_START = 15;
    const SKIP_INTRO_KEY = "s";

    function normalizeHost(host) {
        return (host || "").toLowerCase().replace(/^www\./, "");
    }

    function loadHostList(key) {
        try {
            const raw = typeof GM_getValue === "function" ? GM_getValue(key, "[]") : "[]";
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }

    function saveHostList(key, list) {
        if (typeof GM_setValue === "function") {
            GM_setValue(key, JSON.stringify(Array.from(new Set(list))));
        }
    }

    function hostMatchesList(host, list) {
        const clean = normalizeHost(host);
        if (!clean) return false;
        return list.some((item) => {
            const target = normalizeHost(item);
            return clean === target || clean.endsWith("." + target);
        });
    }

    function checkSiteAllowed() {
        const host = location.hostname;
        const blocked = loadHostList(BLOCKED_HOSTS_KEY);
        if (hostMatchesList(host, blocked)) return false;
        const allowed = loadHostList(ALLOWED_HOSTS_KEY);
        if (hostMatchesList(host, DEFAULT_ALLOWED_HOSTS) || hostMatchesList(host, allowed)) {
            return true;
        }
        if (window.top !== window.self && document.referrer) {
            try {
                const refHost = new URL(document.referrer).hostname;
                if (
                    !hostMatchesList(refHost, blocked) &&
                    (hostMatchesList(refHost, DEFAULT_ALLOWED_HOSTS) || hostMatchesList(refHost, allowed))
                ) {
                    return true;
                }
            } catch {}
        }
        return false;
    }

    let isSiteActive = checkSiteAllowed();
    let toggleSiteMenuId = null;

    let isEnabled = false;
    let isPickingElement = false;
    let isCollapsed = false;
    let customSelector = null;
    let lastRawText = "";
    let lastSentText = "";
    let debounceTimer = null;

    let isSeeking = false;
    let seekSettleTimer = null;
    const lastVideoTimes = new WeakMap();

    // --- State cho chế độ Sinh trước 0ms (/sub_cues + /sub_sync) ---
    let cueModeActive = false;
    let cueLoading = false;
    let cueSessionId = "";
    let cueAttemptedKey = "";
    let cueRetryAfter = 0;
    let cueFailCount = 0;
    let lastSyncAt = 0;
    let lastCueTrackSrc = "";
    let interceptedWebSubBundle = null;

    let isDragging = false;
    let dragMoved = false;
    let dragOffsetX = 0;
    let dragOffsetY = 0;

    if (document.getElementById("vieneu-tts-bar")) return;

    function getPageKey() {
        return `${location.hostname}${location.pathname}${location.search}`;
    }

    function readJsonStorage(key) {
        try {
            if (typeof GM_getValue === "function") {
                const raw = GM_getValue(key, "{}");
                const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
                if (parsed && typeof parsed === "object") return parsed;
            }
        } catch (e) {}

        try {
            const rawLs = localStorage.getItem(key);
            if (rawLs) {
                const parsedLs = JSON.parse(rawLs);
                if (parsedLs && typeof parsedLs === "object") return parsedLs;
            }
        } catch (e) {}

        return {};
    }

    function writeJsonStorage(key, obj) {
        const serialized = JSON.stringify(obj);
        try {
            if (typeof GM_setValue === "function") {
                GM_setValue(key, serialized);
            }
        } catch (e) {}

        try {
            localStorage.setItem(key, serialized);
        } catch (e) {}
    }

    function getSavedPositionForPage() {
        const all = readJsonStorage(POS_STORAGE_KEY);
        const pos = all[getPageKey()];
        if (pos && typeof pos.left === "number" && typeof pos.top === "number") {
            return pos;
        }
        return null;
    }

    function savePositionForPage(left, top) {
        const all = readJsonStorage(POS_STORAGE_KEY);
        all[getPageKey()] = {
            left: Math.round(left),
            top: Math.round(top),
        };
        writeJsonStorage(POS_STORAGE_KEY, all);
    }

    function getSavedCollapsedForPage() {
        const all = readJsonStorage(COLLAPSE_STORAGE_KEY);
        return Boolean(all[getPageKey()]);
    }

    function saveCollapsedForPage(collapsed) {
        const all = readJsonStorage(COLLAPSE_STORAGE_KEY);
        all[getPageKey()] = Boolean(collapsed);
        writeJsonStorage(COLLAPSE_STORAGE_KEY, all);
    }

    function clampPosition(left, top) {
        const rect = bar.getBoundingClientRect();
        const w = rect.width || 160;
        const h = rect.height || 34;
        const margin = 6;
        const maxLeft = Math.max(margin, window.innerWidth - w - margin);
        const maxTop = Math.max(margin, window.innerHeight - h - margin);
        return {
            left: Math.min(Math.max(margin, left), maxLeft),
            top: Math.min(Math.max(margin, top), maxTop),
        };
    }

    function applySavedOrDefaultPosition() {
        const saved = getSavedPositionForPage();
        if (saved) {
            const clamped = clampPosition(saved.left, saved.top);
            bar.style.left = `${clamped.left}px`;
            bar.style.top = `${clamped.top}px`;
            bar.style.right = "auto";
            bar.style.bottom = "auto";
            return true;
        }
        return false;
    }

    // --- UI điều khiển ---
    const bar = document.createElement("div");
    bar.id = "vieneu-tts-bar";
    Object.assign(bar.style, {
        position: "fixed",
        bottom: "16px",
        right: "16px",
        top: "auto",
        left: "auto",
        zIndex: "2147483647",
        display: "flex",
        gap: "5px",
        alignItems: "center",
        fontFamily: "Segoe UI, sans-serif",
        fontSize: "12px",
        opacity: "0.92",
        userSelect: "none",
        transition: "opacity 0.2s ease",
    });
    bar.onmouseenter = () => (bar.style.opacity = "1");
    bar.onmouseleave = () => (bar.style.opacity = "0.92");

    function createPillStyle(bg, color, extra = {}) {
        return Object.assign(
            {
                padding: "6px 10px",
                borderRadius: "7px",
                border: "1px solid #45475a",
                backgroundColor: bg,
                color: color,
                fontWeight: "700",
                cursor: "pointer",
                lineHeight: "1.2",
                whiteSpace: "nowrap",
                boxShadow: "0 2px 8px rgba(0,0,0,0.45)",
            },
            extra
        );
    }

    const dragHandle = document.createElement("span");
    dragHandle.title = "Kéo để di chuyển cụm nút (tự lưu vị trí cho trang này)";
    dragHandle.innerText = "⠿";
    Object.assign(
        dragHandle.style,
        createPillStyle("#2a2b3d", "#a6adc8", {
            padding: "6px 6px",
            cursor: "grab",
            fontSize: "13px",
        })
    );

    const btn = document.createElement("button");
    btn.innerText = "🎙️ TTS: TẮT";
    Object.assign(btn.style, createPillStyle("#2f3146", "#e2e8f0"));

    const pickBtn = document.createElement("button");
    pickBtn.title = "Bấm rồi click vào dòng phụ đề thực tế trên video";
    pickBtn.innerText = "🎯";
    Object.assign(pickBtn.style, createPillStyle("#2f3146", "#e2e8f0", { padding: "6px 8px" }));

    const pipBtn = document.createElement("button");
    pipBtn.title = "Bật/tắt Picture-in-Picture cho video chính";
    pipBtn.innerText = "🗔 PiP";
    Object.assign(pipBtn.style, createPillStyle("#2f3146", "#e2e8f0"));

    const skipIntroBtn = document.createElement("button");
    skipIntroBtn.title = "Bỏ qua Intro (phím tắt S)";
    skipIntroBtn.innerText = `⏭ +${DEFAULT_SKIP_SEC}s`;
    Object.assign(skipIntroBtn.style, createPillStyle("#2f3146", "#e2e8f0"));

    const saveIntroBtn = document.createElement("button");
    saveIntroBtn.title = "Lưu thời điểm hiện tại làm mốc hết Intro cho các tập sau của phim này";
    saveIntroBtn.innerText = "📌";
    Object.assign(saveIntroBtn.style, createPillStyle("#2f3146", "#e2e8f0", { padding: "6px 8px" }));

    const autoIntroBtn = document.createElement("button");
    autoIntroBtn.title = "Bật/tắt tự động Skip Intro khi mở tập mới";
    autoIntroBtn.innerText = "Auto";
    Object.assign(autoIntroBtn.style, createPillStyle("#2f3146", "#4ade80", { padding: "6px 8px" }));

    const clearIntroBtn = document.createElement("button");
    clearIntroBtn.title = "Xóa mốc Intro đã lưu của phim này";
    clearIntroBtn.innerText = "✕";
    Object.assign(clearIntroBtn.style, createPillStyle("#2f3146", "#f87171", { padding: "6px 7px", display: "none" }));

    const toggleArrowBtn = document.createElement("button");
    toggleArrowBtn.title = "Thu gọn / mở rộng thanh nút";
    toggleArrowBtn.innerText = "›";
    Object.assign(
        toggleArrowBtn.style,
        createPillStyle("#252638", "#cdd6f4", {
            padding: "6px 7px",
            fontSize: "13px",
        })
    );

    function applyCollapsedState(collapsed) {
        isCollapsed = Boolean(collapsed);
        saveCollapsedForPage(isCollapsed);

        btn.style.display = isCollapsed ? "none" : "inline-flex";
        pickBtn.style.display = isCollapsed ? "none" : "inline-flex";
        pipBtn.style.display = isCollapsed ? "none" : "inline-flex";
        skipIntroBtn.style.display = isCollapsed ? "none" : "inline-flex";
        saveIntroBtn.style.display = isCollapsed ? "none" : "inline-flex";
        autoIntroBtn.style.display = isCollapsed ? "none" : "inline-flex";
        updateIntroButtonsUI();

        toggleArrowBtn.innerText = isCollapsed ? "‹" : "›";
        toggleArrowBtn.title = isCollapsed ? "Mở rộng thanh nút" : "Thu gọn thanh nút";

        const saved = getSavedPositionForPage();
        if (saved) {
            const clamped = clampPosition(saved.left, saved.top);
            bar.style.left = `${clamped.left}px`;
            bar.style.top = `${clamped.top}px`;
            bar.style.right = "auto";
            bar.style.bottom = "auto";
        }
    }

    function setBtn(label, bg, fg, fromRemote = false) {
        btn.innerText = label;
        btn.style.backgroundColor = bg;
        btn.style.color = fg;
        if (!fromRemote && window.top !== window.self) {
            try {
                window.top.postMessage({ __vieneu_tts_cmd: "frame_status", label, bg, fg }, "*");
            } catch {}
        }
    }

    function resetCueState() {
        cueModeActive = false;
        cueLoading = false;
        cueSessionId = "";
        cueAttemptedKey = "";
        cueRetryAfter = 0;
        cueFailCount = 0;
        lastCueTrackSrc = "";
        // Giữ nguyên interceptedWebSubBundle (đã gắn pageKey) để khi bật TTS sau khi phim tải xong vẫn gửi được ngay!
    }

    function resetState() {
        lastRawText = "";
        lastSentText = "";
        clearTimeout(debounceTimer);
        resetCueState();
    }

    function enterSeekingState() {
        isSeeking = true;
        clearTimeout(debounceTimer);
        clearTimeout(seekSettleTimer);
    }

    function exitSeekingStateAfterSettle() {
        clearTimeout(seekSettleTimer);
        seekSettleTimer = setTimeout(() => {
            isSeeking = false;
            lastRawText = "";
            lastSentText = "";
        }, SEEK_SETTLE_MS);
    }

    function broadcastEnabledToFrames(enabledVal) {
        try {
            document.querySelectorAll("iframe").forEach((fr) => {
                try {
                    if (fr.contentWindow) {
                        fr.contentWindow.postMessage({ __vieneu_tts_cmd: "set_enabled", enabled: Boolean(enabledVal) }, "*");
                    }
                } catch {}
            });
        } catch {}
    }

    function setEnabledState(nextEnabled, propagate = true) {
        const target = Boolean(nextEnabled);
        if (isEnabled === target) {
            if (propagate && window.top === window.self) broadcastEnabledToFrames(isEnabled);
            return;
        }
        isEnabled = target;
        resetState();
        if (isEnabled) {
            setBtn("🎙️ TTS: BẬT", "#a6e3a1", "#11111b", !propagate);
        } else {
            setBtn("🎙️ TTS: TẮT", "#2f3146", "#e2e8f0", !propagate);
        }
        if (propagate) {
            if (window.top === window.self) {
                broadcastEnabledToFrames(isEnabled);
            } else {
                try {
                    window.top.postMessage({ __vieneu_tts_cmd: "sync_enabled", enabled: isEnabled }, "*");
                } catch {}
            }
        }
    }

    function toggleTTS() {
        setEnabledState(!isEnabled, true);
    }

    window.addEventListener("message", (ev) => {
        const data = ev && ev.data;
        if (!data || typeof data !== "object" || !data.__vieneu_tts_cmd) return;
        if (data.__vieneu_tts_cmd === "set_enabled" && window.top !== window.self) {
            setEnabledState(Boolean(data.enabled), false);
            if (isEnabled && !customSelector) tryActivateCueMode();
        } else if (data.__vieneu_tts_cmd === "query_enabled" && window.top === window.self) {
            try {
                if (ev.source) {
                    ev.source.postMessage({ __vieneu_tts_cmd: "set_enabled", enabled: isEnabled }, "*");
                }
            } catch {}
        } else if (data.__vieneu_tts_cmd === "sync_enabled" && window.top === window.self) {
            setEnabledState(Boolean(data.enabled), false);
            broadcastEnabledToFrames(isEnabled);
        } else if (data.__vieneu_tts_cmd === "frame_status" && window.top === window.self && isEnabled) {
            if (typeof data.label === "string" && data.bg && data.fg) {
                setBtn(data.label, data.bg, data.fg, true);
            }
        }
    });

    if (window.top !== window.self) {
        const askParentEnabled = () => {
            try {
                window.top.postMessage({ __vieneu_tts_cmd: "query_enabled" }, "*");
            } catch {}
        };
        setTimeout(askParentEnabled, 400);
        setTimeout(askParentEnabled, 1800);
    }

    function updateBarPositionForPiP() {
        const hasPiP = Boolean(document.pictureInPictureElement);
        if (hasPiP) {
            pipBtn.style.backgroundColor = "#89b4fa";
            pipBtn.style.color = "#11111b";
        } else {
            pipBtn.style.backgroundColor = "#2f3146";
            pipBtn.style.color = "#e2e8f0";
        }

        if (getSavedPositionForPage()) return;

        if (hasPiP) {
            bar.style.top = "16px";
            bar.style.bottom = "auto";
            bar.style.right = "16px";
            bar.style.left = "auto";
        } else {
            bar.style.top = "auto";
            bar.style.bottom = "16px";
            bar.style.right = "16px";
            bar.style.left = "auto";
        }
    }

    async function togglePictureInPicture() {
        try {
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture();
                updateBarPositionForPiP();
                return;
            }
            const videos = Array.from(document.querySelectorAll("video")).filter((v) => {
                const r = v.getBoundingClientRect();
                return r.width > 160 && r.height > 90 && !v.disablePictureInPicture;
            });
            if (!videos.length) return;
            videos.sort((a, b) => {
                const ra = a.getBoundingClientRect();
                const rb = b.getBoundingClientRect();
                return rb.width * rb.height - ra.width * ra.height;
            });
            await videos[0].requestPictureInPicture();
            updateBarPositionForPiP();
        } catch (err) {}
    }

    document.addEventListener("enterpictureinpicture", updateBarPositionForPiP, true);
    document.addEventListener("leavepictureinpicture", updateBarPositionForPiP, true);

    // --- Kéo thả tự do cụm nút ---
    dragHandle.addEventListener("pointerdown", (e) => {
        if (e.button !== 0 && e.pointerType === "mouse") return;
        e.preventDefault();
        e.stopPropagation();

        const rect = bar.getBoundingClientRect();
        bar.style.left = `${rect.left}px`;
        bar.style.top = `${rect.top}px`;
        bar.style.right = "auto";
        bar.style.bottom = "auto";

        isDragging = true;
        dragMoved = false;
        dragOffsetX = e.clientX - rect.left;
        dragOffsetY = e.clientY - rect.top;
        dragHandle.style.cursor = "grabbing";
        try {
            dragHandle.setPointerCapture(e.pointerId);
        } catch (err) {}
    });

    dragHandle.addEventListener("pointermove", (e) => {
        if (!isDragging) return;
        e.preventDefault();
        e.stopPropagation();

        const nextLeft = e.clientX - dragOffsetX;
        const nextTop = e.clientY - dragOffsetY;
        if (
            Math.abs(nextLeft - parseFloat(bar.style.left || 0)) > 2 ||
            Math.abs(nextTop - parseFloat(bar.style.top || 0)) > 2
        ) {
            dragMoved = true;
        }

        const clamped = clampPosition(nextLeft, nextTop);
        bar.style.left = `${clamped.left}px`;
        bar.style.top = `${clamped.top}px`;
    });

    function finishDrag(e) {
        if (!isDragging) return;
        isDragging = false;
        dragHandle.style.cursor = "grab";
        try {
            if (e && e.pointerId !== undefined) {
                dragHandle.releasePointerCapture(e.pointerId);
            }
        } catch (err) {}

        const rect = bar.getBoundingClientRect();
        const clamped = clampPosition(rect.left, rect.top);
        bar.style.left = `${clamped.left}px`;
        bar.style.top = `${clamped.top}px`;
        savePositionForPage(clamped.left, clamped.top);
    }

    dragHandle.addEventListener("pointerup", finishDrag);
    dragHandle.addEventListener("pointercancel", finishDrag);

    window.addEventListener("resize", () => {
        const saved = getSavedPositionForPage();
        if (!saved) return;
        const clamped = clampPosition(saved.left, saved.top);
        bar.style.left = `${clamped.left}px`;
        bar.style.top = `${clamped.top}px`;
        bar.style.right = "auto";
        bar.style.bottom = "auto";
    });

    function buildCssSelector(el) {
        if (!el || el === document.body || el === document.documentElement) return null;
        if (el.id && !/^\d/.test(el.id)) {
            return `#${CSS.escape(el.id)}`;
        }
        const parts = [];
        let curr = el;
        let depth = 0;
        while (curr && curr !== document.body && depth < 4) {
            let part = curr.tagName.toLowerCase();
            const validClasses = Array.from(curr.classList || [])
                .filter((c) => c && !c.startsWith("vieneu-") && c.length < 40)
                .slice(0, 2);
            if (validClasses.length) {
                part += "." + validClasses.map((c) => CSS.escape(c)).join(".");
            } else if (curr.parentElement) {
                const siblings = Array.from(curr.parentElement.children).filter(
                    (s) => s.tagName === curr.tagName
                );
                if (siblings.length > 1) {
                    part += `:nth-of-type(${siblings.indexOf(curr) + 1})`;
                }
            }
            parts.unshift(part);
            curr = curr.parentElement;
            depth++;
        }
        return parts.join(" > ");
    }

    function togglePickMode() {
        isPickingElement = !isPickingElement;
        pickBtn.style.backgroundColor = isPickingElement ? "#89b4fa" : "#2f3146";
        pickBtn.style.color = isPickingElement ? "#11111b" : "#e2e8f0";
        document.body.style.cursor = isPickingElement ? "crosshair" : "";
    }

    document.addEventListener(
        "click",
        (e) => {
            if (!isPickingElement) return;
            if (bar.contains(e.target)) return;
            e.preventDefault();
            e.stopPropagation();

            const sel = buildCssSelector(e.target);
            if (sel) {
                customSelector = sel;
                resetState();
                if (!isEnabled) toggleTTS();
                setBtn("🎙️ TTS: BẬT (Custom)", "#89dceb", "#11111b");
            }
            togglePickMode();
        },
        true
    );

    document.addEventListener(
        "pointerdown",
        (e) => {
            if (bar.contains(e.target)) return;
            const target = e.target;
            if (
                target &&
                target.closest &&
                target.closest(
                    "[class*='seek'], [class*='progress'], [class*='scrub'], [class*='slider'], [class*='timeline'], [role='slider']"
                )
            ) {
                enterSeekingState();
            }
        },
        true
    );

    document.addEventListener(
        "pointerup",
        () => {
            if (isSeeking) exitSeekingStateAfterSettle();
        },
        true
    );

    function getMainVideo() {
        const videos = Array.from(document.querySelectorAll("video")).filter((v) => {
            const r = v.getBoundingClientRect();
            return r.width > 160 && r.height > 90;
        });
        if (!videos.length) return document.querySelector("video");
        videos.sort((a, b) => {
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            return rb.width * rb.height - ra.width * ra.height;
        });
        return videos[0];
    }

    function syncVideoSeekTracking() {
        document.querySelectorAll("video").forEach((vid) => {
            if (!vid.dataset.vieneuSeekBound) {
                vid.dataset.vieneuSeekBound = "1";
                vid.addEventListener("seeking", enterSeekingState);
                vid.addEventListener("seeked", () => {
                    exitSeekingStateAfterSettle();
                    if (isEnabled && cueModeActive) sendSyncPing(vid);
                });
                vid.addEventListener("play", () => {
                    if (isEnabled && cueModeActive) sendSyncPing(vid);
                });
                vid.addEventListener("pause", () => {
                    if (isEnabled && cueModeActive) sendSyncPing(vid);
                });
            }

            const prevTime = lastVideoTimes.get(vid);
            const currTime = vid.currentTime;
            if (typeof currTime === "number" && !Number.isNaN(currTime)) {
                if (typeof prevTime === "number") {
                    const delta = Math.abs(currTime - prevTime);
                    if (delta > 1.5) {
                        enterSeekingState();
                        exitSeekingStateAfterSettle();
                    }
                }
                lastVideoTimes.set(vid, currTime);
            }
        });
    }

    btn.addEventListener("click", () => {
        if (dragMoved) {
            dragMoved = false;
            return;
        }
        toggleTTS();
    });
    pickBtn.addEventListener("click", togglePickMode);
    pipBtn.addEventListener("click", togglePictureInPicture);
    toggleArrowBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        applyCollapsedState(!isCollapsed);
    });

    bar.appendChild(dragHandle);
    bar.appendChild(btn);
    bar.appendChild(pickBtn);
    bar.appendChild(pipBtn);
    bar.appendChild(skipIntroBtn);
    bar.appendChild(saveIntroBtn);
    bar.appendChild(autoIntroBtn);
    bar.appendChild(clearIntroBtn);
    bar.appendChild(toggleArrowBtn);

    function mountBar() {
        if (!isSiteActive) {
            const existing = document.getElementById("vieneu-tts-bar");
            if (existing) existing.remove();
            return;
        }
        if (document.body && !document.getElementById("vieneu-tts-bar")) {
            document.body.appendChild(bar);
            if (!applySavedOrDefaultPosition()) {
                updateBarPositionForPiP();
            }
            applyCollapsedState(getSavedCollapsedForPage());
        }
    }

    function refreshSiteMenuCommand() {
        if (window.top !== window.self || typeof GM_registerMenuCommand !== "function") return;
        if (toggleSiteMenuId !== null && typeof GM_unregisterMenuCommand === "function") {
            try { GM_unregisterMenuCommand(toggleSiteMenuId); } catch {}
        }
        const host = normalizeHost(location.hostname);
        if (isSiteActive) {
            toggleSiteMenuId = GM_registerMenuCommand(`➖ Tắt VieNeu-TTS trên trang này (${host})`, () => {
                const allowed = loadHostList(ALLOWED_HOSTS_KEY).filter((h) => normalizeHost(h) !== host);
                saveHostList(ALLOWED_HOSTS_KEY, allowed);
                const blocked = loadHostList(BLOCKED_HOSTS_KEY);
                if (hostMatchesList(host, DEFAULT_ALLOWED_HOSTS) && !blocked.includes(host)) {
                    blocked.push(host);
                    saveHostList(BLOCKED_HOSTS_KEY, blocked);
                }
                isSiteActive = false;
                if (isEnabled) toggleTTS();
                mountBar();
                refreshSiteMenuCommand();
                scheduleCloudPush();
                showIntroToast(`🚫 Đã tắt VieNeu-TTS trên ${host}`);
            });
        } else {
            toggleSiteMenuId = GM_registerMenuCommand(`➕ Thêm trang này vào VieNeu-TTS (${host})`, () => {
                const blocked = loadHostList(BLOCKED_HOSTS_KEY).filter((h) => normalizeHost(h) !== host);
                saveHostList(BLOCKED_HOSTS_KEY, blocked);
                const allowed = loadHostList(ALLOWED_HOSTS_KEY);
                if (!allowed.includes(host)) {
                    allowed.push(host);
                    saveHostList(ALLOWED_HOSTS_KEY, allowed);
                }
                isSiteActive = true;
                mountBar();
                refreshSiteMenuCommand();
                scheduleCloudPush();
                showIntroToast(`✅ Đã thêm ${host} vào VieNeu-TTS`);
            });
        }
    }

    // --- Đồng bộ cấu hình với Google Drive qua Apps Script (VieNeu-TTS Cloud) ---
    const DEFAULT_CLOUD_SCRIPT_URL = "https://script.google.com/macros/s/AKfycbxj2diujFe-McEXpeCgl0p9hfTvNEwaKy9uYgK-Gxz8JHCq77ZFbgOjmogKvUDIQY6S/exec";

    function getCloudScriptUrl() {
        try {
            const saved = typeof GM_getValue === "function" ? GM_getValue(CLOUD_URL_KEY, null) : null;
            if (saved === null || saved === undefined) return DEFAULT_CLOUD_SCRIPT_URL;
            return String(saved).trim();
        } catch {
            return DEFAULT_CLOUD_SCRIPT_URL;
        }
    }

    function setCloudScriptUrl(url) {
        if (typeof GM_setValue === "function") {
            GM_setValue(CLOUD_URL_KEY, (url || "").trim());
        }
    }

    function collectLocalSyncConfig() {
        return {
            version: 1,
            updatedAt: new Date().toISOString(),
            allowed_hosts: loadHostList(ALLOWED_HOSTS_KEY),
            blocked_hosts: loadHostList(BLOCKED_HOSTS_KEY),
            intro_shows: loadIntroShows(),
            intro_auto: isAutoIntroEnabled(),
            positions: readJsonStorage(POS_STORAGE_KEY),
            collapsed: readJsonStorage(COLLAPSE_STORAGE_KEY),
        };
    }

    function mergeRemoteSyncConfig(remote) {
        if (!remote || typeof remote !== "object") return false;

        const mergedAllowed = Array.from(new Set([
            ...loadHostList(ALLOWED_HOSTS_KEY),
            ...(Array.isArray(remote.allowed_hosts) ? remote.allowed_hosts : []),
        ]));
        saveHostList(ALLOWED_HOSTS_KEY, mergedAllowed);

        const mergedBlocked = Array.from(new Set([
            ...loadHostList(BLOCKED_HOSTS_KEY),
            ...(Array.isArray(remote.blocked_hosts) ? remote.blocked_hosts : []),
        ])).filter((h) => !mergedAllowed.includes(h));
        saveHostList(BLOCKED_HOSTS_KEY, mergedBlocked);

        if (remote.intro_shows && typeof remote.intro_shows === "object") {
            const mergedShows = Object.assign({}, remote.intro_shows, loadIntroShows());
            saveIntroShows(mergedShows);
        }
        if (typeof remote.intro_auto === "boolean") {
            setAutoIntroEnabled(remote.intro_auto);
        }
        if (remote.positions && typeof remote.positions === "object") {
            const mergedPos = Object.assign({}, remote.positions, readJsonStorage(POS_STORAGE_KEY));
            writeJsonStorage(POS_STORAGE_KEY, mergedPos);
        }
        if (remote.collapsed && typeof remote.collapsed === "object") {
            const mergedCol = Object.assign({}, remote.collapsed, readJsonStorage(COLLAPSE_STORAGE_KEY));
            writeJsonStorage(COLLAPSE_STORAGE_KEY, mergedCol);
        }

        isSiteActive = checkSiteAllowed();
        mountBar();
        refreshSiteMenuCommand();
        updateIntroButtonsUI();
        return true;
    }

    function pushConfigToCloud(silent = true) {
        const url = getCloudScriptUrl();
        if (!url || !url.includes("script.google.com/")) return;
        GM_xmlhttpRequest({
            method: "POST",
            url: url,
            headers: { "Content-Type": "application/json; charset=utf-8" },
            data: JSON.stringify({
                action: "save_tampermonkey_sync",
                config: collectLocalSyncConfig(),
            }),
            timeout: 12000,
            onload: (r) => {
                if (silent) return;
                try {
                    const res = JSON.parse(r.responseText || "{}");
                    if (res.ok) showIntroToast("☁️ Đã lưu cấu hình lên Google Drive");
                    else showIntroToast("❌ Lỗi lưu Drive: " + (res.error || r.status));
                } catch {
                    showIntroToast("❌ Phản hồi Google Drive không hợp lệ");
                }
            },
            onerror: () => {
                if (!silent) showIntroToast("❌ Không kết nối được Google Apps Script");
            },
        });
    }

    function scheduleCloudPush() {
        const url = getCloudScriptUrl();
        if (!url) return;
        clearTimeout(cloudPushTimer);
        cloudPushTimer = setTimeout(() => pushConfigToCloud(true), 1500);
    }

    function syncWithCloud(manual = false) {
        let url = getCloudScriptUrl();
        if (!url && manual) {
            const entered = prompt(
                "Dán URL Google Apps Script (https://script.google.com/macros/s/.../exec) của VieNeu-TTS Cloud:",
                ""
            );
            if (!entered || !entered.trim()) return;
            url = entered.trim();
            setCloudScriptUrl(url);
        }
        if (!url || !url.includes("script.google.com/")) {
            if (manual) showIntroToast("⚠️ URL Google Apps Script không hợp lệ");
            return;
        }
        const syncUrl = url + (url.includes("?") ? "&" : "?") + "action=tampermonkey_sync";
        if (manual) showIntroToast("⏳ Đang đồng bộ với Google Drive...");
        GM_xmlhttpRequest({
            method: "GET",
            url: syncUrl,
            timeout: 12000,
            onload: (r) => {
                try {
                    const res = JSON.parse(r.responseText || "{}");
                    if (!res.ok) {
                        if (manual) showIntroToast("❌ Lỗi Drive: " + (res.error || r.status));
                        return;
                    }
                    if (res.config) mergeRemoteSyncConfig(res.config);
                    if (typeof GM_setValue === "function") GM_setValue(CLOUD_LAST_PULL_KEY, Date.now());
                    pushConfigToCloud(!manual);
                } catch {
                    if (manual) showIntroToast("❌ Lỗi đọc dữ liệu từ Google Drive");
                }
            },
            onerror: () => {
                if (manual) showIntroToast("❌ Không kết nối được Google Drive");
            },
        });
    }

    if (window.top === window.self && typeof GM_registerMenuCommand === "function") {
        GM_registerMenuCommand("☁️ Đồng bộ cấu hình Google Drive (VieNeu Cloud)", () => syncWithCloud(true));
        GM_registerMenuCommand("⚙️ Đổi link Google Apps Script", () => {
            const cur = getCloudScriptUrl();
            const entered = prompt(
                "Nhập URL Google Apps Script (https://script.google.com/macros/s/.../exec). Để trống để tắt đồng bộ cấu hình:",
                cur
            );
            if (entered === null) return;
            setCloudScriptUrl(entered.trim());
            showIntroToast(entered.trim() ? "✅ Đã lưu link Apps Script" : "⏸ Đã tắt đồng bộ cấu hình Drive");
        });
    }

    if (window.top === window.self && getCloudScriptUrl()) {
        const lastPull = typeof GM_getValue === "function" ? Number(GM_getValue(CLOUD_LAST_PULL_KEY, 0)) : 0;
        if (Date.now() - lastPull >= CLOUD_PULL_INTERVAL_MS) {
            setTimeout(() => syncWithCloud(false), 2500);
        }
    }

    refreshSiteMenuCommand();
    if (document.body) mountBar();
    else window.addEventListener("DOMContentLoaded", mountBar);

    setInterval(mountBar, 2000);

    // Reset cue mode khi YouTube chuyển sang video mới (SPA)
    window.addEventListener("yt-navigate-finish", () => {
        resetCueState();
        lastRawText = "";
        lastSentText = "";
    });

    document.addEventListener("keydown", (e) => {
        if (e.altKey && e.key.toLowerCase() === "y") {
            e.preventDefault();
            toggleTTS();
        }
    });

    function postToApp(url, payload, contentType, onOk) {
        GM_xmlhttpRequest({
            method: "POST",
            url: url,
            headers: {
                "Content-Type": contentType,
                "X-VieNeu": "1",
            },
            data: payload,
            timeout: 3500,
            onload: (r) => {
                if (!isEnabled) return;
                if (r.responseText === "idle") {
                    setBtn("🎙️ TTS: BẬT (app chưa Bắt đầu)", "#f9e2af", "#11111b");
                    if (cueModeActive) cueRetryAfter = Date.now() + 2000;
                } else if (r.status === 200) {
                    const label = customSelector
                        ? "🎙️ TTS: BẬT (Custom)"
                        : cueModeActive
                        ? "🎙️ TTS: BẬT (0ms)"
                        : "🎙️ TTS: BẬT";
                    setBtn(label, "#a6e3a1", "#11111b");
                    if (onOk) onOk(r.responseText);
                }
            },
            onerror: () => {
                if (isEnabled) setBtn("🎙️ TTS: KHÔNG THẤY APP", "#f38ba8", "#11111b");
            },
            ontimeout: () => {
                if (isEnabled) setBtn("🎙️ TTS: KHÔNG THẤY APP", "#f38ba8", "#11111b");
            },
        });
    }

    function sendDebug(msg) {
        try {
            GM_xmlhttpRequest({
                method: "POST",
                url: ENDPOINT_DEBUG,
                headers: { "Content-Type": "text/plain; charset=utf-8", "X-VieNeu": "1" },
                data: String(msg),
                timeout: 2000,
            });
        } catch (e) {}
    }

    // --- Bắt trực tiếp response /api/timedtext mà YouTube Player tự tải (có sẵn pot & tlang) ---
    let interceptedYtBundle = null;

    function parseYouTubeJson3Events(data, vidId, langKey) {
        const events = Array.isArray(data?.events) ? data.events : [];
        const rawCues = [];
        for (const ev of events) {
            if (!Array.isArray(ev.segs) || typeof ev.tStartMs !== "number") continue;
            const rawTxt = ev.segs.map((s) => s.utf8 || "").join("").replace(/\n+/g, " ");
            const txt = cleanSubtitle(rawTxt);
            if (!txt) continue;
            const start = ev.tStartMs / 1000.0;
            const dur = Math.max(0.6, (ev.dDurationMs || 2500) / 1000.0);
            rawCues.push({ start, end: start + dur, text: txt });
        }
        if (rawCues.length < 2) return null;
        const cues = [];
        for (const c of rawCues) {
            if (cues.length) {
                const prev = cues[cues.length - 1];
                if (c.text === prev.text && c.start <= prev.end + 0.3) {
                    prev.end = Math.max(prev.end, c.end);
                    continue;
                }
                if (c.start < prev.end) {
                    prev.end = Math.max(prev.start + 0.4, c.start);
                }
            }
            cues.push(c);
        }
        return { key: `yt:${vidId}:${langKey}`, vidId, cues };
    }

    function parseSubtitleTimestamp(ts) {
        const parts = String(ts || "").trim().replace(",", ".").split(":");
        if (parts.length === 3) {
            return (parseFloat(parts[0]) || 0) * 3600 + (parseFloat(parts[1]) || 0) * 60 + (parseFloat(parts[2]) || 0);
        }
        if (parts.length === 2) {
            return (parseFloat(parts[0]) || 0) * 60 + (parseFloat(parts[1]) || 0);
        }
        return NaN;
    }

    function parseVttOrSrtText(rawText, urlHint = "") {
        if (!rawText || typeof rawText !== "string") return null;
        if (rawText.length > 3 * 1024 * 1024) return null;
        const head = rawText.slice(0, 600);
        if (!/^\s*WEBVTT/i.test(head) && !/\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{1,2}:\d{2}/.test(head)) {
            return null;
        }
        const blocks = rawText.replace(/^\uFEFF/, "").split(/\r?\n\s*\r?\n/);
        const timeRe = /(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})/;
        const cues = [];
        for (const block of blocks) {
            const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            if (!lines.length) continue;
            let tIdx = -1;
            for (let i = 0; i < lines.length; i++) {
                if (timeRe.test(lines[i])) {
                    tIdx = i;
                    break;
                }
            }
            if (tIdx < 0) continue;
            const m = lines[tIdx].match(timeRe);
            const start = parseSubtitleTimestamp(m[1]);
            const end = parseSubtitleTimestamp(m[2]);
            if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
            const joinedRaw = lines.slice(tIdx + 1).join(" ");
            if (/#xywh=|\.(?:jpg|jpeg|png|webp)(?:[#?]|$)/i.test(joinedRaw)) continue;
            const rawTxt = joinedRaw
                .replace(/<div[^>]*class=["'][^"']*art-subtitle-second[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, " ")
                .replace(/<[^>]+>/g, " ")
                .replace(/\{[^}]+\}/g, " ");
            const txt = cleanSubtitle(rawTxt);
            if (txt) cues.push({ start, end, text: txt });
        }
        if (cues.length < 2) return null;
        cues.sort((a, b) => a.start - b.start);
        const pageKey = getPageKey();
        return {
            key: `websub:${pageKey}:${urlHint ? urlHint.slice(-40) : cues.length}`,
            pageKey,
            cues,
        };
    }

    function maybeCaptureWebSubtitleText(url, text) {
        const parsed = parseVttOrSrtText(text, url);
        if (!parsed) return;
        const prev = interceptedWebSubBundle;
        const sameAsPrev =
            prev &&
            prev.pageKey === parsed.pageKey &&
            prev.cues.length === parsed.cues.length &&
            prev.cues[0]?.text === parsed.cues[0]?.text &&
            prev.cues[prev.cues.length - 1]?.text === parsed.cues[parsed.cues.length - 1]?.text;
        interceptedWebSubBundle = parsed;
        if (sameAsPrev) return;
        cueModeActive = false;
        cueAttemptedKey = "";
        cueFailCount = 0;
        cueRetryAfter = 0;
        sendDebug(`Bắt được phụ đề web (${parsed.cues.length} câu) để sinh giọng trước`);
    }

    function isLikelySubtitleUrl(url) {
        return /\.(vtt|srt|ass|ssa)(\?|$|#)/i.test(url) || /(subtitle|subtitles|caption|captions|timedtext)/i.test(url);
    }

    function isBinaryMediaUrl(url) {
        return /\.(mp4|m4v|m4s|ts|mkv|webm|mp3|aac|jpg|jpeg|png|webp|gif|woff2?|ttf|css|js|ico)(\?|$|#)/i.test(url);
    }

    function installSubtitleNetworkHook() {
        const isYt = location.hostname.includes("youtube.com");
        try {
            const pageWin = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
            if (pageWin.__vieneuTimedTextHooked) return;
            pageWin.__vieneuTimedTextHooked = true;

            const origFetch = pageWin.fetch;
            if (typeof origFetch === "function") {
                pageWin.fetch = async function (...args) {
                    const res = await origFetch.apply(this, args);
                    try {
                        const reqUrl = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
                        if (isYt && reqUrl.includes("/api/timedtext")) {
                            const cloned = res.clone();
                            cloned.json().then((json) => {
                                const u = new URL(reqUrl, location.origin);
                                const v = u.searchParams.get("v") || getYouTubeVideoId();
                                const lg = u.searchParams.get("tlang") || u.searchParams.get("lang") || "auto";
                                const parsed = parseYouTubeJson3Events(json, v, lg);
                                if (parsed) {
                                    interceptedYtBundle = parsed;
                                    cueAttemptedKey = "";
                                    sendDebug(`Bắt được timedtext YouTube (${parsed.cues.length} câu, lang=${lg})`);
                                }
                            }).catch(() => {});
                        } else if (!isYt && reqUrl && !isBinaryMediaUrl(reqUrl)) {
                            const ctype = (res.headers && res.headers.get("content-type")) || "";
                            const clen = Number((res.headers && res.headers.get("content-length")) || 0);
                            if (
                                (isLikelySubtitleUrl(reqUrl) || /text\/vtt|subrip|text\/plain/i.test(ctype)) &&
                                (!clen || clen < 2 * 1024 * 1024)
                            ) {
                                res.clone().text().then((txt) => maybeCaptureWebSubtitleText(reqUrl, txt)).catch(() => {});
                            }
                        }
                    } catch (e) {}
                    return res;
                };
            }

            const origOpen = pageWin.XMLHttpRequest.prototype.open;
            const origSend = pageWin.XMLHttpRequest.prototype.send;
            pageWin.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
                this.__vieneuUrl = typeof url === "string" ? url : "";
                return origOpen.call(this, method, url, ...rest);
            };
            pageWin.XMLHttpRequest.prototype.send = function (...args) {
                if (this.__vieneuUrl) {
                    const reqUrl = this.__vieneuUrl;
                    if (isYt && reqUrl.includes("/api/timedtext")) {
                        this.addEventListener("load", function () {
                            try {
                                if (!this.responseText || this.responseText[0] !== "{") return;
                                const json = JSON.parse(this.responseText);
                                const u = new URL(reqUrl, location.origin);
                                const v = u.searchParams.get("v") || getYouTubeVideoId();
                                const lg = u.searchParams.get("tlang") || u.searchParams.get("lang") || "auto";
                                const parsed = parseYouTubeJson3Events(json, v, lg);
                                if (parsed) {
                                    interceptedYtBundle = parsed;
                                    cueAttemptedKey = "";
                                    sendDebug(`Bắt được timedtext XHR (${parsed.cues.length} câu, lang=${lg})`);
                                }
                            } catch (e) {}
                        });
                    } else if (!isYt && !isBinaryMediaUrl(reqUrl)) {
                        this.addEventListener("load", function () {
                            try {
                                if (this.responseType && this.responseType !== "text") return;
                                const txt = this.responseText;
                                if (txt && (isLikelySubtitleUrl(reqUrl) || /^\s*WEBVTT/i.test(txt.slice(0, 64)))) {
                                    maybeCaptureWebSubtitleText(reqUrl, txt);
                                }
                            } catch (e) {}
                        });
                    }
                }
                return origSend.apply(this, args);
            };
        } catch (e) {}
    }
    installSubtitleNetworkHook();

    function sendToVieNeu(text) {
        if (cueModeActive) return;
        postToApp(ENDPOINT, text, "text/plain; charset=utf-8");
    }

    function sendSyncPing(vid) {
        if (!vid || !cueSessionId) return;
        postToApp(
            ENDPOINT_SYNC,
            JSON.stringify({
                id: cueSessionId,
                t: vid.currentTime || 0,
                paused: Boolean(vid.paused),
                rate: vid.playbackRate || 1.0,
            }),
            "application/json; charset=utf-8"
        );
    }

    function isNoiseLine(text) {
        const t = text.trim();
        if (!t) return true;

        if (/^-?\d{1,3}:\d{2}(?::\d{2})?(?:\s*[\/\-–—]\s*-?\d{1,3}:\d{2}(?::\d{2})?)?[\s.…·•]*$/.test(t)) {
            return true;
        }
        if (/\b(19|20)\d{2}\b.*(\*|•|\/|imdb|tmdb|phút|min)/i.test(t) && t.length < 60) {
            return true;
        }
        if (/^\d+(\.\d+)?\s*(\/\s*\d+(\.\d+)?)?$/.test(t)) return true;

        const uiKeywords = [
            "âm thanh", "phụ đề", "tốc độ", "chất lượng", "màn hình", "toàn màn hình",
            "tắt tiếng", "âm lượng", "cài đặt", "vietsub", "thuyết minh", "lồng tiếng",
            "1080p", "720p", "480p", "2160p", "4k", "hdr", "auto", "tự động",
            "audio", "subtitles", "captions", "playback speed", "quality", "fullscreen",
            "settings", "mute", "volume", "server", "tập "
        ];
        const lower = t.toLowerCase();
        if (t.length <= 28 && uiKeywords.some((k) => lower === k || lower.startsWith(k + ":"))) {
            return true;
        }

        return false;
    }

    function cleanSubtitle(text) {
        const cleaned = text
            .replace(/\[[^\]]*\]/g, "")
            .replace(/\([^\)]*\)/g, "")
            .replace(/【[^】]*】/g, "")
            .replace(/[♪♫♬]+/g, "")
            .replace(/\s+/g, " ")
            .trim();

        if (!cleaned || isNoiseLine(cleaned)) return "";
        return cleaned;
    }

    // --- Trích xuất toàn bộ cues YouTube (timedtext json3) ---
    function getYouTubeVideoId() {
        try {
            const u = new URL(location.href);
            if (u.searchParams.get("v")) return u.searchParams.get("v");
            const m = location.pathname.match(/\/(?:shorts|embed|live)\/([^/?#]+)/);
            return m ? m[1] : "";
        } catch (e) {
            return "";
        }
    }

    async function extractYouTubeCues() {
        if (!location.hostname.includes("youtube.com")) return null;
        const vidId = getYouTubeVideoId();
        if (!vidId) return null;

        if (interceptedYtBundle && interceptedYtBundle.vidId === vidId && interceptedYtBundle.cues.length >= 2) {
            return interceptedYtBundle;
        }

        const pageWin = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
        let player = null;
        try {
            player = pageWin.document.getElementById("movie_player") || document.getElementById("movie_player");
        } catch (e) {
            player = document.getElementById("movie_player");
        }

        let trackUrl = "";
        let langTag = "";
        let tlang = "";

        try {
            const activeTrack = player && typeof player.getOption === "function" ? player.getOption("captions", "track") : null;
            if (activeTrack) {
                if (activeTrack.baseUrl) trackUrl = activeTrack.baseUrl;
                if (activeTrack.languageCode) langTag = activeTrack.languageCode;
                if (activeTrack.translationLanguage && activeTrack.translationLanguage.languageCode) {
                    tlang = activeTrack.translationLanguage.languageCode;
                }
            }
            let resp = null;
            try {
                resp = (player && typeof player.getPlayerResponse === "function" && player.getPlayerResponse()) || pageWin.ytInitialPlayerResponse;
            } catch (e) {}

            let tracks = resp?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
            if (!Array.isArray(tracks) || !tracks.length) {
                try {
                    const htmlRes = await fetch(location.href, { credentials: "include" });
                    const htmlTxt = await htmlRes.text();
                    const m = htmlTxt.match(/"captionTracks"\s*:\s*(\[\{.*?\}\])/);
                    if (m && m[1]) tracks = JSON.parse(m[1]);
                } catch (e) {}
            }

            if (!trackUrl && Array.isArray(tracks) && tracks.length) {
                const picked =
                    (langTag && tracks.find((t) => t.languageCode === langTag)) ||
                    tracks.find((t) => t.languageCode === "vi") ||
                    tracks.find((t) => t.languageCode && t.languageCode.startsWith("en")) ||
                    tracks[0];
                if (picked?.baseUrl) {
                    trackUrl = picked.baseUrl;
                    langTag = picked.languageCode || "";
                }
            }
        } catch (e) {}

        if (!trackUrl) {
            sendDebug("YouTube: chưa thấy trackUrl phụ đề (thử tắt rồi bật lại nút CC trên YouTube).");
            return null;
        }

        let jsonUrl = trackUrl + (trackUrl.includes("?") ? "&" : "?") + "fmt=json3";
        if (tlang && !/[?&]tlang=/.test(jsonUrl)) {
            jsonUrl += `&tlang=${encodeURIComponent(tlang)}`;
        } else if (!tlang && langTag && !langTag.startsWith("vi")) {
            const domSub = Array.from(document.querySelectorAll(".ytp-caption-segment"))
                .map((el) => el.innerText || "")
                .join(" ");
            if (/[àáảãạăắằẳẵặâấầẩẫậđèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵ]/i.test(domSub)) {
                jsonUrl += "&tlang=vi";
                tlang = "vi";
            }
        }

        const res = await fetch(jsonUrl, { credentials: "include" });
        if (!res.ok) {
            sendDebug(`YouTube timedtext HTTP ${res.status} (thử tắt/bật lại nút CC trên YouTube để bắt tự động).`);
            return null;
        }
        const rawBody = await res.text();
        if (!rawBody || rawBody[0] !== "{") {
            sendDebug(`YouTube timedtext trả rỗng/HTML (len=${rawBody ? rawBody.length : 0}) - thử tắt/bật lại nút CC.`);
            return null;
        }
        const data = JSON.parse(rawBody);
        return parseYouTubeJson3Events(data, vidId, tlang || langTag || "auto");
    }

    // --- Trích xuất toàn bộ cues từ HTML5 <video>.textTracks hoặc <track src> ---
    async function extractHtml5VideoCues() {
        const vid = getMainVideo();
        if (!vid) return null;
        if (vid.textTracks && vid.textTracks.length) {
            const orderedTracks = [
                ...Array.from(vid.textTracks).filter((t) => t.mode === "showing"),
                ...Array.from(vid.textTracks).filter((t) => t.mode === "hidden"),
            ];
            for (const track of orderedTracks) {
                if (track.cues && track.cues.length >= 2) {
                    const cues = [];
                    for (const cue of track.cues) {
                        const rawCue = cue.text || "";
                        if (/#xywh=|\.(?:jpg|jpeg|png|webp)(?:[#?]|$)/i.test(rawCue)) continue;
                        const plain = rawCue
                            .replace(/<div[^>]*class=["'][^"']*art-subtitle-second[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, " ")
                            .replace(/<[^>]+>/g, " ");
                        const txt = cleanSubtitle(plain);
                        if (txt && cue.endTime > cue.startTime) {
                            cues.push({
                                start: cue.startTime,
                                end: cue.endTime,
                                text: txt,
                            });
                        }
                    }
                    if (cues.length >= 2) {
                        return {
                            key: `html5:${getPageKey()}:${track.language || track.label || cues.length}`,
                            cues,
                        };
                    }
                }
            }
        }
        const trackEls = vid.querySelectorAll("track[src]");
        for (const tr of trackEls) {
            const src = tr.getAttribute("src");
            if (!src) continue;
            try {
                const res = await fetch(src);
                if (res.ok) {
                    const txt = await res.text();
                    const parsed = parseVttOrSrtText(txt, src);
                    if (parsed) return parsed;
                }
            } catch (e) {}
        }
        return null;
    }

    async function tryActivateCueMode() {
        if (cueLoading || customSelector || Date.now() < cueRetryAfter) return;
        const vid = getMainVideo();
        if (!vid) return;

        const activeTrackEl = vid.querySelector("track[src]");
        const activeTrackSrc = activeTrackEl ? (activeTrackEl.getAttribute("src") || "") : "";
        const currentKey = location.hostname.includes("youtube.com")
            ? `yt:${getYouTubeVideoId()}`
            : `html5:${getPageKey()}${activeTrackSrc ? `:${activeTrackSrc}` : ""}`;
        if (!currentKey || currentKey === cueAttemptedKey) return;

        cueLoading = true;
        cueRetryAfter = Date.now() + 2500;
        try {
            let bundle = await extractYouTubeCues();
            if (!bundle && interceptedWebSubBundle && interceptedWebSubBundle.pageKey === getPageKey()) {
                bundle = interceptedWebSubBundle;
            }
            if (!bundle) bundle = await extractHtml5VideoCues();
            if (!bundle || !bundle.cues.length) {
                cueFailCount++;
                if (cueFailCount >= 10) cueAttemptedKey = currentKey;
                return;
            }
            cueFailCount = 0;
            cueAttemptedKey = currentKey;
            lastCueTrackSrc = activeTrackSrc;
            const sessionId = `${bundle.key}:${Date.now()}`;
            clearTimeout(debounceTimer);
            cueSessionId = sessionId;
            cueModeActive = true;
            postToApp(
                ENDPOINT_CUES,
                JSON.stringify({
                    id: sessionId,
                    t: vid.currentTime || 0,
                    paused: Boolean(vid.paused),
                    rate: vid.playbackRate || 1.0,
                    cues: bundle.cues,
                }),
                "application/json; charset=utf-8",
                () => {
                    clearTimeout(debounceTimer);
                    cueSessionId = sessionId;
                    cueModeActive = true;
                    setBtn("🎙️ TTS: BẬT (0ms)", "#a6e3a1", "#11111b");
                }
            );
        } catch (e) {
            cueAttemptedKey = currentKey;
        } finally {
            cueLoading = false;
        }
    }

    function extractNewPart(newText, prevText) {
        if (!prevText) return newText;
        const newLow = newText.toLowerCase();
        const prevLow = prevText.toLowerCase();

        if (newLow === prevLow) return "";
        if (newLow.startsWith(prevLow)) {
            return newText.slice(prevText.length).replace(/^[\s,.;:!?-]+/, "").trim();
        }

        const prevWords = prevLow.split(" ");
        const newWords = newText.split(" ");
        const newWordsLow = newLow.split(" ");

        const maxCheck = Math.min(prevWords.length, newWordsLow.length);
        for (let len = maxCheck; len >= 2; len--) {
            const tail = prevWords.slice(-len).join(" ");
            const head = newWordsLow.slice(0, len).join(" ");
            if (tail === head) {
                return newWords.slice(len).join(" ").trim();
            }
        }
        return newText;
    }

    function getVideoTrackSubtitles() {
        const videos = document.querySelectorAll("video");
        const lines = [];
        for (const vid of videos) {
            if (!vid.textTracks || !vid.textTracks.length) continue;
            for (const track of vid.textTracks) {
                if (track.mode === "showing" && track.activeCues && track.activeCues.length) {
                    for (const cue of track.activeCues) {
                        if (cue.text) {
                            const plain = cue.text.replace(/<[^>]+>/g, " ").trim();
                            if (plain && !isNoiseLine(plain)) lines.push(plain);
                        }
                    }
                }
            }
        }
        return lines.join(" ");
    }

    const KNOWN_SUB_SELECTORS = [
        ".ytp-caption-segment",
        "#cinemaSubtitleOverlay",
        ".cd-watch-subtitle-layer",
        ".art-subtitle .art-subtitle-vi",
        ".art-subtitle .art-subtitle-line",
        ".art-subtitle",
        ".vjs-text-track-display .vjs-text-track-cue > div",
        ".vjs-text-track-cue",
        ".jw-text-track-cue",
        ".plyr__caption",
        ".fp-subtitle span",
        ".shaka-text-container span",
        ".bmpui-ui-subtitle-label",
        "[class*='caption-segment']",
        "[class*='captions-text']",
        "[class*='subtitle-text']",
        "[class*='subtitles'] [class*='cue']",
        "[class*='vtt-cue']",
        ".caption-window .captions-text",
    ];

    function getKnownSelectorSubtitles() {
        for (const sel of KNOWN_SUB_SELECTORS) {
            const nodes = document.querySelectorAll(sel);
            if (!nodes.length) continue;
            const text = Array.from(nodes)
                .filter((el) => {
                    const st = getComputedStyle(el);
                    return st.display !== "none" && st.visibility !== "hidden" && parseFloat(st.opacity) > 0;
                })
                .map((el) => (el.innerText || el.textContent || "").trim())
                .filter((t) => t && !isNoiseLine(t))
                .join(" ");
            if (text) return text;
        }
        return "";
    }

    function isInsidePlayerControl(el) {
        return Boolean(
            el.closest(
                "[class*='control'], [class*='menu'], [class*='popup'], [class*='popover'], [class*='dropdown'], [class*='setting'], [class*='toolbar'], [role='menu'], [role='dialog'], button, select"
            )
        );
    }

    function getHeuristicVideoSubtitles() {
        const videos = Array.from(document.querySelectorAll("video")).filter((v) => {
            const r = v.getBoundingClientRect();
            return r.width > 200 && r.height > 120;
        });
        if (!videos.length) return "";

        const candidates = [];
        for (const vid of videos) {
            const vr = vid.getBoundingClientRect();
            const els = document.querySelectorAll("div, p, span");
            for (const el of els) {
                if (bar.contains(el) || el.contains(vid) || el.querySelector("video")) continue;
                if (el.children.length > 3) continue;
                if (isInsidePlayerControl(el)) continue;

                const r = el.getBoundingClientRect();
                if (r.width < 30 || r.height < 14 || r.height > 150) continue;

                const insideVideoX = r.left >= vr.left - 5 && r.right <= vr.right + 5;
                const insideVideoY = r.bottom <= vr.bottom - 5 && r.top >= vr.top + vr.height * 0.5;
                if (!insideVideoX || !insideVideoY) continue;

                const st = getComputedStyle(el);
                if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) {
                    continue;
                }

                const txt = (el.innerText || "").trim();
                if (!txt || txt.length > 240 || isNoiseLine(txt)) continue;

                candidates.push(txt);
            }
        }
        return candidates.join(" ");
    }

    function extractSubtitleFromPage() {
        if (customSelector) {
            const nodes = document.querySelectorAll(customSelector);
            if (nodes.length) {
                return Array.from(nodes)
                    .map((el) => (el.innerText || el.textContent || "").trim())
                    .filter((t) => t && !isNoiseLine(t))
                    .join(" ");
            }
        }

        return (
            getVideoTrackSubtitles() ||
            getKnownSelectorSubtitles() ||
            getHeuristicVideoSubtitles() ||
            ""
        );
    }

    setInterval(() => {
        if (!isSiteActive) return;
        syncVideoSeekTracking();
        if (!isEnabled || isPickingElement || isSeeking) return;

        if (!customSelector) {
            if (cueModeActive) {
                const vid = getMainVideo();
                if (vid) {
                    const trEl = vid.querySelector("track[src]");
                    const trSrc = trEl ? (trEl.getAttribute("src") || "") : "";
                    if (trSrc && lastCueTrackSrc && trSrc !== lastCueTrackSrc) {
                        cueModeActive = false;
                        cueAttemptedKey = "";
                        lastCueTrackSrc = "";
                        tryActivateCueMode();
                        return;
                    }
                    const now = Date.now();
                    if (now - lastSyncAt >= SYNC_MS) {
                        lastSyncAt = now;
                        sendSyncPing(vid);
                    }
                }
                return;
            }
            tryActivateCueMode();
        }

        const raw = extractSubtitleFromPage();
        const cleaned = cleanSubtitle(raw);

        if (!cleaned || cleaned === lastRawText) return;
        lastRawText = cleaned;

        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
            const toSend = extractNewPart(cleaned, lastSentText);
            if (toSend && toSend.length >= 2) {
                lastSentText = cleaned;
                sendToVieNeu(toSend);
            }
        }, DEBOUNCE_MS);
    }, POLL_MS);

    // --- Tính năng Skip Intro (ẩn gọn trên thanh bar ngoài khung video + phím S) ---
    const skippedIntroEpisodes = new Set();

    function loadIntroShows() {
        try {
            const raw = typeof GM_getValue === "function"
                ? GM_getValue(INTRO_SHOWS_KEY, "{}")
                : localStorage.getItem(INTRO_SHOWS_KEY) || "{}";
            return JSON.parse(raw);
        } catch {
            return {};
        }
    }

    function saveIntroShows(data) {
        const raw = JSON.stringify(data);
        if (typeof GM_setValue === "function") GM_setValue(INTRO_SHOWS_KEY, raw);
        else localStorage.setItem(INTRO_SHOWS_KEY, raw);
    }

    function isAutoIntroEnabled() {
        if (typeof GM_getValue === "function") return GM_getValue(INTRO_AUTO_KEY, true);
        return localStorage.getItem(INTRO_AUTO_KEY) !== "false";
    }

    function setAutoIntroEnabled(val) {
        if (typeof GM_setValue === "function") GM_setValue(INTRO_AUTO_KEY, val);
        else localStorage.setItem(INTRO_AUTO_KEY, String(val));
    }

    function getIntroShowKey() {
        let path = location.pathname.replace(/\/+$/, "") || "default";
        path = path.replace(/\.html?$/i, "");
        path = path.replace(/[-_/](tap|tập|ep|episode)[-_]?\d+$/i, "");
        return path || "default";
    }

    function getIntroEpisodeKey() {
        return location.pathname + location.search;
    }

    function formatIntroTime(sec) {
        const s = Math.max(0, Math.floor(sec));
        return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, "0")}`;
    }

    function showIntroToast(text) {
        const host = document.fullscreenElement || document.body;
        if (!host) return;
        let toast = document.getElementById("vieneu-intro-toast");
        if (!toast) {
            toast = document.createElement("div");
            toast.id = "vieneu-intro-toast";
            Object.assign(toast.style, {
                position: "fixed",
                top: "18px",
                left: "50%",
                transform: "translateX(-50%)",
                background: "rgba(0, 0, 0, 0.82)",
                color: "#fff",
                padding: "6px 14px",
                borderRadius: "20px",
                fontSize: "13px",
                fontWeight: "600",
                zIndex: "2147483647",
                pointerEvents: "none",
                transition: "opacity 0.25s",
                border: "1px solid rgba(255,255,255,0.2)",
                fontFamily: "Segoe UI, sans-serif",
            });
        }
        if (toast.parentElement !== host) host.appendChild(toast);
        toast.textContent = text;
        toast.style.opacity = "1";
        clearTimeout(toast._timer);
        toast._timer = setTimeout(() => { toast.style.opacity = "0"; }, 2000);
    }

    function updateIntroButtonsUI() {
        const shows = loadIntroShows();
        const saved = shows[getIntroShowKey()];
        const autoOn = isAutoIntroEnabled();

        skipIntroBtn.innerText = saved ? `⏭ ${formatIntroTime(saved)}` : `⏭ +${DEFAULT_SKIP_SEC}s`;
        saveIntroBtn.title = saved
            ? `Đang lưu mốc ${formatIntroTime(saved)} — bấm để cập nhật mốc mới`
            : "Lưu thời điểm hiện tại làm mốc hết Intro cho các tập sau";
        autoIntroBtn.innerText = autoOn ? "Auto:ON" : "Auto:OFF";
        autoIntroBtn.style.color = autoOn ? "#4ade80" : "#f87171";
        clearIntroBtn.style.display = (!isCollapsed && saved) ? "inline-flex" : "none";
    }

    function performIntroSkip(video, targetSec) {
        if (!video || !isFinite(video.duration) || video.duration <= 0) return;
        const clamped = Math.min(targetSec, Math.max(0, video.duration - 5));
        video.currentTime = clamped;
        showIntroToast(`⏭ Đã tua đến ${formatIntroTime(clamped)}`);
    }

    function findPageSkipIntroButton() {
        const rpBtn = document.getElementById("rpSkipIntroFloat");
        if (rpBtn && rpBtn.offsetParent !== null) return rpBtn;

        const candidates = document.querySelectorAll("button, a, [role='button']");
        for (const el of candidates) {
            if (bar.contains(el) || el.offsetParent === null) continue;
            const txt = (el.innerText || el.textContent || "").trim();
            if (/^(bỏ qua giới thiệu|bỏ qua intro|skip intro|skip opening|skip recap)/i.test(txt)) {
                return el;
            }
        }
        return null;
    }

    function tryAutoSkipIntro(video) {
        if (!video || !isAutoIntroEnabled()) return;
        const epKey = getIntroEpisodeKey();
        if (skippedIntroEpisodes.has(epKey)) return;

        const savedIntroEnd = loadIntroShows()[getIntroShowKey()];
        if (savedIntroEnd && savedIntroEnd > AUTO_SKIP_MAX_START) {
            if (isFinite(video.duration) && video.duration > savedIntroEnd + 20) {
                if (video.currentTime <= AUTO_SKIP_MAX_START) {
                    skippedIntroEpisodes.add(epKey);
                    performIntroSkip(video, savedIntroEnd);
                } else {
                    skippedIntroEpisodes.add(epKey);
                }
            }
            return;
        }

        // Nếu chưa lưu mốc riêng: tự động bấm nút Bỏ qua giới thiệu của trang (nếu có, VD: #rpSkipIntroFloat trên rophim.info)
        if (isFinite(video.duration) && video.duration > 120 && video.currentTime > 0 && video.currentTime <= AUTO_SKIP_MAX_START) {
            const pageSkipBtn = findPageSkipIntroButton();
            if (pageSkipBtn) {
                skippedIntroEpisodes.add(epKey);
                pageSkipBtn.click();
                showIntroToast("⏭ Đã tự động bỏ qua giới thiệu");
            }
        }
    }

    function hookIntroVideo(video) {
        if (!video || video._vieneuIntroHooked) return;
        video._vieneuIntroHooked = true;
        const onReady = () => tryAutoSkipIntro(video);
        video.addEventListener("loadedmetadata", onReady);
        video.addEventListener("playing", onReady);
        video.addEventListener("timeupdate", () => {
            if (!skippedIntroEpisodes.has(getIntroEpisodeKey()) && video.currentTime > 0 && video.currentTime <= AUTO_SKIP_MAX_START) {
                tryAutoSkipIntro(video);
            }
        });
        if (video.readyState >= 1) onReady();
    }

    skipIntroBtn.addEventListener("click", () => {
        const v = getMainVideo();
        if (!v) return;
        const saved = loadIntroShows()[getIntroShowKey()];
        const target = (saved && v.currentTime < saved - 2) ? saved : v.currentTime + DEFAULT_SKIP_SEC;
        performIntroSkip(v, target);
    });

    saveIntroBtn.addEventListener("click", () => {
        const v = getMainVideo();
        if (!v) return;
        const sec = Math.round(v.currentTime);
        if (sec < 5) {
            showIntroToast("Hãy tua đến cuối Intro rồi bấm 📌");
            return;
        }
        const shows = loadIntroShows();
        shows[getIntroShowKey()] = sec;
        saveIntroShows(shows);
        updateIntroButtonsUI();
        scheduleCloudPush();
        showIntroToast(`📌 Đã lưu mốc Intro: ${formatIntroTime(sec)}`);
    });

    autoIntroBtn.addEventListener("click", () => {
        const next = !isAutoIntroEnabled();
        setAutoIntroEnabled(next);
        updateIntroButtonsUI();
        scheduleCloudPush();
        showIntroToast(next ? "✅ Tự động Skip Intro: BẬT" : "⏸ Tự động Skip Intro: TẮT");
    });

    clearIntroBtn.addEventListener("click", () => {
        const shows = loadIntroShows();
        delete shows[getIntroShowKey()];
        saveIntroShows(shows);
        updateIntroButtonsUI();
        scheduleCloudPush();
        showIntroToast("🗑 Đã xóa mốc Intro của phim này");
    });

    document.addEventListener("keydown", (e) => {
        if (!isSiteActive) return;
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        const tag = (e.target && e.target.tagName) || "";
        if (tag === "INPUT" || tag === "TEXTAREA" || e.target?.isContentEditable) return;
        if (e.key.toLowerCase() === SKIP_INTRO_KEY) {
            const v = getMainVideo();
            if (!v) return;
            const saved = loadIntroShows()[getIntroShowKey()];
            const target = (saved && v.currentTime < saved - 2) ? saved : v.currentTime + DEFAULT_SKIP_SEC;
            performIntroSkip(v, target);
        }
    });

    setInterval(() => {
        if (!isSiteActive) return;
        const v = getMainVideo();
        if (v) hookIntroVideo(v);
        updateIntroButtonsUI();
    }, 800);
})();
