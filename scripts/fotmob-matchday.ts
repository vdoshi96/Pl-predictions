/**
 * Owner-run, offline FotMob matchday reader for the results routine.
 *
 * This script never runs inside the deployed Next.js application. Since
 * 2026-12-01 FotMob's JSON API (`/api/data/*`) answers HTTP 401 without a
 * signed request header, so this reader uses the public server-rendered pages
 * instead: the league 47 fixtures page embeds the full league payload
 * (fixtures, status, scores, standings, season stat links) in `__NEXT_DATA__`,
 * and each match page embeds its match facts, including goal, assist, and card
 * events.
 *
 * Usage:
 *   npx tsx scripts/fotmob-matchday.ts                     # today, America/Chicago
 *   npx tsx scripts/fotmob-matchday.ts --date=2026-12-06
 *   npx tsx scripts/fotmob-matchday.ts --matchweek=11,12
 *   npx tsx scripts/fotmob-matchday.ts --no-events
 *
 * Exit codes: 0 = JSON printed and every completed fixture reconciled;
 * 2 = JSON printed but `problems` is nonempty (do not enter results);
 * 1 = fetch or parse failure (no JSON on stdout; message on stderr).
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { PREMIER_LEAGUE_2026_27_TEAMS } from "../src/data/teams";

export const FOTMOB_ORIGIN = "https://www.fotmob.com";
export const FOTMOB_LEAGUE_ID = 47;
export const FOTMOB_LEAGUE_FIXTURES_URL = `${FOTMOB_ORIGIN}/leagues/${FOTMOB_LEAGUE_ID}/fixtures/premier-league`;
export const FOTMOB_STATS_ORIGIN = "https://data.fotmob.com";
export const EXPECTED_SEASON = "2026/2027";
export const DEFAULT_TIME_ZONE = "America/Chicago";

const MAX_PAGE_BYTES = 8_000_000;
const USER_AGENT = "Dranx owner-run results gate/1.0";
const SPOTLIGHT_STAT_FILES = [
  "goals",
  "goal_assist",
  "clean_sheet_team",
  "rating",
] as const;

type Side = "home" | "away";

export type FixtureStatus =
  | "unstarted"
  | "live"
  | "FT"
  | "postponed"
  | "abandoned"
  | "cancelled"
  | "awarded";

export type TeamRef = { fotmobId: number; name: string; slug: string };
export type PlayerRef = { fotmobId: number | null; name: string };

export type GoalEvent = {
  minute: number;
  addedTime: number | null;
  /** Side credited with the goal. For an own goal this is the opponent of the scorer's club. */
  team: Side;
  player: PlayerRef;
  ownGoal: boolean;
  penalty: boolean;
  assist: PlayerRef | null;
  scoreAfter: [number, number] | null;
};

export type RedCardEvent = {
  minute: number;
  addedTime: number | null;
  /** The sent-off player's side. */
  team: Side;
  player: PlayerRef;
  card: "Red" | "SecondYellow";
};

export type LeagueFixture = {
  id: string;
  matchweek: number;
  home: TeamRef;
  away: TeamRef;
  kickoffUtc: string;
  status: FixtureStatus;
  statusDetail: string | null;
  score: { home: number; away: number } | null;
  matchUrl: string;
};

export type WinStreakLink = {
  fixtureId: string;
  matchweek: number;
  snapshotKickoffUtc: string;
  kickoffMatchesSnapshot: boolean;
  matchweekMatchesSnapshot: boolean;
};

export type MatchdayFixture = LeagueFixture & {
  winStreak: WinStreakLink | null;
  events: { goals: GoalEvent[]; redCards: RedCardEvent[] } | null;
  eventsCheck: { ok: boolean; problems: string[] } | null;
};

export type StandingRow = {
  position: number;
  slug: string;
  displayName: string;
  fotmobShortName: string;
  played: number;
  points: number;
};

export type LeaguePage = {
  season: string;
  fixtures: LeagueFixture[];
  standings: StandingRow[];
  seasonStats: { relativePath: string; urls: Record<string, string> } | null;
};

type UnknownRecord = Record<string, unknown>;

class FotmobFormatError extends Error {}

function fail(message: string): never {
  throw new FotmobFormatError(`FotMob page format check failed: ${message}`);
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, label: string): UnknownRecord {
  if (!isRecord(value)) fail(`${label} is not an object.`);
  return value;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) fail(`${label} is not an array.`);
  return value;
}

function integer(value: unknown, label: string): number {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isInteger(parsed)) {
    fail(`${label} is not an integer.`);
  }
  return parsed;
}

function optionalInteger(value: unknown): number | null {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isInteger(parsed) ? parsed : null;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    fail(`${label} is not a nonempty string.`);
  }
  return value;
}

const TEAM_BY_FOTMOB_ID = new Map<number, TeamRef>(
  PREMIER_LEAGUE_2026_27_TEAMS.map((team) => [
    team.externalId,
    { fotmobId: team.externalId, name: team.displayName, slug: team.slug },
  ]),
);

function team(value: unknown, label: string): TeamRef {
  const raw = record(value, label);
  const fotmobId = integer(raw.id, `${label}.id`);
  const known = TEAM_BY_FOTMOB_ID.get(fotmobId);
  if (!known) fail(`${label} has unknown FotMob team id ${fotmobId}.`);
  return known;
}

export function extractNextDataPageProps(html: string): UnknownRecord {
  const match = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(
    html,
  );
  if (!match) fail("the page has no __NEXT_DATA__ payload.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    fail("the __NEXT_DATA__ payload is not valid JSON.");
  }
  return record(
    record(record(parsed, "__NEXT_DATA__").props, "props").pageProps,
    "pageProps",
  );
}

export function classifyStatus(rawStatus: unknown): {
  status: FixtureStatus;
  statusDetail: string | null;
} {
  const status = record(rawStatus, "fixture status");
  const reason = isRecord(status.reason) ? status.reason : {};
  const detail =
    typeof reason.long === "string"
      ? reason.long
      : typeof reason.short === "string"
        ? reason.short
        : null;
  const reasonText = `${reason.short ?? ""} ${reason.long ?? ""} ${reason.longKey ?? ""}`;
  if (status.cancelled === true) {
    if (/postpon/i.test(reasonText))
      return { status: "postponed", statusDetail: detail };
    if (/abandon/i.test(reasonText))
      return { status: "abandoned", statusDetail: detail };
    return { status: "cancelled", statusDetail: detail };
  }
  if (/postpon/i.test(reasonText))
    return { status: "postponed", statusDetail: detail };
  if (/abandon/i.test(reasonText))
    return { status: "abandoned", statusDetail: detail };
  if (status.awarded === true)
    return { status: "awarded", statusDetail: detail };
  if (status.finished === true) return { status: "FT", statusDetail: detail };
  if (status.started === true) return { status: "live", statusDetail: detail };
  return { status: "unstarted", statusDetail: detail };
}

export function parseScoreString(
  scoreStr: unknown,
): { home: number; away: number } | null {
  if (typeof scoreStr !== "string") return null;
  const match = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(scoreStr);
  return match ? { home: Number(match[1]), away: Number(match[2]) } : null;
}

function parseLeagueFixture(raw: unknown, index: number): LeagueFixture {
  const label = `fixtures.allMatches[${index}]`;
  const fixture = record(raw, label);
  const status = record(fixture.status, `${label}.status`);
  const kickoff = new Date(text(status.utcTime, `${label}.status.utcTime`));
  if (Number.isNaN(kickoff.getTime())) fail(`${label} has an invalid kickoff.`);
  const { status: classified, statusDetail } = classifyStatus(status);
  const score =
    classified === "unstarted" ? null : parseScoreString(status.scoreStr);
  if ((classified === "FT" || classified === "live") && !score) {
    fail(`${label} is ${classified} without a parseable score.`);
  }
  const pageUrl = text(fixture.pageUrl, `${label}.pageUrl`);
  return {
    id: String(integer(fixture.id, `${label}.id`)),
    matchweek: integer(fixture.round, `${label}.round`),
    home: team(fixture.home, `${label}.home`),
    away: team(fixture.away, `${label}.away`),
    kickoffUtc: kickoff.toISOString(),
    status: classified,
    statusDetail,
    score,
    matchUrl: `${FOTMOB_ORIGIN}${pageUrl.split("#")[0]}`,
  };
}

export function parseLeaguePage(pageProps: UnknownRecord): LeaguePage {
  const details = record(pageProps.details, "details");
  if (integer(details.id, "details.id") !== FOTMOB_LEAGUE_ID) {
    fail(`details.id is not league ${FOTMOB_LEAGUE_ID}.`);
  }
  const season = text(details.selectedSeason, "details.selectedSeason");
  if (season !== EXPECTED_SEASON) {
    fail(`selected season is ${season}, expected ${EXPECTED_SEASON}.`);
  }

  const fixtures = array(
    record(pageProps.fixtures, "fixtures").allMatches,
    "fixtures.allMatches",
  ).map(parseLeagueFixture);
  if (fixtures.length !== 380) {
    fail(`expected 380 league fixtures, found ${fixtures.length}.`);
  }

  const tableRows = array(
    record(
      record(
        record(array(pageProps.table, "table")[0], "table[0]").data,
        "table[0].data",
      ).table,
      "table[0].data.table",
    ).all,
    "table[0].data.table.all",
  );
  const standings = tableRows.map((raw, index): StandingRow => {
    const row = record(raw, `table.all[${index}]`);
    const club = team(row, `table.all[${index}]`);
    return {
      position: integer(row.idx, `table.all[${index}].idx`),
      slug: club.slug,
      displayName: club.name,
      fotmobShortName: text(row.shortName, `table.all[${index}].shortName`),
      played: integer(row.played, `table.all[${index}].played`),
      points: integer(row.pts, `table.all[${index}].pts`),
    };
  });
  if (standings.length !== 20) {
    fail(`expected 20 standings rows, found ${standings.length}.`);
  }

  const statLinks = isRecord(pageProps.stats)
    ? pageProps.stats.seasonStatLinks
    : undefined;
  const seasonLink = Array.isArray(statLinks)
    ? statLinks.find(
        (link) =>
          isRecord(link) &&
          link.Name === season &&
          typeof link.RelativePath === "string",
      )
    : undefined;
  const relativePath =
    isRecord(seasonLink) && typeof seasonLink.RelativePath === "string"
      ? seasonLink.RelativePath
      : null;
  const seasonStats = relativePath
    ? {
        relativePath,
        urls: Object.fromEntries(
          SPOTLIGHT_STAT_FILES.map((name) => [
            name,
            `${FOTMOB_STATS_ORIGIN}/${relativePath.replace(/[^/]+$/, `${name}.json`)}`,
          ]),
        ),
      }
    : null;

  return { season, fixtures, standings, seasonStats };
}

function playerRef(id: unknown, name: unknown): PlayerRef | null {
  if (typeof name !== "string" || name.trim() === "") return null;
  return { fotmobId: optionalInteger(id), name: name.trim() };
}

/** Parses a match page and reconciles its events against the league fixture. */
export function parseMatchPage(
  pageProps: UnknownRecord,
  fixture: LeagueFixture,
): {
  events: { goals: GoalEvent[]; redCards: RedCardEvent[] };
  eventsCheck: { ok: boolean; problems: string[] };
} {
  const problems: string[] = [];
  const general = record(pageProps.general, "general");
  if (String(general.matchId) !== fixture.id) {
    fail(
      `match page id ${String(general.matchId)} is not fixture ${fixture.id}.`,
    );
  }
  const header = record(pageProps.header, "header");
  const headerTeams = array(header.teams, "header.teams");
  const headerHome = record(headerTeams[0], "header.teams[0]");
  const headerAway = record(headerTeams[1], "header.teams[1]");
  if (
    optionalInteger(headerHome.id) !== fixture.home.fotmobId ||
    optionalInteger(headerAway.id) !== fixture.away.fotmobId
  ) {
    problems.push("match page home/away clubs differ from the league fixture");
  }
  const headerScore = {
    home: optionalInteger(headerHome.score),
    away: optionalInteger(headerAway.score),
  };
  if (
    !fixture.score ||
    headerScore.home !== fixture.score.home ||
    headerScore.away !== fixture.score.away
  ) {
    problems.push(
      `match page score ${headerScore.home}-${headerScore.away} differs from league score ${fixture.score?.home}-${fixture.score?.away}`,
    );
  }

  const rawEvents = array(
    record(
      record(
        record(pageProps.content, "content").matchFacts,
        "content.matchFacts",
      ).events,
      "matchFacts.events",
    ).events,
    "matchFacts.events.events",
  );

  const goals: GoalEvent[] = [];
  const redCards: RedCardEvent[] = [];
  for (const [index, raw] of rawEvents.entries()) {
    const event = record(raw, `events[${index}]`);
    if (event.isPenaltyShootoutEvent === true) continue;
    const side: Side | null =
      event.isHome === true ? "home" : event.isHome === false ? "away" : null;
    const minute = optionalInteger(event.time);
    const addedTime = optionalInteger(event.overloadTime) || null;
    const player = playerRef(
      isRecord(event.player) ? event.player.id : event.playerId,
      event.nameStr ?? (isRecord(event.player) ? event.player.name : undefined),
    );

    if (event.type === "Goal") {
      if (!side || minute === null || !player) {
        problems.push(`goal event ${index} is missing side, minute, or player`);
        continue;
      }
      const newScore = Array.isArray(event.newScore)
        ? event.newScore.map(optionalInteger)
        : null;
      const description =
        typeof event.goalDescription === "string" ? event.goalDescription : "";
      goals.push({
        minute,
        addedTime,
        team: side,
        player,
        ownGoal: event.ownGoal === true || /own goal/i.test(description),
        penalty: /penalty/i.test(description),
        assist: playerRef(event.assistPlayerId, event.assistInput),
        scoreAfter:
          newScore && newScore.length === 2 && newScore.every((n) => n !== null)
            ? [newScore[0] as number, newScore[1] as number]
            : null,
      });
    } else if (
      event.type === "Card" &&
      (event.card === "Red" || event.card === "YellowRed")
    ) {
      if (!side || minute === null || !player) {
        problems.push(
          `red card event ${index} is missing side, minute, or player`,
        );
        continue;
      }
      redCards.push({
        minute,
        addedTime,
        team: side,
        player,
        card: event.card === "Red" ? "Red" : "SecondYellow",
      });
    }
  }

  if (fixture.score) {
    const homeGoals = goals.filter((goal) => goal.team === "home").length;
    const awayGoals = goals.length - homeGoals;
    if (homeGoals !== fixture.score.home || awayGoals !== fixture.score.away) {
      problems.push(
        `goal events ${homeGoals}-${awayGoals} do not add up to the score ${fixture.score.home}-${fixture.score.away}`,
      );
    }
    const last = goals.at(-1)?.scoreAfter ?? [0, 0];
    if (last[0] !== fixture.score.home || last[1] !== fixture.score.away) {
      problems.push(
        `last goal event score ${last[0]}-${last[1]} differs from the score`,
      );
    }
  }
  const status = isRecord(header.status) ? header.status : {};
  const headerReds = {
    home: optionalInteger(status.numberOfHomeRedCards),
    away: optionalInteger(status.numberOfAwayRedCards),
  };
  const eventReds = {
    home: redCards.filter((card) => card.team === "home").length,
    away: redCards.filter((card) => card.team === "away").length,
  };
  if (
    headerReds.home !== null &&
    headerReds.away !== null &&
    (headerReds.home !== eventReds.home || headerReds.away !== eventReds.away)
  ) {
    problems.push(
      `red card events ${eventReds.home}-${eventReds.away} differ from header counts ${headerReds.home}-${headerReds.away}`,
    );
  }

  return {
    events: { goals, redCards },
    eventsCheck: { ok: problems.length === 0, problems },
  };
}

export function localDate(isoUtc: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(isoUtc));
}

type SnapshotFixture = {
  id: string;
  homeTeamSlug: string;
  awayTeamSlug: string;
  kickoffAt: string;
};
type Snapshot = {
  rounds: { matchweek: number; fixtures: SnapshotFixture[] }[];
};

export function linkWinStreak(
  fixture: LeagueFixture,
  snapshot: Snapshot,
): WinStreakLink | null {
  for (const round of snapshot.rounds) {
    for (const candidate of round.fixtures) {
      if (
        candidate.homeTeamSlug === fixture.home.slug &&
        candidate.awayTeamSlug === fixture.away.slug
      ) {
        return {
          fixtureId: candidate.id,
          matchweek: round.matchweek,
          snapshotKickoffUtc: new Date(candidate.kickoffAt).toISOString(),
          kickoffMatchesSnapshot:
            new Date(candidate.kickoffAt).getTime() ===
            new Date(fixture.kickoffUtc).getTime(),
          matchweekMatchesSnapshot: round.matchweek === fixture.matchweek,
        };
      }
    }
  }
  return null;
}

async function fetchPage(
  url: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) {
      await new Promise((done) => setTimeout(done, 1_000 * 2 ** attempt));
    }
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: "text/html", "User-Agent": USER_AGENT },
        redirect: "follow",
      });
      if (response.status === 429 || response.status >= 500) {
        lastError = new Error(`${url} returned HTTP ${response.status}.`);
        continue;
      }
      if (!response.ok) {
        throw new FotmobFormatError(`${url} returned HTTP ${response.status}.`);
      }
      const html = await response.text();
      if (html.length > MAX_PAGE_BYTES) {
        throw new FotmobFormatError(`${url} exceeds ${MAX_PAGE_BYTES} bytes.`);
      }
      return html;
    } catch (error) {
      if (error instanceof FotmobFormatError) throw error;
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export type MatchdayOptions = {
  date?: string;
  matchweeks?: number[];
  timeZone?: string;
  includeEvents?: boolean;
  now?: Date;
  fetchImpl?: typeof fetch;
  snapshot?: Snapshot;
  delayMs?: number;
};

export async function readMatchday({
  date,
  matchweeks,
  timeZone = DEFAULT_TIME_ZONE,
  includeEvents = true,
  now = new Date(),
  fetchImpl = fetch,
  snapshot = loadWinStreakSnapshot(),
  delayMs = 400,
}: MatchdayOptions) {
  const fetchedAt = now.toISOString();
  const league = parseLeaguePage(
    extractNextDataPageProps(
      await fetchPage(FOTMOB_LEAGUE_FIXTURES_URL, fetchImpl),
    ),
  );
  const selectedDate = matchweeks?.length
    ? null
    : (date ?? localDate(fetchedAt, timeZone));
  const selected = league.fixtures.filter((fixture) =>
    selectedDate
      ? localDate(fixture.kickoffUtc, timeZone) === selectedDate
      : matchweeks!.includes(fixture.matchweek),
  );

  const fixtures: MatchdayFixture[] = [];
  for (const fixture of selected) {
    let events: MatchdayFixture["events"] = null;
    let eventsCheck: MatchdayFixture["eventsCheck"] = null;
    if (includeEvents && fixture.status === "FT") {
      if (fixtures.some((done) => done.events) && delayMs > 0) {
        await new Promise((done) => setTimeout(done, delayMs));
      }
      try {
        ({ events, eventsCheck } = parseMatchPage(
          extractNextDataPageProps(
            await fetchPage(fixture.matchUrl, fetchImpl),
          ),
          fixture,
        ));
      } catch (error) {
        eventsCheck = {
          ok: false,
          problems: [error instanceof Error ? error.message : String(error)],
        };
      }
    }
    fixtures.push({
      ...fixture,
      winStreak: linkWinStreak(fixture, snapshot),
      events,
      eventsCheck,
    });
  }

  const problems = fixtures.flatMap((fixture) => [
    ...(fixture.eventsCheck?.problems ?? []).map(
      (problem) =>
        `${fixture.id} ${fixture.home.slug} v ${fixture.away.slug}: ${problem}`,
    ),
    ...(fixture.matchweek >= 2 && !fixture.winStreak
      ? [`${fixture.id}: no Win Streak snapshot fixture for this pairing`]
      : []),
    ...(fixture.winStreak && !fixture.winStreak.matchweekMatchesSnapshot
      ? [
          `${fixture.id}: FotMob round ${fixture.matchweek} differs from Win Streak matchweek ${fixture.winStreak.matchweek}`,
        ]
      : []),
  ]);

  const touchedRounds = [...new Set(fixtures.map((f) => f.matchweek))].sort(
    (a, b) => a - b,
  );
  const count = (list: LeagueFixture[], status: FixtureStatus) =>
    list.filter((fixture) => fixture.status === status).length;

  return {
    source: {
      leagueId: FOTMOB_LEAGUE_ID,
      season: league.season,
      leaguePageUrl: FOTMOB_LEAGUE_FIXTURES_URL,
      fetchedAt,
      method: "public page __NEXT_DATA__ (FotMob /api/data is 401)",
    },
    selection: selectedDate
      ? { date: selectedDate, timeZone }
      : { matchweeks: matchweeks!, timeZone },
    gate: {
      fixtures: fixtures.length,
      unstarted: count(fixtures, "unstarted"),
      live: count(fixtures, "live"),
      finished: count(fixtures, "FT"),
      other: fixtures.filter(
        (f) => !["unstarted", "live", "FT"].includes(f.status),
      ).length,
      matchweeks: touchedRounds.map((matchweek) => {
        const round = league.fixtures.filter((f) => f.matchweek === matchweek);
        return {
          matchweek,
          fixtures: round.length,
          finished: count(round, "FT"),
          allFinished: round.length === 10 && count(round, "FT") === 10,
          unresolved: round
            .filter((f) => f.status !== "FT")
            .map((f) => ({
              id: f.id,
              home: f.home.slug,
              away: f.away.slug,
              status: f.status,
            })),
        };
      }),
    },
    problems,
    fixtures,
    standings: league.standings,
    seasonStats: league.seasonStats,
  };
}

function loadWinStreakSnapshot(): Snapshot {
  const path = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../src/data/win-streak-fixtures.json",
  );
  return JSON.parse(readFileSync(path, "utf8")) as Snapshot;
}

export function parseCliArguments(args: readonly string[]): MatchdayOptions {
  const options: MatchdayOptions = {};
  for (const argument of args) {
    if (argument === "--no-events") {
      options.includeEvents = false;
    } else if (argument.startsWith("--date=")) {
      const value = argument.slice("--date=".length);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw new Error("--date must use YYYY-MM-DD.");
      }
      options.date = value;
    } else if (argument.startsWith("--matchweek=")) {
      const values = argument
        .slice("--matchweek=".length)
        .split(",")
        .map((value) => Number(value));
      if (
        !values.every(
          (value) => Number.isInteger(value) && value >= 1 && value <= 38,
        )
      ) {
        throw new Error(
          "--matchweek must list matchweeks 1-38, comma separated.",
        );
      }
      options.matchweeks = values;
    } else if (argument.startsWith("--tz=")) {
      options.timeZone = argument.slice("--tz=".length);
      localDate(new Date().toISOString(), options.timeZone);
    } else {
      throw new Error(`unknown argument ${argument}.`);
    }
  }
  if (options.date && options.matchweeks) {
    throw new Error("pass --date or --matchweek, not both.");
  }
  return options;
}

async function main(): Promise<void> {
  const result = await readMatchday(parseCliArguments(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.problems.length > 0) process.exitCode = 2;
}

const executedPath = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : null;
if (executedPath === import.meta.url) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
