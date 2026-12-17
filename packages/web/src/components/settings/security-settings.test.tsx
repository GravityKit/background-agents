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
  swrState = { data: { mediaAccess: "private" }, isLoading: false };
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

const radio = (name: string) => screen.getByRole("radio", { name: new RegExp(`^${name}`) });

describe("SecuritySettingsPage", () => {
  it("offers public, GitHub image proxy and private, with the stored choice selected", () => {
    render(<SecuritySettingsPage />);

    expect(
      screen.getAllByRole("radio").map((option) => option.closest("label")?.textContent)
    ).toEqual([
      expect.stringMatching(/^Public/),
      expect.stringMatching(/^GitHub image proxy/),
      expect.stringMatching(/^Private/),
    ]);
    expect(radio("Private")).toBeChecked();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("saves the changed choice", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) } as Response);
    render(<SecuritySettingsPage />);

    await user.click(radio("GitHub image proxy"));
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/security-settings",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ mediaAccess: "github-image-proxy" }),
      })
    );
    expect(mutateMock).toHaveBeenCalledWith("/api/security-settings");
  });

  it("keeps Save disabled when the choice returns to the stored one", async () => {
    const user = userEvent.setup();
    render(<SecuritySettingsPage />);

    await user.click(radio("Public"));
    await user.click(radio("Private"));

    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("reflects a stored setting", () => {
    swrState = { data: { mediaAccess: "public" }, isLoading: false };

    render(<SecuritySettingsPage />);

    expect(radio("Public")).toBeChecked();
  });

  it("follows a refreshed stored value instead of keeping a stale choice", () => {
    const { rerender } = render(<SecuritySettingsPage />);

    swrState = { data: { mediaAccess: "github-image-proxy" }, isLoading: false };
    rerender(<SecuritySettingsPage />);

    expect(radio("GitHub image proxy")).toBeChecked();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("keeps an unsaved choice through a refresh", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<SecuritySettingsPage />);

    await user.click(radio("Public"));
    swrState = { data: { mediaAccess: "private" }, isLoading: false };
    rerender(<SecuritySettingsPage />);

    expect(radio("Public")).toBeChecked();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("offers no controls when the settings fail to load", () => {
    swrState = { error: new Error("failed"), isLoading: false };

    render(<SecuritySettingsPage />);

    expect(screen.getByRole("alert")).toHaveTextContent("Unable to load security settings");
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
  });

  it("offers no controls for an unexpected response", () => {
    swrState = { data: { mediaAccess: "everyone" }, isLoading: false };

    render(<SecuritySettingsPage />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
  });
});
