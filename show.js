const MAX_HISTORY = 50;

// Firefox-only storage API; optional so the page still works without it.
const store = typeof browser !== "undefined" ? browser.storage.local : null;
async function loadSettings() {
    return store ? store.get(["url", "intervalSec", "login", "apiKey"]) : {};
}
async function saveSettings(items) {
    if (store) await store.set(items);
}

const frame = document.getElementById("frame");
const frameWrap = document.getElementById("frameWrap");

// Media files are loaded directly in the iframe, which renders them top-left
// at natural size. This transparent overlay renders the same URL centered.
// The iframe stays as the top layer so the video's ended event still works.
const centerOverlay = document.createElement("img");
centerOverlay.style.cssText =
    "position:absolute; inset:0; width:100%; height:100%; object-fit:contain; display:none; pointer-events:none;";
frameWrap.style.position = "relative";
frameWrap.appendChild(centerOverlay);

const urlInput = document.getElementById("urlInput");
const historySelect = document.getElementById("historySelect");
const intervalInput = document.getElementById("intervalInput");
const loginInput = document.getElementById("loginInput");
const apiKeyInput = document.getElementById("apiKeyInput");

const cache = new Map(); // jsonUrl -> { data, index }

let running = false;
let timerId = null;
let waitTimeoutId = null;
let videoEndedHandler = null;
let videoPollId = null;
let focusWatchId = null;
let hadFocus = true;
let currentMediaUrl = null;
let currentPostId = null;
let currentScore = 0;
let currentFav = null; // null = unknown, true = favorited, false = not
let apiBase = null;
let apiLogin = "";
let apiKey = "";

// Rails rejects writes whose Origin doesn't match the server (CSRF), so
// authenticated API params are used instead of the session cookie.
function withAuth(url) {
    const u = new URL(url);
    if (apiLogin) u.searchParams.set("login", apiLogin);
    if (apiKey) u.searchParams.set("api_key", apiKey);
    return u.toString();
}

function currentUrl() {
    return urlInput.value.trim();
}

// The API base is the origin of the posts.json URL the user pasted in.
function refreshApiBase() {
    try {
        apiBase = new URL(currentUrl()).origin;
    } catch {
        apiBase = null;
    }
}

function requestJson(method, url, body) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, withAuth(url), true);
        xhr.responseType = "json";
        xhr.onload = () => {
            let data = null;
            try { data = xhr.response; } catch { /* non-JSON body */ }
            resolve({ status: xhr.status, data });
        };
        xhr.onerror = () => reject(new Error("Network error"));
        xhr.ontimeout = () => reject(new Error("Timeout"));
        if (body !== undefined) {
            xhr.setRequestHeader("Content-Type", "application/json");
            xhr.send(JSON.stringify(body));
        } else {
            xhr.send();
        }
    });
}

function setInterval2(sec) {
    if (timerId !== null) clearTimeout(timerId);
    if (!running) return;
    timerId = setTimeout(nextItem, Math.max(1, sec) * 1000);
}

function stop() {
    running = false;
    if (timerId !== null) { clearTimeout(timerId); timerId = null; }
    if (waitTimeoutId !== null) { clearTimeout(waitTimeoutId); waitTimeoutId = null; }
    if (videoPollId !== null) { clearInterval(videoPollId); videoPollId = null; }
    if (focusWatchId !== null) { clearInterval(focusWatchId); focusWatchId = null; }
    if (videoEndedHandler !== null) {
        window.removeEventListener("message", videoEndedHandler);
        videoEndedHandler = null;
    }
}

async function play() {
    const url = currentUrl();
    console.log("Play requested. URL:", url);
    if (!url) return;
    refreshApiBase();
    stop();
    running = true;
    updatePlayPauseBtn();
    apiLogin = loginInput.value.trim();
    apiKey = apiKeyInput.value.trim();
    await saveSettings({ url, login: apiLogin, apiKey });
    saveHistory(url);
    console.log("Playing. URL:", url);
    await nextItem();
}

async function nextItem() {
    if (!running) return;
    const url = currentUrl();
    const entry = await getEntry(url);
    if (!entry) {
        console.warn("No entries available for " + url);
        return;
    }
    const item = entry.data[entry.index++];
    if (entry.index >= entry.data.length) cache.delete(url);
    currentPostId = item?.id ?? null;
    currentScore = item?.score ?? 0;
    currentFav = null;
    fetchVoteState(item);

    const variants = item?.media_asset?.variants;
    const mediaUrl = Array.isArray(variants) && variants.length > 0
        ? variants[variants.length - 1].url
        : null;
    if (!mediaUrl) {
        console.warn("No variants found, skipping.");
        return;
    }
    showMedia(mediaUrl);
}

function showMedia(mediaUrl) {
    currentMediaUrl = mediaUrl;
    frame.src = mediaUrl;
    centerOverlay.style.display = "none";

    const sec = parseFloat(intervalInput.value) || 5;
    const isVideo = /\.(mp4|webm|ogv|mov|m4v)(\?|$)/i.test(mediaUrl);
    if (isVideo) {
        startFocusWatch();
        waitUntilVideoEnds(() => {
            waitTimeoutId = null;
            videoEndedHandler = null;
            nextItem();
        }, sec);

        // Content script ping, in case the video ends before anything listens for it.
        videoEndedHandler = (event) => {
            if (event.source !== frame.contentWindow) return;
            if (event.data?.type !== "video-ended") return;
            onVideoEnded();
        };
        window.addEventListener("message", videoEndedHandler);
    } else {
        // Show the centered overlay once the iframe's raw-image document has loaded.
        const onLoad = () => {
            frame.removeEventListener("load", onLoad);
            centerOverlay.src = mediaUrl;
            centerOverlay.style.display = "block";
        };
        frame.addEventListener("load", onLoad);
        setInterval2(sec);
    }
}

function waitUntilVideoEnds(onEnded, sec) {
    console.log("[video] waitUntilVideoEnds started. media:", currentMediaUrl, "sec:", sec);
    // Fallback in case the ended event is missed entirely.
    waitTimeoutId = setTimeout(() => {
        console.log("[video] fallback timeout fired. running:", running);
        if (running) onEnded();
    }, (sec + 120) * 1000);

    const checkEnded = () => {
        try {
            const video = frame.contentDocument?.querySelector("video");
            if (!video) {
                console.log("[video] checkEnded: no video element found in frame");
                return;
            }
            if (video.ended) {
                console.log("[video] checkEnded: video already ended");
                onVideoEnded();
            } else {
                console.log("[video] checkEnded: attaching ended listener, duration:", video.duration);
                video.addEventListener("ended", onVideoEnded, { once: true });
            }
        } catch (err) {
            // Cross-origin or not loaded yet; rely on the content script ping.
            console.log("[video] checkEnded threw:", err.message);
        }
    };
    frame.addEventListener("load", () => {
        console.log("[video] frame load event fired");
        checkEnded();
    }, { once: true });
    // Direct video documents may render with ended already true before load fires.
    setTimeout(checkEnded, 100);

    // Poll video.ended as a backup: the ended event can be missed if the
    // iframe's media document is rebuilt and the listener is lost.
    if (videoPollId !== null) clearInterval(videoPollId);
    videoPollId = setInterval(() => {
        if (!running) { clearInterval(videoPollId); videoPollId = null; return; }
        try {
            const video = frame.contentDocument?.querySelector("video");
            if (video?.ended) {
                console.log("[video] poll detected ended video");
                onVideoEnded();
            }
        } catch {
            // Cross-origin; rely on events and the content script ping.
        }
    }, 500);
}

function onVideoEnded() {
    console.log("[video] onVideoEnded called. running:", running, "media:", currentMediaUrl);
    if (!running) return;
    if (waitTimeoutId !== null) { clearTimeout(waitTimeoutId); waitTimeoutId = null; }
    if (videoPollId !== null) { clearInterval(videoPollId); videoPollId = null; }
    if (videoEndedHandler !== null) {
        window.removeEventListener("message", videoEndedHandler);
        videoEndedHandler = null;
    }
    nextItem();
}

async function fetchVoteState(item) {
    if (!apiBase || !item?.id) return;
    const id = item.id;
    requestJson("GET", `${apiBase}/posts/${id}.json`)
        .then(({ status, data }) => {
            if (currentPostId !== id) return;
            if (status >= 200 && status < 300 && data) {
                currentScore = data.score ?? 0;
                currentFav = Boolean(data.is_favorited ?? data.is_faved ?? null);
                console.log("[vote] state for post", id, ": score", currentScore, "favorited", currentFav);
            }
        })
        .catch((err) => console.log("[vote] state fetch failed:", err.message));
    requestJson("GET", `${apiBase}/post_votes.json?search[post_id]=${id}`)
        .then(({ status, data }) => {
            if (currentPostId !== id) return;
            if (status >= 200 && status < 300 && Array.isArray(data) && data.length > 0) {
                // A vote record for the current user exists on this post.
                currentScore = data[0].score ?? currentScore;
                console.log("[vote] own vote for post", id, ":", currentScore);
            }
        })
        .catch((err) => console.log("[vote] own-vote fetch failed:", err.message));
}

async function actOnPost(action) {
    if (!currentPostId || !apiBase) {
        console.warn("No post to act on (id:", currentPostId, "apiBase:", apiBase, ")");
        return;
    }
    const id = currentPostId;
    try {
        if (action === "up" || action === "down") {
            const want = action === "up" ? 1 : -1;
            // Toggle: clicking the same vote again removes it.
            const score = currentScore === want ? 0 : want;
            const { status, data } = await requestJson("POST", `${apiBase}/posts/${id}/votes.json`, {
                post_vote: { post_id: id, score },
            });
            if (status >= 200 && status < 300) {
                currentScore = score;
                const label = score === 0 ? "removed vote on" : action === "up" ? "upvoted" : "downvoted";
                console.log(`[vote] ${label} post ${id} (score ${score})`);
            } else {
                console.warn(`[vote] failed (${status}):`, data);
            }
        } else if (action === "fav") {
            if (currentFav === true) {
                console.log("[fav] post", id, "is already favorited");
                return;
            }
            const { status, data } = await requestJson("POST", `${apiBase}/favorites.json`, {
                favorite: { post_id: id },
            });
            if (status >= 200 && status < 300) {
                currentFav = true;
                console.log("[fav] favorited post", id);
            } else {
                console.warn("[fav] failed:", status, data);
            }
        }
    } catch (err) {
        console.error("[vote] request error:", err.message);
    }
}

async function getEntry(jsonUrl) {
    let entry = cache.get(jsonUrl);
    if (entry && Array.isArray(entry.data) && entry.index < entry.data.length) return entry;

    try {
        const response = await fetchUrl(jsonUrl);
        if (!Array.isArray(response)) throw new Error("Expected a JSON array");
        entry = { data: response, index: 0 };
        cache.set(jsonUrl, entry);
    } catch (err) {
        console.error("Failed to fetch or parse JSON:", err);
        return null;
    }
    return entry;
}

function fetchUrl(url) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", url, true);
        xhr.responseType = "json";
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response);
            else reject(new Error(`Request failed with status ${xhr.status}`));
        };
        xhr.onerror = () => reject(new Error("Network error"));
        xhr.ontimeout = () => reject(new Error("Timeout"));
        xhr.send();
    });
}

function saveHistory(url) {
    let history = JSON.parse(localStorage.getItem("urlHistory") || "[]");
    history = [url, ...history.filter((u) => u !== url)].slice(0, MAX_HISTORY);
    localStorage.setItem("urlHistory", JSON.stringify(history));
    renderHistory();
}

function renderHistory() {
    const history = JSON.parse(localStorage.getItem("urlHistory") || "[]");
    historySelect.innerHTML = "";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "History...";
    historySelect.appendChild(placeholder);
    for (const url of history) {
        const opt = document.createElement("option");
        opt.value = url;
        opt.textContent = url;
        historySelect.appendChild(opt);
    }
}

// Header events
urlInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") play();
});

historySelect.addEventListener("change", () => {
    if (historySelect.value) {
        urlInput.value = historySelect.value;
        play();
    }
});

// Sidebar buttons
document.getElementById("toggleSideBtn").addEventListener("click", () => {
    document.getElementById("main").classList.toggle("sidebar-right");
});

document.getElementById("favBtn").addEventListener("click", () => actOnPost("fav"));
document.getElementById("upBtn").addEventListener("click", () => actOnPost("up"));
document.getElementById("downBtn").addEventListener("click", () => actOnPost("down"));

const playPauseBtn = document.getElementById("playPauseBtn");

function updatePlayPauseBtn() {
    playPauseBtn.innerHTML = running ? "&#9209;" : "&#9654;";
    playPauseBtn.title = running ? "Pause" : "Play";
}

playPauseBtn.addEventListener("click", () => {
    if (running) stop();
    else play();
    updatePlayPauseBtn();
});

// Auto-stop when the window regains focus (e.g. cursor comes from another monitor)
function autoPauseOnFocus(source) {
    console.log("[focus] autoPauseOnFocus from", source, ". running:", running, "media:", currentMediaUrl, "hasFocus:", document.hasFocus(), "visibility:", document.visibilityState);
    if (running) {
        console.log("Auto-paused (window gained focus). URL:", currentUrl(), "media:", currentMediaUrl);
        stop();
        updatePlayPauseBtn();
    }
}
window.addEventListener("focus", () => autoPauseOnFocus("focus event"));
window.addEventListener("focusin", () => autoPauseOnFocus("focusin event"));
// Backup: the focus event can be missed if the page wasn't the active document.
document.addEventListener("visibilitychange", () => {
    console.log("[focus] visibilitychange. visibility:", document.visibilityState, "hasFocus:", document.hasFocus());
    if (document.visibilityState === "visible" && document.hasFocus()) autoPauseOnFocus("visibilitychange");
});

// Firefox can swallow the focus event after an iframe video ends, so also poll
// the focus state and pause when focus returns to the page.
function startFocusWatch() {
    if (focusWatchId !== null) return;
    hadFocus = document.hasFocus();
    console.log("[focus] focus watch started. hadFocus:", hadFocus);
    focusWatchId = setInterval(() => {
        if (!running) { clearInterval(focusWatchId); focusWatchId = null; return; }
        const focused = document.hasFocus();
        if (focused && !hadFocus) {
            console.log("[focus] focus watch: focus regained");
            autoPauseOnFocus("focus watch poll");
        }
        hadFocus = focused;
    }, 300);
}

// Restore settings
window.addEventListener("DOMContentLoaded", async () => {
    renderHistory();
    const data = await loadSettings();
    if (data.url) urlInput.value = data.url;
    intervalInput.value = data.intervalSec || 5;
    if (data.login) loginInput.value = data.login;
    if (data.apiKey) apiKeyInput.value = data.apiKey;
    apiLogin = loginInput.value.trim();
    apiKey = apiKeyInput.value.trim();
});