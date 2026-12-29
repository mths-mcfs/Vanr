import type { Role } from "@vanr/contract";

export const ROLES = ["owner", "admin", "member"] as const satisfies readonly Role[];
