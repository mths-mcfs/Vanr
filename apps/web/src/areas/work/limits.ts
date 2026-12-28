export type Limit = { min: number; max: number; step: 1 | "any" };

export type DecimalMark = "." | ",";

export function decimalMark(locale: string): DecimalMark {
  const mark = new Intl.NumberFormat(locale).formatToParts(1.5).find((part) => part.type === "decimal");
  return mark?.value === "," ? "," : ".";
}

const AMOUNT: Record<DecimalMark, RegExp> = { ".": /^\d+(\.\d{1,2})?$/, ",": /^\d+(,\d{1,2})?$/ };

export function readLimit(text: string, limit: Limit, mark: DecimalMark): number | undefined {
  const typed = text.trim();
  if (!(limit.step === 1 ? /^\d+$/ : AMOUNT[mark]).test(typed)) return undefined;
  const value = Number(typed.replace(",", "."));
  if (value < limit.min || value > limit.max) return undefined;
  return value;
}

export function formatLimit(value: number, mark: DecimalMark): string {
  return String(value).replace(".", mark);
}
