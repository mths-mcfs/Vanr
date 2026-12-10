import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Plus } from "lucide-react";
import type { ReactElement } from "react";
import { renderToString } from "react-dom/server";
import {
  AgentSigil,
  Avatar,
  Banner,
  Button,
  Callout,
  Checkbox,
  Chip,
  ConfirmDialog,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  Dialog,
  DialogContent,
  DialogTrigger,
  Drawer,
  DrawerContent,
  DrawerTrigger,
  EmptyState,
  ErrorState,
  Field,
  FloatingPanel,
  Icon,
  Input,
  Kbd,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Radio,
  RadioGroup,
  Select,
  SelectItem,
  Skeleton,
  Spinner,
  StatusBadge,
  Surface,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  Ticker,
  ToastProvider,
  Tooltip,
  WORK_STATUSES,
  Wordmark,
} from "../src/index.ts";

// Every React warning (bad prop, missing key, invalid nesting) goes through console.error or
// console.warn. A render that logs anything fails.
let logged: string[] = [];
const original = { error: console.error, warn: console.warn };

beforeEach(() => {
  logged = [];
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => logged.push(args.map(String).join(" "));
});

afterEach(() => {
  console.error = original.error;
  console.warn = original.warn;
});

function render(element: ReactElement): string {
  const html = renderToString(element);
  expect(logged).toEqual([]);
  return html;
}

const cases: Array<[name: string, element: ReactElement]> = [];
const add = (name: string, element: ReactElement) => cases.push([name, element]);

for (const variant of ["primary", "quiet", "secondary", "ghost", "danger"] as const) {
  for (const size of ["sm", "md", "lg"] as const) {
    add(
      `Button ${variant} ${size}`,
      <Button variant={variant} size={size}>
        Save
      </Button>,
    );
  }
  add(
    `Button ${variant} loading`,
    <Button variant={variant} loading>
      Save
    </Button>,
  );
  add(
    `Button ${variant} disabled`,
    <Button variant={variant} disabled>
      Save
    </Button>,
  );
  add(
    `Button ${variant} icon only`,
    <Button variant={variant} icon={<Icon icon={Plus} />} aria-label="Add" />,
  );
}
add("Button with icon", <Button icon={<Icon icon={Plus} />}>Add</Button>);

for (const size of ["sm", "md", "lg"] as const) {
  add(`Input ${size}`, <Input size={size} aria-label="Name" />);
  add(
    `Select ${size}`,
    <Select size={size} aria-label="Model" placeholder="Pick">
      <SelectItem value="a">A</SelectItem>
    </Select>,
  );
  add(`Icon ${size}`, <Icon icon={Plus} size={size} />);
  add(`Icon ${size} labelled`, <Icon icon={Plus} size={size} label="Add" />);
  add(`Spinner ${size}`, <Spinner size={size} />);
  add(`Avatar ${size}`, <Avatar name="Ana Beatriz Souza" size={size} />);
  add(`AgentSigil ${size}`, <AgentSigil agentId="agt_1" name="Scout" size={size} />);
  add(`Wordmark ${size}`, <Wordmark size={size} />);
}
add("Input pill", <Input pill aria-label="Search" />);
add("Input mono disabled", <Input mono disabled aria-label="Id" />);
add("Textarea", <Textarea aria-label="Notes" />);
add("Textarea invalid", <Textarea aria-label="Notes" aria-invalid />);
add(
  "Select with value",
  <Select aria-label="Model" defaultValue="a" disabled>
    <SelectItem value="a">A</SelectItem>
    <SelectItem value="b" disabled>
      B
    </SelectItem>
  </Select>,
);
add(
  "Field with hint and error",
  <Field label="Name" hint="Shown in chat" error="Required" required requiredLabel="required">
    <Input />
  </Field>,
);
add(
  "Field disabled",
  <Field label="Name" disabled>
    <Input />
  </Field>,
);
add("Checkbox", <Checkbox label="Notify me" hint="In the thread" />);
add("Checkbox checked", <Checkbox label="Notify me" defaultChecked />);
add("Checkbox indeterminate", <Checkbox label="All" checked="indeterminate" />);
add("Checkbox disabled", <Checkbox label="Notify me" disabled />);
add("Switch", <Switch label="Auto approve" />);
add("Switch checked disabled", <Switch label="Auto approve" defaultChecked disabled />);
add(
  "RadioGroup in Field",
  <Field label="Schedule" error="Pick one">
    <RadioGroup defaultValue="a">
      <Radio value="a" label="Hourly" />
      <Radio value="b" label="Daily" hint="At 9:00" disabled />
    </RadioGroup>
  </Field>,
);
add(
  "Dialog",
  <Dialog defaultOpen>
    <DialogTrigger>Open</DialogTrigger>
    <DialogContent
      title="Rename"
      description="Shown everywhere"
      closeLabel="Close"
      footer={<Button>Ok</Button>}
    >
      body
    </DialogContent>
  </Dialog>,
);
for (const tone of ["default", "danger"] as const) {
  add(
    `ConfirmDialog ${tone}`,
    <ConfirmDialog
      trigger={<Button>Delete</Button>}
      title="Delete?"
      description="Gone for good."
      confirmLabel="Delete"
      cancelLabel="Cancel"
      onConfirm={() => undefined}
      tone={tone}
    />,
  );
}
add(
  "Menu",
  <Menu>
    <MenuTrigger>More</MenuTrigger>
    <MenuContent>
      <MenuLabel>Thread</MenuLabel>
      <MenuItem icon={<Icon icon={Plus} />} shortcut={<Kbd>F2</Kbd>}>
        Rename
      </MenuItem>
      <MenuSeparator />
      <MenuItem tone="danger">Delete</MenuItem>
    </MenuContent>
  </Menu>,
);
add(
  "ContextMenu",
  <ContextMenu>
    <ContextMenuTrigger>Area</ContextMenuTrigger>
    <ContextMenuContent>
      <ContextMenuItem>Rename</ContextMenuItem>
    </ContextMenuContent>
  </ContextMenu>,
);
add(
  "Tabs",
  <Tabs defaultValue="a">
    <TabsList aria-label="Sections">
      <TabsTrigger value="a">A</TabsTrigger>
      <TabsTrigger value="b" disabled>
        B
      </TabsTrigger>
    </TabsList>
    <TabsContent value="a">A body</TabsContent>
    <TabsContent value="b">B body</TabsContent>
  </Tabs>,
);
add(
  "Tooltip",
  <Tooltip content="Copies the id">
    <Button>Copy</Button>
  </Tooltip>,
);
add(
  "ToastProvider",
  <ToastProvider label="Notifications" closeLabel="Dismiss">
    <p>app</p>
  </ToastProvider>,
);
for (const tone of ["info", "success", "warning", "danger", "decision"] as const) {
  add(
    `Callout ${tone}`,
    <Callout tone={tone} title="Title" actions={<Button size="sm">Retry</Button>}>
      Body
    </Callout>,
  );
}
for (const status of WORK_STATUSES)
  add(`StatusBadge ${status}`, <StatusBadge status={status} label={status} />);
add("Chip", <Chip>Design</Chip>);
add(
  "Chip selectable",
  <Chip selected={false} onSelectedChange={() => undefined}>
    Mine
  </Chip>,
);
add(
  "Chip selected",
  <Chip selected onSelectedChange={() => undefined}>
    Mine
  </Chip>,
);
add(
  "Chip removable",
  <Chip onRemove={() => undefined} removeLabel="Remove Design">
    Design
  </Chip>,
);
add(
  "Chip removable disabled",
  <Chip onRemove={() => undefined} removeLabel="Remove" disabled>
    Design
  </Chip>,
);
for (const variant of ["card", "panel", "row"] as const) {
  add(`Surface ${variant}`, <Surface variant={variant}>content</Surface>);
}
add(
  "Surface row as li, interactive, selected",
  <ul>
    <Surface variant="row" as="li" interactive selected>
      row
    </Surface>
  </ul>,
);
add("Avatar with photo", <Avatar name="Jonas Lind" src="/jonas.png" />);
add("Spinner labelled", <Spinner label="Loading threads" />);
for (const shape of ["line", "block", "circle"] as const)
  add(`Skeleton ${shape}`, <Skeleton shape={shape} />);
add(
  "EmptyState",
  <EmptyState
    title="No routines"
    description="Add one"
    icon={<Icon icon={Plus} />}
    action={<Button>New</Button>}
  />,
);
add("Kbd", <Kbd>K</Kbd>);
add("Wordmark mark", <Wordmark variant="mark" />);
for (const size of ["sm", "md", "lg"] as const) {
  add(`AgentSigil working ${size}`, <AgentSigil agentId="agt_1" name="Scout, working" size={size} working />);
}
add("ErrorState", <ErrorState title="The agents could not be loaded" />);
add(
  "ErrorState with description and action",
  <ErrorState
    title="The agents could not be loaded"
    description="The server could not be reached."
    action={<Button>Try again</Button>}
  />,
);
for (const tone of ["info", "success", "warning", "danger"] as const) {
  add(
    `Banner ${tone}`,
    <Banner tone={tone} action={<Button size="sm">Reconnect now</Button>}>
      Connection lost. Reconnecting.
    </Banner>,
  );
}
add("Banner without action", <Banner>Connection lost. Reconnecting.</Banner>);
for (const side of ["left", "right"] as const) {
  for (const variant of ["edge", "floating"] as const) {
    add(
      `Drawer ${side} ${variant}`,
      <Drawer>
        <DrawerTrigger asChild>
          <Button>Open navigation</Button>
        </DrawerTrigger>
        <DrawerContent title="Workspace navigation" side={side} variant={variant}>
          content
        </DrawerContent>
      </Drawer>,
    );
  }
}
add(
  "FloatingPanel",
  <FloatingPanel label="Run details" onClose={() => {}}>
    content
  </FloatingPanel>,
);
add(
  "Popover",
  <Popover>
    <PopoverTrigger asChild>
      <Button>Personalize</Button>
    </PopoverTrigger>
    <PopoverContent aria-label="Personalize">content</PopoverContent>
  </Popover>,
);
add("Ticker", <Ticker />);
add(
  "Menu with a radio group",
  <Menu>
    <MenuTrigger asChild>
      <Button>Theme</Button>
    </MenuTrigger>
    <MenuContent>
      <MenuRadioGroup value="light">
        <MenuRadioItem value="light">Light</MenuRadioItem>
        <MenuRadioItem value="dark">Dark</MenuRadioItem>
      </MenuRadioGroup>
    </MenuContent>
  </Menu>,
);

describe("server render without React warnings", () => {
  for (const [name, element] of cases) {
    test(name, () => {
      expect(render(element).length).toBeGreaterThan(0);
    });
  }
});

describe("accessible wiring", () => {
  test("Field ties label, hint and error to the control", () => {
    const html = render(
      <Field label="Name" hint="Shown in chat" error="Required">
        <Input aria-describedby="extra" />
      </Field>,
    );
    const id = html.match(/<input[^>]* id="([^"]+)"/)?.[1];
    const describedBy = html.match(/<input[^>]* aria-describedby="([^"]+)"/)?.[1]?.split(" ") ?? [];
    expect(id).toBeDefined();
    expect(html).toContain(`for="${id}"`);
    expect(html).toMatch(/<input[^>]* aria-invalid="true"/);
    const hintId = html.match(/<p class="vr-field__hint" id="([^"]+)"/)?.[1] ?? "missing hint id";
    const errorId = html.match(/<p class="vr-field__error" id="([^"]+)"/)?.[1] ?? "missing error id";
    expect(describedBy).toEqual([hintId, errorId, "extra"]);
  });

  test("a Field without an error leaves the control valid", () => {
    const html = render(
      <Field label="Name">
        <Textarea />
      </Field>,
    );
    expect(html).not.toContain("aria-invalid");
    expect(html).not.toContain("aria-describedby");
  });

  test("a Field label names a radio group", () => {
    const html = render(
      <Field label="Schedule">
        <RadioGroup>
          <Radio value="a" label="Hourly" />
        </RadioGroup>
      </Field>,
    );
    const labelId = html.match(/class="vr-field__label" id="([^"]+)"/)?.[1];
    expect(labelId).toBeDefined();
    expect(html).toMatch(new RegExp(`role="radiogroup"[^>]* aria-labelledby="${labelId}"`));
  });

  test("Select trigger takes the Field wiring", () => {
    const html = render(
      <Field label="Model" error="Pick a model">
        <Select>
          <SelectItem value="a">A</SelectItem>
        </Select>
      </Field>,
    );
    expect(html).toMatch(/<button[^>]* role="combobox"[^>]* aria-invalid="true"/);
    expect(html).toMatch(/<button[^>]* aria-describedby="[^"]+-error"/);
  });

  test("names come from props, not from hard-coded English", () => {
    const html = render(
      <>
        <Chip onRemove={() => undefined} removeLabel="Remover Design">
          Design
        </Chip>
        <Avatar name="Íris Valença" />
        <AgentSigil agentId="agt_9" name="Fjell" />
        <Spinner label="Carregando" />
      </>,
    );
    expect(html).toContain('aria-label="Remover Design"');
    expect(html).toContain('aria-label="Íris Valença"');
    expect(html).toContain('aria-label="Fjell"');
    expect(html).toContain("Carregando");
  });

  test("a loading button stays named and focusable but reports busy", () => {
    const html = render(<Button loading>Save</Button>);
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('aria-disabled="true"');
    expect(html).not.toMatch(/<button[^>]* disabled=""/);
    expect(html).toContain("Save");
  });

  test("a working sigil is marked as such and keeps the name it was given", () => {
    const lit = render(<AgentSigil agentId="agt_9" name="Fjell, trabalhando" working />);
    expect(lit).toContain('data-working="true"');
    expect(lit).toContain('aria-label="Fjell, trabalhando"');
    expect(render(<AgentSigil agentId="agt_9" name="Fjell" />)).not.toContain("data-working");
  });

  test("the lit sigil is the same drawing as the idle one", () => {
    const path = (html: string) => html.match(/ d="([^"]+)"/)?.[1];
    expect(path(render(<AgentSigil agentId="agt_9" name="Fjell" working />))).toBe(
      path(render(<AgentSigil agentId="agt_9" name="Fjell" />)),
    );
  });

  test("a failed view is announced as an alert, a banner as a status", () => {
    expect(render(<ErrorState title="Could not load" />)).toContain('role="alert"');
    const banner = render(<Banner tone="danger">Offline</Banner>);
    expect(banner).toContain('role="status"');
    expect(banner).toContain('data-tone="danger"');
  });

  test("an icon is hidden from assistive tech unless it has a label", () => {
    expect(render(<Icon icon={Plus} />)).toContain('aria-hidden="true"');
    expect(render(<Icon icon={Plus} label="Add" />)).toContain('aria-label="Add"');
  });
});

describe("labels and descriptions survive caller ids", () => {
  const forOf = (html: string) => html.match(/<label class="vr-field__label"[^>]* for="([^"]+)"/)?.[1];

  test.each([
    ["Input", <Input key="i" id="agent-name" />],
    ["Textarea", <Textarea key="t" id="agent-name" />],
    [
      "Select",
      <Select key="s" id="agent-name">
        <SelectItem value="a">A</SelectItem>
      </Select>,
    ],
    ["Checkbox", <Checkbox key="c" id="agent-name" label="Notify" />],
    ["Switch", <Switch key="w" id="agent-name" label="Notify" />],
  ])("a %s with its own id keeps the Field label", (_name, control) => {
    const html = render(<Field label="Agent">{control}</Field>);
    expect(forOf(html)).toBe("agent-name");
    expect(html).toMatch(/<(input|textarea|button)[^>]* id="agent-name"/);
  });

  test.each([
    ["Checkbox", <Checkbox key="c" label="Notify" />],
    ["Switch", <Switch key="w" label="Notify" />],
  ])("a %s inside a Field uses the Field id", (_name, control) => {
    const html = render(<Field label="Agent">{control}</Field>);
    const id = forOf(html);
    expect(html).toMatch(new RegExp(`role="(checkbox|switch)"[^>]* id="${id}"`));
  });

  test("a caller's aria-labelledby is added to the Field label, not swapped for it", () => {
    const html = render(
      <Field label="Agent">
        <Input aria-labelledby="section-title" />
      </Field>,
    );
    const labelId = html.match(/<label class="vr-field__label" id="([^"]+)"/)?.[1];
    expect(html).toContain(`aria-labelledby="${labelId} section-title"`);
  });

  test.each([
    ["Checkbox", <Checkbox key="c" label="Notify" aria-labelledby="extra" />],
    ["Switch", <Switch key="w" label="Notify" aria-labelledby="extra" />],
    [
      "Radio",
      <RadioGroup key="r">
        <Radio value="a" label="Hourly" aria-labelledby="extra" />
      </RadioGroup>,
    ],
  ])("a %s keeps its own label alongside the caller's aria-labelledby", (_name, control) => {
    const html = render(control);
    const labelId = html.match(/<label class="vr-choice__label" id="([^"]+)"/)?.[1];
    expect(html).toContain(`aria-labelledby="${labelId} extra"`);
  });

  test("a Checkbox in a Field sums the caller's, its hint's and the Field's descriptions", () => {
    const html = render(
      <Field label="Agent" error="Pick one">
        <Checkbox label="Notify" hint="In the thread" aria-describedby="extra" />
      </Field>,
    );
    const described = html.match(/role="checkbox"[^>]* aria-describedby="([^"]+)"/)?.[1]?.split(" ") ?? [];
    expect(described).toHaveLength(3);
    expect(described).toContain("extra");
    expect(described.some((id) => id.endsWith("-error"))).toBe(true);
    expect(described.some((id) => id.endsWith("-hint"))).toBe(true);
  });
});

describe("checkbox glyph follows the real state", () => {
  const glyph = (html: string) => html.match(/lucide-(check|minus)\b/)?.[1];
  test.each([
    ["uncontrolled indeterminate", <Checkbox key="a" label="All" defaultChecked="indeterminate" />, "minus"],
    ["uncontrolled checked", <Checkbox key="b" label="All" defaultChecked />, "check"],
    ["controlled indeterminate", <Checkbox key="c" label="All" checked="indeterminate" />, "minus"],
    ["controlled checked", <Checkbox key="d" label="All" checked />, "check"],
  ])("%s", (_name, element, expected) => {
    expect(glyph(render(element))).toBe(expected);
  });
});
