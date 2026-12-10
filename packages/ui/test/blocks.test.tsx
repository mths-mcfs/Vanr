import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Wallet } from "lucide-react";
import type { ReactElement } from "react";
import { renderToString } from "react-dom/server";
import {
  Button,
  Group,
  GroupActions,
  IdentityRow,
  Meter,
  Row,
  Screen,
  Switch,
  SwitchRow,
  Tile,
} from "../src/index.ts";
import { blockCases } from "./blockCases.tsx";

function render(element: ReactElement): string {
  const logged: string[] = [];
  const original = { error: console.error, warn: console.warn };
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  try {
    return renderToString(element);
  } finally {
    Object.assign(console, original);
    expect(logged).toEqual([]);
  }
}

beforeAll(() => {
  GlobalRegistrator.register();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

/** Parses the server HTML into a detached document, to query it the way a browser would. */
function dom(element: ReactElement): Document {
  const doc = document.implementation.createHTMLDocument("");
  doc.body.innerHTML = render(element);
  return doc;
}

describe("blocks render without React warnings", () => {
  for (const c of blockCases) {
    test(c.name, () => {
      expect(render(c.element).length).toBeGreaterThan(0);
    });
  }
});

describe("group semantics", () => {
  test("a group of rows is a list, each row its item", () => {
    const doc = dom(
      <Group>
        <Row title="Monthly close" />
        {["Invoices", "Refunds"].map((title) => (
          <Row key={title} title={title} link={<a href={`/${title}`}>{title}</a>} />
        ))}
        <SwitchRow title="Publish" />
      </Group>,
    );
    const list = doc.querySelector("ul.vr-group");
    expect(list?.getAttribute("role")).toBe("list");
    expect([...(list?.children ?? [])].map((item) => item.tagName)).toEqual(["LI", "LI", "LI", "LI"]);
    // A static row is the item itself; a link row sits inside one.
    expect(list?.children[0]?.className).toContain("vr-row");
    expect(list?.children[1]?.querySelector("a.vr-row")?.getAttribute("href")).toBe("/Invoices");
  });

  test("a group that presents one thing is not a list", () => {
    const doc = dom(
      <Group>
        <IdentityRow tile={<Tile tone="teal" icon={Wallet} />} name="Finance" />
        <Row kind="property" title="Budget" value="US$ 38" />
        <GroupActions>
          <Button variant="primary">Save</Button>
        </GroupActions>
      </Group>,
    );
    expect(doc.querySelector("ul")).toBeNull();
    expect(doc.querySelector("li")).toBeNull();
    expect(doc.querySelector("div.vr-group > div.vr-group-actions")).not.toBeNull();
  });

  test("list forces the semantics either way", () => {
    expect(dom(<Group list={false}>{[<Row key="a" title="A" />]}</Group>).querySelector("ul")).toBeNull();
    const forced = dom(
      <Group list>
        <IdentityRow tile={<Tile />} name="Scout" />
        <GroupActions />
      </Group>,
    );
    expect(forced.querySelectorAll("ul > li")).toHaveLength(2);
  });

  test("a label names the group with a heading", () => {
    const doc = dom(
      <Group label="Processes">
        <Row title="Close" />
      </Group>,
    );
    const heading = doc.querySelector("h2.vr-group-label");
    expect(heading?.textContent).toBe("Processes");
    expect(doc.querySelector(".vr-group")?.getAttribute("aria-labelledby")).toBe(heading?.id ?? "missing");
  });

  test("a labelled group that is not a list is a named group", () => {
    const doc = dom(
      <Group label="Limits">
        <IdentityRow tile={<Tile />} name="Scout" />
      </Group>,
    );
    expect(doc.querySelector("div.vr-group")?.getAttribute("role")).toBe("group");
  });
});

describe("rows", () => {
  test("a link row keeps the link's own props, takes the row's content and a chevron", () => {
    const doc = dom(<Row title="Invoices" value="ran yesterday" link={<a href="/x" className="mine" />} />);
    const link = doc.querySelector("a");
    expect(link?.className).toBe("vr-row vr-row--item mine");
    expect(link?.getAttribute("data-interactive")).toBe("true");
    expect(link?.querySelector(".vr-row__title")?.textContent).toBe("Invoices");
    expect(link?.querySelector("svg.vr-row__chevron")?.getAttribute("aria-hidden")).toBe("true");
  });

  test("trailing null drops the chevron of a link row; a static row has none", () => {
    expect(dom(<Row title="A" link={<a href="/a" />} trailing={null} />).querySelector("svg")).toBeNull();
    const plain = dom(<Row title="A" value="1" />).querySelector(".vr-row");
    expect(plain?.querySelector("svg")).toBeNull();
    expect(plain?.hasAttribute("data-trailing")).toBe(false);
  });

  test("an onClick row is a real button", () => {
    const button = dom(<Row title="Open" onClick={() => {}} disabled />).querySelector("button");
    expect(button?.getAttribute("type")).toBe("button");
    expect(button?.hasAttribute("disabled")).toBe(true);
  });

  test("the value carries its tone", () => {
    const doc = dom(<Row title="Invoices" value="waits for you" valueTone="decision" />);
    expect(doc.querySelector(".vr-row__value")?.getAttribute("data-tone")).toBe("decision");
  });

  test("a switch row's title is the switch's label, its detail the description", () => {
    const doc = dom(<SwitchRow title="Publish new processes" detail="Drafts otherwise" defaultChecked />);
    const control = doc.querySelector('[role="switch"]');
    const label = doc.querySelector("label.vr-row__title");
    expect(label?.getAttribute("for")).toBe(control?.id ?? "missing");
    expect(control?.getAttribute("aria-checked")).toBe("true");
    expect(control?.getAttribute("aria-describedby")).toBe(doc.querySelector(".vr-row__detail")?.id ?? "x");
  });
});

describe("identity row", () => {
  test("the name is a heading of the level asked for", () => {
    const doc = dom(<IdentityRow tile={<Tile />} name="Finance" nameAs="h1" description="Bills." />);
    expect(doc.querySelector("h1.vr-identity__name")?.textContent).toBe("Finance");
    expect(doc.querySelector(".vr-identity__description")?.textContent).toBe("Bills.");
  });

  test("a button identity row names with a span, since a button cannot hold a heading", () => {
    const doc = dom(<IdentityRow tile={<Tile />} name="Scout" onClick={() => {}} />);
    expect(doc.querySelector("button h2")).toBeNull();
    expect(doc.querySelector("button span.vr-identity__name")?.textContent).toBe("Scout");
  });

  test("a labelled switch sits after the name with its caption first", () => {
    const doc = dom(
      <IdentityRow
        tile={<Tile tone="cobalt" icon={Wallet} />}
        name="Finance"
        trailing={<Switch label="Running" labelPosition="start" />}
      />,
    );
    const choice = doc.querySelector(".vr-identity__trailing .vr-choice");
    expect(choice?.className).toContain("vr-choice--label-start");
    const control = choice?.querySelector('[role="switch"]');
    expect(choice?.querySelector("label")?.getAttribute("for")).toBe(control?.id ?? "missing");
  });
});

describe("tile, meter and screen", () => {
  test("a tile is decorative unless it is given a name", () => {
    const quiet = dom(<Tile tone="amber" icon={Wallet} />).querySelector(".vr-tile");
    expect(quiet?.getAttribute("aria-hidden")).toBe("true");
    expect(quiet?.getAttribute("data-tone")).toBe("amber");
    const named = dom(<Tile tone="amber" icon={Wallet} size="sm" label="Finance" />).querySelector(
      ".vr-tile",
    );
    expect(named?.getAttribute("role")).toBe("img");
    expect(named?.getAttribute("aria-label")).toBe("Finance");
    expect(named?.className).toContain("vr-tile--sm");
  });

  test.each([
    [38, 120, undefined, "38", "32%", "32%"],
    [150, 120, "over", "120", "over", "100%"],
    [-4, 100, undefined, "0", "0%", "0%"],
    [5, 0, undefined, "1", "100%", "100%"],
  ])("a meter at %p of %p reads its clamped value", (value, max, valueText, now, text, width) => {
    const meter = dom(<Meter value={value} max={max} label="Budget" valueText={valueText} />).querySelector(
      '[role="meter"]',
    );
    expect(meter?.getAttribute("aria-label")).toBe("Budget");
    expect(meter?.getAttribute("aria-valuenow")).toBe(now);
    expect(meter?.getAttribute("aria-valuetext")).toBe(text);
    expect(meter?.querySelector<HTMLElement>(".vr-meter__segment")?.getAttribute("style")).toBe(
      `width:${width}`,
    );
  });

  test.each([["narrow"], ["default"], ["wide"], ["full"]] as const)("a %s screen column", (width) => {
    expect(dom(<Screen width={width} />).querySelector(".vr-screen")?.className).toBe(
      `vr-screen vr-screen--${width}`,
    );
  });
});
