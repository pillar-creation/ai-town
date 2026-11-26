import { ObjectType, v } from 'convex/values';
import { Id } from '../_generated/dataModel';
import { GameId, agentId, parseGameId } from './ids';

export class AgentDescription {
  agentId: GameId<'agents'>;
  identity: string;
  plan: string;
  portraitId?: Id<'_storage'>;
  /** Resolved in queries for the client; never persisted by serialize(). */
  portraitUrl?: string | null;

  constructor(
    serialized: SerializedAgentDescription & { portraitUrl?: string | null },
  ) {
    const { agentId, identity, plan, portraitId, portraitUrl } = serialized;
    this.agentId = parseGameId('agents', agentId);
    this.identity = identity;
    this.plan = plan;
    this.portraitId = portraitId;
    this.portraitUrl = portraitUrl;
  }

  serialize(): SerializedAgentDescription {
    const { agentId, identity, plan, portraitId } = this;
    return {
      agentId,
      identity,
      plan,
      ...(portraitId !== undefined ? { portraitId } : {}),
    };
  }
}

export const serializedAgentDescription = {
  agentId,
  identity: v.string(),
  plan: v.string(),
  portraitId: v.optional(v.id('_storage')),
};
export type SerializedAgentDescription = ObjectType<typeof serializedAgentDescription>;
