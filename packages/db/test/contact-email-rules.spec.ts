import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { db } from "../src/client";
import {
	applyContactEmailRules,
	type ContactEmailRulesInput,
} from "../src/contact-email-rules";
import type { FieldEntity, FieldType } from "../src/generated/prisma/enums";

const run = randomUUID().slice(0, 8);
const domain = `rules-${run}.example.test`;
const address = `dana@${domain}`;

const fieldIds: string[] = [];
const contactIds: string[] = [];

async function makeField(
	over: { entity?: FieldEntity; type?: FieldType; archivedAt?: Date } = {},
) {
	const field = await db.fieldDefinition.create({
		data: {
			entity: "CONTACT",
			type: "SELECT",
			key: `rules_${randomUUID()}`,
			label: "Region",
			position: 0,
			...over,
			options: {
				create: [
					{ label: "North", position: 0 },
					{ label: "South", position: 1 },
				],
			},
		},
		include: { options: { orderBy: { position: "asc" } } },
	});
	fieldIds.push(field.id);
	const [north, south] = field.options;
	if (!north || !south) throw new Error("The field has no options.");
	return { id: field.id, key: field.key, north: north.id, south: south.id };
}

async function makeContact() {
	const contact = await db.contact.create({
		data: { firstName: "Dana" },
		select: { id: true },
	});
	contactIds.push(contact.id);
	return contact.id;
}

function makeRule(pattern: string, fieldId: string, optionId: string) {
	return db.contactEmailFieldRule.create({
		data: { pattern, fieldId, optionId },
	});
}

function apply(input: ContactEmailRulesInput) {
	return db.$transaction((tx) => applyContactEmailRules(tx, input));
}

async function optionOf(contactId: string, fieldId: string) {
	const row = await db.fieldValue.findUnique({
		where: { fieldId_contactId: { fieldId, contactId } },
		select: { optionId: true },
	});
	return row?.optionId ?? null;
}

async function lockWaiter() {
	for (let attempt = 0; attempt < 100; attempt++) {
		const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
			SELECT EXISTS (
				SELECT 1 FROM pg_stat_activity
				WHERE datname = current_database() AND wait_event_type = 'Lock'
			) AS waiting
		`;
		if (row?.waiting) return;
		await Bun.sleep(20);
	}
	throw new Error("No transaction waits for a lock.");
}

afterEach(async () => {
	await db.contact.deleteMany({ where: { id: { in: contactIds.splice(0) } } });
	await db.fieldDefinition.deleteMany({
		where: { id: { in: fieldIds.splice(0) } },
	});
});

describe("applyContactEmailRules", () => {
	it("sets the option of a matching domain", async () => {
		const field = await makeField();
		const rule = await makeRule(domain, field.id, field.north);
		const contactId = await makeContact();

		const result = await apply({ contactId, email: address });

		expect(result).toEqual({
			applied: [{ ruleId: rule.id, fieldId: field.id, optionId: field.north }],
			ignored: [],
		});
		expect(await optionOf(contactId, field.id)).toBe(field.north);
	});

	it.each([
		["address first", true],
		["domain first", false],
	])("prefers the address rule over the domain rule, %s", async (_, first) => {
		const field = await makeField();
		const rules: [string, string][] = [
			[address, field.south],
			[domain, field.north],
		];
		for (const [pattern, option] of first ? rules : rules.reverse()) {
			await makeRule(pattern, field.id, option);
		}
		const contactId = await makeContact();

		await apply({ contactId, email: address });

		expect(await optionOf(contactId, field.id)).toBe(field.south);
	});

	it("resolves each field on its own", async () => {
		const left = await makeField();
		const right = await makeField();
		await makeRule(address, left.id, left.south);
		await makeRule(domain, right.id, right.north);
		const contactId = await makeContact();

		await apply({ contactId, email: address });

		expect(await optionOf(contactId, left.id)).toBe(left.south);
		expect(await optionOf(contactId, right.id)).toBe(right.north);
	});

	it("ignores case and surrounding spaces", async () => {
		const field = await makeField();
		await makeRule(domain, field.id, field.north);
		const contactId = await makeContact();

		await apply({ contactId, email: `  ${address.toUpperCase()} ` });

		expect(await optionOf(contactId, field.id)).toBe(field.north);
	});

	it("does not match a subdomain", async () => {
		const field = await makeField();
		await makeRule(domain, field.id, field.north);
		const contactId = await makeContact();

		const result = await apply({ contactId, email: `dana@mail.${domain}` });

		expect(result).toEqual({ applied: [], ignored: [] });
		expect(await optionOf(contactId, field.id)).toBeNull();
	});

	it("does nothing without a rule", async () => {
		const contactId = await makeContact();

		expect(await apply({ contactId, email: address })).toEqual({
			applied: [],
			ignored: [],
		});
		expect(await db.fieldValue.count({ where: { contactId } })).toBe(0);
	});

	it.each([null, undefined, "", domain])(
		"does nothing for %p, which is not an address",
		async (email) => {
			const field = await makeField();
			await makeRule(domain, field.id, field.north);
			const contactId = await makeContact();

			await apply({ contactId, email });

			expect(await optionOf(contactId, field.id)).toBeNull();
		},
	);

	it("keeps an existing value", async () => {
		const field = await makeField();
		await makeRule(domain, field.id, field.north);
		const contactId = await makeContact();
		await db.fieldValue.create({
			data: { contactId, fieldId: field.id, optionId: field.south },
		});

		const result = await apply({ contactId, email: address });

		expect(result).toEqual({ applied: [], ignored: [] });
		expect(await optionOf(contactId, field.id)).toBe(field.south);
	});

	it("fills a row whose option is null", async () => {
		const field = await makeField();
		await makeRule(domain, field.id, field.north);
		const contactId = await makeContact();
		await db.fieldValue.create({ data: { contactId, fieldId: field.id } });

		const result = await apply({ contactId, email: address });

		expect(result.applied).toHaveLength(1);
		expect(await optionOf(contactId, field.id)).toBe(field.north);
	});

	it("leaves a skipped field alone", async () => {
		const field = await makeField();
		await makeRule(domain, field.id, field.north);
		const contactId = await makeContact();

		const result = await apply({
			contactId,
			email: address,
			skipFieldKeys: [field.key],
		});

		expect(result).toEqual({ applied: [], ignored: [] });
		expect(await optionOf(contactId, field.id)).toBeNull();
	});

	it.each([
		["field_archived", { archivedAt: new Date() }],
		["field_not_contact_select", { type: "TEXT" }],
		["field_not_contact_select", { entity: "COMPANY" }],
	] as const)("ignores and reports %s for %p", async (reason, over) => {
		const field = await makeField(over);
		const rule = await makeRule(domain, field.id, field.north);
		const contactId = await makeContact();

		const result = await apply({ contactId, email: address });

		expect(result).toEqual({
			applied: [],
			ignored: [{ ruleId: rule.id, reason }],
		});
		expect(await optionOf(contactId, field.id)).toBeNull();
	});

	it("reports an archived option and does not fall back to the domain", async () => {
		const field = await makeField();
		const rule = await makeRule(address, field.id, field.south);
		await makeRule(domain, field.id, field.north);
		await db.fieldOption.update({
			where: { id: field.south },
			data: { archivedAt: new Date() },
		});
		const contactId = await makeContact();

		const result = await apply({ contactId, email: address });

		expect(result).toEqual({
			applied: [],
			ignored: [{ ruleId: rule.id, reason: "option_archived" }],
		});
		expect(await optionOf(contactId, field.id)).toBeNull();
	});

	it("reports an option of another field and still applies the others", async () => {
		const broken = await makeField();
		const sound = await makeField();
		const rule = await makeRule(domain, broken.id, sound.south);
		await makeRule(domain, sound.id, sound.north);
		const contactId = await makeContact();

		const result = await apply({ contactId, email: address });

		expect(result.ignored).toEqual([
			{ ruleId: rule.id, reason: "option_of_another_field" },
		]);
		expect(await optionOf(contactId, broken.id)).toBeNull();
		expect(await optionOf(contactId, sound.id)).toBe(sound.north);
	});

	it("does nothing when the address did not change", async () => {
		const field = await makeField();
		await makeRule(domain, field.id, field.north);
		const contactId = await makeContact();

		const result = await apply({
			contactId,
			email: address,
			previousEmail: ` ${address.toUpperCase()}`,
		});

		expect(result).toEqual({ applied: [], ignored: [] });
		expect(await optionOf(contactId, field.id)).toBeNull();
	});

	it("reports a failed write and leaves the transaction usable", async () => {
		const field = await makeField();
		const { id: ruleId } = await makeRule(domain, field.id, field.north);
		const contactId = await makeContact();

		const result = await db.$transaction(async (tx) => {
			const outcome = await applyContactEmailRules(tx, {
				contactId: `missing-${run}`,
				email: address,
			});
			await tx.contact.update({
				where: { id: contactId },
				data: { title: "Buyer" },
			});
			return outcome;
		});

		expect(result).toEqual({
			applied: [],
			ignored: [{ ruleId, reason: "write_failed" }],
		});
		expect(
			await db.contact.findUnique({
				where: { id: contactId },
				select: { title: true },
			}),
		).toEqual({ title: "Buyer" });
	});

	for (const emptyRow of [false, true]) {
		it(`leaves one value when two calls overlap${emptyRow ? " on a row with no option" : ""}`, async () => {
			const field = await makeField();
			await makeRule(domain, field.id, field.north);
			await makeRule(address, field.id, field.south);
			const contactId = await makeContact();
			if (emptyRow) {
				await db.fieldValue.create({ data: { fieldId: field.id, contactId } });
			}

			let late: ReturnType<typeof apply> | undefined;
			const first = await db.$transaction(async (tx) => {
				const outcome = await applyContactEmailRules(tx, {
					contactId,
					email: address,
				});
				late = apply({ contactId, email: `other@${domain}` });
				await lockWaiter();
				return outcome;
			});

			expect(first.applied).toHaveLength(1);
			expect(await late).toEqual({ applied: [], ignored: [] });
			expect(await optionOf(contactId, field.id)).toBe(field.south);
		});
	}
});
