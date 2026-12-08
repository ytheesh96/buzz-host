// Connectors plugin: catalog marks. A known server (by name, package, command
// or host) gets its brand's Tabler icon and tint, like the Plugins page's
// branded icons; anything else gets a terminal (local command) or globe (HTTP).

const TABLER = {
  github: ["M9 19c-4.3 1.4 -4.3 -2.5 -6 -3m12 5v-3.5c0 -1 .1 -1.4 -.5 -2c2.8 -.3 5.5 -1.4 5.5 -6a4.6 4.6 0 0 0 -1.3 -3.2a4.2 4.2 0 0 0 -.1 -3.2s-1.1 -.3 -3.5 1.3a12.3 12.3 0 0 0 -6.2 0c-2.4 -1.6 -3.5 -1.3 -3.5 -1.3a4.2 4.2 0 0 0 -.1 3.2a4.6 4.6 0 0 0 -1.3 3.2c0 4.6 2.7 5.7 5.5 6c-.6 .6 -.6 1.2 -.5 2v3.5"],
  gitlab: ["M21 14l-9 7l-9 -7l3 -11l3 7h6l3 -7l3 11"],
  folder: ["M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2"],
  chrome: ["M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0", "M9 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0", "M12 9h8.4", "M14.598 13.5l-4.2 7.275", "M9.402 13.5l-4.2 -7.275"],
  slack: ["M12 12v-6a2 2 0 0 1 4 0v6m0 -2a2 2 0 1 1 2 2h-6", "M12 12h6a2 2 0 0 1 0 4h-6m2 0a2 2 0 1 1 -2 2v-6", "M12 12v6a2 2 0 0 1 -4 0v-6m0 2a2 2 0 1 1 -2 -2h6", "M12 12h-6a2 2 0 0 1 0 -4h6m-2 0a2 2 0 1 1 2 -2v6"],
  notion: ["M11 17.5v-6.5h.5l4 6h.5v-6.5", "M19.077 20.071l-11.53 .887a1 1 0 0 1 -.876 -.397l-2.471 -3.294a1 1 0 0 1 -.2 -.6v-10.741a1 1 0 0 1 .923 -.997l11.389 -.876a2 2 0 0 1 1.262 .33l1.535 1.023a2 2 0 0 1 .891 1.664v12.004a1 1 0 0 1 -.923 .997", "M4.5 5.5l2.5 2.5", "M20 7l-13 1v12.5"],
  figma: ["M12 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0", "M6 6a3 3 0 0 1 3 -3h6a3 3 0 0 1 3 3a3 3 0 0 1 -3 3h-6a3 3 0 0 1 -3 -3", "M9 9a3 3 0 0 0 0 6h3m-3 0a3 3 0 1 0 3 3v-15"],
  drive: ["M12 10l-6 10l-3 -5l6 -10l3 5", "M9 15h12l-3 5h-12", "M15 15l-6 -10h6l6 10l-6 0"],
  stripe: ["M11.453 8.056c0 -.623 .518 -.979 1.442 -.979c1.69 0 3.41 .343 4.605 .923l.5 -4c-.948 -.449 -2.82 -1 -5.5 -1c-1.895 0 -3.373 .087 -4.5 1c-1.172 .956 -2 2.33 -2 4c0 3.03 1.958 4.906 5 6c1.961 .69 3 .743 3 1.5c0 .735 -.851 1.5 -2 1.5c-1.423 0 -3.963 -.609 -5.5 -1.5l-.5 4c1.321 .734 3.474 1.5 6 1.5c2 0 3.957 -.468 5.084 -1.36c1.263 -.979 1.916 -2.268 1.916 -4.14c0 -3.096 -1.915 -4.547 -5 -5.637c-1.646 -.605 -2.544 -1.07 -2.544 -1.807l-.003 0"],
  database: ["M4 6a8 3 0 1 0 16 0a8 3 0 1 0 -16 0", "M4 6v6a8 3 0 0 0 16 0v-6", "M4 12v6a8 3 0 0 0 16 0v-6"],
  docker: ["M22 12.54c-1.804 -.345 -2.701 -1.08 -3.523 -2.94c-.487 .696 -1.102 1.568 -.92 2.4c.028 .238 -.32 1 -.557 1h-14c0 5.208 3.164 7 6.196 7c4.124 .022 7.828 -1.376 9.854 -5c1.146 -.101 2.296 -1.505 2.95 -2.46", "M5 10h3v3h-3l0 -3", "M8 10h3v3h-3l0 -3", "M11 10h3v3h-3l0 -3", "M8 7h3v3h-3l0 -3", "M11 7h3v3h-3l0 -3", "M11 4h3v3h-3l0 -3", "M4.571 18c1.5 0 2.047 -.074 2.958 -.78", "M10 16l0 .01"],
  sentry: ["M3 18a1.93 1.93 0 0 0 .306 1.076a2 2 0 0 0 1.584 .924c.646 .033 -.537 0 .11 0h3a4.992 4.992 0 0 0 -3.66 -4.81c.558 -.973 1.24 -2.149 2.04 -3.531a9 9 0 0 1 5.62 8.341h4c.663 0 2.337 0 3 0a2 2 0 0 0 1.84 -2.75l-7.1 -12.25a2 2 0 0 0 -3.5 0l-1.84 3.176c4.482 2.05 7.6 6.571 7.6 11.824"],
  vercel: ["M3 19h18l-9 -15l-9 15"],
  terminal: ["M8 9l3 3l-3 3", "M13 15l3 0", "M3 6a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2l0 -12"],
  world: ["M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0", "M3.6 9h16.8", "M3.6 15h16.8", "M11.5 3a17 17 0 0 0 0 18", "M12.5 3a17 17 0 0 1 0 18"],
};

/** Known servers: match against "name id command args url" (lowercase). Tint is a categorical hue. */
const CATALOG = [
  { mark: "github", hue: "purple", test: /github/ },
  { mark: "gitlab", hue: "orange", test: /gitlab/ },
  { mark: "chrome", hue: "blue", test: /chrome|devtools|puppeteer/ },
  { mark: "folder", hue: "amber", test: /server-filesystem|\bfilesystem\b|\bfiles\b/ },
  { mark: "slack", hue: "purple", test: /slack/ },
  { mark: "notion", hue: "neutral", test: /notion/ },
  { mark: "figma", hue: "orange", test: /figma/ },
  { mark: "drive", hue: "green", test: /gdrive|google-drive|google drive/ },
  { mark: "stripe", hue: "purple", test: /stripe/ },
  { mark: "sentry", hue: "purple", test: /sentry/ },
  { mark: "vercel", hue: "neutral", test: /vercel/ },
  { mark: "docker", hue: "blue", test: /docker/ },
  { mark: "database", hue: "green", test: /postgres|sqlite|mysql|supabase|database/ },
];

/** The catalog entry for a server, or a generic one by transport. */
export function catalogMark(server) {
  const t = server?.transport ?? {};
  const text = [server?.name, server?.id, t.command, ...(t.args ?? []), t.url].filter(Boolean).join(" ").toLowerCase();
  const hit = CATALOG.find((entry) => entry.test.test(text));
  if (hit) return { mark: hit.mark, hue: hit.hue, known: true };
  return { mark: t.type === "stdio" ? "terminal" : "world", hue: "neutral", known: false };
}

export function createCatalogIcon(React) {
  const h = React.createElement;
  /** A server's mark, filling the row's icon frame on a soft categorical tint. */
  return function CatalogIcon({ server, size = "100%" }) {
    const { mark, hue, known } = catalogMark(server);
    const tint = known && hue !== "neutral";
    return h(
      "span",
      {
        "data-connector-mark": mark,
        "aria-hidden": "true",
        style: {
          display: "grid",
          placeItems: "center",
          width: size,
          height: size,
          borderRadius: "24%",
          background: tint ? `var(--surface-categorical-${hue})` : "var(--surface-inset)",
          color: tint ? `var(--text-categorical-${hue})` : "var(--text-secondary)",
        },
      },
      h(
        "svg",
        { xmlns: "http://www.w3.org/2000/svg", width: "60%", height: "60%", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round", strokeLinejoin: "round" },
        ...TABLER[mark].map((d, i) => h("path", { key: i, d })),
      ),
    );
  };
}
