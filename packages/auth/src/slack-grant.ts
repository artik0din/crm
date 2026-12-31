import { db } from "@crm/db";
import { lockIdempotencyKey } from "@crm/db/idempotency";
import { SLACK_PROVIDER_ID } from "./scopes";
import { SLACK_CONNECTION } from "./slack-config";

export async function replaceSlackConnection(account: {
	id: string;
	accountId: string;
}): Promise<void> {
	await db.$transaction(async (tx) => {
		await lockIdempotencyKey(tx, SLACK_CONNECTION.locks.connection);

		await tx.account.deleteMany({
			where: { providerId: SLACK_PROVIDER_ID, id: { not: account.id } },
		});

		const install = await tx.slackInstallation.findUnique({
			where: { installerId: account.accountId },
		});
		if (!install) return;

		await tx.slackInstallation.delete({
			where: { installerId: account.accountId },
		});

		await tx.slackWorkspaceGrant.deleteMany({
			where: { teamId: { not: install.teamId } },
		});

		if (!install.userToken) return;

		const grant = {
			teamName: install.teamName,
			userToken: install.userToken,
			userScopes: install.userScopes,
		};

		await tx.slackWorkspaceGrant.upsert({
			where: { teamId: install.teamId },
			create: { teamId: install.teamId, ...grant },
			update: grant,
		});
	});
}
