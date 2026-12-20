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

// Injected into the iframe's raw-image document to center the image instead of
// letting the browser lay it out at natural size in the top-left corner.
const IMAGE_CENTER_CSS = `html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;display:flex;align-items:center;justify-content:center}img{max-width:100%;max-height:100%;object-fit:contain}`;

const urlInput = document.getElementById("urlInput");
const historySelect = document.getElementById("historySelect");
const intervalInput = document.getElementById("intervalInput");
const loginInput = document.getElementById("loginInput");
const apiKeyInput = document.getElementById("apiKeyInput");

const cache = new Map(); // jsonUrl -> { data, index }

let running = false;
let pendingStop = false; // set by pause/focus-regain; stops the cycle when the next entry would be shown
let timerId = null;
let waitTimeoutId = null;
let videoEndedHandler = null;
let videoPollId = null;
let focusWatchId = null;
let hadFocus = true;
let currentMediaUrl = null;
let currentPostId = null;
let currentScore = 0;
let currentVoteId = null; // id of the current user's vote record on the post, for removal
let currentFav = null; // null = unknown, true = favorited, false = not
let currentUserId = null; // resolved from the login name; needed to query own favorites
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

async function requestJson(method, url, body) {
    // credentials: "omit" is required: the booru rejects requests that carry
    // both an API key param and a login cookie.
    const response = await fetch(withAuth(url), {
        method,
        credentials: "omit",
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await response.json(); } catch { /* non-JSON body */ }
    return { status: response.status, data };
}

function setInterval2(sec) {
    if (timerId !== null) clearTimeout(timerId);
    if (!running) return;
    timerId = setTimeout(nextItem, Math.max(1, sec) * 1000);
}

function stop() {
    running = false;
    pendingStop = false;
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
    fetchUserId();
    await nextItem();
}

async function nextItem() {
    if (!running) return;
    if (pendingStop) {
        console.log("[stop] pending stop reached; halting cycle before showing next entry");
        stop();
        updatePlayPauseBtn();
        return;
    }
    const url = currentUrl();
    const entry = await getEntry(url);
    if (!entry) {
        console.warn("No entries available for " + url);
        return;
    }
    // The wait may have been interrupted (e.g. by the next button), so the
    // outgoing post's timers are still armed and would fire into this new post.
    if (timerId !== null) { clearTimeout(timerId); timerId = null; }
    if (waitTimeoutId !== null) { clearTimeout(waitTimeoutId); waitTimeoutId = null; }
    if (videoPollId !== null) { clearInterval(videoPollId); videoPollId = null; }
    if (videoEndedHandler !== null) {
        window.removeEventListener("message", videoEndedHandler);
        videoEndedHandler = null;
    }
    const item = entry.data[entry.index++];
    if (entry.index >= entry.data.length) cache.delete(url);
    currentPostId = item?.id ?? null;
    currentScore = item?.score ?? 0;
    currentVoteId = null;
    currentFav = null;
    updateVoteButtons();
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

    const sec = parseFloat(intervalInput.value) || 5;
    const isVideo = /\.(mp4|webm|ogv|mov|m4v)(\?|$)/i.test(mediaUrl);
    if (isVideo) {
        frame.src = mediaUrl;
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
        // The image is cross-origin from the extension page, so the iframe's
        // contentDocument is inaccessible and the image pins to the top-left.
        // Fetch it as a blob (same-origin to the extension) and load that into
        // the iframe, so the raw-image document can be restyled to center it.
        loadImageIntoFrame(mediaUrl);
        setInterval2(sec);
    }
}

let blobUrlRevoker = null;
async function loadImageIntoFrame(mediaUrl) {
    if (blobUrlRevoker !== null) { URL.revokeObjectURL(blobUrlRevoker); blobUrlRevoker = null; }
    try {
        const resp = await fetch(mediaUrl);
        const blob = await resp.blob();
        const blobUrl = URL.createObjectURL(blob);
        blobUrlRevoker = blobUrl;
        const onLoad = () => {
            frame.removeEventListener("load", onLoad);
            try {
                const doc = frame.contentDocument;
                console.log("[img] blob iframe load. contentDocument:", !!doc, "url:", doc?.URL, "body:", doc?.body?.tagName, "img:", doc?.querySelector("img")?.src);
                if (!doc) return;
                const style = doc.createElement("style");
                style.textContent = IMAGE_CENTER_CSS;
                doc.head.appendChild(style);
                const img = doc.querySelector("img");
                if (img) {
                    img.style.maxWidth = "100%";
                    img.style.maxHeight = "100%";
                    img.style.objectFit = "contain";
                }
            } catch (err) {
                console.log("[img] injection failed:", err.message);
            }
        };
        frame.addEventListener("load", onLoad);
        frame.src = blobUrl;
    } catch (err) {
        console.log("[img] blob fetch failed, falling back to direct src:", err.message);
        frame.src = mediaUrl;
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

let stateSettled = Promise.resolve();

// Resolve the login name to a user id once; the favorites index needs it to
// identify the current user's own favorites among the visible ones.
let userIdPromise = null;
function fetchUserId() {
    if (!apiBase || !apiLogin) return Promise.resolve(null);
    if (userIdPromise) return userIdPromise;
    userIdPromise = requestJson("GET", `${apiBase}/users.json?search[name]=${encodeURIComponent(apiLogin)}`)
        .then(({ status, data }) => {
            if (status >= 200 && status < 300 && Array.isArray(data) && data.length > 0) {
                currentUserId = data[0].id ?? null;
                console.log("[fav] resolved login", apiLogin, "to user id", currentUserId);
            } else {
                console.warn("[fav] could not resolve login", apiLogin, "to a user");
            }
            return currentUserId;
        })
        .catch((err) => {
            console.log("[fav] user id fetch failed:", err.message);
            return null;
        });
    return userIdPromise;
}

function fetchVoteState(item) {
    if (!apiBase || !item?.id) return;
    const id = item.id;
    stateSettled = Promise.all([
        requestJson("GET", `${apiBase}/posts/${id}.json`)
            .then(({ status, data }) => {
                if (currentPostId !== id) return;
                if (status >= 200 && status < 300 && data) {
                    currentScore = data.score ?? 0;
                    updateVoteButtons();
                    console.log("[vote] state for post", id, ": score", currentScore);
                }
            })
            .catch((err) => console.log("[vote] state fetch failed:", err.message)),
        requestJson("GET", `${apiBase}/post_votes.json?search[post_id]=${id}`)
            .then(({ status, data }) => {
                if (currentPostId !== id) return;
                if (status >= 200 && status < 300 && Array.isArray(data)) {
                    // A vote record for the current user exists on this post;
                    // an empty list means the vote is gone (e.g. removed with
                    // the post's favorite).
                    currentVoteId = data[0]?.id ?? null;
                    if (data.length > 0) currentScore = data[0].score ?? currentScore;
                    updateVoteButtons();
                    console.log("[vote] own vote for post", id, ":", currentScore, "record", currentVoteId);
                }
            })
            .catch((err) => console.log("[vote] own-vote fetch failed:", err.message)),
        fetchFavoriteState(id),
    ]);
}

// The posts JSON of this Danbooru version has no is_favorited field, so the
// favorite state is queried from the favorites index instead.
async function fetchFavoriteState(id) {
    const userId = await fetchUserId();
    if (currentPostId !== id) return;
    if (userId === null) {
        console.log("[fav] favorite state of post", id, "unknown (no user id)");
        return;
    }
    try {
        const { status, data } = await requestJson(
            "GET",
            `${apiBase}/favorites.json?search[post_id]=${id}&search[user_id]=${userId}`
        );
        if (currentPostId !== id) return;
        if (status >= 200 && status < 300 && Array.isArray(data)) {
            currentFav = data.length > 0;
            updateVoteButtons();
            console.log("[fav] state for post", id, ": favorited", currentFav);
        } else {
            console.warn("[fav] state fetch failed:", status, data);
        }
    } catch (err) {
        console.log("[fav] state fetch failed:", err.message);
    }
}

// Awaited variant of the own-vote part of fetchVoteState, used when a toggle-off
// needs the record id but the fire-and-forget fetch has not landed yet.
async function fetchOwnVoteRecord(id) {
    try {
        const { status, data } = await requestJson("GET", `${apiBase}/post_votes.json?search[post_id]=${id}`);
        if (currentPostId !== id) return;
        if (status >= 200 && status < 300 && Array.isArray(data) && data.length > 0) {
            currentVoteId = data[0].id ?? null;
            currentScore = data[0].score ?? currentScore;
            updateVoteButtons();
        }
    } catch (err) {
        console.log("[vote] own-vote fetch failed:", err.message);
    }
}

async function actOnPost(action) {
    if (!currentPostId || !apiBase) {
        console.warn("No post to act on (id:", currentPostId, "apiBase:", apiBase, ")");
        return;
    }
    // Actively interacting with the post means the user wants to keep watching
    // it: cancel any deferred stop so the cycle continues afterwards.
    if (pendingStop) {
        pendingStop = false;
        console.log("[stop] pending stop cancelled by vote/favorite action");
        updatePlayPauseBtn();
    }
    // A newly displayed post's state fetches may still be in flight; wait for
    // them so the toggle decision (and colors) use complete state.
    await stateSettled;
    if (!currentPostId || !apiBase) return;
    const id = currentPostId;
    try {
        if (action === "up" || action === "down") {
            const want = action === "up" ? 1 : -1;
            if (currentScore === want) {
                // Toggle off: the server only accepts score 1/-1 on create; removal
                // is a soft-delete of the vote record: DELETE /post_votes/:id.
                if (currentVoteId === null) {
                    // Record id unknown (own-vote fetch still in flight); refetch
                    // and retry once so the removal does not require a second click.
                    console.warn("[vote] no vote record id for post", id, "; refetching state");
                    await fetchOwnVoteRecord(id);
                    if (currentVoteId === null || currentPostId !== id) return;
                }
                const { status, data } = await requestJson("DELETE", `${apiBase}/post_votes/${currentVoteId}.json`);
                if (status >= 200 && status < 300) {
                    console.log("[vote] removed vote", currentVoteId, "on post", id);
                    currentScore = 0;
                    currentVoteId = null;
                    updateVoteButtons();
                } else {
                    console.warn("[vote] removal failed:", status, data);
                }
                return;
            }
            // Flat params: the server's create action reads params[:post_id]/params[:score]
            // directly; a nested {"post_vote": ...} body leaves score nil and 500s.
            const { status, data } = await requestJson("POST", `${apiBase}/posts/${id}/votes.json`, {
                post_id: id,
                score: want,
            });
            if (status >= 200 && status < 300) {
                currentScore = want;
                updateVoteButtons();
                const label = action === "up" ? "upvoted" : "downvoted";
                console.log(`[vote] ${label} post ${id} (score ${want})`);
                // Fetch the new vote record id so a subsequent click can remove it.
                fetchVoteState({ id });
            } else {
                console.warn(`[vote] failed (${status}):`, data);
            }
        } else if (action === "fav") {
            // Toggle: DELETE /favorites/:post_id removes the current user's favorite.
            if (currentFav === true) {
                const { status, data } = await requestJson("DELETE", `${apiBase}/favorites/${id}.json`);
                if (status >= 200 && status < 300) {
                    currentFav = false;
                    updateVoteButtons();
                    console.log("[fav] removed favorite on post", id);
                    // Danbooru also removes the favorite's upvote, so refresh
                    // the vote state to pick up the new score and record id.
                    fetchVoteState({ id });
                } else {
                    console.warn("[fav] un-favorite failed:", status, data);
                }
                return;
            }
            // Flat param: the server's create action reads params[:post_id] directly.
            const { status, data } = await requestJson("POST", `${apiBase}/favorites.json`, {
                post_id: id,
            });
            if (status >= 200 && status < 300) {
                currentFav = true;
                updateVoteButtons();
                console.log("[fav] favorited post", id);
                // Favoriting also upvotes the post on Danbooru, so refresh the
                // vote state to pick up the new score and vote record.
                fetchVoteState({ id });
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
        console.log("[fetch] fetching posts.json:", jsonUrl);
        const response = await fetchUrl(jsonUrl);
        if (!Array.isArray(response)) throw new Error("Expected a JSON array");
        console.log("[fetch] got", Array.isArray(response) ? response.length : "?", "posts");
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
if (localStorage.getItem("sidebarRight") === "true") {
    document.getElementById("main").classList.add("sidebar-right");
}

document.getElementById("toggleSideBtn").addEventListener("click", () => {
    const right = document.getElementById("main").classList.toggle("sidebar-right");
    localStorage.setItem("sidebarRight", right ? "true" : "false");
});

document.getElementById("nextBtn").addEventListener("click", () => {
    if (pendingStop) {
        pendingStop = false;
        console.log("[stop] pending stop cancelled by next");
        updatePlayPauseBtn();
    }
    nextItem();
});
document.getElementById("favBtn").addEventListener("click", () => actOnPost("fav"));
document.getElementById("upBtn").addEventListener("click", () => actOnPost("up"));
document.getElementById("downBtn").addEventListener("click", () => actOnPost("down"));

document.getElementById("openPostBtn").addEventListener("click", () => {
    if (!currentPostId || !apiBase) {
        console.warn("No post to open (id:", currentPostId, "apiBase:", apiBase, ")");
        return;
    }
    if (running) {
        pendingStop = true;
        console.log("[stop] stop requested; will halt when the next entry would be shown");
        updatePlayPauseBtn();
    }
    browser.tabs.create({ url: `${apiBase}/posts/${currentPostId}` });
});

document.addEventListener("keydown", (event) => {
    const actions = { ArrowUp: "up", ArrowDown: "down", ArrowRight: "fav" };
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    actOnPost(action);
});

const playPauseBtn = document.getElementById("playPauseBtn");
const upBtn = document.getElementById("upBtn");
const downBtn = document.getElementById("downBtn");
const favBtn = document.getElementById("favBtn");

function updateVoteButtons() {
    upBtn.classList.toggle("active", currentScore === 1);
    downBtn.classList.toggle("active", currentScore === -1);
    favBtn.classList.toggle("active", currentFav === true);
}

function updatePlayPauseBtn() {
    const stopped = !running || pendingStop;
    playPauseBtn.innerHTML = stopped ? "&#9654;" : "&#9209;";
    playPauseBtn.title = stopped ? "Play" : "Pause";
}

playPauseBtn.addEventListener("click", () => {
    if (running) {
        if (pendingStop) {
            // Cancel the pending stop so the cycle continues.
            pendingStop = false;
            console.log("[stop] pending stop cancelled by play");
        } else {
            pendingStop = true;
            console.log("[stop] stop requested; will halt when the next entry would be shown");
        }
    } else {
        play();
        return; // play() updates the button
    }
    updatePlayPauseBtn();
});

// Auto-stop when the window regains focus (e.g. cursor comes from another monitor)
function autoPauseOnFocus(source) {
    console.log("[focus] autoPauseOnFocus from", source, ". running:", running, "media:", currentMediaUrl, "hasFocus:", document.hasFocus(), "visibility:", document.visibilityState);
    if (running && !pendingStop) {
        console.log("Auto-pause requested (window gained focus). URL:", currentUrl(), "media:", currentMediaUrl);
        pendingStop = true;
        updatePlayPauseBtn();
    }
}

// Focus tracking: only pause on a genuine lost->gained transition of the whole
// window. Intra-page focus changes (clicking the sidebar buttons, which fires
// focusin/focus on the already-focused page) must not pause the cycle.
let hadWindowFocus = document.hasFocus();
let focusLeaveTime = 0;

function noteFocusLoss() {
    hadWindowFocus = false;
    focusLeaveTime = Date.now();
    console.log("[focus] window focus lost (blur/hidden)");
}

function maybeAutoPause(source) {
    if (!running) return;
    const focused = document.hasFocus();
    if (focused && !hadWindowFocus) {
        // Firefox fires window focus/focusin again when a button inside the page
        // is clicked; if focus never actually left, this is not a real return.
        if (focusLeaveTime !== 0 && Date.now() - focusLeaveTime < 500) {
            console.log("[focus] ignoring", source, ": focus re-gained <500ms after loss (intra-page)");
            hadWindowFocus = true;
            focusLeaveTime = 0;
            return;
        }
        console.log("[focus] focus watch: focus regained");
        autoPauseOnFocus(source);
    }
    hadWindowFocus = focused;
    if (!focused) focusLeaveTime = Date.now();
}

window.addEventListener("blur", noteFocusLoss);
window.addEventListener("focus", () => maybeAutoPause("focus event"));
window.addEventListener("focusin", () => maybeAutoPause("focusin event"));
// Backup: the focus event can be missed if the page wasn't the active document.
document.addEventListener("visibilitychange", () => {
    console.log("[focus] visibilitychange. visibility:", document.visibilityState, "hasFocus:", document.hasFocus());
    if (document.visibilityState !== "visible") noteFocusLoss();
    else maybeAutoPause("visibilitychange");
});

// Firefox can swallow the focus event after an iframe video ends, so also poll
// the focus state and pause when focus returns to the page.
function startFocusWatch() {
    if (focusWatchId !== null) return;
    hadFocus = document.hasFocus();
    hadWindowFocus = hadFocus;
    console.log("[focus] focus watch started. hadFocus:", hadFocus);
    focusWatchId = setInterval(() => {
        if (!running) { clearInterval(focusWatchId); focusWatchId = null; return; }
        const focused = document.hasFocus();
        if (focused && !hadFocus) {
            maybeAutoPause("focus watch poll");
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