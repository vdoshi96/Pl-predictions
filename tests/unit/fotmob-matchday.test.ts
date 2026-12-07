// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import {
  FOTMOB_LEAGUE_FIXTURES_URL,
  classifyStatus,
  extractNextDataPageProps,
  linkWinStreak,
  localDate,
  parseCliArguments,
  parseLeaguePage,
  parseMatchPage,
  parseScoreString,
  readMatchday,
  type LeagueFixture,
} from "../../scripts/fotmob-matchday";
import { PREMIER_LEAGUE_2026_27_TEAMS } from "@/data/teams";

// Synthetic data only: these shapes mirror FotMob's public page payloads but
// the clubs, minutes, players, and scores are invented test values.
const [HOME, AWAY] = PREMIER_LEAGUE_2026_27_TEAMS;

function page(pageProps: unknown): string {
  return `<html><body><script id="__NEXT_DATA__" type="application/json" crossorigin="anonymous">${JSON.stringify({ props: { pageProps } })}</script></body></html>`;
}

function leagueMatch(
  index: number,
  overrides: Partial<{ round: string; utcTime: string; status: object }> = {},
) {
  const home = PREMIER_LEAGUE_2026_27_TEAMS[index % 20];
  const away = PREMIER_LEAGUE_2026_27_TEAMS[(index + 1) % 20];
  return {
    round: overrides.round ?? String(Math.floor(index / 10) + 1),
    pageUrl: `/matches/test-${index}/abc${index}#${9000 + index}`,
    id: String(9000 + index),
    home: { name: home.displayName, id: String(home.externalId) },
    away: { name: away.displayName, id: String(away.externalId) },
    status: {
      utcTime: overrides.utcTime ?? "2026-12-12T15:00:00Z",
      started: false,
      cancelled: false,
      finished: false,
      ...overrides.status,
    },
  };
}

function leagueProps(
  matches: object[] = Array.from({ length: 380 }, (_, i) => leagueMatch(i)),
) {
  return {
    details: { id: 47, selectedSeason: "2026/2027" },
    fixtures: { allMatches: matches },
    table: [
      {
        data: {
          table: {
            all: PREMIER_LEAGUE_2026_27_TEAMS.map((team, index) => ({
              id: team.externalId,
              shortName: team.shortName,
              idx: index + 1,
              played: 1,
              pts: 20 - index,
            })),
          },
        },
      },
    ],
    stats: {
      seasonStatLinks: [
        {
          Name: "2026/2027",
          RelativePath: "stats/47/season/111/topstats.json",
        },
      ],
    },
  };
}

const FT = {
  started: true,
  finished: true,
  scoreStr: "2 - 1",
  reason: { short: "FT" },
};

const finishedFixture: LeagueFixture = {
  id: "9000",
  matchweek: 1,
  home: { fotmobId: HOME.externalId, name: HOME.displayName, slug: HOME.slug },
  away: { fotmobId: AWAY.externalId, name: AWAY.displayName, slug: AWAY.slug },
  kickoffUtc: "2026-12-12T15:00:00.000Z",
  status: "FT",
  statusDetail: "Full-Time",
  score: { home: 2, away: 1 },
  matchUrl: "https://www.fotmob.com/matches/test-0/abc0",
};

function matchProps(events: object[], score = [2, 1], reds = [0, 1]) {
  return {
    general: { matchId: "9000" },
    header: {
      teams: [
        { id: HOME.externalId, score: score[0] },
        { id: AWAY.externalId, score: score[1] },
      ],
      status: { numberOfHomeRedCards: reds[0], numberOfAwayRedCards: reds[1] },
    },
    content: { matchFacts: { events: { events } } },
  };
}

const EVENTS = [
  {
    type: "Goal",
    time: 10,
    isHome: true,
    player: { id: 1, name: "Test Striker" },
    nameStr: "Test Striker",
    assistInput: "Test Winger",
    assistPlayerId: 2,
    newScore: [1, 0],
  },
  {
    type: "Card",
    time: 30,
    isHome: false,
    card: "Yellow",
    player: { id: 3 },
    nameStr: "Test Booked",
  },
  {
    type: "Goal",
    time: 50,
    isHome: false,
    player: { id: 4 },
    nameStr: "Test Defender",
    ownGoal: true,
    goalDescription: "Own goal",
    newScore: [1, 1],
  },
  {
    type: "Card",
    time: 60,
    isHome: false,
    card: "YellowRed",
    player: { id: 3 },
    nameStr: "Test Booked",
  },
  {
    type: "Goal",
    time: 90,
    overloadTime: 3,
    isHome: true,
    player: { id: 1 },
    nameStr: "Test Striker",
    goalDescription: "Penalty",
    newScore: [2, 1],
  },
  { type: "Substitution", time: 70, isHome: true, player: { id: null } },
];

describe("FotMob matchday reader", () => {
  it("extracts the embedded __NEXT_DATA__ page props and fails closed without it", () => {
    expect(extractNextDataPageProps(page({ a: 1 }))).toEqual({ a: 1 });
    expect(() => extractNextDataPageProps("<html></html>")).toThrow(
      /__NEXT_DATA__/,
    );
  });

  it("classifies statuses without collapsing postponed or abandoned into a result", () => {
    expect(classifyStatus({ started: false, finished: false }).status).toBe(
      "unstarted",
    );
    expect(
      classifyStatus({
        started: true,
        finished: false,
        reason: { short: "HT" },
      }).status,
    ).toBe("live");
    expect(classifyStatus(FT).status).toBe("FT");
    expect(
      classifyStatus({ cancelled: true, reason: { long: "Postponed" } }).status,
    ).toBe("postponed");
    expect(
      classifyStatus({
        started: true,
        cancelled: true,
        reason: { long: "Abandoned" },
      }).status,
    ).toBe("abandoned");
    expect(classifyStatus({ cancelled: true }).status).toBe("cancelled");
    expect(classifyStatus({ finished: true, awarded: true }).status).toBe(
      "awarded",
    );
  });

  it("parses score strings strictly", () => {
    expect(parseScoreString("3 - 0")).toEqual({ home: 3, away: 0 });
    expect(parseScoreString("3 - 0 (pen)")).toBeNull();
    expect(parseScoreString(undefined)).toBeNull();
  });

  it("parses the league page and maps FotMob team ids to canonical clubs", () => {
    const matches = Array.from({ length: 380 }, (_, i) => leagueMatch(i));
    matches[0] = leagueMatch(0, { status: FT });
    const league = parseLeaguePage(leagueProps(matches));
    expect(league.fixtures).toHaveLength(380);
    expect(league.fixtures[0]).toMatchObject({
      id: "9000",
      matchweek: 1,
      home: { slug: HOME.slug },
      away: { slug: AWAY.slug },
      status: "FT",
      score: { home: 2, away: 1 },
      matchUrl: "https://www.fotmob.com/matches/test-0/abc0",
    });
    expect(league.standings[0]).toMatchObject({
      position: 1,
      slug: HOME.slug,
      played: 1,
      points: 20,
    });
    expect(league.seasonStats?.urls.goal_assist).toBe(
      "https://data.fotmob.com/stats/47/season/111/goal_assist.json",
    );
  });

  it("fails closed on the wrong season, an unknown club, or a short fixture list", () => {
    expect(() =>
      parseLeaguePage({
        ...leagueProps(),
        details: { id: 47, selectedSeason: "2025/2026" },
      }),
    ).toThrow(/season/);
    const unknown: object[] = Array.from({ length: 380 }, (_, i) =>
      leagueMatch(i),
    );
    unknown[5] = { ...unknown[5], home: { name: "Elsewhere FC", id: "1" } };
    expect(() => parseLeaguePage(leagueProps(unknown))).toThrow(
      /unknown FotMob team id 1/,
    );
    expect(() => parseLeaguePage(leagueProps([leagueMatch(0)]))).toThrow(/380/);
  });

  it("extracts goals, assists, own goals, penalties, and red cards and reconciles them", () => {
    const { events, eventsCheck } = parseMatchPage(
      matchProps(EVENTS),
      finishedFixture,
    );
    expect(eventsCheck).toEqual({ ok: true, problems: [] });
    expect(events.goals).toEqual([
      {
        minute: 10,
        addedTime: null,
        team: "home",
        player: { fotmobId: 1, name: "Test Striker" },
        ownGoal: false,
        penalty: false,
        assist: { fotmobId: 2, name: "Test Winger" },
        scoreAfter: [1, 0],
      },
      {
        minute: 50,
        addedTime: null,
        team: "away",
        player: { fotmobId: 4, name: "Test Defender" },
        ownGoal: true,
        penalty: false,
        assist: null,
        scoreAfter: [1, 1],
      },
      {
        minute: 90,
        addedTime: 3,
        team: "home",
        player: { fotmobId: 1, name: "Test Striker" },
        ownGoal: false,
        penalty: true,
        assist: null,
        scoreAfter: [2, 1],
      },
    ]);
    expect(events.redCards).toEqual([
      {
        minute: 60,
        addedTime: null,
        team: "away",
        player: { fotmobId: 3, name: "Test Booked" },
        card: "SecondYellow",
      },
    ]);
  });

  it("reports reconciliation problems instead of trusting inconsistent events", () => {
    const { eventsCheck } = parseMatchPage(
      matchProps(EVENTS.slice(0, 3), [2, 1], [0, 0]),
      finishedFixture,
    );
    expect(eventsCheck.ok).toBe(false);
    expect(eventsCheck.problems.join("\n")).toMatch(/do not add up/);
    expect(() =>
      parseMatchPage(
        { ...matchProps(EVENTS), general: { matchId: "1" } },
        finishedFixture,
      ),
    ).toThrow(/not fixture 9000/);
  });

  it("links a pairing to the Win Streak snapshot and flags kickoff drift", () => {
    const snapshot = {
      rounds: [
        {
          matchweek: 2,
          fixtures: [
            {
              id: "mw2-x",
              homeTeamSlug: HOME.slug,
              awayTeamSlug: AWAY.slug,
              kickoffAt: "2026-12-12T15:00:00.000Z",
            },
          ],
        },
      ],
    };
    expect(
      linkWinStreak({ ...finishedFixture, matchweek: 2 }, snapshot),
    ).toEqual({
      fixtureId: "mw2-x",
      matchweek: 2,
      snapshotKickoffUtc: "2026-12-12T15:00:00.000Z",
      kickoffMatchesSnapshot: true,
      matchweekMatchesSnapshot: true,
    });
    expect(
      linkWinStreak(
        { ...finishedFixture, kickoffUtc: "2026-12-13T15:00:00.000Z" },
        snapshot,
      ),
    ).toMatchObject({
      kickoffMatchesSnapshot: false,
      matchweekMatchesSnapshot: false,
    });
  });

  it("selects the Chicago calendar day and fetches events only for finished fixtures", async () => {
    const matches = Array.from({ length: 380 }, (_, i) =>
      leagueMatch(i, { utcTime: "2026-12-20T15:00:00Z" }),
    );
    matches[0] = leagueMatch(0, {
      utcTime: "2026-12-13T02:00:00Z",
      status: FT,
    }); // Dec 12, 20:00 Chicago
    matches[1] = leagueMatch(1, {
      utcTime: "2026-12-12T20:00:00Z",
      status: { started: true, scoreStr: "0 - 0" },
    });
    const fetchImpl = vi.fn(
      async (url: string | URL | Request) =>
        new Response(
          String(url) === FOTMOB_LEAGUE_FIXTURES_URL
            ? page(leagueProps(matches))
            : page(matchProps(EVENTS)),
        ),
    );
    const result = await readMatchday({
      date: "2026-12-12",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      snapshot: { rounds: [] },
      delayMs: 0,
    });
    expect(localDate("2026-12-13T02:00:00Z", "America/Chicago")).toBe(
      "2026-12-12",
    );
    expect(
      result.fixtures.map((fixture) => [fixture.id, fixture.status]),
    ).toEqual([
      ["9000", "FT"],
      ["9001", "live"],
    ]);
    expect(result.fixtures[0].eventsCheck?.ok).toBe(true);
    expect(result.fixtures[1].events).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.gate).toMatchObject({
      fixtures: 2,
      finished: 1,
      live: 1,
      unstarted: 0,
    });
    expect(result.gate.matchweeks[0]).toMatchObject({
      matchweek: 1,
      finished: 1,
      allFinished: false,
    });
  });

  it("validates CLI arguments", () => {
    expect(parseCliArguments(["--date=2026-12-06", "--no-events"])).toEqual({
      date: "2026-12-06",
      includeEvents: false,
    });
    expect(parseCliArguments(["--matchweek=11,12"])).toEqual({
      matchweeks: [11, 12],
    });
    expect(() => parseCliArguments(["--date=12/06"])).toThrow();
    expect(() => parseCliArguments(["--matchweek=0"])).toThrow();
    expect(() =>
      parseCliArguments(["--date=2026-12-06", "--matchweek=1"]),
    ).toThrow();
    expect(() => parseCliArguments(["--other"])).toThrow();
  });
});
