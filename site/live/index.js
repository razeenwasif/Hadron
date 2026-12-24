import { mountHeroAtom, mountSceneAtom } from "./atom.js";
import { mountDither } from "./dither.js";
import { mountStages } from "./mount.js";
import { mountShield } from "./shield.js";

// Everything on the landing page that moves in 3D or in dots. main.js loads this only for people who haven't asked for less
// motion or less data; without it the page shows its stills.
export function mountLive() {
  const scenes = mountStages(),
    slot = document.querySelector(".hd-atom-slot");
  mountDither();
  const connect = scenes.get("connect"),
    guard = scenes.get("guard");
  if (guard) mountShield(guard);
  try {
    if (slot) mountHeroAtom(slot, scenes.get("home"));
    if (connect) mountSceneAtom(connect);
  } catch (e) {
    console.warn("The logo stays a still.", e);
    slot?.classList.add("is-flat");
  }
}
