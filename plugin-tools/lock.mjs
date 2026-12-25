// Loaded first. Node's --permission keeps files, network and programs from this
// process, but not signals to the user's other processes, which nothing here needs.
for (const name of ["kill", "_kill", "_debugProcess", "_debugEnd", "binding", "_linkedBinding", "dlopen"])
  Object.defineProperty(process, name, { value: undefined, writable: false, configurable: false });
