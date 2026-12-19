# BooruShow

Browser extension that shows the content of a booru in a dedicated page, cycling through posts in an iframe and waiting for videos to complete before switching.

Tested with `Danbooru` and `Firefox`.

## Installation

Package the project into a zip and install that as an extension into your browser.

## Usage

1. Click on the extension icon to open the Booru Show page (or open `show.html` in a tab).
2. Enter a URL to a posts.json file of a booru in the header. Samples:
    - https://danbooru.donmai.us/posts.json?tags=animated
    - https://danbooru.donmai.us/posts.json?tags=raiden_shogun+official_art
    - http://localhost:3000/posts.json?tags=order:random+1girl&limit=100
3. Enter the interval (seconds) in which images should switch; videos switch on completion automatically.
4. Press the play button (or Enter in the URL field) to start the cycle.

Sidebar buttons:
- Toggle the sidebar between the left and right side of the iframe.
- Favorite / Upvote / Downvote (currently log the action and URL to the console).
- Play/Pause: starts the cycle with the URL currently in the header, or pauses it. The cycle also pauses automatically when the window regains focus (e.g. cursor comes back from another monitor), so you have time to click the other buttons.

Previously used URLs are saved in the browser history dropdown next to the URL field.

## Tips

- Add `limit=100` or a number of your choosing to prevent repeats in the given limit.
- This supports http aswell, so local instances work.
- As the fetch happens in the extension page, it uses your current account for authentication, allowing for more content to be viewed.
- Special tags like `order:random` work, which is quite nice.
- Tags can be copied from the normal url as both use + as the tag seperator.