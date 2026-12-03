// A keyboard shortcut as the person's keyboard writes it: ⌘K on a Mac, Ctrl K elsewhere.
const MAC = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform);

export function Shortcut({ letter }: { letter: string }) {
  return (
    <span className="side__shortcut" aria-hidden="true">
      {MAC ? `⌘${letter}` : `Ctrl ${letter}`}
    </span>
  );
}
