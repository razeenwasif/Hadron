// Pragmatic Manifest V3 (`chrome.*` / `browser.*`) compatibility shim
// layered on top of Hadron's brokered `flux.*` capability API.
(() => {
  if (typeof flux === "undefined" || globalThis.chrome) return;
  const listeners = new Set();

  const toMap = (keys, entries) => {
    const out = {};
    if (keys === null || keys === undefined) {
      for (const [k, v] of entries) out[k] = v;
      return out;
    }
    if (typeof keys === "string") {
      for (const [k, v] of entries) if (k === keys) out[k] = v;
      return out;
    }
    if (Array.isArray(keys)) {
      const want = new Set(keys.map(String));
      for (const [k, v] of entries) if (want.has(k)) out[k] = v;
      return out;
    }
    if (typeof keys === "object") {
      Object.assign(out, keys);
      for (const [k, v] of entries) if (Object.prototype.hasOwnProperty.call(keys, k)) out[k] = v;
      return out;
    }
    return out;
  };

  const withCb = (promise, cb) => {
    if (typeof cb === "function") {
      promise.then((res) => cb(res)).catch(() => cb(undefined));
      return undefined;
    }
    return promise;
  };

  const storageLocal = Object.freeze({
    get: (keys, cb) => {
      const p = (async () => {
        let keyList = [];
        if (typeof keys === "string") keyList = [keys];
        else if (Array.isArray(keys)) keyList = keys.map(String);
        else if (keys && typeof keys === "object") keyList = Object.keys(keys);
        else keyList = await flux.storage.keys();
        const entries = await Promise.all(
          keyList.map(async (k) => [k, await flux.storage.get(k)]),
        );
        const present = entries.filter(([, v]) => v !== null && v !== undefined);
        return toMap(keys, present);
      })();
      return withCb(p, cb);
    },
    set: (items, cb) => {
      const p = (async () => {
        if (!items || typeof items !== "object") return;
        for (const [k, v] of Object.entries(items)) {
          await flux.storage.set(k, v);
        }
      })();
      return withCb(p, cb);
    },
    remove: (keys, cb) => {
      const list = Array.isArray(keys) ? keys : [keys];
      const p = Promise.all(list.map((k) => flux.storage.remove(String(k)))).then(() => undefined);
      return withCb(p, cb);
    },
    clear: (cb) => {
      const p = (async () => {
        const all = await flux.storage.keys();
        await Promise.all(all.map((k) => flux.storage.remove(k)));
      })();
      return withCb(p, cb);
    },
  });

  const api = Object.freeze({
    runtime: Object.freeze({
      id: typeof __mv3_meta !== "undefined" ? __mv3_meta.id : "",
      getManifest: () =>
        typeof __mv3_meta !== "undefined"
          ? Object.assign({ manifest_version: 3 }, __mv3_meta)
          : { manifest_version: 3 },
      sendMessage: (msg, cb) => {
        let reply;
        for (const fn of listeners) {
          try {
            fn(msg, { id: api.runtime.id }, (r) => {
              reply = r;
            });
          } catch {}
        }
        return withCb(Promise.resolve(reply), cb);
      },
      onMessage: Object.freeze({
        addListener: (fn) => {
          if (typeof fn === "function") listeners.add(fn);
        },
        removeListener: (fn) => listeners.delete(fn),
        hasListener: (fn) => listeners.has(fn),
      }),
    }),
    storage: Object.freeze({ local: storageLocal }),
    tabs: Object.freeze({
      query: (_info, cb) => withCb(flux.tabs.query(), cb),
      create: (opts, cb) => withCb(flux.tabs.open((opts && opts.url) || "about:blank"), cb),
      update: (tabId, opts, cb) =>
        withCb(
          opts && opts.url ? flux.tabs.navigate(tabId, opts.url) : Promise.resolve(undefined),
          cb,
        ),
    }),
  });

  try {
    Object.defineProperty(globalThis, "chrome", { value: api, configurable: true });
    Object.defineProperty(globalThis, "browser", { value: api, configurable: true });
  } catch {
    globalThis.chrome = api;
    globalThis.browser = api;
  }
})();
