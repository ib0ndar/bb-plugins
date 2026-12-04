import { configure } from "@testing-library/react";

// waitFor/findBy poll real scheduling (rAF, idle callbacks, timers). The 1s
// default is a ceiling sized for an idle machine; under parallel-worker load it
// is the flake. Passing waits return as soon as the condition holds, so a large
// ceiling costs nothing on success.
configure({ asyncUtilTimeout: 10_000 });

if (typeof window !== 'undefined' && typeof ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// Plugin deliveries are signed with the per-install key (server/delivery-descriptor.ts); tests share one fixed key.
import { useDeliveryKey } from "./server/delivery-descriptor";
useDeliveryKey(Buffer.alloc(32, 7).toString("base64url"));
