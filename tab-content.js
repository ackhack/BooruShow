// Backup notification: pings the show page when a video in this frame ends.
// The show page also watches the video directly, so this is only a fallback.
const videos = document.getElementsByTagName("video");
if (videos.length > 0) {
    videos[0].addEventListener("ended", () => {
        window.parent.postMessage({ type: "video-ended" }, "*");
    });
}