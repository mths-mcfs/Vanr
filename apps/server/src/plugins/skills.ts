import { type Db, schema } from "@vanr/engine/db";
import { and, eq, isNull } from "drizzle-orm";

const { pluginInstallations } = schema;

type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function pluginProvisionedSkillIds(db: DbOrTx, workspaceId: string): Promise<Set<string>> {
  const rows = await db
    .select({ provisionedJson: pluginInstallations.provisionedJson })
    .from(pluginInstallations)
    .where(and(eq(pluginInstallations.workspaceId, workspaceId), isNull(pluginInstallations.uninstalledAt)));
  const ids = new Set<string>();
  for (const row of rows) {
    for (const id of row.provisionedJson?.skillIds ?? []) {
      if (typeof id === "string" && id.length > 0) ids.add(id);
    }
  }
  return ids;
}
