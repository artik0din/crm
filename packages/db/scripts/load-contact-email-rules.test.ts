import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "../src/client";
import {
	formatLoadStats,
	parseArgs,
	runLoadContactEmailRules,
} from "./load-contact-email-rules";

let directory: string;
let filePath: string;
let fieldKey: string;
let fieldId: string;

async function load(text: string, write: boolean) {
	await writeFile(filePath, text);
	return runLoadContactEmailRules({ filePath, fieldKey, write });
}

async function storedRules() {
	const rows = await db.contactEmailFieldRule.findMany({
		where: { fieldId },
		include: { option: true },
		orderBy: { pattern: "asc" },
	});
	return rows.map((row) => [row.pattern, row.option.label]);
}

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "email-rules-"));
	filePath = join(directory, "rules.csv");
});

beforeEach(async () => {
	fieldKey = `rules_${randomUUID()}`;
	const field = await db.fieldDefinition.create({
		data: {
			entity: "CONTACT",
			key: fieldKey,
			label: "Region",
			type: "SELECT",
			position: 0,
			options: {
				create: [
					{ label: "Région Nord", position: 0 },
					{ label: "South", position: 1 },
					{ label: "Retired", position: 2, archivedAt: new Date() },
					{ label: "Twin", position: 3 },
					{ label: "twin", position: 4 },
				],
			},
		},
	});
	fieldId = field.id;
});

afterEach(async () => {
	await db.fieldDefinition.deleteMany({ where: { id: fieldId } });
});

afterAll(async () => {
	await rm(directory, { recursive: true, force: true });
});

describe("load-contact-email-rules", () => {
	it("writes nothing in a dry run", async () => {
		const stats = await load("example.test,South\n", false);

		expect(stats).toEqual({
			written: false,
			created: 1,
			updated: 0,
			unchanged: 0,
			notInFile: 0,
		});
		expect(formatLoadStats(stats)).toContain("Dry run: nothing was written");
		expect(await storedRules()).toEqual([]);
	});

	it("writes normalised rules and changes nothing on a second run", async () => {
		const text =
			"\uFEFFExample.test,région nord\r\n\r\n Dana@Example.test ,SOUTH\r\nexample.test,Région Nord\r\n";

		const first = await load(text, true);
		expect(first).toMatchObject({ written: true, created: 2, updated: 0 });
		expect(formatLoadStats(first)).toContain("Rules written.");
		expect(await storedRules()).toEqual([
			["dana@example.test", "South"],
			["example.test", "Région Nord"],
		]);

		expect(await load(text, true)).toMatchObject({
			created: 0,
			updated: 0,
			unchanged: 2,
		});
	});

	it("updates a changed option and keeps rules that left the file", async () => {
		await load("a.example.test,South\nb.example.test,South\n", true);

		const stats = await load("a.example.test,Région Nord\n", true);

		expect(stats).toEqual({
			written: true,
			created: 0,
			updated: 1,
			unchanged: 0,
			notInFile: 1,
		});
		expect(await storedRules()).toEqual([
			["a.example.test", "Région Nord"],
			["b.example.test", "South"],
		]);
	});

	it("loads the same file twice at once without an error", async () => {
		await writeFile(filePath, "example.test,South\n");
		const options = { filePath, fieldKey, write: true };

		const results = await Promise.all([
			runLoadContactEmailRules(options),
			runLoadContactEmailRules(options),
		]);

		expect(results.map((stats) => stats.created).sort()).toEqual([0, 1]);
		expect(await storedRules()).toHaveLength(1);
	});

	it.each([
		["other.example.test,Nowhere", "line 2: unknown option"],
		["other.example.test,Retired", "line 2: unknown option"],
		["other.example.test,Twin", "line 2: several options have this label"],
		["example.test,Région Nord", "line 2: same pattern as line 1"],
		["@example.test,South", "line 2: not a valid address or domain"],
		["localhost,South", "line 2: not a valid address or domain"],
		["da na@example.test,South", "line 2: not a valid address or domain"],
		["other.example.test", 'line 2: expected "pattern,option label"'],
		["other.example.test,South,x", 'line 2: expected "pattern,option label"'],
		['other.example.test,"South', 'line 2: expected "pattern,option label"'],
	])("refuses %p and writes nothing", async (line, message) => {
		await expect(load(`example.test,South\n${line}\n`, true)).rejects.toThrow(
			message,
		);
		expect(await storedRules()).toEqual([]);
	});

	it("refuses a field that is archived or not a contact select", async () => {
		const message = "There is no active contact select field";

		await db.fieldDefinition.update({
			where: { id: fieldId },
			data: { archivedAt: new Date() },
		});
		await expect(load("example.test,South", true)).rejects.toThrow(message);

		await db.fieldDefinition.update({
			where: { id: fieldId },
			data: { archivedAt: null, type: "TEXT" },
		});
		await expect(load("example.test,South", true)).rejects.toThrow(message);
	});

	it("reads its arguments and refuses the ones it does not know", () => {
		expect(parseArgs(["rules.csv", "--field", "region"])).toEqual({
			filePath: "rules.csv",
			fieldKey: "region",
			write: false,
		});
		expect(parseArgs(["--write", "--field", "region", "f"]).write).toBe(true);
		expect(() => parseArgs(["f", "--field", "region", "--force"])).toThrow(
			'Unknown argument "--force"',
		);
		expect(() => parseArgs(["f", "g", "--field", "region"])).toThrow(
			'Unknown argument "g"',
		);
		expect(() => parseArgs(["f", "--field", "--write"])).toThrow(
			"--field requires a field key.",
		);
		expect(() => parseArgs(["f"])).toThrow("Usage:");
	});

	it("exits 1 on an invalid file and 0 on a dry run", async () => {
		const script = join(import.meta.dir, "load-contact-email-rules.ts");
		const execute = () =>
			spawnSync("bun", [script, filePath, "--field", fieldKey], {
				encoding: "utf8",
			});

		await writeFile(filePath, "example.test,Nowhere\n");
		const refused = execute();
		expect(refused.status).toBe(1);
		expect(refused.stderr).toContain("line 1: unknown option");

		await writeFile(filePath, "example.test,South\n");
		const accepted = execute();
		expect(accepted.status).toBe(0);
		expect(accepted.stdout).toContain("created: 1");
	});
});
