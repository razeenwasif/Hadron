(() => {
  if (window.top !== window || window.__fluxPasskeysInstalled) return;
  if (!navigator.credentials || typeof navigator.credentials.get !== "function") return;
  window.__fluxPasskeysInstalled = true;

  const inv = (cmd, args) => {
    const ti = window.__TAURI_INTERNALS__;
    return ti && typeof ti.invoke === "function"
      ? ti.invoke("plugin:fluxtab|" + cmd, args || {})
      : Promise.reject(new Error("tauri ipc unavailable"));
  };

  const toB64Url = (input) => {
    if (!input) return "";
    let bytes;
    if (input instanceof ArrayBuffer) {
      bytes = new Uint8Array(input);
    } else if (ArrayBuffer.isView(input)) {
      bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    } else if (typeof input === "string") {
      return input.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    } else {
      return "";
    }
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };

  const fromB64Url = (str) => {
    if (!str) return new ArrayBuffer(0);
    const pad = "=".repeat((4 - (str.length % 4)) % 4);
    const b64 = (str + pad).replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  };

  const makeWithProto = (Ctor, descriptors) => {
    let obj = {};
    if (Ctor && Ctor.prototype) {
      try {
        obj = Object.create(Ctor.prototype);
      } catch (_) {
        obj = {};
      }
    }
    try {
      Object.defineProperties(obj, descriptors);
      return obj;
    } catch (_) {
      const plain = {};
      Object.defineProperties(plain, descriptors);
      return plain;
    }
  };

  const val = (value) => ({ value, enumerable: true, configurable: true });

  const buildAssertionCredential = (res) => {
    const rawId = fromB64Url(res.raw_id_b64 || res.credential_id);
    const clientDataJSON = fromB64Url(res.client_data_json_b64);
    const authenticatorData = fromB64Url(res.authenticator_data_b64);
    const signature = fromB64Url(res.signature_b64);
    const userHandle = res.user_handle_b64 ? fromB64Url(res.user_handle_b64) : null;

    const resp = makeWithProto(window.AuthenticatorAssertionResponse, {
      clientDataJSON: val(clientDataJSON),
      authenticatorData: val(authenticatorData),
      signature: val(signature),
      userHandle: val(userHandle),
    });

    const jsonShape = () => ({
      id: res.credential_id,
      rawId: toB64Url(rawId),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: toB64Url(clientDataJSON),
        authenticatorData: toB64Url(authenticatorData),
        signature: toB64Url(signature),
        userHandle: userHandle ? toB64Url(userHandle) : null,
      },
    });

    return makeWithProto(window.PublicKeyCredential, {
      id: val(res.credential_id),
      rawId: val(rawId),
      type: val("public-key"),
      authenticatorAttachment: val("platform"),
      response: val(resp),
      getClientExtensionResults: val(() => ({})),
      toJSON: val(jsonShape),
    });
  };

  const buildAttestationCredential = (res) => {
    const rawId = fromB64Url(res.raw_id_b64 || res.credential_id);
    const clientDataJSON = fromB64Url(res.client_data_json_b64);
    const attestationObject = fromB64Url(res.attestation_object_b64);
    const authenticatorData = fromB64Url(res.authenticator_data_b64);
    const publicKey = res.public_key_spki_b64 ? fromB64Url(res.public_key_spki_b64) : null;
    const alg = typeof res.public_key_algorithm === "number" ? res.public_key_algorithm : -7;
    const transports = Array.isArray(res.transports) && res.transports.length
      ? res.transports.slice()
      : ["internal", "hybrid"];

    const resp = makeWithProto(window.AuthenticatorAttestationResponse, {
      clientDataJSON: val(clientDataJSON),
      attestationObject: val(attestationObject),
      getTransports: val(() => transports.slice()),
      getAuthenticatorData: val(() => authenticatorData),
      getPublicKey: val(() => publicKey),
      getPublicKeyAlgorithm: val(() => alg),
    });

    const jsonShape = () => ({
      id: res.credential_id,
      rawId: toB64Url(rawId),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: toB64Url(clientDataJSON),
        attestationObject: toB64Url(attestationObject),
        transports: transports.slice(),
      },
    });

    return makeWithProto(window.PublicKeyCredential, {
      id: val(res.credential_id),
      rawId: val(rawId),
      type: val("public-key"),
      authenticatorAttachment: val("platform"),
      response: val(resp),
      getClientExtensionResults: val(() => ({})),
      toJSON: val(jsonShape),
    });
  };

  const creds = navigator.credentials;
  const origGet = creds.get.bind(creds);
  const origCreate = creds.create.bind(creds);

  if (window.PublicKeyCredential) {
    try {
      window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = () =>
        Promise.resolve(true);
    } catch (_) {}
    try {
      window.PublicKeyCredential.isConditionalMediationAvailable = () =>
        Promise.resolve(true);
    } catch (_) {}
  }

  const withAbortSignal = (promise, signal) => {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
    }
    return new Promise((resolve, reject) => {
      const onAbort = () =>
        reject(new DOMException("The operation was aborted.", "AbortError"));
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (v) => {
          signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        }
      );
    });
  };

  const wrapCredsMethod = (name, fn) => {
    try {
      creds[name] = fn;
    } catch (_) {
      try {
        Object.defineProperty(creds, name, { value: fn, configurable: true, writable: true });
      } catch (_) {}
    }
  };

  wrapCredsMethod("get", (options) => {
    if (!options || !options.publicKey) {
      return origGet(options);
    }
    const pk = options.publicKey;
    const allowIds = Array.isArray(pk.allowCredentials)
      ? pk.allowCredentials.map((c) => toB64Url(c && c.id)).filter(Boolean)
      : [];
    const req = inv("passkey_begin_get", {
      rpId: typeof pk.rpId === "string" ? pk.rpId : null,
      challengeB64: toB64Url(pk.challenge),
      allowIds,
      mediation: typeof options.mediation === "string" ? options.mediation : null,
    }).then((res) => {
      if (res && res.status === "ok") {
        return buildAssertionCredential(res);
      }
      if (res && res.status === "fallback") {
        return origGet(options);
      }
      throw new DOMException(
        (res && res.reason) || "The operation either timed out or was not allowed.",
        "NotAllowedError"
      );
    });
    return withAbortSignal(req, options.signal);
  });

  wrapCredsMethod("create", (options) => {
    if (!options || !options.publicKey) {
      return origCreate(options);
    }
    const pk = options.publicKey;
    const rp = pk.rp || {};
    const user = pk.user || {};
    const algs = Array.isArray(pk.pubKeyCredParams)
      ? pk.pubKeyCredParams
          .map((p) => (p && typeof p.alg === "number" ? p.alg : null))
          .filter((a) => a !== null)
      : [];
    const excludeIds = Array.isArray(pk.excludeCredentials)
      ? pk.excludeCredentials.map((c) => toB64Url(c && c.id)).filter(Boolean)
      : [];
    const req = inv("passkey_begin_create", {
      rpId: typeof rp.id === "string" ? rp.id : null,
      rpName: typeof rp.name === "string" ? rp.name : "",
      userIdB64: toB64Url(user.id),
      userName: typeof user.name === "string" ? user.name : "",
      userDisplayName: typeof user.displayName === "string" ? user.displayName : "",
      challengeB64: toB64Url(pk.challenge),
      pubKeyAlgParams: algs,
      excludeIds,
    }).then((res) => {
      if (res && res.status === "ok") {
        return buildAttestationCredential(res);
      }
      if (res && res.status === "fallback") {
        return origCreate(options);
      }
      if (res && res.status === "error" && String(res.reason || "").startsWith("InvalidStateError:")) {
        throw new DOMException(res.reason, "InvalidStateError");
      }
      throw new DOMException(
        (res && res.reason) || "The operation either timed out or was not allowed.",
        "NotAllowedError"
      );
    });
    return withAbortSignal(req, options.signal);
  });
})();
