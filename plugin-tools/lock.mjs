// Loaded first. Node's --permission keeps files, network and programs from this
// process, but not signals to the user's other processes, their priorities, and
// V8's flags (some write log files). Nothing here needs any of them.
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import v8 from "node:v8";

const remove = (from, names) => {
  for (const name of names) Object.defineProperty(from, name, { value: undefined, writable: false, configurable: false });
};
remove(process, ["kill", "_kill", "_debugProcess", "_debugEnd", "binding", "_linkedBinding", "dlopen"]);
remove(os, ["setPriority"]);
remove(v8, ["setFlagsFromString"]);
syncBuiltinESMExports(); // for code that imports them by name
