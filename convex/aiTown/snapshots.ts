import { v } from 'convex/values';
import { query } from '../_generated/server';

/** List recent important-event world snapshots (for audit / replay tooling). */
export const list = query({
  args: {
    worldId: v.id('worlds'),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
    const rows = await ctx.db
      .query('worldSnapshots')
      .withIndex('worldId_at', (q) => q.eq('worldId', args.worldId))
      .order('desc')
      .take(limit);
    return rows.map((row) => ({
      _id: row._id,
      at: row.at,
      keep: row.keep,
      reasons: row.reasons,
      players: row.world.players.length,
      agents: row.world.agents.length,
      conversations: row.world.conversations.length,
    }));
  },
});

export const get = query({
  args: { snapshotId: v.id('worldSnapshots') },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.snapshotId);
  },
});
