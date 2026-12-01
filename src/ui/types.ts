export interface RequestLayout {
	/** "vertical": request on the left, response on the right. "auto" until the user picks: by the tab's width. */
	orientation: "auto" | "vertical" | "horizontal";
	/** Share of the space given to the request panel, from 0 to 1. */
	ratio: number;
}

export interface EnvironmentEntry {
	path: string;
	name: string;
	color?: string;
}

/** Commands from a JSON tree row's context menu that run in the tree. */
export type JsonAction = "copyValue" | "expandAll" | "collapseAll";

/** One send in the console: the request as it went out, and what came back. */
export interface ConsoleEntry {
	id: number;
	time: number;
	name: string;
	/** The request's file, for a saved request. */
	source?: string;
	method: string;
	url: string;
	requestHeaders: (readonly [string, string])[];
	requestBody?: string;
	requestBytes: number;
	status?: number;
	statusText?: string;
	httpVersion?: string;
	responseHeaders?: (readonly [string, string])[];
	/** The start of the response body, when it's text. */
	responseBody?: string;
	responseBytes?: number;
	durationMs?: number;
	redirects?: { status: number; url: string }[];
	remoteAddress?: string;
	proxy?: string;
	tls?: { protocol?: string; cipher?: string };
	error?: string;
}
