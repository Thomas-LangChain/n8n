import {
	resolveBuilderToolName,
	unwrapToolCatalogCall,
	WORKFLOW_BUILDER_TOOL_NAMES,
} from '@n8n/api-types';
import { isRecord } from '@n8n/utils/is-record';

import { isLlmMessage, isRuntimeSkillUpdate } from '../sdk/message';
import { isMainSkillFilePath } from './tools';
import { SKILL_LOAD_TOOL_NAME } from './types';
import type { AgentMessage } from '../types/sdk/message';

function loadedSkillIds(message: AgentMessage): string[] {
	return loadedSkills(message).map(({ id }) => id);
}

function loadedSkills(message: AgentMessage): Array<{ id: string; hash?: string }> {
	if (!isLlmMessage(message) || message.role !== 'assistant') return [];
	return message.content.flatMap((part) => {
		if (part.type !== 'tool-call' || part.state !== 'resolved' || part.canceled) return [];
		if (!isRecord(part.input) || !isRecord(part.output)) return [];
		const { toolName, args } = unwrapToolCatalogCall(part.toolName, part.input);
		if (
			resolveBuilderToolName(toolName, args.action) === WORKFLOW_BUILDER_TOOL_NAMES.BUILD_WORKFLOW
		) {
			const { postBuildFlow, success } = part.output;
			if (success !== true || !isRecord(postBuildFlow)) return [];
			const { instructions, skillId } = postBuildFlow;
			if (typeof instructions !== 'string' || typeof skillId !== 'string') return [];
			if (readEnvelopeLine(instructions, SKILL_ID_LINE) !== skillId) return [];
			return [{ id: skillId, hash: readEnvelopeLine(instructions, SKILL_HASH_LINE) }];
		}
		if (part.toolName !== SKILL_LOAD_TOOL_NAME || part.output.type !== 'content') return [];
		const { filePath } = part.input;
		if (
			filePath !== undefined &&
			(typeof filePath !== 'string' || !isMainSkillFilePath(filePath))
		) {
			return [];
		}
		// The result names the canonical id. Older results do not, so fall back to the input.
		const id = envelopeValue(part.output.value, SKILL_ID_LINE) ?? part.input.skillId;
		if (typeof id !== 'string') return [];
		return [{ id, hash: envelopeValue(part.output.value, SKILL_HASH_LINE) }];
	});
}

const SKILL_ID_LINE = /^\[Skill id: ("(?:[^"\\]|\\.)*")\]$/m;
const SKILL_HASH_LINE = /^\[Skill hash: ("(?:[^"\\]|\\.)*")\]$/m;

function envelopeValue(value: unknown, line: RegExp): string | undefined {
	if (!Array.isArray(value)) return undefined;
	for (const block of value) {
		if (!isRecord(block) || typeof block.text !== 'string') continue;
		const value = readEnvelopeLine(block.text, line);
		if (value !== undefined) return value;
	}
	return undefined;
}

function readEnvelopeLine(text: string, line: RegExp): string | undefined {
	const match = line.exec(text);
	if (!match) return undefined;
	try {
		const value: unknown = JSON.parse(match[1]);
		if (typeof value === 'string') return value;
	} catch {
		return undefined;
	}
	return undefined;
}

/** Skills that the agent loaded in its latest assistant message. */
export function detectJustLoadedSkills(messages: readonly AgentMessage[]): Set<string> {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (isLlmMessage(message) && message.role === 'assistant') {
			return new Set(loadedSkillIds(message));
		}
	}
	return new Set();
}

/** Skills loaded by tool results in the given messages. */
export function detectLoadedSkills(messages: readonly AgentMessage[]): Set<string> {
	return new Set(messages.flatMap(loadedSkillIds));
}

/**
 * The latest skill hash the model saw for each loaded skill, from tool
 * results and skill update notes. Null means a note told the model that the
 * skill is unavailable. A result without a hash line maps to undefined.
 */
export function detectSeenSkillVersions(
	messages: readonly AgentMessage[],
): Map<string, string | null | undefined> {
	const versions = new Map<string, string | null | undefined>();
	for (const message of messages) {
		if (isRuntimeSkillUpdate(message)) {
			const { skillId, version } = message.data.skillUpdate;
			versions.set(skillId, version);
			continue;
		}
		for (const { id, hash } of loadedSkills(message)) versions.set(id, hash);
	}
	return versions;
}
