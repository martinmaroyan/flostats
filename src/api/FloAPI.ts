import { isDemoMode } from "../demo/mode";
import { BaseResponse, BoutsResponse, NodeResult, SearchResultPerson, SearchResultPersonUseOfp, SearchResults, WrestlersResponse } from "./types/responses";
import { BoutsIncludeString, FloObject, FloObjectTypeString, UUID, WrestlersIncludeString } from "./types/types";
import { Relationship, RelationshipToBout, RelationshipToWrestler } from "./types/relationships";
import { WrestlerObject } from "./types/objects/wrestler";
import { BoutObject } from "./types/objects/bout";

export type FetchConfig = {
	pageSize: number;
	pageOffset: number;
	onProgress?: (progress: number) => void;
}

export type SearchResultsTyped<O extends boolean> = O extends true ? SearchResults<SearchResultPersonUseOfp> : SearchResults<SearchResultPerson>;

export const LIVE_DATA_UNAVAILABLE = "FloWrestling has restricted access to previously public historical results (401 Unauthorized). Live data is currently unavailable. Explore the interactive demo using fictional records while I work on an independently maintained dataset.";
const archiveSetting: unknown = import.meta.env.VITE_FLOSTATS_API_URL;
export const ARCHIVE_API = typeof archiveSetting === "string" ? archiveSetting.replace(/\/$/, "") : "";
type IdentityResolution = { state: string; linkedRegistrations?: number };
export class IdentityStatusUnavailableError extends Error {}
class RequestFailure extends Error {
	constructor(message: string, readonly retryable = false) { super(message); }
}
const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);
const identityReady = (result: IdentityResolution) => result.state === "complete" || (result.state === "linked" && (result.linkedRegistrations ?? 0) > 0);

function archiveUrl(url: string): string {
	if (!ARCHIVE_API) return url;
	const target = new URL(url);
	if (target.hostname === "floarena-api.flowrestling.org" &&
		["/wrestlers/", "/bouts/"].includes(target.pathname) &&
		target.searchParams.has("identityPersonId")) {
		return ARCHIVE_API + target.pathname + target.search;
	}
	return url;
}

export default class FloAPI {
	public static searchByName<T extends boolean>(name: string, { limit, page, onProgress, useOfp }: { limit: number, page: number, onProgress: (v: number) => void, useOfp: T }): Promise<SearchResultsTyped<T>> {
		return this.fetchWithProgress<SearchResultsTyped<T>>(`https://api.flowrestling.org/api/experiences/web/legacy-core/search?site_id=2&version=1.33.2&limit=${limit}&view=global-search-web&fields=data%3C1%3E&q=${encodeURIComponent(name)}&page=${page}&type=person` + (useOfp ? "&useOfp=true" : ""), onProgress);
	}

	public static async fetchWithProgress<T>(url: string, onProgress?: (progress: number) => void): Promise<T> {
		if (isDemoMode()) return import("../demo/provider").then(provider => provider.demoRequest<T>(url, onProgress));
		const archiveRequest = Boolean(ARCHIVE_API) && archiveUrl(url).startsWith(ARCHIVE_API + "/");
		for (let attempt = 0; ; attempt++) {
			try { return await this.fetchOnce<T>(url, onProgress); } catch (error) {
				if (!archiveRequest || !(error instanceof RequestFailure) || !error.retryable || attempt >= 2) throw error;
				await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
			}
		}
	}

	private static fetchOnce<T>(url: string, onProgress?: (progress: number) => void): Promise<T> {
		return new Promise((resolve, reject) => {
			const xhr = new XMLHttpRequest();
			xhr.open("GET", archiveUrl(url), true);
			xhr.timeout = 30000;

			// Track last reported progress to ensure monotonic updates
			let lastProgress = 0;

			xhr.addEventListener("progress", e => {
				if (e.lengthComputable && onProgress) {
					const progress = (e.loaded / e.total) * 100;
					// Only report if progress increases (monotonic guarantee)
					if (progress > lastProgress) {
						lastProgress = progress;
						onProgress(progress);
					}
				}
			});
			xhr.addEventListener("load", () => {
				if (xhr.status < 200 || xhr.status >= 300) {
					reject(new RequestFailure(xhr.status === 401 ? LIVE_DATA_UNAVAILABLE : `Request failed (${xhr.status})`, transientStatuses.has(xhr.status)));
					return;
				}
				try {
					const data = JSON.parse(xhr.responseText) as T;
					onProgress?.(100);
					resolve(data);
				} catch {
					reject(new Error("The API returned invalid JSON"));
				}
			});
			xhr.addEventListener("error", () => reject(new RequestFailure("Network request failed", true)));
			xhr.addEventListener("timeout", () => reject(new RequestFailure("Network request timed out", true)));
			xhr.addEventListener("abort", () => reject(new Error("Network request was cancelled")));
			xhr.send();
		});
	}

	private static async readIdentityResolution(id: string, signal?: AbortSignal, queue = false): Promise<IdentityResolution> {
		const controller = new AbortController();
		const abort = () => controller.abort(signal?.reason);
		if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
		const timer = setTimeout(() => controller.abort(new IdentityStatusUnavailableError("Reconnecting to the lookup service…")), 15_000);
		try {
			const response = await fetch(ARCHIVE_API + "/resolution?identityPersonId=" + encodeURIComponent(id),
				{ signal: controller.signal, ...(queue ? { method: "POST" } : {}) });
			if (!response.ok) {
				if (transientStatuses.has(response.status)) throw new IdentityStatusUnavailableError("Reconnecting to the lookup service…");
				throw new Error("The identity lookup service could not complete this request.");
			}
			return await response.json() as IdentityResolution;
		} catch (error) {
			if (signal?.aborted) throw signal.reason;
			if (controller.signal.aborted || error instanceof TypeError) throw new IdentityStatusUnavailableError("Reconnecting to the lookup service…");
			throw error;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		}
	}

	/** Read-only status check; polling must not enqueue the same lookup repeatedly. */
	public static async checkArchiveIdentity(id: string, signal?: AbortSignal): Promise<boolean> {
		if (!ARCHIVE_API || isDemoMode()) return true;
		const result = await this.readIdentityResolution(id, signal);
		return identityReady(result);
	}

	public static async prepareArchiveIdentity(id: string, signal?: AbortSignal): Promise<boolean> {
		if (!ARCHIVE_API || isDemoMode()) return true;
		const state = await this.readIdentityResolution(id, signal);
		if (identityReady(state)) return true;
		return identityReady(await this.readIdentityResolution(id, signal, true));
	}

	public static fetchWithProgressTyped<O extends FloObject, R extends Relationship | void, I = Exclude<FloObject, O> | void>(url: string, onProgress?: (progress: number) => void): Promise<BaseResponse<O, R, I>> {
		return this.fetchWithProgress<BaseResponse<O, R, I>>(url, onProgress);
	}

	public static fetchWrestlersByAthleteId<R extends RelationshipToWrestler | void, I extends Exclude<FloObject, WrestlerObject> | void>(athleteId: UUID, config: FetchConfig, include: readonly WrestlersIncludeString[] = ["bracketPlacements.weightClass", "division", "event", "weightClass", "team"], extra?: string): Promise<WrestlersResponse<R, I>> {
		return this.fetchWithProgressTyped<WrestlerObject, R, I>(`https://floarena-api.flowrestling.org/wrestlers/?identityPersonId=${athleteId}&orderBy=eventEndDateTime&orderDirection=desc&page[size]=${config.pageSize}&page[offset]=${config.pageOffset}` + (include.length ? `&include=${include.join(",")}` : "") + (extra ?? ""), config.onProgress);
	}

	public static async fetchAllWrestlers<R extends RelationshipToWrestler | void, I extends Exclude<FloObject, WrestlerObject> | void>(athleteId: UUID, onProgress?: (progress: number) => void, include: readonly WrestlersIncludeString[] = ["bracketPlacements.weightClass", "division", "event", "weightClass", "team"], extra?: string, onCount?: (loaded: number, total: number) => void): Promise<WrestlersResponse<R, I>> {
		const totalData = await this.fetchWrestlersByAthleteId<R, I>(athleteId, { pageSize: 40, pageOffset: 0 }, include, extra);
		const totalCount = Math.max(totalData.meta?.total ?? totalData.data.length, totalData.data.length);

		onCount?.(totalData.data.length, totalCount);
		onProgress?.(totalCount > 0 ? (totalData.data.length / totalCount) * 100 : 100);

		let currentLink = `https://floarena-api.flowrestling.org/wrestlers/?identityPersonId=${athleteId}&orderBy=eventEndDateTime&orderDirection=desc&page[size]=40&page[offset]=0` + (include.length ? `&include=${include.join(",")}` : "") + (extra ?? "");
		let nextLink = totalData.links?.next;

		const visited = new Set([currentLink]);
		while (nextLink) {
			if (visited.has(nextLink)) throw new Error("Wrestler pagination repeated a page");
			visited.add(nextLink);
			const nextData = await this.fetchWithProgressTyped<WrestlerObject, R, I>(nextLink);
			totalData.data = [...totalData.data, ...nextData.data];
			if (nextData.included) totalData.included = [...totalData.included, ...nextData.included];

			onCount?.(totalData.data.length, Math.max(totalCount, totalData.data.length));
			onProgress?.(Math.min(100, (totalData.data.length / Math.max(totalCount, totalData.data.length)) * 100));

			currentLink = nextLink;
			nextLink = nextData.links?.next;
		}

		// Final flush in case meta.total under-counted.
		onCount?.(totalData.data.length, totalData.data.length);
		onProgress?.(100);
		totalData.meta.total = totalData.data.length;
		if (totalData.links) totalData.links.next = undefined;
		return totalData;
	}

	public static fetchBouts<R extends RelationshipToBout | void, I extends Exclude<FloObject, BoutObject> | void>(athleteId: UUID, config: FetchConfig, include: readonly BoutsIncludeString[] = ["bottomWrestler.team", "topWrestler.team", "weightClass", "topWrestler.division", "bottomWrestler.division", "event","roundName"], extra?: string): Promise<BoutsResponse<R, I>> {
		return this.fetchWithProgressTyped<BoutObject, R, I>(`https://floarena-api.flowrestling.org/bouts/?identityPersonId=${athleteId}&page[size]=${config.pageSize}&page[offset]=${config.pageOffset}&hasResult=true` + (include.length ? `&include=${include.join(",")}` : "") + (extra ?? ""), config.onProgress);
	}

	public static async fetchAllBouts<R extends RelationshipToBout | void, I extends Exclude<FloObject, BoutObject> | void>(athleteId: UUID, onProgress?: (progress: number) => void, include: readonly BoutsIncludeString[] = ["bottomWrestler.team", "topWrestler.team", "weightClass", "topWrestler.division", "bottomWrestler.division", "event","roundName"], extra?: string, onCount?: (loaded: number, total: number) => void): Promise<BoutsResponse<R, I>> {
		const totalData = await this.fetchBouts<R, I>(athleteId, { pageSize: 40, pageOffset: 0 }, include, extra);
		const totalCount = Math.max(totalData.meta?.total ?? totalData.data.length, totalData.data.length);

		onCount?.(totalData.data.length, totalCount);
		onProgress?.(totalCount > 0 ? (totalData.data.length / totalCount) * 100 : 100);

		let currentLink = `https://floarena-api.flowrestling.org/bouts/?identityPersonId=${athleteId}&page[size]=40&page[offset]=0&hasResult=true` + (include.length ? `&include=${include.join(",")}` : "") + (extra ?? "");

		let nextLink = totalData.links?.next;
		const visited = new Set([currentLink]);
		while (nextLink) {
			if (visited.has(nextLink)) throw new Error("Bout pagination repeated a page");
			visited.add(nextLink);
			const nextData = await this.fetchWithProgressTyped<BoutObject, R, I>(nextLink);

			totalData.data = [...totalData.data, ...nextData.data];
			if (nextData.included) totalData.included = [...totalData.included, ...nextData.included];

			onCount?.(totalData.data.length, Math.max(totalCount, totalData.data.length));
			onProgress?.(Math.min(100, (totalData.data.length / Math.max(totalCount, totalData.data.length)) * 100));

			currentLink = nextLink;
			nextLink = nextData.links?.next;
		}

		onCount?.(totalData.data.length, totalData.data.length);
		onProgress?.(100);
		totalData.meta.total = totalData.data.length;
		if (totalData.links) totalData.links.next = undefined;
		return totalData;
	}

	public static fetchWrestlersByWeightClass<R extends RelationshipToWrestler | void, I extends Exclude<FloObject, WrestlerObject> | void>(weightClassId: UUID, config: FetchConfig, include: readonly string[] = [], extra?: string): Promise<WrestlersResponse<R, I>> {
		return this.fetchWithProgressTyped<WrestlerObject, R, I>(`https://floarena-api.flowrestling.org/wrestlers/?weightClassId=${weightClassId}&page[size]=${config.pageSize}&page[offset]=${config.pageOffset}` + (include.length ? `&include=${include.join(",")}` : "") + (extra ?? ""), config.onProgress);
	}

	public static fetchFromNode(node: number, onProgress?: (progress: number) => void) {
		return this.fetchWithProgress<NodeResult>(`https://api.flowrestling.org/api/collections/from-node/${node}`, onProgress);
	}

	public static findIncludedObjectById<T extends FloObject>(id: UUID | null | undefined, type: FloObjectTypeString, res: BaseResponse<FloObject, Relationship | void, FloObject>) {
		if (!id) return undefined;
		return res.included.find(i => i.type == type && i.id == id) as T | undefined;
	}
}
