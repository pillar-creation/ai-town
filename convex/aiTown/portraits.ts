import { v } from 'convex/values';
import { Descriptions } from '../../data/characters';
import { internal } from '../_generated/api';
import { Id } from '../_generated/dataModel';
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
} from '../_generated/server';
import { agentId as agentIdValidator } from './ids';

const ALLOWED_PORTRAIT_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_PORTRAIT_BYTES = 2 * 1024 * 1024;

async function assertPortraitMetadata(
  storage: { getMetadata: (id: Id<'_storage'>) => Promise<{ contentType: string | null; size: number } | null> },
  portraitId: Id<'_storage'>,
) {
  const meta = await storage.getMetadata(portraitId);
  if (!meta) {
    throw new Error('Portrait file not found in storage');
  }
  const contentType = meta.contentType ?? '';
  if (!ALLOWED_PORTRAIT_TYPES.has(contentType)) {
    throw new Error(`Unsupported portrait type: ${contentType || 'unknown'}`);
  }
  if (meta.size > MAX_PORTRAIT_BYTES) {
    throw new Error(`Portrait too large (${meta.size} bytes); max ${MAX_PORTRAIT_BYTES}`);
  }
  return meta;
}

export const generatePortraitUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    return await ctx.storage.generateUploadUrl();
  },
});

export const setAgentPortrait = mutation({
  args: {
    worldId: v.id('worlds'),
    agentId: agentIdValidator,
    portraitId: v.id('_storage'),
  },
  handler: async (ctx, args) => {
    await assertPortraitMetadata(ctx.storage, args.portraitId);
    const existing = await ctx.db
      .query('agentDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', args.worldId).eq('agentId', args.agentId))
      .unique();
    if (!existing) {
      throw new Error(`No agentDescription for ${args.agentId} in world ${args.worldId}`);
    }
    const previous = existing.portraitId;
    await ctx.db.patch(existing._id, { portraitId: args.portraitId });
    if (previous && previous !== args.portraitId) {
      await ctx.storage.delete(previous);
    }
    return { agentId: args.agentId, portraitId: args.portraitId };
  },
});

export const clearAgentPortrait = mutation({
  args: {
    worldId: v.id('worlds'),
    agentId: agentIdValidator,
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query('agentDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', args.worldId).eq('agentId', args.agentId))
      .unique();
    if (!existing) {
      throw new Error(`No agentDescription for ${args.agentId} in world ${args.worldId}`);
    }
    const previous = existing.portraitId;
    if (previous) {
      await ctx.db.patch(existing._id, { portraitId: undefined });
      await ctx.storage.delete(previous);
    }
    return { agentId: args.agentId, cleared: !!previous };
  },
});

type PortraitSyncTarget = {
  worldId: Id<'worlds'>;
  agentId: string;
  name: string;
  portraitAsset: string;
  portraitId?: Id<'_storage'>;
};

export const listPortraitSyncTargets = internalQuery({
  args: {
    worldId: v.optional(v.id('worlds')),
  },
  handler: async (ctx, args): Promise<PortraitSyncTarget[]> => {
    let worldId: Id<'worlds'> | undefined = args.worldId;
    if (!worldId) {
      const worldStatus = await ctx.db
        .query('worldStatus')
        .withIndex('isDefault', (q) => q.eq('isDefault', true))
        .first();
      if (!worldStatus) {
        throw new Error('No default world found');
      }
      worldId = worldStatus.worldId;
    }
    const resolvedWorldId = worldId;

    const world = await ctx.db.get(resolvedWorldId);
    if (!world) {
      throw new Error(`No world ${resolvedWorldId}`);
    }

    const playerDescriptions = await ctx.db
      .query('playerDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', resolvedWorldId))
      .collect();
    const agentDescriptions = await ctx.db
      .query('agentDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', resolvedWorldId))
      .collect();

    const targets: PortraitSyncTarget[] = [];
    for (const description of Descriptions) {
      if (!('portraitAsset' in description) || !description.portraitAsset) {
        continue;
      }
      const playerDesc = playerDescriptions.find((p) => p.name === description.name);
      if (!playerDesc) {
        continue;
      }
      const agent = world.agents.find((a) => a.playerId === playerDesc.playerId);
      if (!agent) {
        continue;
      }
      const agentDesc = agentDescriptions.find((a) => a.agentId === agent.id);
      targets.push({
        worldId: resolvedWorldId,
        agentId: agent.id,
        name: description.name,
        portraitAsset: description.portraitAsset,
        portraitId: agentDesc?.portraitId,
      });
    }
    return targets;
  },
});

export const applyPortrait = internalMutation({
  args: {
    worldId: v.id('worlds'),
    agentId: agentIdValidator,
    portraitId: v.id('_storage'),
  },
  handler: async (ctx, args) => {
    await assertPortraitMetadata(ctx.storage, args.portraitId);
    const existing = await ctx.db
      .query('agentDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', args.worldId).eq('agentId', args.agentId))
      .unique();
    if (!existing) {
      throw new Error(`No agentDescription for ${args.agentId} in world ${args.worldId}`);
    }
    const previous = existing.portraitId;
    await ctx.db.patch(existing._id, { portraitId: args.portraitId });
    if (previous && previous !== args.portraitId) {
      await ctx.storage.delete(previous);
    }
  },
});

/** Import missing portraits from SITE_URL + Descriptions.portraitAsset into Convex storage. */
export const syncAgentPortraits = internalAction({
  args: {
    worldId: v.optional(v.id('worlds')),
    force: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const siteUrl = (process.env.SITE_URL ?? '').replace(/\/$/, '');
    if (!siteUrl) {
      throw new Error('SITE_URL is not set (npx convex env set SITE_URL http://localhost:5173/ai-town)');
    }

    const targets = await ctx.runQuery(internal.aiTown.portraits.listPortraitSyncTargets, {
      worldId: args.worldId,
    });

    const imported: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];

    for (const target of targets) {
      if (target.portraitId && !args.force) {
        skipped.push(target.name);
        continue;
      }

      const assetPath = target.portraitAsset.startsWith('/')
        ? target.portraitAsset
        : `/${target.portraitAsset}`;
      const url = `${siteUrl}${assetPath}`;

      try {
        const response = await fetch(url);
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} fetching ${url}`);
        }
        const contentType = response.headers.get('content-type') ?? '';
        const blob = await response.blob();
        const headerType = contentType.split(';')[0]?.trim();
        const ext = assetPath.toLowerCase().split('.').pop();
        const extType =
          ext === 'png'
            ? 'image/png'
            : ext === 'jpg' || ext === 'jpeg'
              ? 'image/jpeg'
              : ext === 'webp'
                ? 'image/webp'
                : undefined;
        const type =
          headerType && ALLOWED_PORTRAIT_TYPES.has(headerType)
            ? headerType
            : blob.type && ALLOWED_PORTRAIT_TYPES.has(blob.type)
              ? blob.type
              : extType;
        if (!type || !ALLOWED_PORTRAIT_TYPES.has(type)) {
          throw new Error(`Unsupported content-type ${headerType || blob.type || 'unknown'} from ${url}`);
        }
        if (blob.size > MAX_PORTRAIT_BYTES) {
          throw new Error(`File too large (${blob.size} bytes) from ${url}`);
        }
        const storageId = await ctx.storage.store(new Blob([await blob.arrayBuffer()], { type }));
        await ctx.runMutation(internal.aiTown.portraits.applyPortrait, {
          worldId: target.worldId,
          agentId: target.agentId,
          portraitId: storageId,
        });
        imported.push(target.name);
      } catch (error) {
        failed.push({
          name: target.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { imported, skipped, failed };
  },
});
