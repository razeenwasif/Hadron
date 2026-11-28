import { createSignal, onCleanup, onMount, type Component } from "solid-js";
import { createContainer, createWorkspace, workspaces } from "./store";
import "./NewSpaceSheet.css";

const PALETTE = [0x9d8df1, 0x5bc0eb, 0x7cf5b0, 0xffcc66, 0xff8a8a, 0x2ff3ff];

export interface NewSpaceSheetProps {
  onClose: () => void;
  onCreated: (id: number) => void;
}

const NewSpaceSheet: Component<NewSpaceSheetProps> = (props) => {
  const [name, setName] = createSignal("");
  const [signedOut, setSignedOut] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  let input!: HTMLInputElement;

  const submit = async () => {
    const trimmed = name().trim();
    if (!trimmed || busy()) return;
    setBusy(true);
    try {
      const color = PALETTE[workspaces().length % PALETTE.length]!;
      const id = await createWorkspace(trimmed, color);
      if (id && signedOut()) {
        const cid = await createContainer(trimmed).catch(() => 0);
        if (cid) localStorage.setItem(`flux.ws.c.${id}`, String(cid));
      }
      if (id) props.onCreated(id);
      else props.onClose();
    } finally {
      setBusy(false);
    }
  };

  onMount(() => {
    input?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => window.removeEventListener("keydown", onKey, true));
  });

  return (
    <div class="ws-new-sheet" role="dialog" aria-label="New space">
      <div class="ws-new-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="7" width="18" height="13" rx="2.5" />
          <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          <path d="M3 12h18" />
        </svg>
      </div>
      <h2 class="ws-new-title">New space</h2>
      <p class="ws-new-sub">Its own tabs.</p>

      <input
        ref={input}
        class="ws-new-input"
        type="text"
        placeholder="Work"
        value={name()}
        onInput={(e) => setName(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submit();
          }
        }}
      />

      <div class="ws-new-seg" role="group" aria-label="Sign-in isolation">
        <button
          type="button"
          classList={{ "ws-new-seg-btn": true, on: !signedOut() }}
          aria-pressed={!signedOut()}
          onClick={() => setSignedOut(false)}
        >
          Signed in
        </button>
        <button
          type="button"
          classList={{ "ws-new-seg-btn": true, on: signedOut() }}
          aria-pressed={signedOut()}
          onClick={() => setSignedOut(true)}
        >
          Signed out
        </button>
      </div>

      <p class="ws-new-hint">
        {signedOut()
          ? "Separate cookies and sign-ins for this space."
          : "Signed in wherever your other spaces are."}
      </p>

      <div class="ws-new-actions">
        <button type="button" class="ws-new-cancel" disabled={busy()} onClick={() => props.onClose()}>
          Cancel
        </button>
        <button
          type="button"
          class="ws-new-create"
          disabled={busy() || !name().trim()}
          onClick={() => void submit()}
        >
          Create
        </button>
      </div>
    </div>
  );
};

export default NewSpaceSheet;
