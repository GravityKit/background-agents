// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as matchers from "@testing-library/jest-dom/matchers";
import { SecuritySettingsPage } from "./security-settings";

expect.extend(matchers);

const { useSWRMock, mutateMock } = vi.hoisted(() => ({
  useSWRMock: vi.fn(),
  mutateMock: vi.fn(),
}));
const fetchMock = vi.fn();

vi.mock("swr", () => ({ default: useSWRMock, mutate: mutateMock }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

let swrState: { data?: unknown; error?: unknown; isLoading: boolean };

beforeEach(() => {
  swrState = { data: { githubImageProxyMediaEnabled: false }, isLoading: false };
  useSWRMock.mockReset();
  useSWRMock.mockImplementation(() => swrState);
  mutateMock.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SWITCH_NAME = "Enable public media access through GitHub image proxy";

describe("SecuritySettingsPage", () => {
  it("shows the setting off by default with Save disabled until it changes", () => {
    render(<SecuritySettingsPage />);

    expect(screen.getByRole("switch", { name: SWITCH_NAME })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("saves the changed setting", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) } as Response);
    render(<SecuritySettingsPage />);

    await user.click(screen.getByRole("switch", { name: SWITCH_NAME }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/security-settings",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ githubImageProxyMediaEnabled: true }),
      })
    );
    expect(mutateMock).toHaveBeenCalledWith("/api/security-settings");
  });

  it("follows a refreshed stored value instead of keeping a stale switch", () => {
    const { rerender } = render(<SecuritySettingsPage />);

    swrState = { data: { githubImageProxyMediaEnabled: true }, isLoading: false };
    rerender(<SecuritySettingsPage />);

    expect(screen.getByRole("switch", { name: SWITCH_NAME })).toBeChecked();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("keeps an unsaved edit through a refresh", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<SecuritySettingsPage />);

    await user.click(screen.getByRole("switch", { name: SWITCH_NAME }));
    swrState = { data: { githubImageProxyMediaEnabled: false }, isLoading: false };
    rerender(<SecuritySettingsPage />);

    expect(screen.getByRole("switch", { name: SWITCH_NAME })).toBeChecked();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("reflects a stored enabled setting", () => {
    swrState = { data: { githubImageProxyMediaEnabled: true }, isLoading: false };

    render(<SecuritySettingsPage />);

    expect(screen.getByRole("switch", { name: SWITCH_NAME })).toBeChecked();
  });

  it("offers no controls when the settings fail to load", () => {
    swrState = { error: new Error("failed"), isLoading: false };

    render(<SecuritySettingsPage />);

    expect(screen.getByRole("alert")).toHaveTextContent("Unable to load security settings");
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("offers no controls for an unexpected response", () => {
    swrState = { data: { githubImageProxyMediaEnabled: "yes" }, isLoading: false };

    render(<SecuritySettingsPage />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
  });
});
