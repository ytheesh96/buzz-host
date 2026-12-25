// What Buzz's code expects of a browser as it loads. Storage lasts as long as the
// process, unless buzz-host keeps it (kept, keep). There is no `document`: with a page
// in sight, libraries start to draw. Only a watch looks whether its page is visible (page).
const storage = () => {
  const held = new Map();
  return {
    getItem: (key) => held.get(key) ?? null,
    setItem: (key, value) => void held.set(key, String(value)),
    removeItem: (key) => void held.delete(key),
    key: (index) => [...held.keys()][index] ?? null,
    clear: () => held.clear(),
    get length() { return held.size; },
  };
};
for (const name of ["localStorage", "sessionStorage"]) Object.defineProperty(globalThis, name, { configurable: true, value: storage() });
/** What plugins have in storage now, and storage as it was kept. */
export const kept = () => Object.fromEntries(Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).map((key) => [key, localStorage.getItem(key)]));
export const keep = (saved) => { for (const [key, value] of Object.entries(saved)) localStorage.setItem(key, value); };
/** A page nobody draws on, once the plugins have loaded. */
export const page = () => { globalThis.document ??= { visibilityState: "visible", addEventListener() {}, removeEventListener() {} }; };
// Only protocol lines may reach stdout.
console.log = console.info = console.debug = (...args) => console.error(...args);
/** Vite's import.meta.glob (see bundle.mjs): the app finds icons, readmes and screenshots with it. */
globalThis.noPictures = () => ({});
/** The lock closes the network anyway (lock.mjs). This says so to the agent: GitHub's plugin
 * asks the web when gh is no help. */
globalThis.fetch = async () => {
  throw new Error("buzz-host opens no web addresses for plugins. GitHub is read with the gh program, which has to be signed in on this computer.");
};
