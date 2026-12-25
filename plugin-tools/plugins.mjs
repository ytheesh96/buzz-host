// The Buzz plugins whose agent tools buzz-host runs. Each entry repeats the few
// lines of the plugin's index.tsx that add its tools, without its screens.
// `buzz/` is buzz-app's src/ (see build.mjs, which also fills in `buzz-note/`:
// the standing note that index.tsx adds, read from its source).
//
// To add a plugin: an entry here, what it may ask for in server/plugin-tools.mjs
// (RULES), and whatever its tools need from `session` in process.mjs.
import { docTools } from "buzz/bundled/docs/tools.ts";
import { createDocsWorkspace } from "buzz/bundled/docs/workspace.ts";
import manifest from "buzz/bundled/docs/manifest.json";
import docsNote from "buzz-note/docs";

/** One workspace per call: `session` is made for the call and ends with it. */
const workspaces = new WeakMap();
function docsWorkspace(session) {
  let workspace = workspaces.get(session);
  if (!workspace) {
    workspaces.set(session, (workspace = createDocsWorkspace(session)));
    session.lifetimeSignal.addEventListener("abort", workspace.dispose, { once: true });
  }
  return workspace;
}

export const PLUGINS = [
  {
    id: manifest.id,
    name: manifest.name,
    note: docsNote,
    /** `session()` is the running call's. */
    tools: (session) => docTools(() => docsWorkspace(session())),
  },
];
