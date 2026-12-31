export type ActorType = "agent" | "person";

export interface ActorRef {
  id: string;
  type: ActorType;
}

export type ProcessActorType = "agent" | "person" | "sector";

export interface ProcessActorRef {
  id: string;
  type: ProcessActorType;
}

export interface SectorServiceActor {
  processId: string;
  publishedByUserId: string;
  sectorId: string;
  version: number;
}
