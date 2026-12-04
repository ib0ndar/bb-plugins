// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import type { ReactNode } from "react";
import { attachQueryBridge, type QueryClientAdapter } from "./query-bridge";

afterEach(cleanup);

it("settles native React placeholder renders while filtered models stay current", () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const bridge = attachQueryBridge(client as unknown as QueryClientAdapter, {
    revision: 1,
    providers: { custom: { mode: "selected", modelIds: ["b"] } },
  });
  const raw = {
    providers: [{ id: "custom" }],
    models: [{ model: "a" }, { model: "b" }],
    selectedOnlyModels: [],
  };
  try {
    const { result, rerender, unmount } = renderHook(
      ({ route }) => {
        const options = {
          queryKey: ["systemExecutionOptions", null, route, "custom", null],
          queryFn: () => new Promise<typeof raw>(() => {}),
          enabled: true,
          placeholderData: () => structuredClone(raw),
        };
        const first = useQuery(options);
        const second = useQuery({
          ...options,
          placeholderData: () => structuredClone(raw),
        });
        return { first, second };
      },
      {
        initialProps: { route: "host-a" },
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    const first = result.current.first.data;
    rerender({ route: "host-a" });
    expect(result.current.first.data).toBe(first);
    for (const route of ["host-b", "host-a", "host-b", "host-a"]) {
      rerender({ route });
      expect(result.current.first.isPlaceholderData).toBe(true);
      expect(
        result.current.second.data?.models.map((model) => model.model),
      ).toEqual(["b"]);
      expect(
        result.current.first.data?.models.map((model) => model.model),
      ).toEqual(["b"]);
      expect(
        result.current.first.data?.selectedOnlyModels.filter(() => true),
      ).toEqual([]);
    }
    expect(
      client.getQueryData([
        "systemExecutionOptions",
        null,
        "host-a",
        "custom",
        null,
      ]),
    ).toBeUndefined();
    unmount();
  } finally {
    bridge.dispose();
    client.clear();
  }
});
