import { describe, expect, test } from "bun:test";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { BrowserProfile, Sector, SectorBrowserPolicy } from "@vanr/contract";
import { SITES_MAX } from "@vanr/core/browser-policy";
import { newServer, newTestRuntime } from "../../../test/app.tsx";
import { AppProviders } from "../../app/context.tsx";
import { FakeSectors, WORKSPACE } from "./fake-sectors.test.ts";
import {
  SectorBrowserPolicySection,
  type SectorBrowserPolicySectionProps,
} from "./SectorBrowserPolicySection.tsx";

const AT = "2026-11-10T09:00:00.000Z";

function makeSector(
  overrides: Partial<Pick<Sector, "id" | "status" | "archivedAt" | "policy">> = {},
): Pick<Sector, "id" | "status" | "archivedAt" | "policy"> {
  return {
    id: "sec_print",
    status: "active",
    archivedAt: null,
    policy: {},
    ...overrides,
  };
}

function makeProfile(overrides: Partial<BrowserProfile> = {}): BrowserProfile {
  return {
    id: "prof_1",
    createdAt: AT,
    createdBy: "usr_ana",
    headed: true,
    label: "Fiscal portal",
    lastUsedAt: null,
    portalDomains: ["nfse.gov.br", "portal.example.com"],
    profileKey: "fiscal-portal",
    runnerId: "run_1",
    sectorId: "sec_print",
    status: "active",
    updatedAt: AT,
    ...overrides,
  };
}

async function chooseSelectOption(
  user: ReturnType<typeof userEvent.setup>,
  combobox: HTMLElement,
  optionLabel: string,
) {
  await act(async () => {
    combobox.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  await user.click(await screen.findByRole("option", { name: optionLabel }));
}

async function renderStandalone(props: Partial<SectorBrowserPolicySectionProps> = {}) {
  const user = userEvent.setup();
  const saved: SectorBrowserPolicy[] = [];
  const defaultProps: SectorBrowserPolicySectionProps = {
    workspaceId: WORKSPACE,
    sector: makeSector(),
    canEdit: true,
    onSave: async (policy) => {
      saved.push(policy);
    },
    ...props,
  };
  const view = render(<SectorBrowserPolicySection {...defaultProps} />);
  return { ...view, user, saved };
}

describe("SectorBrowserPolicySection", () => {
  test("defaults to strict with an empty site list when browser policy is missing", async () => {
    await renderStandalone();
    expect(screen.getByRole("radio", { name: /Strict/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: /Balanced/ }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("No sites on the list.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Save browser policy" }).hasAttribute("disabled")).toBe(true);
  });

  test("adds, updates access for an existing domain, removes sites, and saves", async () => {
    const { user, saved } = await renderStandalone();

    await user.click(screen.getByRole("radio", { name: /Balanced/ }));
    await user.type(screen.getByRole("textbox", { name: "Site" }), "  PORTAL.Example.COM  ");
    await user.click(screen.getByRole("button", { name: "Add site" }));

    const list = within(screen.getByRole("list", { name: "Allowed sites" }));
    expect(list.getByText("portal.example.com")).toBeDefined();
    expect(list.getByText("Read")).toBeDefined();

    await user.type(screen.getByRole("textbox", { name: "Site" }), "portal.example.com");
    await chooseSelectOption(
      user,
      screen.getByRole("combobox", { name: "Allowed on this site" }),
      "Read and act",
    );
    await user.click(screen.getByRole("button", { name: "Add site" }));

    expect(list.getAllByText("portal.example.com").length).toBe(1);
    expect(list.getByText("Read and act")).toBeDefined();

    await user.type(screen.getByRole("textbox", { name: "Site" }), "*.docs.example.com");
    await user.click(screen.getByRole("button", { name: "Add site" }));
    expect(list.getByText("*.docs.example.com")).toBeDefined();

    await user.click(list.getByRole("button", { name: "Remove *.docs.example.com" }));
    expect(list.queryByText("*.docs.example.com")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Save browser policy" }));
    await waitFor(() => expect(saved.length).toBe(1));
    expect(saved[0]).toEqual({
      level: "balanced",
      sites: [{ pattern: "portal.example.com", access: "write" }],
    });
  });

  test("rejects invalid domains, enforces SITES_MAX, and warns on sensitive domains", async () => {
    const { user } = await renderStandalone();

    const input = screen.getByRole("textbox", { name: "Site" });
    const addButton = screen.getByRole("button", { name: "Add site" });

    await user.type(input, "not a domain!");
    expect(screen.getByText("Enter a valid domain, with or without *. in front.")).toBeDefined();
    expect(addButton.hasAttribute("disabled")).toBe(true);

    await user.clear(input);
    await user.type(input, "itau.com.br");
    expect(
      screen.getByText(
        "This site handles sensitive data such as banking, email, health or identity. Processes always ask a person to take over.",
      ),
    ).toBeDefined();
    expect(addButton.hasAttribute("disabled")).toBe(false);

    const maxSites = Array.from({ length: SITES_MAX }, (_, i) => ({
      pattern: `site${i}.example.com`,
      access: "read" as const,
    }));
    const full = await renderStandalone({
      sector: makeSector({ policy: { browser: { level: "strict", sites: maxSites } } }),
    });
    const fullInputs = full.getAllByRole("textbox", { name: "Site" });
    const lastInput = fullInputs.at(-1);
    if (!lastInput) throw new Error("Missing site input");
    await full.user.type(lastInput, "overflow.example.com");
    expect(screen.getByRole("alert").textContent).toContain(String(SITES_MAX));
    const addButtons = screen.getAllByRole("button", { name: "Add site" });
    expect(addButtons.at(-1)?.hasAttribute("disabled")).toBe(true);
  });

  test("is read only when canEdit is false or when the sector is archived", async () => {
    const readOnly = await renderStandalone({
      canEdit: false,
      sector: makeSector({
        policy: { browser: { level: "balanced", sites: [{ pattern: "erp.example.com", access: "read" }] } },
      }),
    });
    expect(screen.getByText("Only a workspace admin can change this policy.")).toBeDefined();
    expect(screen.getByRole("radio", { name: /Balanced/ }).getAttribute("data-disabled")).toBe("");
    expect(screen.queryByRole("textbox", { name: "Site" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save browser policy" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove erp.example.com" })).toBeNull();
    readOnly.unmount();

    await renderStandalone({
      canEdit: true,
      sector: makeSector({
        archivedAt: AT,
        policy: { browser: { level: "strict", sites: [{ pattern: "erp.example.com", access: "write" }] } },
      }),
    });
    expect(screen.getByText("This sector is archived. Its browser policy is read only.")).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "Site" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save browser policy" })).toBeNull();
  });

  test("displays dedicated browser profiles and warns when headed mode is unavailable", async () => {
    await renderStandalone({
      headedAvailable: false,
      profiles: [
        makeProfile({
          id: "prof_headed",
          label: "Tax portal",
          portalDomains: ["receita.fazenda.gov.br"],
          status: "active",
          headed: true,
        }),
        makeProfile({
          id: "prof_headless",
          label: "Billing export",
          portalDomains: [],
          status: "disabled",
          headed: false,
        }),
      ],
    });

    expect(screen.getByText("Visible browser windows are unavailable")).toBeDefined();
    const list = within(screen.getByRole("list", { name: "Dedicated browser profiles" }));
    expect(list.getByText("Tax portal")).toBeDefined();
    expect(list.getByText("receita.fazenda.gov.br")).toBeDefined();
    expect(list.getByText("Active")).toBeDefined();
    expect(list.getByText("Visible window")).toBeDefined();
    expect(list.getByText("Billing export")).toBeDefined();
    expect(list.getByText("No portal domains")).toBeDefined();
    expect(list.getByText("Disabled")).toBeDefined();
    expect(list.getByText("No window")).toBeDefined();
  });

  test("persists via updateSector preserving other sector policy fields and supports pt-BR locale", async () => {
    const server = newServer();
    const sectors = new FakeSectors(server);
    const existingPolicy = {
      requireSandbox: true,
      secretAllowlist: ["ERP_TOKEN"],
      commands: { mode: "manual" as const, rules: [] },
    };
    const targetSector = sectors.sectors[0];
    if (!targetSector) throw new Error("Missing seeded sector");
    targetSector.policy = existingPolicy;

    const { runtime } = newTestRuntime({
      path: `/workspace/${WORKSPACE}/sectors/${targetSector.id}`,
      signedInAs: "usr_ana",
      server,
      languages: ["pt-BR"],
    });
    const user = userEvent.setup();

    await act(async () => {
      render(
        <AppProviders runtime={runtime}>
          <SectorBrowserPolicySection workspaceId={WORKSPACE} sector={targetSector} canEdit />
        </AppProviders>,
      );
    });

    expect(await screen.findByRole("form", { name: "Política do navegador" })).toBeDefined();
    await user.type(screen.getByRole("textbox", { name: "Site" }), "portal.cliente.com.br");
    await user.click(screen.getByRole("button", { name: "Adicionar site" }));
    await user.click(screen.getByRole("button", { name: "Salvar política do navegador" }));

    await waitFor(() => {
      const call = server.calls.find((each) => each.method === "updateSector");
      expect(call).toBeDefined();
    });

    const call = server.calls.find((each) => each.method === "updateSector");
    expect(call?.params).toEqual({
      workspaceId: WORKSPACE,
      sectorId: targetSector.id,
      policy: {
        requireSandbox: true,
        secretAllowlist: ["ERP_TOKEN"],
        commands: { mode: "manual", rules: [] },
        browser: {
          level: "strict",
          sites: [{ pattern: "portal.cliente.com.br", access: "read" }],
        },
      },
    });
  });

  test("shows an error callout when saving fails and keeps edits ready to retry", async () => {
    let attempt = 0;
    const saved: SectorBrowserPolicy[] = [];
    const { user } = await renderStandalone({
      onSave: async (policy) => {
        attempt += 1;
        if (attempt === 1) throw new Error("Network failure");
        saved.push(policy);
      },
    });

    const input = screen.getByRole("textbox", { name: "Site" });
    await user.type(input, "retry.example.com{Enter}");
    expect(screen.getByText("retry.example.com")).toBeDefined();
    expect(attempt).toBe(0);

    await user.click(screen.getByRole("button", { name: "Save browser policy" }));
    expect(await screen.findByText("Network failure")).toBeDefined();

    await user.click(screen.getByRole("button", { name: "Save browser policy" }));
    await waitFor(() => expect(saved.length).toBe(1));
    expect(saved[0]).toEqual({
      level: "strict",
      sites: [{ pattern: "retry.example.com", access: "read" }],
    });
  });

  test("resets unsaved edits when switching sectors at rest", async () => {
    const user = userEvent.setup();
    const sectorA = makeSector({ id: "sec_a", policy: {} });
    const sectorB = makeSector({ id: "sec_b", policy: {} });
    const view = render(
      <SectorBrowserPolicySection workspaceId={WORKSPACE} sector={sectorA} canEdit onSave={() => {}} />,
    );

    await user.click(screen.getByRole("radio", { name: /Free/ }));
    await user.type(screen.getByRole("textbox", { name: "Site" }), "draft.example.com");
    expect(screen.getByRole("radio", { name: /Free/ }).getAttribute("aria-checked")).toBe("true");

    view.rerender(
      <SectorBrowserPolicySection workspaceId={WORKSPACE} sector={sectorB} canEdit onSave={() => {}} />,
    );

    expect(screen.getByRole("radio", { name: /Strict/ }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByRole("textbox", { name: "Site" }) as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("button", { name: "Save browser policy" }).hasAttribute("disabled")).toBe(true);
  });

  test("ignores stale save completion and error after props switch to another sector", async () => {
    const user = userEvent.setup();
    const sectorA = makeSector({ id: "sec_a", policy: {} });
    const sectorB = makeSector({ id: "sec_b", policy: {} });

    let resolveA!: () => void;
    const saved: SectorBrowserPolicy[] = [];
    const view = render(
      <SectorBrowserPolicySection
        workspaceId={WORKSPACE}
        sector={sectorA}
        canEdit
        onSave={(policy) => {
          saved.push(policy);
          if (saved.length === 1) {
            return new Promise<void>((resolve) => {
              resolveA = resolve;
            });
          }
          return Promise.resolve();
        }}
      />,
    );

    await user.click(screen.getByRole("radio", { name: /Free/ }));
    await user.click(screen.getByRole("button", { name: "Save browser policy" }));
    expect(saved.length).toBe(1);

    view.rerender(
      <SectorBrowserPolicySection
        workspaceId={WORKSPACE}
        sector={sectorB}
        canEdit
        onSave={(policy) => {
          saved.push(policy);
          return Promise.resolve();
        }}
      />,
    );

    await act(async () => {
      resolveA();
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: "Save browser policy" }).hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("radio", { name: /Free/ }));
    expect(screen.getByRole("button", { name: "Save browser policy" }).hasAttribute("disabled")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Save browser policy" }));
    await waitFor(() => expect(saved.length).toBe(2));
    view.unmount();

    let rejectA!: (err: Error) => void;
    const failView = render(
      <SectorBrowserPolicySection
        workspaceId={WORKSPACE}
        sector={sectorA}
        canEdit
        onSave={() =>
          new Promise<void>((_resolve, reject) => {
            rejectA = reject;
          })
        }
      />,
    );

    await user.click(screen.getByRole("radio", { name: /Balanced/ }));
    await user.click(screen.getByRole("button", { name: "Save browser policy" }));

    failView.rerender(
      <SectorBrowserPolicySection workspaceId={WORKSPACE} sector={sectorB} canEdit onSave={() => {}} />,
    );

    await act(async () => {
      rejectA(new Error("A failed"));
      await Promise.resolve();
    });

    expect(screen.queryByText("A failed")).toBeNull();
  });

  test("ignores a synchronous double submit while a save is already in flight", async () => {
    const user = userEvent.setup();
    let calls = 0;
    let release!: () => void;
    render(
      <SectorBrowserPolicySection
        workspaceId={WORKSPACE}
        sector={makeSector()}
        canEdit
        onSave={() => {
          calls += 1;
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        }}
      />,
    );

    await user.click(screen.getByRole("radio", { name: /Balanced/ }));
    const form = screen.getByRole("form", { name: "Browser policy" });
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(calls).toBe(1);

    await act(async () => {
      release();
      await Promise.resolve();
    });
  });
});
