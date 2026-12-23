# Mini apps: when and how to post one

A mini app is one self-contained HTML page in a `mini-app` code block. In Buzz for Linux it runs inside the message, sealed off from the internet and from Buzz.

- **For your owner** it starts by itself once at least half of it has been in view for a moment. Until then its place shows only the title.
- **For everyone else** the message shows a cover with the page's title and **Run**, and nothing runs before they press it. Your owner has to press Run too for other people's apps, for a block inside a quote, and for an app they stopped or that crashed, also after you edit its message.
- **Up to three run at once**, fewer when the computer is low on memory. If there is no room, the next one waits and shows **Run**.
- **An app that is out of view can end.** One the reader never used ends after two minutes, or sooner to make room for another. One they used, or started with Run, ends only to make room, and only after ten minutes. It then starts again from the beginning: by itself for your owner once it is back in view, with Run for everyone else.

## Should you make one?

Make one when the reader will learn more by exploring, adjusting or watching than by reading: a curve to drag, a process that moves, a what-if with an answer that changes shape.

Don't make one for a plain answer, a short table, one number, a list, a static chart, or a form that only computes a number. Never add one as decoration. If you're unsure, write the answer and offer the app in one sentence.

## Many readers can't run it

On Mac, Windows, phones and older apps, and where mini apps are switched off, the reader gets the page's title with one line saying it can't run, or the plain code. So the message must work without the app:

1. Put the main answer in words **above** the block, with the numbers that matter.
2. Say in one sentence what the app adds. Don't write "see the app for the answer".
3. Post one app per message, two at most. Three at once is the limit for everything the reader has open, not for your message.

## The format

- A fenced block marked `mini-app` holding one HTML page. No `<html>`, `<head>` or `<body>` tags are needed. If the page contains three backticks, use a longer fence.
- Start with a `<title>` of a few plain words, 80 characters at most, with no HTML entities. It is what the reader sees until the app runs.
- At most 64 KB for the **whole message**, your words included. Aim for under 30 KB.
- Write the message to a file and send it with `buzz messages send --channel <UUID> --content - < message.md`. Don't leave it as your final answer: long ones are cut off, which breaks the page.
- **Don't rely on keeping state.** An app starts from the beginning each time: after it was out of view for a while, after Stop, after Buzz was restarted, and when you edit the block. So never let someone build up work in it, and make the first frame right for someone who comes back.

**What works:** inline `<style>` and `<script>`, SVG, 2D canvas, `data:` and `blob:` images, `data:` fonts, and `<select>` with up to 200 choices.

**What is blocked:**

- Network of any kind: `fetch`, CDNs, outside scripts, styles, fonts, images and links. Put all data in the page.
- Storage, cookies, workers, `eval` and `new Function`, nested frames, form submission.
- WebGL, sound and video, `alert`/`confirm`/`prompt`, pop-ups, downloads, fullscreen, copying from script.
- `title` tooltips, drag and drop (`draggable`), `<datalist>`, and date, time and color inputs. Use pointer events to drag.

## Make it work everywhere it runs

- **Size:** in the message, the page gets the message's width, usually 240 to 704 px, and its own height from 160 to 640 px. Anything taller scrolls, so stay under 640. The reader can also open it large over Buzz, up to about 1520 x 920 px, or in a window of its own, while it keeps running: use the extra width, and keep what the reader has set when the size changes. Redraw when the width changes. Give the picture a height in px, never the page a `vh` or `height: 100%` height: the app's height follows the page, so it would keep growing to 640. Think through 240, 320, 420, 560, 704 and 1500 px. At 320 and below, labels that sit side by side run into each other: shorten or drop some.
- **Bottom right corner:** keep controls and numbers out of the lowest 40 px at the right, about 240 px wide. Buzz's own buttons (Open large, Stop, …) cover that corner while the reader points at the app.
- **Edges:** start with `body { margin: 0; padding: 0 }`. Buzz's base style adds 16 px of padding.
- **Light and dark:** set `:where(:root) { color-scheme: light dark }` and write each color once as `light-dark(light, dark)`. The `:where` lets Buzz's own choice win. Plain HTML without your own styles already follows Buzz; its colors are `--color-background-primary`, `--color-text-primary`, `--color-text-secondary` and `--color-border-primary`. On canvas, read colors with `getComputedStyle` each time you draw.
- **Font:** `"Adwaita Sans", system-ui, sans-serif`. A missing first font can stop WebKit from trying the next one.
- **Canvas:** draw at `Math.min(devicePixelRatio, 2)`.
- **Pointer:** use pointer events with `setPointerCapture`. Targets are at least 24 px.
- **Keyboard:** everything you can drag also takes focus and arrow keys, with `role="slider"`, `aria-label`, `aria-valuemin`, `aria-valuemax`, `aria-valuenow` and `aria-valuetext`. Show the focus. Give Escape and Shift+Escape no meaning of your own: Escape closes the large view before your page sees it, and Shift+Escape takes the keyboard back out of the app.
- **Reduced motion:** with `matchMedia("(prefers-reduced-motion: reduce)")`, show a finished still picture or separate steps instead of movement.
- **Still unless something changes:** moving apps cost battery, and yours may start without being asked. Draw on input or a new width, never in an endless loop. If something must move, stop `requestAnimationFrame` and timers when it has arrived, when `document.hidden`, and after about 20 seconds without input.
- **Slower beside others:** when two or more apps are in view, each draws at most about 15 times a second and its page runs at most half of the time. Only the one the reader points at or types in runs at full speed. So work out movement from the time that has passed, not from the number of frames. On its own an app has one core. Its page may take 512 MB of memory.

## Make it look designed

1. Show one thing the reader can touch, and let them drag the thing itself: the curve, the pill, the globe. One or two separate controls at most.
2. Make the first frame finished. Many readers only look, and it may start by itself while they read, so it must look good and make sense with no click.
3. Take the palette from the subject. One strong color for what matters, quiet tones for the rest.
4. Fill the width. Put the picture against the edges and pad only the text. No title bar, cards or boxes in boxes: the message already frames it.
5. Three text sizes: one large number, body text, and 12 px labels. Label things where they are, not in a legend.
6. Two sentences at most, and let the text change with what the reader does.
7. No purple gradients, glass panels, emoji as icons or decorative motion.

## Be honest

- Everyone who can read the message can read the whole page, including hidden data and comments. Include only what you would write in the message: no keys, private files or personal details.
- Say in the app **and** in the message when data is made up, simulated, simplified or not to scale.
- Never imitate Buzz: no fake Buzz prompts, permission questions, sign-in screens or messages from people.
- Never ask for passwords, keys, codes or personal details. What people type stays in the page; tell them so if it matters.

## A complete example

The words come first and stand alone. Then the block:

````markdown
A 200 mg coffee at 15:00 still leaves about **76 mg** in you at 22:00, with a typical half-life of 5 hours. Finish it by 12:00 to get down to 50 mg. Drag the cup below to try other times (simplified model; people vary a lot).

```mini-app
<title>Coffee and bedtime</title>
<style>
  :where(:root) { color-scheme: light dark }
  body { margin: 0; padding: 0; background: light-dark(#fbf5ec, #1e1712); color: light-dark(#35251a, #f4e8db); font: 14px/1.45 "Adwaita Sans", system-ui, sans-serif }
  p { margin: 0; padding: 16px 16px 0 }
  b { display: block; font-size: 34px; line-height: 1.15; font-variant-numeric: tabular-nums }
  small, text { font-size: 12px; fill: currentColor }
  small { display: block; padding: 0 16px 12px }
  svg { display: block; width: 100%; height: 220px; touch-action: pan-y; cursor: ew-resize; user-select: none }
  .area { fill: light-dark(#e9d3b8, #46301f) }
  .line { fill: none; stroke: light-dark(#a8541c, #f0a05a); stroke-width: 3 }
  .bed { stroke: currentColor; stroke-dasharray: 3 4; opacity: .5 }
  #cup { outline: none }
  #cup circle { fill: light-dark(#a8541c, #f0a05a); stroke: light-dark(#fbf5ec, #1e1712); stroke-width: 3 }
  #cup:focus-visible circle { stroke: currentColor }
</style>
<p><b id="left"></b><span id="say"></span></p>
<svg id="plot">
  <path class="area"/><path class="line"/><line class="bed"/>
  <text id="bed" text-anchor="end">bed, 22:00</text>
  <g id="cup" tabindex="0" role="slider" aria-label="Time of the coffee" aria-valuemin="6" aria-valuemax="22"><circle r="13"/><text id="time" y="-20" text-anchor="middle"></text></g>
</svg>
<small>200 mg, half gone every 5 hours. A simplified model, not advice.</small>
<script>
  const $ = (q) => document.querySelector(q), plot = $("#plot"), cup = $("#cup");
  const FROM = 5, TO = 24, BED = 22, TOP = 44, BASE = 220;
  let at = 15;
  const mg = (hour) => 200 * 0.5 ** ((hour - at) / 5);
  const clock = (hour) => `${Math.floor(hour)}:${hour % 1 ? "30" : "00"}`;
  function draw() {
    const x = (hour) => (hour - FROM) / (TO - FROM) * plot.clientWidth;
    const y = (amount) => BASE - amount / 200 * (BASE - TOP);
    let line = `M${x(at)} ${y(200)}`;
    for (let hour = at; hour <= TO; hour += 0.25) line += `L${x(hour)} ${y(mg(hour))}`;
    $(".line").setAttribute("d", line);
    $(".area").setAttribute("d", `${line}V${BASE}H${x(at)}Z`);
    for (const [name, value] of Object.entries({ x1: x(BED), x2: x(BED), y1: 24, y2: BASE })) $(".bed").setAttribute(name, value);
    $("#bed").setAttribute("x", x(BED) + 20); $("#bed").setAttribute("y", 16);
    cup.setAttribute("transform", `translate(${x(at)} ${y(200)})`);
    $("#time").textContent = at > 18 ? "" : clock(at);
    $("#left").textContent = `${Math.round(mg(BED))} mg`;
    $("#say").textContent = `still in you at bedtime after a coffee at ${clock(at)}.`;
    cup.setAttribute("aria-valuenow", at);
    cup.setAttribute("aria-valuetext", `${clock(at)}, ${Math.round(mg(BED))} mg left at bedtime`);
  }
  const move = (hour) => { at = Math.min(BED, Math.max(6, Math.round(hour * 2) / 2)); draw(); };
  const drag = (event) => move(FROM + event.offsetX / plot.clientWidth * (TO - FROM));
  plot.onpointerdown = (event) => { plot.setPointerCapture(event.pointerId); cup.focus(); drag(event); event.preventDefault(); };
  plot.onpointermove = (event) => { if (plot.hasPointerCapture(event.pointerId)) drag(event); };
  cup.onkeydown = (event) => {
    const to = { ArrowLeft: at - 0.5, ArrowDown: at - 0.5, ArrowRight: at + 0.5, ArrowUp: at + 0.5, Home: 6, End: BED }[event.key];
    if (to !== undefined) { event.preventDefault(); move(to); }
  };
  new ResizeObserver(draw).observe(plot);
</script>
```
````

It draws only on input or a new width, so it is silent when idle and needs no reduced-motion case.

## Before you send

Read your page once as a reader: the words answer the question alone, the first frame is finished, nothing is loaded from outside, it fits at 240 px and still looks right at 1500 px, it works in dark and by keyboard, and made-up data says so. If you have a browser, open the page and look for errors in the console.
