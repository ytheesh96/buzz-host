// What Buzz's code expects of a browser as it loads. Storage lasts as long as the
// process. There is no `document`: with a page in sight, libraries start to draw.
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
// Only protocol lines may reach stdout.
console.log = console.info = console.debug = (...args) => console.error(...args);
/** Vite's import.meta.glob (see bundle.mjs): the app finds icons, readmes and screenshots with it. */
globalThis.noPictures = () => ({});
/** The lock closes the network anyway (lock.mjs). This says so to the agent: GitHub's plugin
 * asks the web when gh is no help. */
globalThis.fetch = async () => {
  throw new Error("buzz-host opens no web addresses for plugins. GitHub is read with the gh program, which has to be signed in on this computer.");
};
