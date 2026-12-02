import { beforeEach, expect, it, vi } from "vitest";
import FloAPI, { IdentityStatusUnavailableError } from "../api/FloAPI";
import { WrestlerObject } from "../api/types/objects/wrestler";
import { AthleteBouts, AthleteWrestlers, fetchMergedAthleteData, IdentityLookupStage, IDENTITY_POLL_INTERVAL_MS } from "./athleteData";
import { mergeIds } from "./aliases";
import { findCommonOpponents, findHeadToHeadMatches } from "./commonOpponents";
import { lookup, PlacementIndex } from "./placementIndex";

function wrestler(id: string, person: string): WrestlerObject {
	return { id, type: "wrestler", attributes: { identityPersonId: person, firstName: person, lastName: "Wrestler", fullName: person } } as WrestlerObject;
}

function bouts(top: WrestlerObject, bottom: WrestlerObject): AthleteBouts {
	return {
		data: [{ id: "match", type: "bout", attributes: { topWrestlerId: top.id, bottomWrestlerId: bottom.id, winnerWrestlerId: top.id, winType: "DEC" } }],
		included: [top, bottom], meta: { total: 1 },
	} as AthleteBouts;
}

beforeEach(() => {
	const storage = new Map<string, string>();
	vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
});

it("deduplicates merged records and normalizes both athlete and opponent identities", async () => {
	mergeIds(["athlete-a", "athlete-b"]);
	mergeIds(["opponent-a", "opponent-b"]);
	const registration = wrestler("registration", "athlete-b");
	const opponent = wrestler("opponent-registration", "opponent-b");
	vi.spyOn(FloAPI, "fetchAllWrestlers").mockResolvedValue({ data: [registration], included: [], meta: { total: 1 } } as unknown as AthleteWrestlers);
	vi.spyOn(FloAPI, "fetchAllBouts").mockImplementation(() => Promise.resolve(structuredClone(bouts(registration, opponent))));
	const merged = await fetchMergedAthleteData("athlete-b");
	expect(merged.canonicalId).toBe("athlete-a");
	expect(merged.wrestlers.data).toHaveLength(1);
	expect(merged.wrestlers.meta.total).toBe(1);
	expect(merged.bouts.data).toHaveLength(1);
	expect(merged.bouts.meta.total).toBe(1);
	expect(merged.wrestlers.data[0].attributes.identityPersonId).toBe("athlete-a");
	expect(findHeadToHeadMatches(merged.bouts, "athlete-a", "opponent-a")).toHaveLength(1);
});

it("loads every available member of a three-profile permanent merge and preserves unresolved membership", async () => {
	const ids = ["064ad7f4-8d16-4dd2-94b1-1dd1c45c3832", "849118d4-8dfb-496f-a2e8-484434d9a7cb", "8cfcfc17-011a-4fca-b571-7a5e42e6794f"];
	const prepare = vi.spyOn(FloAPI, "prepareArchiveIdentity").mockImplementation(id => Promise.resolve(id !== ids[2]));
	const opponent = wrestler("opponent", "other-person");
	const loadWrestlers = vi.spyOn(FloAPI, "fetchAllWrestlers").mockImplementation(id => Promise.resolve({
		data: [wrestler(`registration-${id}`, id)], included: [], meta: { total: 1 },
	} as unknown as AthleteWrestlers));
	vi.spyOn(FloAPI, "fetchAllBouts").mockImplementation(id => {
		const result = bouts(wrestler(`registration-${id}`, id), opponent);
		result.data[0].id = `match-${id}`;
		return Promise.resolve(result);
	});
	const merged = await fetchMergedAthleteData(ids[1]);
	expect(prepare.mock.calls.map(([id]) => id)).toEqual(ids);
	expect(loadWrestlers.mock.calls.map(([id]) => id)).toEqual(ids.slice(0, 2));
	expect(merged.aliases).toEqual(ids);
	expect(merged.availableAliases).toEqual(ids.slice(0, 2));
	expect(merged.canonicalId).toBe(ids[0]);
	expect(merged.wrestlers.meta.total).toBe(2);
	expect(merged.bouts.meta.total).toBe(2);
	expect(merged.wrestlers.data.every(w => w.attributes.identityPersonId === ids[0])).toBe(true);
});

it("waits for a queued identity before loading registrations and bouts", async () => {
	vi.useFakeTimers();
	try {
		const prepare = vi.spyOn(FloAPI, "prepareArchiveIdentity").mockResolvedValue(false);
		const check = vi.spyOn(FloAPI, "checkArchiveIdentity").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		const registration = wrestler("registration", "athlete");
		const load = vi.spyOn(FloAPI, "fetchAllWrestlers").mockResolvedValue({ data: [registration], included: [], meta: { total: 1 } } as unknown as AthleteWrestlers);
		vi.spyOn(FloAPI, "fetchAllBouts").mockResolvedValue(bouts(registration, wrestler("opponent", "other")));
		const stage = vi.fn<(stage: IdentityLookupStage) => void>();
		const pending = fetchMergedAthleteData("athlete", undefined, undefined, { onLookupStage: stage });
		await vi.advanceTimersByTimeAsync(IDENTITY_POLL_INTERVAL_MS);
		expect(stage.mock.calls.map(([value]) => value)).toEqual(["checking", "waiting"]);
		expect(load).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(IDENTITY_POLL_INTERVAL_MS);
		expect((await pending).bouts.meta.total).toBe(1);
		expect(stage.mock.calls.map(([value]) => value)).toEqual(["checking", "waiting", "loading"]);
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(check).toHaveBeenCalledTimes(2);
	} finally { vi.useRealTimers(); }
});

it("keeps a pending lookup open until cancelled instead of imposing an overall timeout", async () => {
	vi.useFakeTimers();
	try {
		vi.spyOn(FloAPI, "prepareArchiveIdentity").mockResolvedValue(false);
		const check = vi.spyOn(FloAPI, "checkArchiveIdentity").mockResolvedValue(false);
		const controller = new AbortController();
		const pending = fetchMergedAthleteData("athlete", undefined, undefined, {signal: controller.signal});
		const result = expect(pending).rejects.toMatchObject({name: "AbortError"});
		await vi.advanceTimersByTimeAsync(600_000);
		expect(check).toHaveBeenCalledTimes(120);
		controller.abort();
		await result;
		const count = check.mock.calls.length;
		await vi.advanceTimersByTimeAsync(IDENTITY_POLL_INTERVAL_MS * 2);
		expect(check).toHaveBeenCalledTimes(count);
	} finally { vi.useRealTimers(); }
});

it("continues past two minutes and opens a completed lookup without manual retry", async () => {
	vi.useFakeTimers();
	try {
		vi.spyOn(FloAPI, "prepareArchiveIdentity").mockResolvedValue(false);
		let checks = 0;
		vi.spyOn(FloAPI, "checkArchiveIdentity").mockImplementation(() => Promise.resolve(++checks >= 25));
		vi.spyOn(FloAPI, "fetchAllWrestlers").mockResolvedValue({data: [], included: [], meta: {total: 0}} as unknown as AthleteWrestlers);
		vi.spyOn(FloAPI, "fetchAllBouts").mockResolvedValue({data: [], included: [], meta: {total: 0}} as unknown as AthleteBouts);
		const pending = fetchMergedAthleteData("athlete");
		await vi.advanceTimersByTimeAsync(125_000);
		expect((await pending).canonicalId).toBe("athlete");
	} finally { vi.useRealTimers(); }
});

it("keeps waiting through a temporary service failure without submitting duplicate queue jobs", async () => {
	vi.useFakeTimers();
	try {
		const prepare = vi.spyOn(FloAPI, "prepareArchiveIdentity").mockResolvedValue(false);
		vi.spyOn(FloAPI, "checkArchiveIdentity").mockRejectedValueOnce(new IdentityStatusUnavailableError("temporary")).mockResolvedValueOnce(true);
		vi.spyOn(FloAPI, "fetchAllWrestlers").mockResolvedValue({data: [], included: [], meta: {total: 0}} as unknown as AthleteWrestlers);
		vi.spyOn(FloAPI, "fetchAllBouts").mockResolvedValue({data: [], included: [], meta: {total: 0}} as unknown as AthleteBouts);
		const pending = fetchMergedAthleteData("athlete");
		await vi.advanceTimersByTimeAsync(10_000);
		await pending;
		expect(prepare).toHaveBeenCalledTimes(1);
	} finally { vi.useRealTimers(); }
});

it("cancels pending lookups on navigation", async () => {
	vi.useFakeTimers();
	try {
		vi.spyOn(FloAPI, "prepareArchiveIdentity").mockResolvedValue(false);
		const check = vi.spyOn(FloAPI, "checkArchiveIdentity").mockResolvedValue(false);
		const controller = new AbortController();
		const pending = fetchMergedAthleteData("athlete", undefined, undefined, { signal: controller.signal });
		const result = expect(pending).rejects.toMatchObject({ name: "AbortError" });
		await vi.advanceTimersByTimeAsync(0);
		controller.abort();
		await result;
		await vi.advanceTimersByTimeAsync(IDENTITY_POLL_INTERVAL_MS * 2);
		expect(check).not.toHaveBeenCalled();
	} finally { vi.useRealTimers(); }
});

it("compares person IDs across different event registration IDs", () => {
	const first = bouts(wrestler("registration-a", "person-a"), wrestler("opponent-registration-1", "opponent"));
	const second = bouts(wrestler("opponent-registration-2", "opponent"), wrestler("registration-b", "person-b"));
	const common = findCommonOpponents(first, second, "person-a", "person-b");
	expect(common).toHaveLength(1);
	expect(common[0]).toMatchObject({ athlete1Wins: 1, athlete2Losses: 1, opponentId: "opponent" });
});

it("looks up the highest seeding placement across all aliases", () => {
	mergeIds(["a", "b"]);
	const index = { byPerson: {
		a: { fullName: "Athlete", highestPoints: 6, highestType: "sectional", placements: [] },
		b: { fullName: "Athlete", highestPoints: 25, highestType: "allState", placements: [] },
	} } as unknown as PlacementIndex;
	expect(lookup(index, "a")?.highestPoints).toBe(25);
	expect(lookup(index, "missing")).toBeNull();
});

it("identifies redacted athlete registrations by ID, on either side, without guessing opponents", async () => {
	mergeIds(["athlete-a", "athlete-b"]);
	const first = wrestler("first-event", "unused");
	const second = wrestler("second-event", "unused");
	const opponent = wrestler("unmapped-opponent", "unused");
	for (const item of [first, second, opponent]) Reflect.deleteProperty(item.attributes, "identityPersonId");
	// The same name must never be used as evidence that an opponent is the athlete.
	opponent.attributes.fullName = first.attributes.fullName;
	vi.spyOn(FloAPI, "fetchAllWrestlers").mockImplementation(id => Promise.resolve({
		data: [structuredClone(id === "athlete-a" ? first : second)], included: [], meta: { total: 1 },
	} as unknown as AthleteWrestlers));
	vi.spyOn(FloAPI, "fetchAllBouts").mockImplementation(id => {
		const response = id === "athlete-a" ? bouts(first, opponent) : bouts(opponent, second);
		response.data[0].id = id;
		response.data[0].attributes.winnerWrestlerId = id === "athlete-a" ? first.id : opponent.id;
		return Promise.resolve(structuredClone(response));
	});
	const merged = await fetchMergedAthleteData("athlete-b");
	for (const registration of merged.wrestlers.data) expect(registration.attributes.identityPersonId).toBe("athlete-a");
	for (const registration of merged.bouts.included.filter(item => item.type === "wrestler")) {
		expect(registration.attributes.identityPersonId).toBe(registration.id === opponent.id ? undefined : "athlete-a");
	}
	const winners = merged.bouts.data.map(bout => FloAPI.findIncludedObjectById<WrestlerObject>(bout.attributes.winnerWrestlerId, "wrestler", merged.bouts));
	expect(winners.map(winner => winner?.attributes.identityPersonId)).toEqual(["athlete-a", undefined]);
});

it("joins a registration missing from bout expansions without assigning unrelated wrestlers", async () => {
	const registration = wrestler("registration", "unused");
	Reflect.deleteProperty(registration.attributes, "identityPersonId");
	const opponent = wrestler("other", "opponent");
	const response = bouts(registration, opponent);
	response.included = [opponent];
	vi.spyOn(FloAPI, "fetchAllWrestlers").mockResolvedValue({ data: [registration], included: [], meta: { total: 1 } } as unknown as AthleteWrestlers);
	vi.spyOn(FloAPI, "fetchAllBouts").mockResolvedValue(response);
	const merged = await fetchMergedAthleteData("athlete");
	expect(merged.bouts.included.find(item => item.id === registration.id)).toMatchObject({ attributes: { identityPersonId: "athlete" } });
	expect(opponent.attributes.identityPersonId).toBe("opponent");
});
