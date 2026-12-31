import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	spyOn,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { db, RecordSource } from "@crm/db";
import { contactWindowKey } from "@crm/db/tracking";
import { Logger } from "@nestjs/common";
import { AgentQueueService } from "../src/agent/agent-queue.service";
import type { AgentTriggerService } from "../src/agent/agent-trigger.service";
import { CompanyDirectoryService } from "../src/companies/company-directory.service";
import { ContactsService } from "../src/contacts/contacts.service";
import { ActivityStampService } from "../src/crm/activity-stamp.service";
import { EnrichmentLogService } from "../src/crm/enrichment-log.service";
import { FieldsService } from "../src/fields/fields.service";
import { MailboxMatchService } from "../src/mailbox/mailbox-match.service";
import { TrackingCounterService } from "../src/tracking/tracking-counter.service";
import { TrackingFilingService } from "../src/tracking/tracking-filing.service";
import { withDiscardedCrmEvents } from "./agent-trigger.stub";

const run = randomUUID().slice(0, 8);
const domain = `rules-${run}.example.test`;
const plainDomain = `plain-${run}.example.test`;
const domains = [domain, plainDomain];
const userId = `user-${run}`;
const address = `dana@${domain}`;
const plainAddress = `dana@${plainDomain}`;

const agent = {
	contactCreated: async () => undefined,
	companyCreated: async () => undefined,
	contactRequested: async () => undefined,
	companyRequested: async () => undefined,
	fieldBackfillRecords: async () => ({ queued: 0, merged: 0 }),
	withCrmEvents: withDiscardedCrmEvents,
} as unknown as AgentTriggerService;

const stamp = new ActivityStampService(db);
const directory = new CompanyDirectoryService(agent);
const counters = new TrackingCounterService(db);
const contacts = new ContactsService(
	db,
	directory,
	agent,
	new AgentQueueService(db),
	stamp,
	new FieldsService(db, agent),
);
const match = new MailboxMatchService(
	db,
	directory,
	agent,
	new EnrichmentLogService(db, stamp),
);
const filing = new TrackingFilingService(db, counters, directory, agent, stamp);

const key = `rules_${run}`;
let fieldId: string;
let north: string;
let south: string;
let ruleId: string;

async function removeRecords() {
	const ours = domains.map((host) => ({ email: { endsWith: `@${host}` } }));
	await db.formSubmission.deleteMany({ where: { host: domain } });
	await db.contact.deleteMany({ where: { OR: ours } });
	await db.company.deleteMany({ where: { domain: { in: domains } } });
}

async function optionOf(contactId: string) {
	const row = await db.fieldValue.findUnique({
		where: { fieldId_contactId: { fieldId, contactId } },
		select: { optionId: true },
	});
	return row?.optionId ?? null;
}

async function createPlain() {
	const { id } = await contacts.create({
		firstName: "Dana",
		email: plainAddress,
	});
	return id;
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

beforeAll(async () => {
	await db.user.create({
		data: { id: userId, name: "Test Rep", email: `${userId}@example.test` },
	});
});

beforeEach(async () => {
	const field = await db.fieldDefinition.create({
		data: {
			entity: "CONTACT",
			key,
			label: "Region",
			type: "SELECT",
			agentFilled: false,
			position: 0,
			options: {
				create: [
					{ label: "North", position: 0 },
					{ label: "South", position: 1 },
				],
			},
		},
		include: { options: { orderBy: { position: "asc" } } },
	});
	fieldId = field.id;
	north = field.options[0]?.id ?? "";
	south = field.options[1]?.id ?? "";
	const rule = await db.contactEmailFieldRule.create({
		data: { pattern: domain, fieldId, optionId: north },
	});
	ruleId = rule.id;
});

afterEach(async () => {
	await removeRecords();
	await db.fieldDefinition.deleteMany({ where: { id: fieldId } });
});

afterAll(async () => {
	await db.user.deleteMany({ where: { id: userId } });
});

describe("creating a contact by hand", () => {
	it("sets the option its email domain names", async () => {
		const { id } = await contacts.create({ firstName: "Dana", email: address });

		expect(await optionOf(id)).toBe(north);
	});

	it("still succeeds with an archived option, and logs ids only", async () => {
		await db.fieldOption.update({
			where: { id: north },
			data: { archivedAt: new Date() },
		});
		const warn = spyOn(Logger.prototype, "warn").mockImplementation(
			() => undefined,
		);

		try {
			const { id } = await contacts.create({
				firstName: "Dana",
				email: address,
			});

			expect(await optionOf(id)).toBeNull();
			expect(warn.mock.calls).toEqual([
				[
					{
						message: "Contact email rules ignored",
						contactId: id,
						ignored: [{ ruleId, reason: "option_archived" }],
					},
				],
			]);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("updating a contact", () => {
	it("sets the option when the email changes", async () => {
		const id = await createPlain();
		expect(await optionOf(id)).toBeNull();

		await contacts.update(id, { email: address });

		expect(await optionOf(id)).toBe(north);
	});

	it("keeps a value set by hand", async () => {
		const id = await createPlain();
		await contacts.update(id, { fields: { [key]: south } });

		await contacts.update(id, { email: address });

		expect(await optionOf(id)).toBe(south);
	});

	it("leaves a cleared value empty while the email stays the same", async () => {
		const { id } = await contacts.create({ firstName: "Dana", email: address });
		await contacts.update(id, { fields: { [key]: null } });
		expect(await optionOf(id)).toBeNull();

		await contacts.update(id, { title: "Buyer" });
		expect(await optionOf(id)).toBeNull();

		await contacts.update(id, { email: address.toUpperCase() });
		expect(await optionOf(id)).toBeNull();
	});

	it("lets an explicit value in the same update win", async () => {
		const id = await createPlain();

		await contacts.update(id, { email: address, fields: { [key]: south } });

		expect(await optionOf(id)).toBe(south);
	});

	it("lets an explicit null in the same update win", async () => {
		const id = await createPlain();

		await contacts.update(id, { email: address, fields: { [key]: null } });

		expect(await optionOf(id)).toBeNull();
	});

	it("still reports a missing contact as not found", async () => {
		const id = `missing-${run}`;

		await expect(contacts.update(id, { email: address })).rejects.toThrow(
			`No contact with id ${id}.`,
		);
	});
});

describe("updating a contact while its field is written elsewhere", () => {
	it("does not block a writer that fills the same field", async () => {
		const id = await createPlain();
		const fields = new FieldsService(db, agent);
		const applyValues = spyOn(fields, "applyValues").mockImplementation(
			async () => {
				await db.fieldValue.create({
					data: { fieldId, contactId: id, optionId: south },
				});
			},
		);
		const service = new ContactsService(
			db,
			directory,
			agent,
			new AgentQueueService(db),
			stamp,
			fields,
		);

		await service.update(id, { email: address, fields: {} });

		expect(applyValues).toHaveBeenCalledTimes(1);
		expect(await optionOf(id)).toBe(south);
	});

	it("queues a contact and field edit behind an email change instead of deadlocking", async () => {
		const id = await createPlain();

		let edit: ReturnType<typeof contacts.update> | undefined;
		await db.$transaction(async (tx) => {
			await tx.$queryRaw`
				SELECT id FROM contact WHERE id = ${id} FOR NO KEY UPDATE
			`;
			edit = contacts.update(id, {
				title: "Buyer",
				fields: { [key]: south },
			});
			await lockWaiter();
			await tx.fieldValue.create({
				data: { fieldId, contactId: id, optionId: north },
			});
		});
		await edit;

		expect(await optionOf(id)).toBe(south);
	});
});

describe("contacts created by a sync or a form", () => {
	it("sets the option on a contact the mailbox creates, once", async () => {
		const request = {
			participants: [{ email: address, name: "Dana Reed" }],
			allowCreate: true,
			source: RecordSource.EMAIL,
			ownerId: userId,
		};
		const context = {
			ourAddresses: new Set<string>(),
			ourDomains: new Set<string>(),
			suppressedDomains: new Set<string>(),
			suppressedEmails: new Set<string>(),
		};

		const { contactId } = await match.resolve(request, context);
		if (!contactId) throw new Error("The mailbox created no contact.");
		expect(await optionOf(contactId)).toBe(north);

		await contacts.update(contactId, { fields: { [key]: null } });
		await match.resolve(request, context);
		expect(await optionOf(contactId)).toBeNull();
	});

	it("sets the option on a contact a form submission creates", async () => {
		const submission = await db.formSubmission.create({
			data: {
				host: domain,
				path: "/pricing",
				email: address,
				fields: {},
				dedupeKey: `rules-${run}`,
			},
			select: { id: true },
		});

		try {
			const outcome = await filing.file({
				id: submission.id,
				email: address,
				host: domain,
				visitorId: null,
				name: "Dana Reed",
			});

			if (!outcome.filed) throw new Error(outcome.reason);
			expect(await optionOf(outcome.contactId)).toBe(north);
		} finally {
			await counters.release(contactWindowKey());
		}
	});
});
