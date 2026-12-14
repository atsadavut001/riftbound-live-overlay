import { NextRequest, NextResponse } from "next/server";
import { In } from "typeorm";
import { getDataSource } from "@/lib/db";
import { Tournament } from "@/lib/entities/Tournament";
import { TournamentStanding } from "@/lib/entities/TournamentStanding";
import { Card } from "@/lib/entities/Card";
import { MetaSyncLog } from "@/lib/entities/MetaSyncLog";
import { requireAdmin } from "@/lib/auth";
import {
  fetchTopDeckTournaments,
  normalizeLeader,
  parseDecklist,
  flattenDeckObj,
  leaderFromDeckObj,
} from "@/lib/topdeck";

export const maxDuration = 60;

const RECENT_TOURNAMENT_WINDOW_SEC = 3 * 24 * 60 * 60;
const STANDING_INSERT_CHUNK_SIZE = 350;

/**
 * POST /api/admin/meta/sync (admin session)
 * GET /api/admin/meta/sync (Vercel Cron, Authorization: Bearer CRON_SECRET)
 * Body: { last?: number (days back, default 30), format?: string (default "Constructed"), force?: boolean }
 * Fetches completed Riftbound tournaments from TopDeck.gg and upserts them locally.
 */
async function isAuthorized(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers.get("authorization") === `Bearer ${cronSecret}`) return true;
  return (await requireAdmin()) !== null;
}

export async function GET(req: NextRequest) {
  return runSync(req);
}

export async function POST(req: NextRequest) {
  return runSync(req);
}

function buildLegendResolver(legendCards: Pick<Card, "id" | "name" | "imageUrl">[]) {
  const byName = new Map<string, Pick<Card, "id" | "name" | "imageUrl">>();
  for (const c of legendCards) {
    const existing = byName.get(c.name);
    if (!existing || (!existing.imageUrl && c.imageUrl)) {
      byName.set(c.name, c);
    }
  }

  const byBase = new Map<string, Pick<Card, "id" | "name" | "imageUrl">>();
  for (const c of legendCards) {
    const base = normalizeLeader(c.name);
    if (!base) continue;
    const direct = byName.get(base);
    if (direct) {
      byBase.set(base, direct);
      continue;
    }
    const existing = byBase.get(base);
    if (!existing || (!existing.imageUrl && c.imageUrl)) {
      byBase.set(base, byName.get(c.name) ?? c);
    }
  }

  return (leaderNorm: string, legendFullName: string | null): string | null => {
    if (legendFullName) {
      const fullMatch = byName.get(legendFullName);
      if (fullMatch) return fullMatch.id;
    }
    return byName.get(leaderNorm)?.id ?? byBase.get(leaderNorm)?.id ?? null;
  };
}

async function runSync(req: NextRequest) {
  if (!(await isAuthorized(req))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const startedAt = Date.now();
  const trigger = req.headers.get("authorization")?.startsWith("Bearer ") ? "cron" : "manual";
  let last = 30;
  let format = "Constructed";

  try {
    const body = await req.json().catch(() => ({}));
    last = typeof body.last === "number" ? body.last : 30;
    format = typeof body.format === "string" ? body.format : "Constructed";
    const force = body.force === true;

    const tournaments = await fetchTopDeckTournaments({ last, format });

    const db = await getDataSource();
    const cardRepo = db.getRepository(Card);
    const tRepo = db.getRepository(Tournament);

    const validTids = Array.from(
      new Set(tournaments.map((td) => td?.TID).filter((tid): tid is string => Boolean(tid)))
    );

    const [legendCards, existingTournaments] = await Promise.all([
      cardRepo.find({
        where: { type: "Legend" },
        select: { id: true, name: true, imageUrl: true },
      }),
      validTids.length > 0
        ? tRepo.find({ where: { tid: In(validTids) } })
        : Promise.resolve([]),
    ]);

    const resolveLegendId = buildLegendResolver(legendCards);
    const existingByTid = new Map(existingTournaments.map((t) => [t.tid, t]));

    const existingIds = existingTournaments.map((t) => t.id);
    const standingCountByTournamentId = new Map<string, number>();
    if (existingIds.length > 0) {
      const counts = await db
        .getRepository(TournamentStanding)
        .createQueryBuilder("s")
        .select("s.tournamentId", "tournamentId")
        .addSelect("COUNT(*)::int", "cnt")
        .where("s.tournamentId IN (:...ids)", { ids: existingIds })
        .groupBy("s.tournamentId")
        .getRawMany<{ tournamentId: string; cnt: number | string }>();
      for (const row of counts) {
        standingCountByTournamentId.set(row.tournamentId, Number(row.cnt));
      }
    }

    let created = 0;
    let updated = 0;
    let skipped = 0;
    const errors: string[] = [];

    const nowSec = Math.floor(Date.now() / 1000);
    const tournamentsToSave: Tournament[] = [];
    const updatedTournamentIds: string[] = [];
    const preparedStandings: {
      tournament: Tournament;
      rows: Array<{
        playerName: string;
        leaderName: string | null;
        placement: number | null;
        wins: number;
        losses: number;
        draws: number;
        decklist: string | null;
        deckCards: { code?: string | null; name: string; qty: number; cat?: string }[];
        leaderCardId: string | null;
      }>;
    }[] = [];

    for (const td of tournaments) {
      if (!td?.TID) {
        skipped++;
        continue;
      }

      try {
        const standings = Array.isArray(td.standings) ? td.standings : [];
        if (standings.length === 0) {
          skipped++;
          continue;
        }
        const rowsWithDeck = standings.filter((s) => s.leader || s.deckObj?.Legend);
        if (rowsWithDeck.length === 0) {
          skipped++;
          continue;
        }

        const standingRows: (typeof preparedStandings)[number]["rows"] = [];
        const decksPayload: { player: string; leader: string; placement: number | null; decklist: string | null }[] = [];

        standings.forEach((s, idx) => {
          const leaderNorm = normalizeLeader(s.leader) || leaderFromDeckObj(s.deckObj) || "";
          if (!leaderNorm) return;

          const legendFullName = s.deckObj?.Legend
            ? Object.keys(s.deckObj.Legend)[0]?.trim() || null
            : null;

          const parsedCards = s.deckObj
            ? flattenDeckObj(s.deckObj)
            : parseDecklist(s.decklist).map((c) => ({ code: null, name: c.name, qty: c.qty }));

          const playerName = s.name || `Player ${idx + 1}`;
          const placement = s.rank ?? s.place ?? idx + 1;
          const decklist = s.decklist ?? null;

          standingRows.push({
            playerName,
            leaderName: leaderNorm,
            placement,
            wins: s.wins ?? 0,
            losses: s.losses ?? 0,
            draws: s.draws ?? 0,
            decklist,
            deckCards: parsedCards,
            leaderCardId: resolveLegendId(leaderNorm, legendFullName),
          });
          decksPayload.push({
            player: playerName,
            leader: leaderNorm,
            placement,
            decklist,
          });
        });

        if (standingRows.length === 0) {
          skipped++;
          continue;
        }

        const nextName = td.tournamentName || td.TID;
        const nextFormat = td.format || format;
        const nextSwissNum = td.swissNum ?? 0;
        const nextTopCut = td.topCut ?? 0;
        const nextStartDate = td.startDate ?? null;
        const nextLocation =
          [td.eventData?.city, td.eventData?.state].filter(Boolean).join(", ") || null;

        const existing = existingByTid.get(td.TID);
        if (existing && !force) {
          const isRecent =
            nextStartDate !== null && nowSec - nextStartDate <= RECENT_TOURNAMENT_WINDOW_SEC;
          const sameStandingCount =
            standingCountByTournamentId.get(existing.id) === standingRows.length;
          const sameMeta =
            existing.name === nextName &&
            existing.format === nextFormat &&
            existing.swissNum === nextSwissNum &&
            existing.topCut === nextTopCut &&
            existing.playerCount === standingRows.length &&
            existing.startDate === nextStartDate &&
            existing.location === nextLocation &&
            sameStandingCount &&
            JSON.stringify(existing.decks) === JSON.stringify(decksPayload);

          if (!isRecent && sameMeta) {
            skipped++;
            continue;
          }
        }

        const tournament = existing ?? tRepo.create({ tid: td.TID });
        if (existing) {
          updated++;
          updatedTournamentIds.push(existing.id);
        } else {
          created++;
        }

        tournament.name = nextName;
        tournament.format = nextFormat;
        tournament.swissNum = nextSwissNum;
        tournament.topCut = nextTopCut;
        tournament.playerCount = standingRows.length;
        tournament.startDate = nextStartDate;
        tournament.location = nextLocation;
        tournament.decks = decksPayload;

        tournamentsToSave.push(tournament);
        preparedStandings.push({ tournament, rows: standingRows });
      } catch (e) {
        errors.push(`${td?.TID || "unknown"}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    if (tournamentsToSave.length > 0) {
      await db.transaction(async (manager) => {
        await manager.getRepository(Tournament).save(tournamentsToSave, { chunk: 50 });

        if (updatedTournamentIds.length > 0) {
          await manager
            .createQueryBuilder()
            .delete()
            .from(TournamentStanding)
            .where("tournamentId IN (:...ids)", { ids: updatedTournamentIds })
            .execute();
        }

        const allStandingValues = preparedStandings.flatMap(({ tournament, rows }) =>
          rows.map((r) => ({
            tournamentId: tournament.id,
            playerName: r.playerName,
            leaderName: r.leaderName,
            placement: r.placement,
            wins: r.wins,
            losses: r.losses,
            draws: r.draws,
            decklist: r.decklist,
            deckCards: r.deckCards,
            leaderCardId: r.leaderCardId,
          }))
        );

        for (let i = 0; i < allStandingValues.length; i += STANDING_INSERT_CHUNK_SIZE) {
          const chunk = allStandingValues.slice(i, i + STANDING_INSERT_CHUNK_SIZE);
          await manager
            .createQueryBuilder()
            .insert()
            .into(TournamentStanding)
            .values(chunk)
            .execute();
        }
      });
    }

    const durationMs = Date.now() - startedAt;
    await logSync({
      status: "success",
      trigger,
      format,
      last,
      total: tournaments.length,
      created,
      updated,
      skipped,
      errors,
      durationMs,
    });

    return NextResponse.json({
      ok: true,
      total: tournaments.length,
      created,
      updated,
      skipped,
      errors,
      durationMs,
    });
  } catch (error) {
    console.error("TopDeck sync failed:", error);
    const message = error instanceof Error ? error.message : "Internal Server Error";
    await logSync({
      status: "failed",
      trigger,
      format,
      last,
      total: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      errors: [message],
      durationMs: Date.now() - startedAt,
    });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/** Best-effort: a logging failure must not change the sync result. */
async function logSync(entry: Omit<MetaSyncLog, "id" | "createdAt">) {
  try {
    const db = await getDataSource();
    await db.getRepository(MetaSyncLog).save(db.getRepository(MetaSyncLog).create(entry));
  } catch (e) {
    console.warn("Failed to write meta sync log:", e);
  }
}
