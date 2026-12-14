import { isAbortError } from '@n8n/agents';
import { fetchFollowingRedirects } from '@n8n/ai-utilities/follow-redirects';
import { getErrorMessage } from '@n8n/utils/errors/get-error-message';

import type { Logger } from '../../logger';
import { sanitizeWebContent, wrapUntrustedData } from '../web-research/sanitize-web-content';

const N8N_DOCS_ORIGIN = 'https://docs.n8n.io';
export const N8N_DOCS_REGISTRY_URL = `${N8N_DOCS_ORIGIN}/llms.txt`;

const REGISTRY_CACHE_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const REGISTRY_MAX_BYTES = 1_000_000;
const MAX_SECTION_CATALOGS = 128;
const CATALOG_BATCH_SIZE = 8;
const MAX_REDIRECTS = 5;
const INCOMPLETE_REGISTRY_HINT = 'n8n docs registry coverage is incomplete.';

export interface N8nDocsRegistryEntry {
	title: string;
	url: string;
	path: string;
	section: string;
}

export interface N8nDocsDocument extends N8nDocsRegistryEntry {
	content: string;
	contentLength: number;
	truncated: boolean;
}

export interface ParsedN8nDocsRegistry {
	entries: N8nDocsRegistryEntry[];
	byUrl: Map<string, N8nDocsRegistryEntry>;
	fetchedAt: string;
	incomplete?: boolean;
}

export interface N8nDocsRegistryResult {
	registry?: ParsedN8nDocsRegistry;
	hint?: string;
	error?: string;
}

interface FetchTextResult {
	url: string;
	text: string;
	truncated: boolean;
}

export interface N8nDocsRegistryContext {
	logger?: Pick<Logger, 'warn' | 'debug'>;
}

let registryCache: ParsedN8nDocsRegistry | undefined;
let registryFetchedAtMs = 0;
let registryFetchPromise: Promise<ParsedN8nDocsRegistry> | undefined;

function parseDocsUrl(rawUrl: string, baseUrl?: string): URL | undefined {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl, baseUrl);
	} catch {
		return undefined;
	}

	if (parsed.origin !== N8N_DOCS_ORIGIN || parsed.username || parsed.password) return undefined;

	parsed.hash = '';
	parsed.search = '';
	return parsed;
}

function isCatalogUrl(url: URL): boolean {
	return url.pathname.replace(/\/$/, '').endsWith('/llms.txt');
}

export function normalizeDocsUrl(rawUrl: string): string | undefined {
	const parsed = parseDocsUrl(rawUrl);
	if (!parsed) return undefined;

	if (parsed.pathname === '/' || isCatalogUrl(parsed)) return undefined;

	if (parsed.pathname.endsWith('/')) {
		parsed.pathname = `${parsed.pathname.slice(0, -1)}.md`;
	} else if (!parsed.pathname.endsWith('.md')) {
		parsed.pathname = `${parsed.pathname}.md`;
	}

	return parsed.toString();
}

export function getDocsUrlCandidates(rawUrl: string): string[] {
	const url = normalizeDocsUrl(rawUrl);
	return url ? [url] : [];
}

export function toPublicDocsUrl(rawUrl: string): string {
	const normalizedUrl = normalizeDocsUrl(rawUrl) ?? rawUrl;
	let parsed: URL;
	try {
		parsed = new URL(normalizedUrl);
	} catch {
		return rawUrl;
	}

	if (parsed.protocol !== 'https:' || parsed.hostname !== 'docs.n8n.io') return rawUrl;

	parsed.hash = '';
	parsed.search = '';
	if (parsed.pathname.endsWith('.md')) {
		parsed.pathname = `${parsed.pathname.slice(0, -'.md'.length)}/`;
	}

	return parsed.toString();
}

export function parseN8nDocsRegistry(
	registryText: string,
	fetchedAt: string,
): ParsedN8nDocsRegistry {
	const { entries } = parseCatalog(registryText, N8N_DOCS_REGISTRY_URL);
	return { entries: [...entries.values()], byUrl: entries, fetchedAt };
}

function parseCatalog(registryText: string, catalogUrl: string) {
	const entries = new Map<string, N8nDocsRegistryEntry>();
	const catalogs = new Set<string>();
	let section = '';

	for (const line of registryText.split(/\r?\n/)) {
		const heading = /^##+\s+(.+?)\s*$/.exec(line);
		if (heading?.[1]) {
			section = heading[1];
			continue;
		}

		const match = /^\s*-\s+\[([^\]]+)]\(([^)]+)\)/.exec(line);
		if (!match?.[1] || !match[2]) continue;
		const link = parseDocsUrl(match[2], catalogUrl);
		if (!link) continue;
		if (isCatalogUrl(link)) {
			catalogs.add(link.toString());
			continue;
		}
		const url = normalizeDocsUrl(link.toString());
		if (!url || entries.has(url)) continue;
		entries.set(url, { title: match[1], url, path: new URL(url).pathname, section });
	}

	return { entries, catalogs };
}

async function fetchText(
	url: string,
	options: { maxLength: number; maxBytes?: number; abortSignal?: AbortSignal },
): Promise<FetchTextResult> {
	const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const signal = options.abortSignal
		? AbortSignal.any([timeoutSignal, options.abortSignal])
		: timeoutSignal;

	let requestedUrl = url;
	const response = await fetchFollowingRedirects(
		globalThis.fetch,
		url,
		{ headers: { accept: 'text/markdown,text/plain,*/*' }, signal },
		{
			maxRedirects: MAX_REDIRECTS,
			onBeforeHop: (destination) => {
				if (!parseDocsUrl(destination)) {
					throw new Error('Docs request redirected outside docs.n8n.io');
				}
				requestedUrl = destination;
			},
		},
	);

	const finalUrl = parseDocsUrl(response.url || requestedUrl)?.toString();
	if (!finalUrl) {
		throw new Error('Docs request redirected outside docs.n8n.io');
	}

	if (!response.ok) {
		throw new Error(`Docs request failed with HTTP ${response.status}`);
	}

	const contentLength = response.headers.get('content-length');
	const maxBytes = options.maxBytes ?? Buffer.byteLength('x'.repeat(options.maxLength));
	if (contentLength && Number(contentLength) > maxBytes) {
		throw new Error(`Docs response exceeds ${maxBytes} bytes`);
	}

	const text = await response.text();
	if (/^\s*<!doctype html/i.test(text) || /^\s*<html[\s>]/i.test(text)) {
		throw new Error('Docs page returned HTML instead of markdown');
	}

	const truncated = text.length > options.maxLength;
	return {
		url: finalUrl,
		text: truncated ? text.slice(0, options.maxLength) : text,
		truncated,
	};
}

async function fetchRegistry(abortSignal?: AbortSignal): Promise<ParsedN8nDocsRegistry> {
	const fetchedAt = new Date().toISOString();
	const options = {
		maxLength: REGISTRY_MAX_BYTES,
		maxBytes: REGISTRY_MAX_BYTES,
		abortSignal,
	};
	const root = await fetchText(N8N_DOCS_REGISTRY_URL, options);
	const { entries, catalogs } = parseCatalog(root.text, root.url);
	const visited = new Set([N8N_DOCS_REGISTRY_URL, root.url]);
	const queue: string[] = [];
	let incomplete = root.truncated;
	const enqueue = (links: Set<string>) => {
		for (const link of links) {
			if (visited.has(link)) continue;
			if (queue.length >= MAX_SECTION_CATALOGS) {
				incomplete = true;
				break;
			}
			visited.add(link);
			queue.push(link);
		}
	};
	enqueue(catalogs);

	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const catalogSignal = abortSignal ? AbortSignal.any([timeout, abortSignal]) : timeout;
	let offset = 0;
	while (offset < queue.length) {
		abortSignal?.throwIfAborted();
		if (timeout.aborted) {
			incomplete = true;
			break;
		}
		const batch = queue.slice(offset, offset + CATALOG_BATCH_SIZE);
		offset += batch.length;
		const results = await Promise.allSettled(
			batch.map(async (url) => await fetchText(url, { ...options, abortSignal: catalogSignal })),
		);
		abortSignal?.throwIfAborted();
		for (const result of results) {
			if (result.status === 'rejected') {
				incomplete = true;
				continue;
			}
			const catalog = result.value;
			visited.add(catalog.url);
			const parsed = parseCatalog(catalog.text, catalog.url);
			incomplete ||= catalog.truncated || (parsed.entries.size === 0 && parsed.catalogs.size === 0);
			for (const [url, entry] of parsed.entries) {
				if (!entries.has(url)) entries.set(url, entry);
			}
			enqueue(parsed.catalogs);
		}
	}

	if (entries.size === 0) {
		throw new Error('n8n docs registry was empty');
	}
	const registry = { entries: [...entries.values()], byUrl: entries, fetchedAt, incomplete };
	registryCache = registry;
	registryFetchedAtMs = Date.now();
	return registry;
}

export async function getN8nDocsRegistry(
	context: N8nDocsRegistryContext,
	abortSignal?: AbortSignal,
): Promise<N8nDocsRegistryResult> {
	const now = Date.now();
	if (registryCache && now - registryFetchedAtMs < REGISTRY_CACHE_TTL_MS) {
		return {
			registry: registryCache,
			hint: registryCache.incomplete ? INCOMPLETE_REGISTRY_HINT : undefined,
		};
	}

	try {
		// Don't share an in-flight registry fetch across abortable callers — a
		// cancelled run would abort a shared promise used by other runs.
		const registry = abortSignal
			? await fetchRegistry(abortSignal)
			: await (registryFetchPromise ??= fetchRegistry());
		return { registry, hint: registry.incomplete ? INCOMPLETE_REGISTRY_HINT : undefined };
	} catch (error) {
		if (isAbortError(error) || abortSignal?.aborted) {
			throw error;
		}
		const message = getErrorMessage(error);
		context.logger?.warn('Failed to fetch n8n docs registry', { error: message });
		if (registryCache) {
			return {
				registry: registryCache,
				hint: `Using cached n8n docs registry because refresh failed: ${message}${registryCache.incomplete ? ` ${INCOMPLETE_REGISTRY_HINT}` : ''}`,
			};
		}
		return { error: message, hint: `Could not load n8n docs registry: ${message}` };
	} finally {
		if (!abortSignal) {
			registryFetchPromise = undefined;
		}
	}
}

export async function readN8nDocsEntry(
	entry: N8nDocsRegistryEntry,
	maxContentLength: number,
	abortSignal?: AbortSignal,
): Promise<N8nDocsDocument> {
	const fetched = await fetchText(entry.url, { maxLength: maxContentLength, abortSignal });
	const sanitized = sanitizeWebContent(fetched.text);
	const publicUrl = toPublicDocsUrl(fetched.url);
	return {
		...entry,
		url: publicUrl,
		path: new URL(publicUrl).pathname,
		content: wrapUntrustedData(sanitized, publicUrl, entry.title),
		contentLength: sanitized.length,
		truncated: fetched.truncated,
	};
}

export function resetN8nDocsRegistryCacheForTests(): void {
	registryCache = undefined;
	registryFetchedAtMs = 0;
	registryFetchPromise = undefined;
}
