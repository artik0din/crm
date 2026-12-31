import type { Prisma } from "@crm/db";
import {
	applyContactEmailRules,
	type ContactEmailRulesInput,
} from "@crm/db/contact-email-rules";
import type { Logger } from "@nestjs/common";

export async function applyEmailRules(
	tx: Prisma.TransactionClient,
	logger: Logger,
	input: ContactEmailRulesInput,
): Promise<void> {
	const { ignored } = await applyContactEmailRules(tx, input);

	if (ignored.length > 0) {
		logger.warn({
			message: "Contact email rules ignored",
			contactId: input.contactId,
			ignored,
		});
	}
}
