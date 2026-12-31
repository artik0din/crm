import "@crm/env/load";

import { type Db, db } from "../src/client";
import { normalizeEmailPattern } from "../src/contact-email-rules";
import type { Prisma } from "../src/generated/prisma/client";
import { lockIdempotencyKey } from "../src/idempotency";
import { parseCsvRecords, readTextFile } from "./import-leads-csv-parse";

export type LoadContactEmailRulesOptions = {
	filePath: string;
	fieldKey: string;
	write: boolean;
	client?: Db;
};

export type LoadContactEmailRulesStats = {
	written: boolean;
	created: number;
	updated: number;
	unchanged: number;
	notInFile: number;
};

type Entry = { line: number; optionId: string };

type Plan = {
	create: Prisma.ContactEmailFieldRuleCreateManyInput[];
	update: Map<string, string[]>;
	stats: Omit<LoadContactEmailRulesStats, "written">;
};

const USAGE =
	"Usage: bun packages/db/scripts/load-contact-email-rules.ts <file> --field <key> [--write]";

const DOMAIN =
	/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/;
const LOCAL_PART = /^[^\s@,;:"<>()[\]\\]{1,64}$/;

export function parseArgs(argv: string[]): LoadContactEmailRulesOptions {
	let filePath: string | null = null;
	let fieldKey: string | null = null;
	let write = false;

	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		if (arg === "--write") {
			write = true;
		} else if (arg === "--field") {
			const next = argv[index + 1];
			if (!next || next.startsWith("-")) {
				throw new Error("--field requires a field key.");
			}
			fieldKey = next;
			index++;
		} else if (arg.startsWith("-") || filePath) {
			throw new Error(`Unknown argument "${arg}".\n${USAGE}`);
		} else {
			filePath = arg;
		}
	}

	if (!filePath || !fieldKey) throw new Error(USAGE);

	return { filePath, fieldKey, write };
}

function isPattern(value: string): boolean {
	const at = value.lastIndexOf("@");
	if (at < 0) return DOMAIN.test(value);
	return (
		LOCAL_PART.test(value.slice(0, at)) && DOMAIN.test(value.slice(at + 1))
	);
}

function labelKey(label: string): string {
	return label.trim().toLowerCase();
}

function append(
	groups: Map<string, string[]>,
	key: string,
	value: string,
): void {
	const group = groups.get(key);
	if (group) group.push(value);
	else groups.set(key, [value]);
}

function readCells(line: string): string[] | null {
	try {
		return parseCsvRecords(line)[0] ?? null;
	} catch {
		return null;
	}
}

function parseEntries(
	text: string,
	optionsByLabel: Map<string, string[]>,
): Map<string, Entry> {
	const entries = new Map<string, Entry>();
	const problems: string[] = [];

	for (const [index, content] of text.split(/\r\n|\n|\r/).entries()) {
		if (content.trim() === "") continue;

		const line = index + 1;
		const cells = readCells(content);
		if (cells?.length !== 2) {
			problems.push(`line ${line}: expected "pattern,option label"`);
			continue;
		}

		const pattern = normalizeEmailPattern(cells[0] ?? "");
		if (!isPattern(pattern)) {
			problems.push(`line ${line}: not a valid address or domain`);
			continue;
		}

		const matches = optionsByLabel.get(labelKey(cells[1] ?? "")) ?? [];
		const [optionId] = matches;
		if (!optionId) {
			problems.push(`line ${line}: unknown option`);
			continue;
		}
		if (matches.length > 1) {
			problems.push(`line ${line}: several options have this label`);
			continue;
		}

		const previous = entries.get(pattern);
		if (previous && previous.optionId !== optionId) {
			problems.push(
				`line ${line}: same pattern as line ${previous.line} with another option`,
			);
			continue;
		}
		if (!previous) entries.set(pattern, { line, optionId });
	}

	if (problems.length > 0) {
		throw new Error(`Nothing was written.\n${problems.join("\n")}`);
	}

	return entries;
}

async function planRules(
	client: Prisma.TransactionClient,
	fieldId: string,
	entries: Map<string, Entry>,
): Promise<Plan> {
	const rows = await client.contactEmailFieldRule.findMany({
		where: { fieldId },
		select: { id: true, pattern: true, optionId: true },
	});
	const existing = new Map(rows.map((row) => [row.pattern, row]));
	const plan: Plan = {
		create: [],
		update: new Map(),
		stats: {
			created: 0,
			updated: 0,
			unchanged: 0,
			notInFile: rows.filter((row) => !entries.has(row.pattern)).length,
		},
	};

	for (const [pattern, { optionId }] of entries) {
		const rule = existing.get(pattern);
		if (!rule) {
			plan.create.push({ pattern, fieldId, optionId });
			plan.stats.created++;
		} else if (rule.optionId === optionId) {
			plan.stats.unchanged++;
		} else {
			append(plan.update, optionId, rule.id);
			plan.stats.updated++;
		}
	}

	return plan;
}

export async function runLoadContactEmailRules(
	options: LoadContactEmailRulesOptions,
): Promise<LoadContactEmailRulesStats> {
	const client = options.client ?? db;
	const field = await client.fieldDefinition.findFirst({
		where: {
			entity: "CONTACT",
			key: options.fieldKey,
			type: "SELECT",
			archivedAt: null,
		},
		include: { options: { where: { archivedAt: null } } },
	});
	if (!field) {
		throw new Error(
			`There is no active contact select field called "${options.fieldKey}".`,
		);
	}

	const optionsByLabel = new Map<string, string[]>();
	for (const option of field.options) {
		append(optionsByLabel, labelKey(option.label), option.id);
	}

	const entries = parseEntries(
		await readTextFile(options.filePath),
		optionsByLabel,
	);

	if (!options.write) {
		const { stats } = await planRules(client, field.id, entries);
		return { written: false, ...stats };
	}

	return client.$transaction(async (tx) => {
		await lockIdempotencyKey(tx, `contact-email-rules:${field.id}`);
		const plan = await planRules(tx, field.id, entries);

		await tx.contactEmailFieldRule.createMany({ data: plan.create });
		for (const [optionId, ids] of plan.update) {
			await tx.contactEmailFieldRule.updateMany({
				where: { id: { in: ids } },
				data: { optionId },
			});
		}

		return { written: true, ...plan.stats };
	});
}

export function formatLoadStats(stats: LoadContactEmailRulesStats): string {
	return [
		stats.written
			? "Rules written."
			: "Dry run: nothing was written. Add --write to apply.",
		`created: ${stats.created}`,
		`updated: ${stats.updated}`,
		`unchanged: ${stats.unchanged}`,
		`not_in_file_kept: ${stats.notInFile}`,
	].join("\n");
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	try {
		console.log(formatLoadStats(await runLoadContactEmailRules(options)));
	} finally {
		await db.$disconnect();
	}
}

if (import.meta.main) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
