import { fillContactSelect } from "./fields";
import type { Prisma } from "./generated/prisma/client";

export type IgnoredContactEmailRuleReason =
	| "field_archived"
	| "field_not_contact_select"
	| "option_archived"
	| "option_of_another_field"
	| "write_failed";

export type AppliedContactEmailRule = {
	ruleId: string;
	fieldId: string;
	optionId: string;
};

export type IgnoredContactEmailRule = {
	ruleId: string;
	reason: IgnoredContactEmailRuleReason;
};

export type ContactEmailRulesInput = {
	contactId: string;
	email: string | null | undefined;
	previousEmail?: string | null;
	skipFieldKeys?: readonly string[];
};

export type ContactEmailRulesResult = {
	applied: AppliedContactEmailRule[];
	ignored: IgnoredContactEmailRule[];
};

type LoadedRule = Prisma.ContactEmailFieldRuleGetPayload<{
	include: { field: true; option: true };
}>;

export function normalizeEmailPattern(value: string): string {
	return value.trim().toLowerCase();
}

export async function applyContactEmailRules(
	tx: Prisma.TransactionClient,
	input: ContactEmailRulesInput,
): Promise<ContactEmailRulesResult> {
	const result: ContactEmailRulesResult = { applied: [], ignored: [] };
	const email = normalizeEmailPattern(input.email ?? "");
	const at = email.lastIndexOf("@");

	if (at < 0 || email === normalizeEmailPattern(input.previousEmail ?? "")) {
		return result;
	}

	const rules = await tx.contactEmailFieldRule.findMany({
		where: { pattern: { in: [email, email.slice(at + 1)] } },
		include: { field: true, option: true },
		orderBy: { fieldId: "asc" },
	});

	const byField = new Map<string, LoadedRule>();
	for (const rule of rules) {
		if (input.skipFieldKeys?.includes(rule.field.key)) continue;
		if (rule.pattern === email || !byField.has(rule.fieldId)) {
			byField.set(rule.fieldId, rule);
		}
	}

	for (const rule of byField.values()) {
		const reason = unusableReason(rule);

		if (reason) {
			result.ignored.push({ ruleId: rule.id, reason });
			continue;
		}

		const { fieldId, optionId } = rule;
		await tx.$executeRaw`SAVEPOINT contact_email_rule`;
		try {
			if (
				await fillContactSelect(tx, {
					contactId: input.contactId,
					fieldId,
					optionId,
				})
			) {
				result.applied.push({ ruleId: rule.id, fieldId, optionId });
			}
		} catch {
			await tx.$executeRaw`ROLLBACK TO SAVEPOINT contact_email_rule`;
			result.ignored.push({ ruleId: rule.id, reason: "write_failed" });
		}
		await tx.$executeRaw`RELEASE SAVEPOINT contact_email_rule`;
	}

	return result;
}

function unusableReason(
	rule: LoadedRule,
): IgnoredContactEmailRuleReason | null {
	if (rule.field.entity !== "CONTACT" || rule.field.type !== "SELECT") {
		return "field_not_contact_select";
	}
	if (rule.field.archivedAt !== null) return "field_archived";
	if (rule.option.fieldId !== rule.fieldId) return "option_of_another_field";
	if (rule.option.archivedAt !== null) return "option_archived";
	return null;
}
