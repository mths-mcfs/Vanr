// The blocks every screen is built with, each in the shapes it renders differently. Shared by the
// render test and the hydration test.
import { Wallet } from "lucide-react";
import type { ReactElement } from "react";
import {
  AgentSigil,
  Avatar,
  Button,
  Group,
  GroupActions,
  GroupLabel,
  IdentityRow,
  Meter,
  Row,
  Screen,
  Switch,
  SwitchRow,
  Tile,
} from "../src/index.ts";

const noop = () => {};

export const blockCases: Array<{ name: string; element: ReactElement }> = [
  {
    name: "a sector identity group: labelled switch, budget meter, people",
    element: (
      <Screen>
        <Group>
          <IdentityRow
            tile={<Tile tone="cobalt" icon={Wallet} />}
            name="Finance"
            nameAs="h1"
            description="Bills, invoicing and the month's close."
            trailing={<Switch label="Running" labelPosition="start" defaultChecked />}
          />
          <Row
            kind="property"
            title="December budget"
            link={<a href="/budget">budget</a>}
            valueTone="strong"
            value={
              <>
                <Meter value={38} max={120} label="December budget" valueText="US$ 38 of US$ 120" />
                US$ 38 <small>of US$ 120</small>
              </>
            }
          />
          <Row
            kind="property"
            title="People"
            link={<a href="/people">people</a>}
            value={
              <>
                <Avatar name="Ana Souza" size="sm" />
                <Avatar name="Jonas Lind" size="sm" />
              </>
            }
          />
        </Group>
      </Screen>
    ),
  },
  {
    name: "a labelled list group of links",
    element: (
      <Screen width="narrow">
        <Group label="Processes">
          {["Monthly close", "Invoices"].map((title) => (
            <Row
              key={title}
              title={title}
              detail="Every first day"
              value="waits for you"
              valueTone="decision"
              link={<a href={`/${title}`}>{title}</a>}
            />
          ))}
          <Row title="Drafts" detail="Not published" value="draft" />
        </Group>
      </Screen>
    ),
  },
  {
    name: "a decision group: identity, two key-value rows and actions",
    element: (
      <Group>
        <IdentityRow
          tile={<Tile tone="rose" icon={Wallet} />}
          name="Pay R$ 4,280.00 to Aurora"
          description="Finance, in the Invoices process"
          value="due today"
          valueTone="decision"
        />
        <Row kind="property" title="Invoice" value="No. 1182" link={<a href="/invoice">invoice</a>} />
        <Row kind="property" title="Why it stopped" value="Above the R$ 3,000 limit" />
        <GroupActions>
          <Button variant="quiet">Decline</Button>
          <Button variant="primary">Approve payment</Button>
        </GroupActions>
      </Group>
    ),
  },
  {
    name: "a settings group of switch rows",
    element: (
      <Group label="Scout can, without asking">
        <SwitchRow title="Create and reorganize sectors" defaultChecked />
        <SwitchRow title="Publish new processes" detail="Drafts stay drafts otherwise" />
        <SwitchRow title="Go over a sector's budget" disabled />
      </Group>
    ),
  },
  {
    name: "the agent's identity as a link, with its face in the tile",
    element: (
      <Group>
        <IdentityRow
          tile={
            <Tile>
              <AgentSigil
                agentId="agt_1"
                name="Scout"
                appearance={{ color: "lavanda", eyes: "oval", adornment: "none" }}
              />
            </Tile>
          }
          name="Scout"
          description="Principal agent."
          link={<a href="/scout">Scout</a>}
        />
      </Group>
    ),
  },
  {
    name: "button rows, a leading tile and a lone label",
    element: (
      <>
        <GroupLabel as="h3">Recent</GroupLabel>
        <Group list={false}>
          <IdentityRow tile={<Tile tone="moss" icon={Wallet} size="sm" />} name="Purchasing" onClick={noop} />
          <Row title="Open the archive" onClick={noop} trailing="chevron" />
          <Row title="Locked" onClick={noop} disabled />
          <Row title="Supplier list" leading={<Tile tone="ink" icon={Wallet} size="sm" />} trailing={null} />
        </Group>
      </>
    ),
  },
];
