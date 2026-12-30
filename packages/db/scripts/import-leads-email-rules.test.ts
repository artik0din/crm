import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "../src/client";
import { runImportLeads } from "./import-leads";
import { ensureImportFields } from "./import-leads-fields";

const run = randomUUID().slice(0, 8);
const domain = `import-rules-${run}.example.test`;
const withSegment = `with-segment@${domain}`;
const withoutSegment = `without-segment@${domain}`;
const HEADER = "ID,E-mail,email_norm,source_file,domaine,domaine_pro,score";

let directory: string;
let csvPath: string;
const createdFieldIds: string[] = [];
let segmentId: string;
let imported: string;
let ruled: string;
let archivedRuleId: string;
let regionId: string;
let north: string;

function importLeads(dryRun: boolean) {
	return runImportLeads({
		csvPath,
		dryRun,
		limit: null,
		minScore: null,
		segments: null,
	});
}

async function optionOf(email: string, fieldId: string) {
	const row = await db.fieldValue.findFirst({
		where: { fieldId, contact: { email } },
		select: { optionId: true },
	});
	return row?.optionId ?? null;
}

async function makeField(archivedOption: boolean) {
	const field = await db.fieldDefinition.create({
		data: {
			entity: "CONTACT",
			key: `rules_${randomUUID()}`,
			label: "Region",
			type: "SELECT",
			position: 0,
			options: {
				create: {
					label: "North",
					position: 0,
					archivedAt: archivedOption ? new Date() : null,
				},
			},
		},
		include: { options: true },
	});
	createdFieldIds.push(field.id);
	const rule = await db.contactEmailFieldRule.create({
		data: {
			pattern: domain,
			fieldId: field.id,
			optionId: field.options[0]?.id ?? "",
		},
	});
	return { id: field.id, optionId: rule.optionId, ruleId: rule.id };
}

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "import-rules-"));
	csvPath = join(directory, "leads.csv");
	await writeFile(
		csvPath,
		[
			HEADER,
			`1,${withSegment},${withSegment},Business Pro - Purchase.csv,,false,5`,
			`2,${withoutSegment},${withoutSegment},,,false,5`,
		].join("\n"),
	);

	const existing = await db.fieldDefinition.findMany({ select: { id: true } });
	const existingFieldIds = new Set(existing.map((field) => field.id));
	const sets = await ensureImportFields(db, []);
	createdFieldIds.push(
		...[...sets.contact, ...sets.company]
			.map((field) => field.id)
			.filter((id) => !existingFieldIds.has(id)),
	);
	const segment = sets.contact.find((field) => field.key === "segment");
	const own = segment?.options.find((option) => option.label === "acheteur");
	const other = segment?.options.find((option) => option.label !== "acheteur");
	if (!segment || !own || !other)
		throw new Error("The segment has no options.");
	segmentId = segment.id;
	imported = own.id;
	ruled = other.id;
	await db.contactEmailFieldRule.create({
		data: { pattern: domain, fieldId: segmentId, optionId: ruled },
	});

	const region = await makeField(false);
	regionId = region.id;
	north = region.optionId;
	archivedRuleId = (await makeField(true)).ruleId;
});

afterAll(async () => {
	await rm(directory, { recursive: true, force: true });
	await db.contactEmailFieldRule.deleteMany({ where: { pattern: domain } });
	await db.contact.deleteMany({ where: { email: { endsWith: `@${domain}` } } });
	await db.fieldDefinition.deleteMany({
		where: { id: { in: createdFieldIds } },
	});
});

describe("import-leads with contact email rules", () => {
	it("writes nothing in a dry run", async () => {
		await importLeads(true);

		expect(
			await db.contact.count({ where: { email: { endsWith: `@${domain}` } } }),
		).toBe(0);
	});

	it("applies rules to created contacts and lets the file win", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => undefined);

		try {
			await importLeads(false);

			expect(await optionOf(withSegment, segmentId)).toBe(imported);
			expect(await optionOf(withoutSegment, segmentId)).toBe(ruled);
			expect(await optionOf(withSegment, regionId)).toBe(north);
			expect(await optionOf(withoutSegment, regionId)).toBe(north);
			expect(warn.mock.calls).toEqual([
				[`Contact email rule ${archivedRuleId} ignored: option_archived`],
			]);
		} finally {
			warn.mockRestore();
		}
	});

	it("runs no rule when the contact already exists", async () => {
		await db.fieldValue.deleteMany({
			where: { fieldId: regionId, contact: { email: withSegment } },
		});

		await importLeads(false);

		expect(await optionOf(withSegment, regionId)).toBeNull();
	});
});
