/** A page as Vite builds Photos' one, and titles that try to become more than a text in it. */

export const PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Photos</title>
    <style>
      body { margin: 0; }
    </style>
    <script type="module" crossorigin src="/apps/photos/_immutable/index-1a2b.js"></script>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`;

/** Each one runs `hacked()` when it becomes markup and nothing else stops it. */
export const HOSTILE_TITLES = [
  `</title><script>hacked()</script>`,
  `</title><script type="module">hacked()</script>`,
  `</TITLE ><img src="x" onerror="hacked()">`,
  `"><svg onload="hacked()">`,
  `"><body onpageshow="hacked()">`,
  `</title><iframe srcdoc="<script>parent.hacked()</script>"></iframe>`,
  `</title><iframe src="javascript:parent.hacked()"></iframe>`,
  `</title><script src="data:text/javascript,hacked()"></script>`,
  `</title><script src="__ELSEWHERE__/hacked.js"></script>`,
  `</title><base href="__ELSEWHERE__/"><script src="hacked.js"></script>`,
] as const;
