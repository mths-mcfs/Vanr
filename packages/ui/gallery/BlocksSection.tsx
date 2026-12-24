import {
  AgentSigil,
  Avatar,
  Button,
  Group,
  GroupActions,
  GroupLabel,
  IdentityRow,
  Input,
  Meter,
  Row,
  Screen,
  Switch,
  SwitchRow,
  Tile,
} from "@vanr/ui";
import { Wallet } from "lucide-react";
import { type ComponentPropsWithoutRef, useEffect, useState } from "react";
import type { Copy } from "./copy/index.ts";
import { Section } from "./Section.tsx";

const PEOPLE = ["Ana Souza", "Jonas Lind", "Bruno Costa"];
const SCOUT_LOOK = { color: "ceu", eyes: "oval", adornment: "none" };

/** A link that goes nowhere: the gallery has no routes. The web app passes an AppLink instead. */
function SampleLink(props: ComponentPropsWithoutRef<"a">) {
  return <a {...props} href="#blocks" />;
}

/** The main blocks of the five approved screens, built from the package alone. */
function Sheet({ t }: { t: Copy }) {
  const b = t.blockSamples;
  const [running, setRunning] = useState(true);
  return (
    <Screen width="narrow" className="g-sheet__screen">
      <Group>
        <IdentityRow
          tile={<Tile tone="cobalt" icon={Wallet} />}
          name={b.sector.name}
          nameAs="h3"
          description={b.sector.mandate}
          trailing={
            <Switch
              label={b.sector.running}
              labelPosition="start"
              checked={running}
              onCheckedChange={setRunning}
            />
          }
        />
        <Row
          kind="property"
          title={b.sector.budgetTitle}
          link={<SampleLink />}
          valueTone="strong"
          value={
            <>
              <Meter value={38} max={120} label={b.sector.budgetTitle} valueText={b.sector.budgetSpoken} />
              {b.sector.budgetSpent} <small>{b.sector.budgetOf}</small>
            </>
          }
        />
        <Row
          kind="property"
          title={b.sector.peopleTitle}
          link={<SampleLink />}
          value={PEOPLE.map((name) => <Avatar key={name} name={name} size="sm" />)}
        />
      </Group>

      <Group label={b.processes.label}>
        {b.processes.rows.map((row) => (
          <Row
            key={row.title}
            title={row.title}
            detail={row.detail}
            value={row.status}
            valueTone={row.waits === true ? "decision" : "muted"}
            link={<SampleLink />}
          />
        ))}
      </Group>

      <Group>
        <IdentityRow
          tile={<Tile tone="rose" icon={Wallet} />}
          name={b.decision.title}
          nameAs="h3"
          description={b.decision.context}
          value={b.decision.due}
          valueTone="decision"
        />
        {b.decision.facts.map((fact) => (
          <Row key={fact.key} kind="property" title={fact.key} value={fact.value} link={<SampleLink />} />
        ))}
        <GroupActions>
          <Button variant="quiet">{b.decision.decline}</Button>
          <Button variant="primary">{b.decision.approve}</Button>
        </GroupActions>
      </Group>

      <Group>
        <IdentityRow
          tile={
            <Tile>
              <AgentSigil agentId="agt_scout" name={b.agent.name} appearance={SCOUT_LOOK} />
            </Tile>
          }
          name={b.agent.name}
          nameAs="h3"
          description={b.agent.description}
          link={<SampleLink />}
        />
        {b.agent.facts.map((fact) => (
          <Row key={fact.key} kind="property" title={fact.key} value={fact.value} link={<SampleLink />} />
        ))}
      </Group>

      <Group label={b.settings.label}>
        {b.settings.rows.map((row) => (
          <SwitchRow key={row.title} title={row.title} defaultChecked={row.on} />
        ))}
      </Group>

      <div className="g-sheet__composer">
        <GroupLabel as="h3">{b.composer.heading}</GroupLabel>
        <Input aria-label={b.composer.label} placeholder={b.composer.placeholder} size="lg" />
      </div>
    </Screen>
  );
}

/** The --vr-* declarations of the loaded stylesheets' :root rules that change with the scheme:
 *  light-dark() as written, or the toggles the build turns it into. */
function schemeTokens(): string[] {
  const found: string[] = [];
  const walk = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSStyleRule && rule.selectorText === ":root") {
        for (const name of rule.style) {
          const value = rule.style.getPropertyValue(name);
          if (name.startsWith("--vr-") && /light-dark\(|--lightningcss-/.test(value))
            found.push(`${name}: ${value};`);
        }
      } else if ("cssRules" in rule && rule.cssRules instanceof CSSRuleList) walk(rule.cssRules);
    }
  };
  for (const sheet of document.styleSheets) {
    try {
      walk(sheet.cssRules);
    } catch {
      // A stylesheet from another origin cannot be read; the package's own are same-origin.
    }
  }
  return found;
}

/**
 * A token resolves its light or dark value where it is declared, on :root, so a nested
 * color-scheme alone cannot show the other theme. The sheets declare the tokens again on
 * themselves, under their own color-scheme (gallery.css).
 */
function useSchemeTokens() {
  useEffect(() => {
    const style = document.createElement("style");
    style.textContent = `.g-sheet { ${schemeTokens().join(" ")} }`;
    document.head.append(style);
    return () => style.remove();
  }, []);
}

export function BlocksSection({ t }: { t: Copy }) {
  useSchemeTokens();
  return (
    <Section id="blocks" t={t}>
      {(["light", "dark"] as const).map((scheme) => (
        <section
          key={scheme}
          className="g-sheet"
          data-scheme={scheme}
          aria-label={t.blockSamples.sheetNames[scheme]}
        >
          <Sheet t={t} />
        </section>
      ))}
    </Section>
  );
}
